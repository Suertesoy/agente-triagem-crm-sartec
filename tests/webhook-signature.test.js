// Gate S0 — webhook da Meta: verificação GET preservada, assinatura
// X-Hub-Signature-256 sobre os bytes crus no POST, e reset remoto removido.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  handler,
  rawClient,
  invoke,
  webhookReq,
  metaSignature,
  textWebhookBody,
  getSession,
  getFetchCalls,
  resetFetchCalls,
  FakeRedis,
  sendText,
} from "./helpers/harness.js";

// Dinâmico: precisa vir depois do harness (fakes do ioredis registrados).
const { config: webhookConfig } = await import("../api/webhook.js");

const PHONE = "+5512950009901";
const sign = (buf, secret) => "sha256=" + createHmac("sha256", secret).update(buf).digest("hex");

beforeEach(() => {
  FakeRedis._reset();
  resetFetchCalls();
});

describe("configuração Vercel do webhook", () => {
  test("bodyParser desligado (assinatura exige os bytes originais)", () => {
    assert.equal(webhookConfig?.api?.bodyParser, false);
  });
});

describe("GET — verificação da Meta preservada", () => {
  const q = (over = {}) => ({
    "hub.mode": "subscribe",
    "hub.verify_token": process.env.WHATSAPP_VERIFY_TOKEN,
    "hub.challenge": "challenge-123",
    ...over,
  });

  test("token correto devolve o challenge (200)", async () => {
    const res = await invoke(handler, { method: "GET", query: q(), headers: {} });
    assert.equal(res._status, 200);
    assert.equal(res._body, "challenge-123");
  });

  test("token errado → 403", async () => {
    const res = await invoke(handler, { method: "GET", query: q({ "hub.verify_token": "errado" }), headers: {} });
    assert.equal(res._status, 403);
  });

  test("mode diferente de subscribe → 403", async () => {
    const res = await invoke(handler, { method: "GET", query: q({ "hub.mode": "unsubscribe" }), headers: {} });
    assert.equal(res._status, 403);
  });

  test("sem parâmetros → 403", async () => {
    const res = await invoke(handler, { method: "GET", query: {}, headers: {} });
    assert.equal(res._status, 403);
  });

  test("outros métodos → 405", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      assert.equal((await invoke(handler, { method, query: {}, headers: {} }))._status, 405);
    }
  });
});

describe("POST — assinatura X-Hub-Signature-256", () => {
  test("assinatura válida → 200 e a mensagem é processada normalmente", async () => {
    const { res } = await sendText(PHONE, "Oi", { msgId: "wamid_sig_ok_1" });
    assert.equal(res._status, 200);
    const session = await getSession(PHONE);
    assert.ok(session, "sessão criada = mensagem processada");
  });

  test("assinatura AUSENTE → 401 e nada é processado", async () => {
    const req = webhookReq(textWebhookBody(PHONE, "Oi", { msgId: "wamid_nosig" }), { signature: null });
    const res = await invoke(handler, req);
    assert.equal(res._status, 401);
    assert.equal(await getSession(PHONE), null);
    assert.equal(getFetchCalls().length, 0, "nenhuma chamada à Meta/Anthropic");
  });

  test("assinatura INVÁLIDA (hex errado) → 401 e nada é processado", async () => {
    const req = webhookReq(textWebhookBody(PHONE, "Oi"), { signature: "sha256=" + "0".repeat(64) });
    const res = await invoke(handler, req);
    assert.equal(res._status, 401);
    assert.equal(await getSession(PHONE), null);
    assert.equal(getFetchCalls().length, 0);
  });

  test("assinada com OUTRO App Secret → 401", async () => {
    const raw = Buffer.from(JSON.stringify(textWebhookBody(PHONE, "Oi")));
    const res = await invoke(handler, webhookReq(raw, { signature: sign(raw, "outro-app-secret") }));
    assert.equal(res._status, 401);
    assert.equal(await getSession(PHONE), null);
  });

  test("corpo alterado depois de assinado (1 byte) → 401", async () => {
    const raw = Buffer.from(JSON.stringify(textWebhookBody(PHONE, "Oi")));
    const sig = metaSignature(raw);
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 3] ^= 0x01;
    const res = await invoke(handler, webhookReq(tampered, { signature: sig }));
    assert.equal(res._status, 401);
    assert.equal(await getSession(PHONE), null);
  });

  test("usa os bytes ORIGINAIS: JSON com espaços/quebras/escapes assinado como veio → 200", async () => {
    const raw = Buffer.from(
      '{ "object" : "whatsapp_business_account" ,\n  "entry" : [ ] ,\n  "nota" : "caf\\u00e9   com   espa\\u00e7os" }\n',
      "utf8"
    );
    const res = await invoke(handler, webhookReq(raw));
    assert.equal(res._status, 200);
    assert.equal(res._body, "EVENT_RECEIVED");
  });

  test("assinatura calculada sobre o JSON re-serializado NÃO vale (prova que o cru é usado)", async () => {
    const wire = Buffer.from('{  "object":"whatsapp_business_account",   "entry":[]  }', "utf8");
    const canonical = Buffer.from(JSON.stringify(JSON.parse(wire.toString("utf8"))), "utf8");
    assert.notDeepEqual(wire, canonical);
    const res = await invoke(handler, webhookReq(wire, { signature: metaSignature(canonical) }));
    assert.equal(res._status, 401);
  });

  test("formatos de header inválidos são rejeitados (sha1=, sem prefixo, curto, lixo, array vazio)", async () => {
    const raw = Buffer.from(JSON.stringify(textWebhookBody(PHONE, "Oi")));
    const good = metaSignature(raw);
    const hex = good.slice("sha256=".length);
    const bad = [
      "sha1=" + hex.slice(0, 40),
      hex,
      "sha256=" + hex.slice(0, 63),
      "sha256=" + hex + "0",
      "sha256=" + "z".repeat(64),
      "SHA256=" + hex,
      "",
    ];
    for (const signature of bad) {
      const res = await invoke(handler, webhookReq(raw, { signature }));
      assert.equal(res._status, 401, `aceitou header inválido: ${signature.slice(0, 20)}`);
    }
    assert.equal(await getSession(PHONE), null);
  });

  test("hex em maiúsculas é aceito (equivalente ao mesmo HMAC)", async () => {
    const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [] }));
    const upper = "sha256=" + metaSignature(raw).slice(7).toUpperCase();
    assert.equal((await invoke(handler, webhookReq(raw, { signature: upper })))._status, 200);
  });

  test("sem META_APP_SECRET configurado → 503 e nada é processado (falha fechada)", async () => {
    const prev = process.env.META_APP_SECRET;
    const raw = Buffer.from(JSON.stringify(textWebhookBody(PHONE, "Oi")));
    const sig = metaSignature(raw, prev);
    delete process.env.META_APP_SECRET;
    try {
      const res = await invoke(handler, webhookReq(raw, { signature: sig }));
      assert.equal(res._status, 503);
      assert.equal(await getSession(PHONE), null);
      // e um header "assinado com string vazia" também não passa
      const emptyKey = await invoke(handler, webhookReq(raw, { signature: sign(raw, "") }));
      assert.equal(emptyKey._status, 503);
    } finally {
      process.env.META_APP_SECRET = prev;
    }
  });

  test("corpo acima do limite → 413", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 0x20);
    const res = await invoke(handler, webhookReq(big));
    assert.equal(res._status, 413);
  });

  test("corpo cru indisponível (stream já consumido / bodyParser ativo) → 500, nunca processa", async () => {
    const req = webhookReq(textWebhookBody(PHONE, "Oi"));
    for await (const _ of req) { /* consome */ }
    const res = await invoke(handler, req);
    assert.equal(res._status, 500);
    assert.equal(await getSession(PHONE), null);

    const parsedOnly = { method: "POST", query: {}, headers: { "x-hub-signature-256": "sha256=" + "a".repeat(64) }, body: textWebhookBody(PHONE, "Oi") };
    const res2 = await invoke(handler, parsedOnly);
    assert.equal(res2._status, 500);
    assert.equal(await getSession(PHONE), null);
  });

  test("JSON inválido com assinatura válida → 400", async () => {
    const raw = Buffer.from("{ isto não é json");
    assert.equal((await invoke(handler, webhookReq(raw)))._status, 400);
  });

  test("payload de status (entrega) assinado é aceito e não envia nada ao cliente", async () => {
    const body = {
      object: "whatsapp_business_account",
      entry: [{ changes: [{ value: { statuses: [{ id: "wamid_inexistente", status: "delivered", timestamp: "1700000000", recipient_id: "5512950009901" }] } }] }],
    };
    const res = await invoke(handler, webhookReq(body));
    assert.equal(res._status, 200);
    assert.equal(getFetchCalls().length, 0);
  });
});

describe("reset remoto bloqueado", () => {
  const seed = async () => {
    await rawClient.set(`sartec:${PHONE}`, JSON.stringify({ history: [{ role: "user", content: "oi" }] }));
    await rawClient.set(`sartec:contact:${PHONE}`, JSON.stringify({ name: "Cliente Teste" }));
    await rawClient.set(`sartec:archive:${PHONE}:1`, JSON.stringify({ x: 1 }));
  };
  const survives = async () =>
    Boolean(await rawClient.get(`sartec:${PHONE}`)) &&
    Boolean(await rawClient.get(`sartec:contact:${PHONE}`)) &&
    Boolean(await rawClient.get(`sartec:archive:${PHONE}:1`));

  for (const query of [
    { reset: "test-verify-token", phone: PHONE },
    { reset: "test-verify-token", phone: PHONE, hard: "1" },
    { reset: "test-verify-token", all: "1" },
    { reset: "test-verify-token", all: "1", dryRun: "1" },
    { reset: "test-verify-token" },
    { reset: "" },
    { reset: "token-errado", all: "1" },
  ]) {
    test(`GET ${JSON.stringify(query)} → 410 e nenhum dado é apagado`, async () => {
      await seed();
      const res = await invoke(handler, { method: "GET", query, headers: {} });
      assert.equal(res._status, 410);
      assert.match(res._body.error, /desabilitado/i);
      assert.equal(await survives(), true, "dados do Redis foram tocados");
    });
  }

  test("o token de verificação da Meta não dá mais acesso a nenhuma operação administrativa", async () => {
    await seed();
    const res = await invoke(handler, {
      method: "GET",
      query: { "hub.mode": "subscribe", "hub.verify_token": "test-verify-token", "hub.challenge": "c", reset: "test-verify-token", all: "1" },
      headers: {},
    });
    assert.equal(res._status, 410);
    assert.equal(await survives(), true);
  });
});
