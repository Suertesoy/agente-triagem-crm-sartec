// Pós-venda × dual-write (Gate G) funcionando juntos, em ambiente SIMULADO.
//
// O dual-write é ligado só no process.env deste teste (SUPABASE_CRM_ENABLED +
// SUPABASE_DUAL_WRITE), sem flush inline: nenhum SupabaseCrmStore real é criado.
// O "Supabase" é o FakeSupabaseCrmStore (mesma regra de upsert condicional por
// shadow_revision das RPCs reais) e a outbox é drenada pelo reconciliador real.
// Redis continua sendo a fonte de verdade; nenhuma etapa da migração é ativada.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis,
  rawClient,
  anthropicSpy,
  getSession,
  forceSetSession,
  callResolve,
  callQueue,
  invoke,
  newAuthHeaders,
  postWebhook,
} from "./helpers/harness.js";
import { FakeSupabaseCrmStore } from "./helpers/fake-supabase-store.js";
import { reviewGuardKey, reviewPreferenceKey, reviewMessageKey } from "../lib/post-sale/review-request.js";
import { FEEDBACK_KEY_PREFIX } from "../api/_lib/feedback-service.js";
import { mapPostSaleFeedback, deterministicUuid, normalizeSartecPhone } from "../lib/crm-store/mapper.js";
import { assertSanitizedShadowPayload, listShadowOutbox, SHADOW_OUTBOX_INDEX_KEY } from "../lib/crm-shadow-write/redis-outbox.js";
import { drainShadowOutbox, flushShadowReceipt } from "../lib/crm-shadow-write/reconciler.js";
import { SHADOW_METRICS_KEY, clearShadowKillSwitchCache } from "../lib/crm-shadow-write/health.js";
import { resetShadowFlushBreaker } from "../lib/crm-shadow-write/persist-session.js";

const { default: postSaleHandler } = await import("../api/post-sale.js");

const HOUR = 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const silent = { log() {}, warn() {}, error() {} };
const t0 = Math.floor(Date.now() / 1000);

const ENV = {
  POST_SALE_REVIEW_UI: "true",
  POST_SALE_REVIEW_ENABLED: "true", // só neste ambiente simulado (Meta é fake)
  TEMPLATE_GOOGLE_REVIEW_NAME: "sartec_avaliacao_google_v1",
  GOOGLE_REVIEW_URL: "https://g.page/sartecpapelaria/review",
  GOOGLE_REVIEW_COOLDOWN_DAYS: "90",
  SUPABASE_CRM_ENABLED: "true",
  SUPABASE_DUAL_WRITE: "true",
};
const savedEnv = {};
for (const k of [...Object.keys(ENV), "SUPABASE_SHADOW_INLINE_FLUSH"]) savedEnv[k] = process.env[k];

let store;
beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  clearShadowKillSwitchCache();
  resetShadowFlushBreaker();
  Object.assign(process.env, ENV);
  delete process.env.SUPABASE_SHADOW_INLINE_FLUSH;
  store = new FakeSupabaseCrmStore();
});
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

// ── Helpers ────────────────────────────────────────────────────────────────
const json = async (key) => { const raw = await rawClient.get(key); return raw ? JSON.parse(raw) : null; };
const record = (id) => json(`${FEEDBACK_KEY_PREFIX}${id}`);
const resolutionIdOf = async (phone) => (await getSession(phone)).postSaleFeedback.resolutionId;
const drain = () => drainShadowOutbox({ redis: rawClient, store, timeoutMs: 1000, logger: silent });
const storeFeedback = (id) => store.tables.feedbackRows.get(id) || null;
const outboxFor = async (entityType) => (await listShadowOutbox(rawClient, { limit: 200 })).filter((r) => r.entityType === entityType);
const fallbackMetrics = async () => {
  const all = (await rawClient.hgetall(SHADOW_METRICS_KEY)) || {};
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("fallback_") && !k.endsWith("_at")));
};

async function callPostSale(body) {
  const res = await invoke(postSaleHandler, { method: "POST", headers: await newAuthHeaders(), body });
  return { status: res._status, body: res._body };
}

async function withMeta(impl, fn) {
  const orig = globalThis.fetch;
  const metaCalls = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    assert.ok(!/supabase/i.test(u), `nenhuma chamada ao Supabase real: ${u}`);
    if (u.includes("graph.facebook.com") && u.includes("/messages")) {
      metaCalls.push(JSON.parse(opts.body));
      return impl(metaCalls.length, opts);
    }
    return orig(url, opts);
  };
  try { return { result: await fn(), metaCalls }; } finally { globalThis.fetch = orig; }
}
const metaOk = (id) => ({ ok: true, status: 200, json: async () => ({ messages: [{ id }] }) });

function statusBody(phone, msgId, status, tsSec) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "1234567890" },
      statuses: [{ id: msgId, status, timestamp: String(tsSec), recipient_id: phone }],
    } }] }],
  };
}

// Atendimento humano resolvido, autorização registrada e prazo atingido.
async function readyToSend(phone) {
  await forceSetSession(phone, (s) => Object.assign(s, {
    clientName: "Cliente Sintético", clientType: "pf", demandType: "produto", pipelineStatus: "em_atendimento",
    status: "aguardando_humano", handoffDone: true, handoffAt: ago(3 * HOUR),
    history: [
      { role: "user", content: "Quero cadernos", createdAt: ago(3 * HOUR) },
      { role: "assistant", content: "Separado 🙏", sentByHuman: true, attendantName: "Ana", createdAt: ago(2 * HOUR) },
    ],
  }));
  await callResolve(phone);
  const r = await callPostSale({ action: "preference", phone, change: "consent_granted", source: "in_person",
    note: "Autorizou no balcão", confirmed: true, attendantName: "Ana" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await forceSetSession(phone, (s) => { s.postSaleFeedback.scheduledAt = ago(HOUR); });
  return resolutionIdOf(phone);
}

const send = (phone, resolutionId) => callPostSale({ action: "send", phone, resolutionId, attendantName: "Ana" });

// ── Testes ─────────────────────────────────────────────────────────────────

describe("pós-venda × dual-write (ambiente simulado)", () => {
  test("DW1. criação do feedback: Redis + recibo na outbox no mesmo commit; drain grava crm_feedback e a conversa", async () => {
    const phone = "5512980000001";
    await readyToSend(phone);
    const id = await resolutionIdOf(phone);
    const redisRec = await record(id);
    assert.equal(redisRec.status, "scheduled");
    const [receipt] = await outboxFor("feedback");
    assert.equal(receipt.entityKey, id);
    assert.deepEqual(receipt.payload.legacy_feedback, redisRec, "recibo = estado operacional");
    assert.ok((await outboxFor("conversation")).length === 1);
    assert.deepEqual(await fallbackMetrics(), {}, "nenhum fallback para SET simples");

    const summary = await drain();
    assert.equal(summary.failed, 0);
    assert.equal((await rawClient.smembers(SHADOW_OUTBOX_INDEX_KEY)).length, 0, "outbox vazia");
    const row = storeFeedback(id);
    assert.equal(row.status, "scheduled");
    assert.equal(row.customer_id, deterministicUuid("sartec-customer", normalizeSartecPhone(phone)));
    assert.equal(row.conversation_id, deterministicUuid("sartec-conversation", `sartec:${normalizeSartecPhone(phone)}`));
    assert.ok(store.tables.conversations.has(row.conversation_id), "conversa espelhada");
  });

  test("DW2. reserva → aceite simulado da Meta → persistência: a reserva 'sending' passa pelo dual-write ANTES da chamada; o estado final chega ao Supabase", async () => {
    const phone = "5512980000002";
    const id = await readyToSend(phone);
    await drain();
    const revBefore = storeFeedback(id).shadow_revision;
    let duringCall = null;
    const { result, metaCalls } = await withMeta(async () => {
      duringCall = (await outboxFor("feedback")).find((r) => r.entityKey === id);
      return metaOk("wamid_dw_2");
    }, () => send(phone, id));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(metaCalls.length, 1);
    assert.equal(duringCall.payload.legacy_feedback.reviewRequest.state, "sending", "reserva já estava na outbox");

    const rr = (await record(id)).reviewRequest;
    assert.equal(rr.state, "requested");
    assert.equal(rr.metaMessageId, "wamid_dw_2");
    await drain();
    const row = storeFeedback(id);
    assert.ok(row.shadow_revision > revBefore);
    assert.equal(row.legacy_feedback.reviewRequest.state, "requested");
    assert.equal(row.legacy_feedback.reviewRequest.metaMessageId, "wamid_dw_2");
    assert.deepEqual(row.legacy_feedback, await record(id), "Supabase converge para o Redis");
    // A mensagem do template no histórico também chega como mensagem da conversa.
    const msgs = [...store.tables.messages.values()];
    assert.ok(msgs.some((m) => m.legacy_message?.postSaleReview === true || JSON.stringify(m).includes("google_review_request")), "mensagem do template espelhada");
    // Chaves auxiliares do pós-venda seguem só no Redis (fora da outbox).
    const members = await rawClient.smembers(SHADOW_OUTBOX_INDEX_KEY);
    assert.ok(members.every((m) => /^(feedback|conversation|message|customer):/.test(m)), members.join(","));
    assert.ok(await rawClient.get(reviewGuardKey(phone)));
    assert.ok(await rawClient.get(reviewPreferenceKey(phone)));
    assert.ok(await rawClient.get(reviewMessageKey("wamid_dw_2")));
  });

  test("DW3. status de entrega (delivered → read) atualizam Redis e, após o drain, o Supabase; callback duplicado não regride", async () => {
    const phone = "5512980000003";
    const id = await readyToSend(phone);
    await withMeta(async () => metaOk("wamid_dw_3"), () => send(phone, id));
    await postWebhook(statusBody(phone, "wamid_dw_3", "delivered", t0 + 5));
    await drain();
    assert.equal(storeFeedback(id).legacy_feedback.reviewRequest.deliveryStatus, "delivered");
    const revDelivered = storeFeedback(id).shadow_revision;
    await postWebhook(statusBody(phone, "wamid_dw_3", "read", t0 + 9));
    await postWebhook(statusBody(phone, "wamid_dw_3", "delivered", t0 + 6)); // atrasado/duplicado
    await drain();
    const row = storeFeedback(id);
    assert.equal((await record(id)).reviewRequest.deliveryStatus, "read");
    assert.equal(row.legacy_feedback.reviewRequest.deliveryStatus, "read");
    assert.ok(row.shadow_revision > revDelivered);
  });

  test("DW4. ordem das revisões: recibo antigo (reserva) reaplicado depois do estado final é ignorado (stale_ignored)", async () => {
    const phone = "5512980000004";
    const id = await readyToSend(phone);
    let staleReceipt = null;
    await withMeta(async () => {
      staleReceipt = structuredClone((await outboxFor("feedback")).find((r) => r.entityKey === id));
      return metaOk("wamid_dw_4");
    }, () => send(phone, id));
    await postWebhook(statusBody(phone, "wamid_dw_4", "delivered", t0 + 5));
    await drain();
    const final = storeFeedback(id);
    const outcome = await flushShadowReceipt({ redis: rawClient, receipt: staleReceipt, store, timeoutMs: 1000 });
    assert.equal(outcome.status, "stale_ignored");
    assert.deepEqual(storeFeedback(id), final, "linha do Supabase não regride para 'sending'");
    assert.equal(storeFeedback(id).legacy_feedback.reviewRequest.state, "requested");
  });

  test("DW5. falha do Supabase: envio segue normal no Redis, recibo fica na outbox; drain posterior reconcilia sem duplicar", async () => {
    const phone = "5512980000005";
    const id = await readyToSend(phone);
    const realWrite = store.writeShadowEntity.bind(store);
    store.writeShadowEntity = async (type, ...rest) => {
      if (type === "feedback") throw new Error("supabase indisponível (simulado)");
      return realWrite(type, ...rest);
    };
    const { result } = await withMeta(async () => metaOk("wamid_dw_5"), () => send(phone, id));
    assert.equal(result.status, 200, "o atendimento não depende do Supabase");
    const failed = await drain();
    assert.ok(failed.failed >= 1);
    assert.equal(storeFeedback(id), null);
    assert.equal((await outboxFor("feedback")).length, 1, "recibo preservado para nova tentativa");
    assert.equal((await record(id)).reviewRequest.state, "requested", "Redis (fonte de verdade) correto");

    store.writeShadowEntity = realWrite; // Supabase volta
    const ok = await drain();
    assert.equal(ok.failed, 0);
    assert.equal((await outboxFor("feedback")).length, 0);
    assert.equal(store.tables.feedbackRows.size, 1, "sem duplicidade");
    assert.deepEqual(storeFeedback(id).legacy_feedback, await record(id));
  });

  test("DW6. falha do commit atômico (Lua) durante o envio: cai no SET simples, conta a métrica e o próximo commit leva o estado completo ao Supabase", async () => {
    const phone = "5512980000006";
    const id = await readyToSend(phone);
    await drain();
    const origEval = FakeRedis.prototype.eval;
    FakeRedis.prototype.eval = async function (script, ...args) {
      if (String(script).includes("crm-shadow:commit-v3")) throw new Error("NOSCRIPT (simulado)");
      return origEval.call(this, script, ...args);
    };
    let result;
    try {
      ({ result } = await withMeta(async () => metaOk("wamid_dw_6"), () => send(phone, id)));
    } finally { FakeRedis.prototype.eval = origEval; }
    assert.equal(result.status, 200);
    assert.equal((await record(id)).reviewRequest.state, "requested", "SET simples preservou o estado");
    assert.ok((await fallbackMetrics()).fallback_commit_error >= 1, "fallback contado");
    assert.equal(storeFeedback(id).legacy_feedback.reviewRequest, undefined, "Supabase ainda defasado");

    await postWebhook(statusBody(phone, "wamid_dw_6", "delivered", t0 + 5)); // próximo commit
    await drain();
    const row = storeFeedback(id);
    assert.equal(row.legacy_feedback.reviewRequest.state, "requested");
    assert.equal(row.legacy_feedback.reviewRequest.deliveryStatus, "delivered");
    assert.deepEqual(row.legacy_feedback, await record(id));
  });

  test("DW7. compatibilidade do mapper: todos os estados do pedido de avaliação mapeiam sem campos desconhecidos e passam na sanitização", async () => {
    const phone = "5512980000007";
    const id = await readyToSend(phone);
    await withMeta(async () => metaOk("wamid_dw_7"), () => send(phone, id));
    const base = await record(id);
    const variants = {
      requested: base.reviewRequest,
      failed: { ...base.reviewRequest, state: "failed", failureCategory: "temporary", retryAt: ago(-HOUR), error: { code: 130429, message: "x" } },
      unknown: { ...base.reviewRequest, state: "unknown", metaMessageId: null },
      dismissed: { state: "dismissed", dismissReason: "opt_out", dismissedAt: ago(0), dismissedByName: "Ana" },
    };
    const customerId = deterministicUuid("sartec-customer", normalizeSartecPhone(phone));
    for (const [name, reviewRequest] of Object.entries(variants)) {
      const { feedback, unmappedFields } = mapPostSaleFeedback({ record: { ...base, reviewRequest }, customerId });
      assert.deepEqual(unmappedFields, [], `${name}: campos desconhecidos`);
      assert.doesNotThrow(() => assertSanitizedShadowPayload(feedback), name);
      assert.equal(feedback.legacy_feedback.reviewRequest.state, reviewRequest.state);
    }
  });

  test("DW8. duplicidade: duplo clique e resolução repetida com dual-write ligado → 1 chamada à Meta, 1 linha de feedback, drain repetido idempotente", async () => {
    const phone = "5512980000008";
    const id = await readyToSend(phone);
    await callResolve(phone); // repetida
    const { metaCalls } = await withMeta(async () => metaOk("wamid_dw_8"), () => Promise.all([send(phone, id), send(phone, id)]));
    assert.equal(metaCalls.length, 1);
    await drain();
    const again = await drain();
    assert.equal(again.scanned, 0, "nada a reprocessar");
    assert.equal(store.tables.feedbackRows.size, 1);
    assert.equal((await outboxFor("feedback")).length, 0);
    const msgs = [...store.tables.messages.values()].filter((m) => JSON.stringify(m).includes("google_review_request"));
    assert.equal(msgs.length, 1, "uma única mensagem de template espelhada");
  });

  test("DW9. a fonte de verdade continua o Redis: a fila do painel lê o Redis mesmo com o Supabase vazio", async () => {
    const phone = "5512980000009";
    const id = await readyToSend(phone);
    await withMeta(async () => metaOk("wamid_dw_9"), () => send(phone, id));
    assert.equal(store.tables.feedbackRows.size, 0, "nada drenado");
    const q = (await callQueue()).conversations.find((c) => c.phone === phone);
    assert.equal(q.postSale.state, "requested");
  });

  test("DW10. controle: com o dual-write desligado (produção atual), o fluxo completo não cria nenhuma chave crm-shadow", async () => {
    delete process.env.SUPABASE_DUAL_WRITE;
    delete process.env.SUPABASE_CRM_ENABLED;
    const phone = "5512980000010";
    const id = await readyToSend(phone);
    await withMeta(async () => metaOk("wamid_dw_10"), () => send(phone, id));
    await postWebhook(statusBody(phone, "wamid_dw_10", "delivered", t0 + 5));
    assert.equal((await record(id)).reviewRequest.deliveryStatus, "delivered");
    assert.deepEqual((await rawClient.scan("0", "MATCH", "crm-shadow:*", "COUNT", 1000))[1], []);
  });
});
