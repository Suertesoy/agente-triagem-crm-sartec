// Gate F / P2 — integração com os handlers REAIS (webhook, resolve, queue) usando o fake de Redis:
// (a) flags desligadas => estado final do Redis idêntico ao esperado e nenhuma chave crm-shadow:*;
// (b) flags ligadas => mesmo estado operacional + outbox; Supabase nunca é chamado pelos handlers (só pelo drain).
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { FakeRedis, rawClient, sendText, callResolve, getSession, forceSetSession } from "./helpers/harness.js";
import { SHADOW_OUTBOX_INDEX_KEY, listShadowOutbox } from "../lib/crm-shadow-write/redis-outbox.js";
import { clearShadowKillSwitchCache } from "../lib/crm-shadow-write/health.js";
import { resetShadowFlushBreaker } from "../lib/crm-shadow-write/persist-session.js";

const PHONE = "5511988887777";
const saved = {};
function setFlags(on) {
  for (const name of ["SUPABASE_CRM_ENABLED", "SUPABASE_DUAL_WRITE"]) {
    if (!(name in saved)) saved[name] = process.env[name];
    if (on) process.env[name] = "true"; else delete process.env[name];
  }
}
const allKeys = async () => (await rawClient.scan("0", "MATCH", "*", "COUNT", 1000))[1].sort();

beforeEach(() => { FakeRedis._reset(); clearShadowKillSwitchCache(); resetShadowFlushBreaker(); });
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
});

describe("handlers reais", () => {
  test("flags desligadas: webhook grava sessão e contato como antes e NÃO cria nenhuma chave crm-shadow:*", async () => {
    setFlags(false);
    await sendText(PHONE, "Olá, preciso de um orçamento");
    const keys = await allKeys();
    assert.ok(keys.includes(`sartec:${PHONE}`));
    assert.ok(keys.includes(`sartec:contact:${PHONE}`));
    assert.deepEqual(keys.filter((k) => k.startsWith("crm-shadow:")), []);
    const session = await getSession(PHONE);
    assert.ok(session.history.length >= 1);
    assert.equal(session.history.some((m) => m.shadowId), false);
  });

  test("flags ligadas: webhook grava o MESMO estado operacional e enfileira conversa, cliente e mensagens; atendimento segue normal", async () => {
    setFlags(true);
    const { res } = await sendText(PHONE, "Olá, preciso de um orçamento");
    assert.equal(res._status, 200);
    const session = await getSession(PHONE);
    assert.ok(session.history.length >= 1);
    assert.equal(await rawClient.get(`sartec:${PHONE}`), JSON.stringify(session));
    const types = (await listShadowOutbox(rawClient, { limit: 100 })).map((i) => i.entityType);
    assert.ok(types.includes("conversation"));
    assert.ok(types.includes("customer"));
    assert.ok(types.includes("message"));
    // o Redis continua sendo a verdade: nenhuma mensagem do histórico ficou sem identidade estável
    for (const m of session.history) assert.ok(m.metaMessageId || m.shadowId, "toda mensagem tem Meta ID ou shadowId");
  });

  test("flags ligadas + resolve: transição para resolvido vai para a outbox sem alterar a resposta HTTP", async () => {
    setFlags(true);
    await sendText(PHONE, "Quero fechar o pedido");
    await forceSetSession(PHONE, (s) => Object.assign(s, { status: "aguardando_humano", pipelineStatus: "novo", clientType: "pf" }));
    const body = await callResolve(PHONE);
    assert.equal(body.success, true);
    const items = await listShadowOutbox(rawClient, { limit: 100 });
    const conversation = items.find((i) => i.entityType === "conversation");
    assert.equal(conversation.payload.status, "resolvido");
  });

  test("flags ligadas + kill-switch: o handler volta ao SET puro imediatamente (sem outbox nova)", async () => {
    setFlags(true);
    await rawClient.set("crm-shadow:disabled", "1");
    await sendText(PHONE, "mensagem com kill switch");
    assert.equal(await rawClient.scard(SHADOW_OUTBOX_INDEX_KEY), 0);
    const session = await getSession(PHONE);
    assert.ok(session.history.length >= 1);
  });
});
