// Gate S0 — /api/agent-burst-sweep (Vercel Cron): nunca executa anonimamente.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  REPO,
  burstSweepHandler,
  invoke,
  rawClient,
  getFetchCalls,
  resetFetchCalls,
  FakeRedis,
} from "./helpers/harness.js";
import { scheduleBurst, getBurstRecord } from "../lib/agent-burst.js";

const PHONE = "+5512950009902";
const SECRET = () => process.env.CRON_SECRET;

async function seedDueBurst() {
  await scheduleBurst(rawClient, PHONE, Date.now() - 10 * 60 * 1000);
}

beforeEach(() => {
  FakeRedis._reset();
  resetFetchCalls();
});

describe("autorização do cron", () => {
  test("Bearer correto → 200 e o burst vencido é processado", async () => {
    await seedDueBurst();
    const res = await invoke(burstSweepHandler, { method: "GET", headers: { authorization: `Bearer ${SECRET()}` } });
    assert.equal(res._status, 200);
    assert.equal(res._body.ok, true);
    assert.equal(await getBurstRecord(rawClient, PHONE), null, "burst consumido");
  });

  test("POST com Bearer correto também é aceito", async () => {
    const res = await invoke(burstSweepHandler, { method: "POST", headers: { authorization: `Bearer ${SECRET()}` } });
    assert.equal(res._status, 200);
  });

  test("sem header Authorization → 401 e NADA é executado", async () => {
    await seedDueBurst();
    const res = await invoke(burstSweepHandler, { method: "GET", headers: {} });
    assert.equal(res._status, 401);
    assert.notEqual(await getBurstRecord(rawClient, PHONE), null, "burst não pode ser consumido");
    assert.equal(getFetchCalls().length, 0);
  });

  test("Bearer incorreto → 401 e nada é executado", async () => {
    await seedDueBurst();
    const res = await invoke(burstSweepHandler, { method: "GET", headers: { authorization: "Bearer segredo-errado-0123456789" } });
    assert.equal(res._status, 401);
    assert.notEqual(await getBurstRecord(rawClient, PHONE), null);
    assert.equal(getFetchCalls().length, 0);
  });

  test("esquema errado / sem 'Bearer' / com espaço extra → 401", async () => {
    for (const authorization of [SECRET(), `Basic ${SECRET()}`, `bearer ${SECRET()}`, `Bearer  ${SECRET()}`, `Bearer ${SECRET()} `, "Bearer "]) {
      const res = await invoke(burstSweepHandler, { method: "GET", headers: { authorization } });
      assert.equal(res._status, 401, JSON.stringify(authorization).replace(SECRET(), "<segredo>"));
    }
  });

  test("segredo como query string não autentica", async () => {
    const res = await invoke(burstSweepHandler, { method: "GET", headers: {}, query: { secret: SECRET(), CRON_SECRET: SECRET() } });
    assert.equal(res._status, 401);
  });

  test("Authorization com maiúscula inicial (Authorization) é aceito pelo mesmo critério", async () => {
    const res = await invoke(burstSweepHandler, { method: "GET", headers: { Authorization: `Bearer ${SECRET()}` } });
    assert.equal(res._status, 200);
  });

  test("outros métodos → 405", async () => {
    assert.equal((await invoke(burstSweepHandler, { method: "DELETE", headers: { authorization: `Bearer ${SECRET()}` } }))._status, 405);
  });
});

describe("CRON_SECRET ausente (falha fechada)", () => {
  async function withoutSecret(value, fn) {
    const prev = process.env.CRON_SECRET;
    if (value === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = value;
    try { await fn(); } finally { process.env.CRON_SECRET = prev; }
  }

  test("sem a variável: 503, mesmo SEM header — antes isso rodava anonimamente", async () => {
    await seedDueBurst();
    await withoutSecret(undefined, async () => {
      const res = await invoke(burstSweepHandler, { method: "GET", headers: {} });
      assert.equal(res._status, 503);
      assert.notEqual(await getBurstRecord(rawClient, PHONE), null);
      assert.equal(getFetchCalls().length, 0);
    });
  });

  test("variável vazia: 503 (e 'Bearer ' vazio não autentica)", async () => {
    await withoutSecret("", async () => {
      assert.equal((await invoke(burstSweepHandler, { method: "GET", headers: {} }))._status, 503);
      assert.equal((await invoke(burstSweepHandler, { method: "GET", headers: { authorization: "Bearer " } }))._status, 503);
    });
  });

  test("segredo curto demais (<16): tratado como não configurado → 503", async () => {
    await withoutSecret("curto", async () => {
      assert.equal((await invoke(burstSweepHandler, { method: "GET", headers: { authorization: "Bearer curto" } }))._status, 503);
    });
  });

  test("a resposta não revela o segredo", async () => {
    const res = await invoke(burstSweepHandler, { method: "GET", headers: { authorization: "Bearer x" } });
    assert.ok(!JSON.stringify(res._body).includes(SECRET()));
  });
});

describe("configuração do cron preservada (vercel.json)", () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(REPO, "vercel.json"), "utf8"));

  test("continua rodando a cada minuto em /api/agent-burst-sweep", () => {
    assert.deepEqual(vercel.crons, [{ path: "/api/agent-burst-sweep", schedule: "* * * * *" }]);
  });

  test("a rota do cron existe", () => {
    assert.ok(fs.existsSync(path.join(REPO, "api", "agent-burst-sweep.js")));
  });
});
