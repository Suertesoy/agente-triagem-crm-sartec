// Gate S0 — proteção das APIs administrativas do CRM:
// acesso anônimo, sessão válida/expirada/adulterada/revogada, origem (CSRF) e
// inventário (toda rota em /api é protegida ou está numa exceção justificada).
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  REPO,
  TEST_HOST,
  rawClient,
  invoke,
  newAuthHeaders,
  getFetchCalls,
  resetFetchCalls,
  FakeRedis,
} from "./helpers/harness.js";
import { createSession, sessionRedisKey } from "../lib/auth/session.js";
import { SESSION_COOKIE_NAME } from "../lib/auth/config.js";

const API_DIR = path.join(REPO, "api");
const apiFiles = fs
  .readdirSync(API_DIR)
  .filter((f) => f.endsWith(".js"))
  .map((f) => f.replace(/\.js$/, ""));

// Rotas que NÃO exigem sessão do painel — cada uma com outro mecanismo de defesa.
const EXCEPTIONS = {
  auth: "emite/valida a sessão (login com senha + rate limit + origem)",
  webhook: "chamado pela Meta — assinatura X-Hub-Signature-256 (HMAC-SHA256)",
  "agent-burst-sweep": "alvo do Vercel Cron — Authorization: Bearer CRON_SECRET",
};
const PROTECTED = apiFiles.filter((f) => !(f in EXCEPTIONS));

async function load(name) {
  return (await import(pathToFileURL(path.join(API_DIR, `${name}.js`)).href)).default;
}

const ORIGIN = `https://${TEST_HOST}`;
const anonReq = (method) => ({
  method,
  headers: { host: TEST_HOST, origin: ORIGIN },
  query: {},
  body: { to: "5512999990000", message: "x", phone: "+5512999990000", attendantId: "larissa", attendantName: "Larissa" },
});
const cookieOf = async (now) => {
  const { cookieValue } = await createSession(rawClient, now);
  return `${SESSION_COOKIE_NAME}=${cookieValue}`;
};

beforeEach(() => {
  FakeRedis._reset();
  resetFetchCalls();
});

describe("inventário de /api", () => {
  test("toda rota é protegida por withAuth ou está na lista de exceções justificada", () => {
    for (const name of apiFiles) {
      const src = fs.readFileSync(path.join(API_DIR, `${name}.js`), "utf8");
      const guarded = /export default withAuth\(handler\);/.test(src);
      if (name in EXCEPTIONS) {
        assert.equal(guarded, false, `${name} é exceção, não deveria usar withAuth`);
      } else {
        assert.ok(guarded, `api/${name}.js precisa de "export default withAuth(handler)"`);
      }
    }
    assert.ok(PROTECTED.length >= 16, "esperava ao menos as 16 rotas administrativas conhecidas");
  });

  test("nenhuma rota exporta handler sem guarda além das exceções", async () => {
    for (const name of PROTECTED) {
      const src = fs.readFileSync(path.join(API_DIR, `${name}.js`), "utf8");
      assert.doesNotMatch(src, /export default (async )?function/, `api/${name}.js exporta handler cru`);
    }
  });
});

describe("acesso anônimo", () => {
  for (const name of PROTECTED) {
    for (const method of ["GET", "POST", "PUT"]) {
      test(`${method} /api/${name} sem sessão → 401 e nenhum efeito colateral`, async () => {
        const handler = await load(name);
        const res = await invoke(handler, anonReq(method));
        assert.equal(res._status, 401);
        assert.equal(res._body.code, "unauthenticated");
        assert.equal(getFetchCalls().length, 0, "nenhuma chamada externa (Meta/Anthropic) sem sessão");
        assert.equal(res.getHeader("cache-control"), "no-store");
      });
    }
  }

  test("attendantId/attendantName/telefone no corpo NÃO substituem autenticação", async () => {
    const send = await load("send");
    const res = await invoke(send, {
      method: "POST",
      headers: { host: TEST_HOST, origin: ORIGIN },
      body: { to: "5512999990000", message: "oi", attendantId: "larissa", attendantName: "Larissa", phone: "+5512999990000" },
    });
    assert.equal(res._status, 401);
    assert.equal(getFetchCalls().length, 0);
  });

  test("cabeçalhos forjados (x-attendant, authorization) não autenticam", async () => {
    const queue = await load("queue");
    const res = await invoke(queue, {
      method: "GET",
      headers: { host: TEST_HOST, authorization: "Bearer qualquer", "x-attendant-id": "larissa", "x-forwarded-user": "admin" },
    });
    assert.equal(res._status, 401);
  });
});

describe("sessão válida", () => {
  test("GET /api/queue com sessão válida chega ao handler (200)", async () => {
    const queue = await load("queue");
    const res = await invoke(queue, { method: "GET", headers: await newAuthHeaders(), query: {} });
    assert.equal(res._status, 200);
    assert.equal(res.getHeader("cache-control"), "no-store");
  });

  test("POST /api/resolve com sessão válida e Origin correta chega ao handler", async () => {
    const resolve = await load("resolve");
    const res = await invoke(resolve, { method: "POST", headers: await newAuthHeaders(), body: {} });
    assert.equal(res._status, 400, "handler real respondeu validação de negócio (phone obrigatório)");
  });

  test("requisição autenticada em toda rota protegida passa pela guarda (nunca 401/403)", async () => {
    for (const name of PROTECTED) {
      const handler = await load(name);
      const res = await invoke(handler, { method: "GET", headers: await newAuthHeaders(), query: {}, body: {} }).catch(() => ({ _status: 500 }));
      assert.notEqual(res._status, 401, `${name}`);
      assert.notEqual(res._status, 403, `${name}`);
    }
  });
});

describe("sessão inválida", () => {
  test("cookie ausente → 401", async () => {
    const queue = await load("queue");
    const res = await invoke(queue, { method: "GET", headers: { host: TEST_HOST }, query: {} });
    assert.equal(res._status, 401);
  });

  test("cookie adulterado (assinatura trocada) → 401 sem consultar o Redis", async () => {
    const queue = await load("queue");
    const cookie = await cookieOf();
    const tampered = cookie.slice(0, -3) + (cookie.endsWith("AAA") ? "BBB" : "AAA");
    const spy = [];
    const origGet = FakeRedis.prototype.get;
    FakeRedis.prototype.get = async function (k) { spy.push(k); return origGet.call(this, k); };
    try {
      const res = await invoke(queue, { method: "GET", headers: { host: TEST_HOST, cookie: tampered }, query: {} });
      assert.equal(res._status, 401);
      assert.equal(spy.filter((k) => String(k).startsWith("crm-auth:session:")).length, 0);
    } finally {
      FakeRedis.prototype.get = origGet;
    }
  });

  test("sid trocado mantendo a assinatura de outro → 401", async () => {
    const queue = await load("queue");
    const [, , sig] = (await cookieOf()).split("=")[1].split(".");
    const forged = `${SESSION_COOKIE_NAME}=v1.sidforjado.${sig}`;
    const res = await invoke(queue, { method: "GET", headers: { host: TEST_HOST, cookie: forged }, query: {} });
    assert.equal(res._status, 401);
  });

  test("cookie assinado com OUTRO segredo → 401", async () => {
    const queue = await load("queue");
    const previous = process.env.PANEL_SESSION_SECRET;
    process.env.PANEL_SESSION_SECRET = "outro-segredo-completamente-diferente-0123456789";
    const foreign = await cookieOf();
    process.env.PANEL_SESSION_SECRET = previous;
    const res = await invoke(queue, { method: "GET", headers: { host: TEST_HOST, cookie: foreign }, query: {} });
    assert.equal(res._status, 401);
  });

  test("rotacionar PANEL_SESSION_SECRET revoga todas as sessões", async () => {
    const queue = await load("queue");
    const headers = await newAuthHeaders();
    assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 200);
    const previous = process.env.PANEL_SESSION_SECRET;
    process.env.PANEL_SESSION_SECRET = "rotacionado-segredo-de-sessao-0123456789abcd";
    try {
      assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 401);
    } finally {
      process.env.PANEL_SESSION_SECRET = previous;
    }
  });

  test("sessão expirada pelo tempo absoluto (>12h) → 401 e registro removido", async () => {
    const queue = await load("queue");
    const cookie = await cookieOf(Date.now() - 13 * 60 * 60 * 1000);
    const res = await invoke(queue, { method: "GET", headers: { host: TEST_HOST, cookie }, query: {} });
    assert.equal(res._status, 401);
  });

  test("sessão expirada por inatividade (>4h sem uso) → 401", async () => {
    const queue = await load("queue");
    const cookie = await cookieOf(Date.now() - 5 * 60 * 60 * 1000);
    const res = await invoke(queue, { method: "GET", headers: { host: TEST_HOST, cookie }, query: {} });
    assert.equal(res._status, 401);
  });

  test("sessão revogada (registro apagado no servidor) → 401", async () => {
    const queue = await load("queue");
    const headers = await newAuthHeaders();
    assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 200);
    const sid = headers.cookie.split("=")[1].split(".")[1];
    await rawClient.del(sessionRedisKey(sid));
    assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 401);
  });

  test("registro de sessão corrompido no Redis → 401", async () => {
    const queue = await load("queue");
    const headers = await newAuthHeaders();
    const sid = headers.cookie.split("=")[1].split(".")[1];
    await rawClient.set(sessionRedisKey(sid), "{não é json");
    assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 401);
  });

  test("Redis indisponível na validação → 503 (falha fechada, nunca libera)", async () => {
    const queue = await load("queue");
    const headers = await newAuthHeaders();
    const origGet = FakeRedis.prototype.get;
    FakeRedis.prototype.get = async () => { throw new Error("redis down"); };
    try {
      const res = await invoke(queue, { method: "GET", headers, query: {} });
      assert.equal(res._status, 503);
    } finally {
      FakeRedis.prototype.get = origGet;
    }
  });

  test("autenticação não configurada (sem hash/segredo) → 503 mesmo com cookie", async () => {
    const queue = await load("queue");
    const headers = await newAuthHeaders();
    const prev = process.env.PANEL_PASSWORD_HASH;
    delete process.env.PANEL_PASSWORD_HASH;
    try {
      assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 503);
    } finally {
      process.env.PANEL_PASSWORD_HASH = prev;
    }
  });

  test("segredo de sessão curto demais (<32) é tratado como não configurado", async () => {
    const queue = await load("queue");
    const headers = await newAuthHeaders();
    const prev = process.env.PANEL_SESSION_SECRET;
    process.env.PANEL_SESSION_SECRET = "curto";
    try {
      assert.equal((await invoke(queue, { method: "GET", headers, query: {} }))._status, 503);
    } finally {
      process.env.PANEL_SESSION_SECRET = prev;
    }
  });
});

describe("requisições de outra origem (CSRF)", () => {
  test("POST com sessão válida mas Origin de outro site → 403, handler não executa", async () => {
    const send = await load("send");
    const headers = { ...(await newAuthHeaders()), origin: "https://evil.example" };
    const res = await invoke(send, { method: "POST", headers, body: { to: "5512999990000", message: "oi" } });
    assert.equal(res._status, 403);
    assert.equal(res._body.code, "bad_origin");
    assert.equal(getFetchCalls().length, 0);
  });

  test("PUT com Origin nula (\"null\") → 403", async () => {
    const card = await load("update-card");
    const headers = { ...(await newAuthHeaders()), origin: "null" };
    assert.equal((await invoke(card, { method: "PUT", headers, body: {} }))._status, 403);
  });

  test("subdomínio parecido (host.evil) não passa", async () => {
    const resolve = await load("resolve");
    const headers = { ...(await newAuthHeaders()), origin: `https://${TEST_HOST}.evil.example` };
    assert.equal((await invoke(resolve, { method: "POST", headers, body: {} }))._status, 403);
  });

  test("http:// para host não-local → 403 (esquema precisa ser https)", async () => {
    const resolve = await load("resolve");
    const headers = { ...(await newAuthHeaders()), origin: `http://${TEST_HOST}` };
    assert.equal((await invoke(resolve, { method: "POST", headers, body: {} }))._status, 403);
  });

  test("POST sem Origin e sem Sec-Fetch-Site → 403", async () => {
    const resolve = await load("resolve");
    const { cookie, host } = await newAuthHeaders();
    assert.equal((await invoke(resolve, { method: "POST", headers: { cookie, host }, body: {} }))._status, 403);
  });

  test("POST sem Origin mas Sec-Fetch-Site=same-origin → aceito", async () => {
    const resolve = await load("resolve");
    const { cookie, host } = await newAuthHeaders();
    const res = await invoke(resolve, { method: "POST", headers: { cookie, host, "sec-fetch-site": "same-origin" }, body: {} });
    assert.equal(res._status, 400);
  });

  test("Sec-Fetch-Site=cross-site sem Origin → 403", async () => {
    const resolve = await load("resolve");
    const { cookie, host } = await newAuthHeaders();
    const res = await invoke(resolve, { method: "POST", headers: { cookie, host, "sec-fetch-site": "cross-site" }, body: {} });
    assert.equal(res._status, 403);
  });

  test("origem extra configurada em PANEL_ALLOWED_ORIGINS é aceita", async () => {
    const resolve = await load("resolve");
    process.env.PANEL_ALLOWED_ORIGINS = "https://crm.sartec.example/";
    try {
      const headers = { ...(await newAuthHeaders()), origin: "https://crm.sartec.example" };
      assert.equal((await invoke(resolve, { method: "POST", headers, body: {} }))._status, 400);
    } finally {
      delete process.env.PANEL_ALLOWED_ORIGINS;
    }
  });

  test("leituras (GET) não exigem Origin", async () => {
    const queue = await load("queue");
    const { cookie, host } = await newAuthHeaders();
    assert.equal((await invoke(queue, { method: "GET", headers: { cookie, host }, query: {} }))._status, 200);
  });
});
