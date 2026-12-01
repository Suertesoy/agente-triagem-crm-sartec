// Pós-venda manual — solicitação de avaliação no Google.
//
// Dados SINTÉTICOS; Redis, Meta e Anthropic são fakes do harness. Nenhuma
// mensagem real é enviada. Os títulos trazem a numeração dos critérios de
// aceite (1–32) e dos itens da revisão complementar (R2–R9).
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  FakeRedis,
  rawClient,
  anthropicSpy,
  getSession,
  forceSetSession,
  callResolve,
  callQueue,
  callSendTemplate,
  callBurstSweep,
  invoke,
  newAuthHeaders,
  postWebhook,
  sendText,
  outboundMessages,
  REPO,
} from "./helpers/harness.js";
import {
  REVIEW_STATES,
  REVIEW_TEMPLATE_TEXT,
  derivePostSaleView,

  getReviewConfig,
  configBlockReason,
  reviewGuardKey,
  reviewPreferenceKey,
  reviewMessageKey,
  isLegitimateInteraction,
  classifyMetaSendResult,
  classifyMetaError,
  retryPolicyFor,
  SENDING_STALE_MS,
} from "../lib/post-sale/review-request.js";
import { FEEDBACK_KEY_PREFIX, FEEDBACK_DUE_ZSET_KEY } from "../api/_lib/feedback-service.js";
import { classifyReturnMessage } from "../lib/agent/handoff.js";
import { mapPostSaleFeedback, deterministicUuid } from "../lib/crm-store/mapper.js";

const { default: postSaleHandler } = await import("../api/post-sale.js");

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const REVIEW_URL = "https://g.page/sartecpapelaria/review";

const ENV_KEYS = ["POST_SALE_REVIEW_ENABLED", "POST_SALE_REVIEW_UI", "TEMPLATE_GOOGLE_REVIEW_NAME", "GOOGLE_REVIEW_URL", "GOOGLE_REVIEW_COOLDOWN_DAYS"];
function setReviewEnv(overrides = {}) {
  Object.assign(process.env, {
    POST_SALE_REVIEW_UI: "true",
    POST_SALE_REVIEW_ENABLED: "true",
    TEMPLATE_GOOGLE_REVIEW_NAME: "sartec_avaliacao_google_v1",
    GOOGLE_REVIEW_URL: REVIEW_URL,
    GOOGLE_REVIEW_COOLDOWN_DAYS: "90",
  });
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  setReviewEnv();
});
after(() => { for (const k of ENV_KEYS) delete process.env[k]; });

// ── Helpers ────────────────────────────────────────────────────────────────

async function seedAttended(phone, { type = "pf", pipelineStatus = "em_atendimento", demandType = "produto", human = true, handoffDone = true } = {}) {
  await forceSetSession(phone, (s) => Object.assign(s, {
    clientName: "Cliente Sintético",
    clientType: type,
    demandType,
    pipelineStatus,
    status: "aguardando_humano",
    handoffDone,
    handoffAt: ago(3 * HOUR),
    history: [
      { role: "user", content: "Quero um orçamento de cadernos", createdAt: ago(3 * HOUR) },
      ...(human ? [{ role: "assistant", content: "Segue o orçamento 🙏", sentByHuman: true, attendantName: "Ana", createdAt: ago(2 * HOUR) }] : []),
    ],
  }));
}

async function callPostSale(body, { auth = true } = {}) {
  // Sem cookie de sessão, mas com origem válida — isola a checagem de autenticação.
  const headers = auth ? await newAuthHeaders() : { host: "crm.test", origin: "https://crm.test" };
  const res = await invoke(postSaleHandler, { method: "POST", headers, body });
  return { status: res._status, body: res._body };
}

// Autorização para avaliação e pós-venda registrada pela equipe (pela ação real do endpoint).
async function grantConsent(phone) {
  const r = await callPostSale({
    action: "preference", phone, change: "consent_granted", source: "whatsapp_conversation",
    note: "Cliente escreveu 'pode mandar o link para eu avaliar' em 28/11 14h", confirmed: true, attendantName: "Ana",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

async function resolveAttended(phone, opts = {}) {
  await seedAttended(phone, opts);
  await callResolve(phone);
  if (opts.consent !== false) await grantConsent(phone);
  return getSession(phone);
}

async function reopenAndResolve(phone) {
  await forceSetSession(phone, (s) => {
    s.status = "aguardando_humano"; s.resolvedAt = null;
    s.history.push({ role: "assistant", content: "Novo pedido ok", sentByHuman: true, createdAt: new Date().toISOString() });
  });
  await callResolve(phone);
}

async function makeDue(phone) {
  await forceSetSession(phone, (s) => { s.postSaleFeedback.scheduledAt = ago(HOUR); });
}

async function resolutionIdOf(phone) {
  return (await getSession(phone)).postSaleFeedback.resolutionId;
}

async function json(key) {
  const raw = await rawClient.get(key);
  return raw ? JSON.parse(raw) : null;
}
const record = (id) => json(`${FEEDBACK_KEY_PREFIX}${id}`);
const guard = (phone) => json(reviewGuardKey(phone));
const pref = (phone) => json(reviewPreferenceKey(phone));

// Substitui o fetch global do harness durante `fn`, registrando as chamadas à Meta.
async function withMeta(impl, fn) {
  const orig = globalThis.fetch;
  const metaCalls = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("graph.facebook.com") && String(url).includes("/messages")) {
      metaCalls.push(JSON.parse(opts.body));
      return impl(metaCalls.length, opts);
    }
    return orig(url, opts);
  };
  try { return { result: await fn(), metaCalls }; } finally { globalThis.fetch = orig; }
}

const acceptMeta = (id = "wamid_review_1") => async () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id }] }) });
const rejectMeta = (code, status = 400) => async () => ({ ok: false, status, json: async () => ({ error: { code, message: `erro ${code}` } }) });

async function sendReview(phone, attendantName = "Ana") {
  return callPostSale({ action: "send", phone, resolutionId: await resolutionIdOf(phone), attendantName });
}

function statusBody(phone, msgId, status, tsSec, errors) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "1234567890" },
      statuses: [{ id: msgId, status, timestamp: String(tsSec), recipient_id: phone, ...(errors ? { errors } : {}) }],
    } }] }],
  };
}
const t0 = Math.floor(Date.now() / 1000);

const queueEntry = async (phone) => (await callQueue()).conversations.find((c) => c.phone === phone) || null;

// Envelhece no Redis a última tentativa do contato (simula o intervalo vencido).
async function expireContactBlock(phone) {
  const g = await guard(phone);
  g.lastAttempt.at = ago(200 * DAY);
  if (g.lastAttempt.requestedAt) g.lastAttempt.requestedAt = ago(200 * DAY);
  await rawClient.set(reviewGuardKey(phone), JSON.stringify(g));
}

// ── Elegibilidade e resolução ──────────────────────────────────────────────

describe("pós-venda — elegibilidade na resolução", () => {
  test("1. PF atendido por humano e resolvido: pós-venda agendado (próximo dia útil 10h)", async () => {
    const phone = "5512970000001";
    const s = await resolveAttended(phone, { type: "pf" });
    assert.equal(s.status, "resolvido");
    assert.equal(s.postSaleFeedback.state, "scheduled");
    const rec = await record(s.postSaleFeedback.resolutionId);
    assert.equal(rec.clientType, "pf");
    assert.equal(rec.status, "scheduled");
    assert.equal(await rawClient.zcard(FEEDBACK_DUE_ZSET_KEY), 1);
    const sp = new Date(rec.scheduledAt).toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "2-digit", hour12: false, weekday: "short" });
    assert.match(sp, /^(Mon|Tue|Wed|Thu|Fri),? 10$/);
  });

  test("2. PJ atendido por humano e resolvido: pós-venda agendado", async () => {
    const phone = "5512970000002";
    const s = await resolveAttended(phone, { type: "pj", demandType: "cotacao_pj", pipelineStatus: "em_cotacao" });
    assert.equal((await record(s.postSaleFeedback.resolutionId)).clientType, "pj");
  });

  test("3. sem compra (orçamento/dúvida) mas com atendimento humano: elegível; só bot: não", async () => {
    const s = await resolveAttended("5512970000003", { pipelineStatus: "novo", demandType: "duvida" });
    assert.ok(s.postSaleFeedback?.resolutionId);
    const sb = await resolveAttended("5512970000033", { human: false, consent: false });
    assert.equal(sb.postSaleFeedback, undefined);
  });

  test("R6. venda concluída (finalizado/entregue) SEM mensagem humana no ciclo: não elegível", async () => {
    for (const [phone, type, pipe] of [["5512970000061", "pf", "finalizado"], ["5512970000062", "pj", "entregue"]]) {
      const s = await resolveAttended(phone, { type, pipelineStatus: pipe, human: false, consent: false });
      assert.equal(s.status, "resolvido");
      assert.equal(s.postSaleFeedback, undefined, `${type}/${pipe} só por etapa do card não basta`);
    }
    // Mensagem humana de um ciclo ANTERIOR não conta para o ciclo atual
    const old = { handoffDone: true, cycleStartedAt: ago(HOUR), history: [{ role: "assistant", sentByHuman: true, createdAt: ago(5 * HOUR) }] };
    assert.equal(isLegitimateInteraction(old), false);
  });

  test("4. atendimento ativo não é elegível: sem indicador e envio recusado", async () => {
    const phone = "5512970000004";
    await seedAttended(phone);
    assert.equal((await queueEntry(phone)).postSale, null);
    await forceSetSession(phone, (s) => { s.postSaleFeedback = { state: "scheduled", resolutionId: "11111111-1111-4111-8111-111111111111" }; });
    const r = await callPostSale({ action: "send", phone, resolutionId: "11111111-1111-4111-8111-111111111111" });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "not_resolved");
  });

  test("5. triagem incompleta resolvida (sem atendimento humano): não elegível", async () => {
    const phone = "5512970000005";
    const s = await resolveAttended(phone, { handoffDone: false, human: false, consent: false });
    assert.equal(s.postSaleFeedback, undefined);
    assert.equal((await queueEntry(phone)).postSale, null);
  });

  test("6. conversa reaberta: sem ação até nova resolução, que gera nova identidade", async () => {
    const phone = "5512970000006";
    await resolveAttended(phone);
    const first = await resolutionIdOf(phone);
    await forceSetSession(phone, (s) => { s.status = "aguardando_humano"; s.resolvedAt = null; });
    assert.equal((await queueEntry(phone)).postSale, null);
    const r = await callPostSale({ action: "send", phone, resolutionId: first });
    assert.equal(r.body.code, "not_resolved");
    await callResolve(phone);
    assert.notEqual(await resolutionIdOf(phone), first);
  });

  test("7. resolução repetida não duplica registro nem membro da fila", async () => {
    const phone = "5512970000007";
    await resolveAttended(phone);
    const id = await resolutionIdOf(phone);
    await callResolve(phone);
    await callResolve(phone);
    assert.equal(await resolutionIdOf(phone), id);
    assert.equal(await rawClient.zcard(FEEDBACK_DUE_ZSET_KEY), 1);
  });

  test("8. sem dependência de horário: pendente antes e depois do antigo prazo (próximo dia útil 10h)", () => {
    const config = getReviewConfig({ POST_SALE_REVIEW_UI: "true", POST_SALE_REVIEW_ENABLED: "true", GOOGLE_REVIEW_URL: REVIEW_URL });
    const session = {
      status: "resolvido", resolvedAt: "2026-11-27T18:00:00.000Z",
      postSaleFeedback: { resolutionId: "r1", createdAt: "2026-11-27T18:00:00.000Z", state: "scheduled", scheduledAt: "2026-11-30T13:00:00.000Z", contactPref: { consent: "granted" } },
    };
    for (const now of ["2026-11-27T18:00:01Z", "2026-11-30T12:59:00Z", "2026-11-30T13:00:00Z"]) {
      const v = derivePostSaleView(session, { now: new Date(now), config });
      assert.equal(v.state, REVIEW_STATES.PENDING, now);
      assert.equal(v.actionable, true, now);
      assert.equal(v.canSend, true, now);
    }
  });
});

// ── Autorização e preferência do contato (R2) ──────────────────────────────

describe("pós-venda — autorização de marketing e preferência do contato (R2)", () => {
  test("R2. sem autorização registrada: envio manual permitido (responsabilidade do atendente), sem criar consentimento fictício", async () => {
    const phone = "5512970000201";
    await resolveAttended(phone, { consent: false });
    const q = await queueEntry(phone);
    assert.deepEqual([q.postSale.state, q.postSale.canSend, q.postSale.reason, q.postSale.actionable], ["pending", true, null, true]);
    const { result, metaCalls } = await withMeta(acceptMeta("wamid_r2"), () => sendReview(phone, "Ana"));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(metaCalls.length, 1);
    // O clique NÃO vira prova de autorização: nenhum registro de preferência/consentimento é criado.
    assert.equal(await rawClient.get(reviewPreferenceKey(phone)), null);
    // Auditoria do envio preservada: atendente, sessão (ator), contato, resolução e horário.
    const id = await resolutionIdOf(phone);
    const rr = (await record(id)).reviewRequest;
    assert.equal(rr.sentByName, "Ana");
    assert.equal(rr.sentByActor.kind, "panel");
    assert.ok(rr.sentByActor.sessionRef, "sessão do painel");
    assert.ok(rr.attemptAt && rr.requestedAt, "horários");
    assert.equal(rr.consentSource, null, "nada é presumido");
    assert.equal((await record(id)).phone, phone, "contato");
    assert.equal((await guard(phone)).lastAttempt.resolutionId, id, "resolução");
  });

  test("R2. registros de autorização existentes são preservados e continuam válidos; recusa explícita (revogação) segue bloqueando", async () => {
    const phone = "5512970000209";
    await resolveAttended(phone); // autorização já registrada antes da mudança
    const before = await pref(phone);
    assert.equal(before.marketingConsent.status, "granted");
    const { result } = await withMeta(acceptMeta("wamid_r2b"), () => sendReview(phone));
    assert.equal(result.status, 200);
    const after = await pref(phone);
    assert.deepEqual(after.marketingConsent, before.marketingConsent, "registro existente intacto");
    assert.equal((await record(await resolutionIdOf(phone))).reviewRequest.consentSource, "whatsapp_conversation");

    const revoked = "5512970000210";
    await resolveAttended(revoked, { consent: false });
    await callPostSale({ action: "preference", phone: revoked, change: "consent_revoked", note: "Cliente pediu para não receber", confirmed: true, attendantName: "Ana" });
    assert.equal((await queueEntry(revoked)).postSale.reason, "marketing_revoked");
    const blocked = await withMeta(acceptMeta(), () => sendReview(revoked));
    assert.equal(blocked.result.body.code, "marketing_revoked");
    assert.equal(blocked.metaCalls.length, 0);
  });

  test("R2. registrar autorização exige confirmação, origem válida e evidência; fica auditada", async () => {
    const phone = "5512970000202";
    await resolveAttended(phone, { consent: false });
    const base = { action: "preference", phone, change: "consent_granted", attendantName: "Ana" };
    assert.equal((await callPostSale({ ...base, source: "whatsapp_conversation", note: "x" })).body.code, "confirmation_required");
    assert.equal((await callPostSale({ ...base, source: "presumido", confirmed: true })).body.code, "invalid_source");
    assert.equal((await callPostSale({ ...base, source: "whatsapp_conversation", confirmed: true })).body.code, "evidence_required");
    const ok = await callPostSale({ ...base, source: "in_person", confirmed: true, note: "Autorizou no balcão" });
    assert.equal(ok.status, 200);
    const p = await pref(phone);
    assert.equal(p.marketingConsent.status, "granted");
    assert.equal(p.marketingConsent.source, "in_person");
    assert.equal(p.marketingConsent.byName, "Ana");
    assert.equal(p.marketingConsent.scope, "review_post_sale", "autorização específica de avaliação/pós-venda");
    assert.equal(p.marketingConsent.byActor.kind, "panel");
    assert.equal(p.history.at(-1).change, "consent_granted");
    assert.equal(p.history.at(-1).scope, "review_post_sale");
    assert.equal((await getSession(phone)).postSaleFeedback.contactPref.consent, "granted", "espelho atualizado");
  });

  test("R2. recusa de avaliações é permanente (sem TTL), sobrevive a novas resoluções e à sessão, e pode ser revertida pelo cliente", async () => {
    const phone = "5512970000203";
    await resolveAttended(phone);
    const id = await resolutionIdOf(phone);
    assert.equal((await callPostSale({ action: "dismiss", phone, resolutionId: id, reason: "cliente_insatisfeito" })).status, 400);
    const d = await callPostSale({ action: "dismiss", phone, resolutionId: id, reason: "opt_out", attendantName: "Ana" });
    assert.equal(d.body.state, "dismissed");
    assert.equal((await pref(phone)).reviewOptOut, true);
    assert.equal(await rawClient.ttl(reviewPreferenceKey(phone)), -1, "preferência sem expiração automática");
    assert.equal(await rawClient.get(reviewGuardKey(phone)), null, "recusa não depende da chave de intervalo");

    await reopenAndResolve(phone);
    assert.equal((await queueEntry(phone)).postSale.reason, "opt_out");
    await rawClient.del(`sartec:${phone}`); // sessão expirou
    await resolveAttended(phone, { consent: false });
    assert.equal((await queueEntry(phone)).postSale.reason, "opt_out");
    const { result, metaCalls } = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(result.body.code, "opt_out");
    assert.equal(metaCalls.length, 0);

    // O próprio cliente volta a aceitar: registro explícito, auditado.
    const back = await callPostSale({ action: "preference", phone, change: "review_opt_in", note: "Cliente pediu por mensagem em 30/11", confirmed: true, attendantName: "Ana" });
    assert.equal(back.status, 200);
    assert.equal((await queueEntry(phone)).postSale.state, "pending");
    assert.deepEqual((await pref(phone)).history.map((h) => h.change), ["consent_granted", "review_opt_out", "review_opt_in"]);
  });
});

// ── Envio manual ───────────────────────────────────────────────────────────

describe("pós-venda — envio manual", () => {
  test("9. envio manual permitido logo após a resolução (sem aguardar prazo)", async () => {
    const phone = "5512970000009";
    await resolveAttended(phone);
    assert.equal((await queueEntry(phone)).postSale.state, "pending");
    const { result } = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(result.status, 200);
    assert.equal(result.body.state, "requested");
  });

  test("10. bloqueio de nova solicitação ao mesmo contato dentro do intervalo", async () => {
    const phone = "5512970000010";
    await resolveAttended(phone);
    await withMeta(acceptMeta(), () => sendReview(phone));
    await reopenAndResolve(phone);
    const q = await queueEntry(phone);
    assert.equal(q.postSale.state, "not_eligible");
    assert.equal(q.postSale.reason, "cooldown");
    const { result, metaCalls } = await withMeta(acceptMeta("x"), () => sendReview(phone));
    assert.equal(result.body.code, "cooldown");
    assert.equal(metaCalls.length, 0);
  });

  test("11. bloqueio sobrevive à expiração da sessão", async () => {
    const phone = "5512970000011";
    await resolveAttended(phone);
    await withMeta(acceptMeta(), () => sendReview(phone));
    await rawClient.del(`sartec:${phone}`);
    await resolveAttended(phone, { consent: false });
    assert.equal((await getSession(phone)).postSaleFeedback.contactBlock.reason, "cooldown");
    const { result, metaCalls } = await withMeta(acceptMeta("y"), () => sendReview(phone));
    assert.equal(result.body.code, "cooldown");
    assert.equal(metaCalls.length, 0);
  });

  test("12. abrir/cancelar a prévia não envia nem altera nada", async () => {
    const phone = "5512970000012";
    await resolveAttended(phone);
    const beforeSession = await rawClient.get(`sartec:${phone}`);
    const id = await resolutionIdOf(phone);
    const beforeRecord = await rawClient.get(`${FEEDBACK_KEY_PREFIX}${id}`);
    const { result, metaCalls } = await withMeta(acceptMeta(), () => callPostSale({ action: "preview", phone, resolutionId: id }));
    assert.equal(result.status, 200);
    assert.equal(result.body.preview.text, REVIEW_TEMPLATE_TEXT);
    assert.equal(result.body.preview.buttonText, null, "template sem botão: link no corpo");
    assert.match(result.body.preview.text, /\n\nhttps:\/\/g\.page\/sartecpapelaria\/review\n\n/);
    assert.equal(result.body.preview.buttonUrl, REVIEW_URL);
    assert.equal(result.body.contactPreference.consent, "granted");
    assert.equal(metaCalls.length, 0);
    assert.equal(await rawClient.get(`sartec:${phone}`), beforeSession);
    assert.equal(await rawClient.get(`${FEEDBACK_KEY_PREFIX}${id}`), beforeRecord);
  });

  test("13. envio aceito pela Meta: payload sem parâmetros de botão, registro, histórico, índice e bloqueio", async () => {
    const phone = "5512970000013";
    await resolveAttended(phone);
    await makeDue(phone);
    const id = await resolutionIdOf(phone);
    const { result, metaCalls } = await withMeta(acceptMeta("wamid_ok"), () => sendReview(phone, "Ana"));
    assert.deepEqual(result.body, { success: true, state: "requested", accepted: true, persisted: true, messageId: "wamid_ok" });
    assert.deepEqual(metaCalls, [{
      messaging_product: "whatsapp", to: phone, type: "template",
      template: { name: "sartec_avaliacao_google_v1", language: { code: "pt_BR" } },
    }]);
    const rec = await record(id);
    assert.equal(rec.status, "requested");
    assert.equal(rec.reviewRequest.metaMessageId, "wamid_ok");
    assert.equal(rec.reviewRequest.sentByName, "Ana");
    assert.equal(rec.reviewRequest.sentByActor.kind, "panel");
    assert.equal(rec.reviewRequest.consentSource, "whatsapp_conversation");
    assert.ok(rec.googleInviteSentAt);
    const entry = (await getSession(phone)).history.at(-1);
    assert.equal(entry.content, "Solicitação de avaliação no Google enviada por Ana.");
    assert.equal(entry.templateText, REVIEW_TEMPLATE_TEXT);
    assert.equal(entry.resolutionId, id);
    assert.deepEqual(await json(reviewMessageKey("wamid_ok")), { phone, resolutionId: id, attemptId: rec.reviewRequest.attemptId });
    assert.equal((await guard(phone)).lastAttempt.state, "requested");
    assert.equal((await queueEntry(phone)).postSale.state, "requested");
  });

  test("14. erro de template (132001): falha classificada com o código exato; nova tentativa manual liberada na hora após a correção", async () => {
    const phone = "5512970000014";
    await resolveAttended(phone);
    const id = await resolutionIdOf(phone);
    const { result } = await withMeta(rejectMeta(132001), () => sendReview(phone));
    assert.equal(result.status, 502);
    assert.equal(result.body.failureCategory, "template");
    assert.equal(result.body.metaCode, 132001, "código exato da Meta devolvido ao painel");
    assert.equal(result.body.retryable, true);
    assert.equal(result.body.retryAt, null, "sem espera artificial");
    assert.match(result.body.error, /Template/);
    const rec = await record(id);
    assert.equal(rec.reviewRequest.state, "failed");
    assert.equal(rec.reviewRequest.error.code, 132001);
    assert.equal(rec.reviewRequest.retryAt, null);
    assert.equal(rec.googleInviteSentAt, null);
    assert.equal((await getSession(phone)).history.some((m) => m.postSaleReview), false, "nada registrado como enviado");
    const q = await queueEntry(phone);
    assert.deepEqual([q.postSale.state, q.postSale.errorCode, q.postSale.reason, q.postSale.actionable, q.postSale.canSend], ["failed", 132001, null, true, true]);
    // Causa corrigida na Meta → o atendente tenta de novo na hora.
    const retry = await withMeta(acceptMeta("wamid_retry"), () => sendReview(phone));
    assert.equal(retry.result.body.state, "requested");
    assert.equal(retry.metaCalls.length, 1);
    assert.equal((await record(id)).reviewRequest.attemptCount, 2);
    // Prevenção de duplicidade intacta: aceito uma vez, não há novo envio.
    const dup = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(dup.result.body.code, "already_requested");
    assert.equal(dup.metaCalls.length, 0);
  });

  test("14b. registro antigo de 132001 gravado com espera de 60 min é liberado na hora; falha temporária mantém 15 min", async () => {
    const legacy = "5512970000141";
    await resolveAttended(legacy);
    const id = await resolutionIdOf(legacy);
    await withMeta(rejectMeta(132001), () => sendReview(legacy));
    // Simula o registro criado pela versão anterior (retryAt = +60 min).
    const future = new Date(Date.now() + HOUR).toISOString();
    const rec = await record(id);
    rec.reviewRequest.retryAt = future;
    await rawClient.set(`${FEEDBACK_KEY_PREFIX}${id}`, JSON.stringify(rec));
    await forceSetSession(legacy, (s) => { s.postSaleFeedback.review.retryAt = future; });
    assert.equal((await queueEntry(legacy)).postSale.actionable, true);
    const ok = await withMeta(acceptMeta("wamid_legacy"), () => sendReview(legacy));
    assert.equal(ok.result.body.state, "requested");

    const temp = "5512970000142";
    await resolveAttended(temp);
    const t = await withMeta(rejectMeta(130429, 429), () => sendReview(temp));
    assert.equal(t.result.body.failureCategory, "temporary");
    assert.ok(t.result.body.retryAt, "temporária continua com espera");
    assert.equal((await queueEntry(temp)).postSale.reason, "retry_later");
    const blocked = await withMeta(acceptMeta(), () => sendReview(temp));
    assert.equal(blocked.result.body.code, "retry_later");
    assert.equal(blocked.metaCalls.length, 0);
  });

  test("R3. restrição da Meta (131049): sem nova tentativa e contato bloqueado (nenhuma liberação automática)", async () => {
    const phone = "5512970000301";
    await resolveAttended(phone);
    const { result } = await withMeta(rejectMeta(131049), () => sendReview(phone));
    assert.equal(result.body.failureCategory, "meta_restriction");
    assert.equal(result.body.retryable, false);
    const q = await queueEntry(phone);
    assert.equal(q.postSale.state, "not_eligible");
    assert.equal(q.postSale.reason, "restriction");
    await reopenAndResolve(phone);
    const again = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(again.result.body.code, "meta_restriction");
    assert.equal(again.metaCalls.length, 0);
  });

  test("R3. recusa do destinatário (131050): autorização revogada na preferência; nunca reenviar", async () => {
    const phone = "5512970000302";
    await resolveAttended(phone);
    const { result } = await withMeta(rejectMeta(131050), () => sendReview(phone));
    assert.equal(result.body.failureCategory, "recipient_refusal");
    assert.equal(result.body.retryable, false);
    const p = await pref(phone);
    assert.equal(p.marketingConsent.status, "revoked");
    assert.equal(p.marketingConsent.source, "meta_131050");
    assert.equal(await rawClient.ttl(reviewPreferenceKey(phone)), -1);
    await reopenAndResolve(phone);
    assert.equal((await queueEntry(phone)).postSale.reason, "marketing_revoked");
    const again = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(again.result.body.code, "marketing_revoked");
    assert.equal(again.metaCalls.length, 0);
  });

  test("R3. limite temporário (130429): nova tentativa em 15 min, não imediata", async () => {
    const phone = "5512970000303";
    await resolveAttended(phone);
    const { result } = await withMeta(rejectMeta(130429), () => sendReview(phone));
    assert.equal(result.body.failureCategory, "temporary");
    const wait = new Date(result.body.retryAt).getTime() - Date.now();
    assert.ok(wait > 14 * 60e3 && wait <= 15 * 60e3);
    const r = await sendReview(phone);
    assert.equal(r.body.code, "retry_later");
  });

  test("R3. tabela de classificação (documentação Meta de 24/11/2026)", () => {
    const expect = {
      temporary: [1, 2, 4, 130429, 131000, 131016, 131056, 131057],
      configuration: [0, 3, 10, 100, 190, 250, 131005, 131008, 131009, 131037, 131042, 131045, 133010, 135000],
      template: [132000, 132001, 132005, 132007, 132012, 132015, 132016],
      meta_restriction: [131049, 131066, 131048, 131064, 368, 131031, 130497, 130472],
      recipient_refusal: [131050, 130403],
      recipient_unreachable: [131026, 131021],
      definitive: [999999],
    };
    for (const [category, codes] of Object.entries(expect)) {
      for (const code of codes) assert.equal(classifyMetaError({ code }).category, category, `código ${code}`);
    }
    assert.equal(retryPolicyFor("meta_restriction").retry, "never");
    assert.equal(retryPolicyFor("recipient_refusal").contact, "marketing_revoked");
    assert.equal(retryPolicyFor("recipient_unreachable").retry, "never");
    assert.equal(classifyMetaError({}, 429).category, "temporary");
    assert.equal(classifyMetaSendResult({ ok: false, status: 503, body: null }).outcome, "unknown");
    assert.equal(classifyMetaSendResult({ ok: false, status: 400, body: null }).outcome, "unknown", "4xx sem corpo de erro não prova recusa");
  });

  test("15/R7. timeout: indeterminado, bloqueado; 'não foi enviada' não é aceito e nova resolução não contorna", async () => {
    const phone = "5512970000015";
    await resolveAttended(phone);
    const timeout = async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; };
    const { result, metaCalls } = await withMeta(timeout, () => sendReview(phone));
    assert.equal(result.status, 504);
    assert.equal(result.body.state, "unknown");
    assert.equal(metaCalls.length, 1);
    const again = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(again.result.body.code, "unknown_result");
    assert.equal(again.metaCalls.length, 0);
    const notSent = await callPostSale({ action: "reconcile", phone, resolutionId: await resolutionIdOf(phone), outcome: "not_sent", evidence: "não aparece no app" });
    assert.equal(notSent.status, 400);
    assert.equal(notSent.body.code, "unsupported_outcome");
    // Nova resolução do mesmo contato
    await reopenAndResolve(phone);
    assert.equal((await queueEntry(phone)).postSale.reason, "pending_attempt");
    const r2 = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(r2.result.body.code, "contact_pending_result");
    assert.equal(r2.metaCalls.length, 0);
  });

  test("R7. conferência manual só no sentido 'foi enviada', com evidência e trilha de auditoria", async () => {
    const phone = "5512970000016";
    await resolveAttended(phone);
    await withMeta(async () => { throw new Error("rede"); }, () => sendReview(phone));
    const id = await resolutionIdOf(phone);
    const noEvidence = await callPostSale({ action: "reconcile", phone, resolutionId: id, outcome: "sent" });
    assert.equal(noEvidence.body.code, "evidence_required");
    const ok = await callPostSale({ action: "reconcile", phone, resolutionId: id, outcome: "sent", evidence: "Cliente respondeu 'já avaliei' em 30/11", attendantName: "Ana" });
    assert.equal(ok.body.state, "requested");
    const rr = (await record(id)).reviewRequest;
    assert.equal(rr.reconciliations.at(-1).source, "manual");
    assert.equal(rr.reconciliations.at(-1).byName, "Ana");
    assert.equal(rr.reconciliations.at(-1).byActor.kind, "panel");
    assert.ok((await getSession(phone)).events.some((e) => e.type === "post_sale_review_reconciled"));
    assert.equal((await guard(phone)).lastAttempt.state, "requested", "conta como solicitação (só bloqueia mais)");
  });

  test("16/R5. falha de persistência após aceite: não reenvia; callback posterior da Meta reconcilia (via índice)", async () => {
    const phone = "5512970000116";
    await resolveAttended(phone);
    const id = await resolutionIdOf(phone);
    const origSet = FakeRedis.prototype.set;
    let metaAccepted = false;
    FakeRedis.prototype.set = async function (key, ...rest) {
      const k = String(key);
      if (metaAccepted && (k.startsWith("sartec:feedback:") || k === `sartec:${phone}`)) throw new Error("Redis indisponível");
      return origSet.call(this, key, ...rest);
    };
    let out;
    try {
      out = await withMeta(async () => { metaAccepted = true; return acceptMeta("wamid_lost")(); }, () => sendReview(phone));
    } finally {
      FakeRedis.prototype.set = origSet;
    }
    assert.deepEqual([out.result.status, out.result.body.accepted, out.result.body.persisted, out.result.body.state], [200, true, false, "unknown"]);
    assert.equal((await record(id)).reviewRequest.state, "sending");
    assert.deepEqual((await json(reviewMessageKey("wamid_lost"))).resolutionId, id, "índice gravado logo após o aceite");
    const s = await getSession(phone);
    assert.equal(derivePostSaleView(s, { now: new Date(Date.now() + SENDING_STALE_MS + 1000), config: getReviewConfig() }).state, "unknown");
    const again = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(again.result.status, 409);
    assert.equal(again.metaCalls.length, 0);

    // A reserva envelhece; chega o callback "delivered" da Meta.
    const rec = await record(id);
    rec.reviewRequest.attemptAt = ago(10 * 60e3);
    await rawClient.set(`${FEEDBACK_KEY_PREFIX}${id}`, JSON.stringify(rec));
    await postWebhook(statusBody(phone, "wamid_lost", "delivered", t0 + 30));
    const rr = (await record(id)).reviewRequest;
    assert.equal(rr.state, "requested");
    assert.equal(rr.metaMessageId, "wamid_lost");
    assert.equal(rr.deliveryStatus, "delivered");
    assert.equal(rr.reconciliations.at(-1).source, "meta_callback");
    const s2 = await getSession(phone);
    assert.ok(s2.history.some((m) => m.postSaleReview && m.metaMessageId === "wamid_lost" && /confirmação da Meta/.test(m.content)));
    assert.equal(s2.postSaleFeedback.review.state, "requested");
  });

  test("17. dois atendentes simultâneos na mesma resolução: uma única chamada à Meta", async () => {
    const phone = "5512970000017";
    await resolveAttended(phone);
    const slow = async () => { await new Promise((r) => setTimeout(r, 60)); return acceptMeta("wamid_one")(); };
    const { result, metaCalls } = await withMeta(slow, () => Promise.all([sendReview(phone, "Ana"), sendReview(phone, "Bruno")]));
    assert.deepEqual(result.map((r) => r.status).sort(), [200, 409]);
    assert.equal(metaCalls.length, 1);
    assert.equal((await getSession(phone)).history.filter((m) => m.postSaleReview).length, 1);
  });

  test("R4. duas resoluções diferentes do mesmo telefone: a reserva protege o CONTATO (uma chamada à Meta)", async () => {
    const phone = "5512970000401";
    await resolveAttended(phone);
    const r1 = await resolutionIdOf(phone);
    let second = null;
    let r2 = null;
    const { result, metaCalls } = await withMeta(async (n) => {
      if (n === 1) {
        // Durante o envio de R1: o atendimento é reaberto, resolvido de novo (R2)
        // e outro atendente tenta enviar R2 imediatamente.
        await reopenAndResolve(phone);
        r2 = await resolutionIdOf(phone);
        second = await callPostSale({ action: "send", phone, resolutionId: r2, attendantName: "Bruno" });
      }
      return acceptMeta("wamid_r1")();
    }, () => callPostSale({ action: "send", phone, resolutionId: r1, attendantName: "Ana" }));
    assert.notEqual(r1, r2);
    assert.equal(result.status, 200);
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "contact_in_flight");
    assert.equal(metaCalls.length, 1);
    // R2 continua bloqueada pelo intervalo do contato após o sucesso de R1
    assert.equal((await queueEntry(phone)).postSale.reason, "cooldown");
  });

  test("18. duplo clique: segundo clique não reenvia", async () => {
    const phone = "5512970000018";
    await resolveAttended(phone);
    const { result, metaCalls } = await withMeta(acceptMeta("wamid_dc"), async () => {
      const r = await Promise.all([sendReview(phone), sendReview(phone)]);
      return [...r, await sendReview(phone)];
    });
    assert.equal(metaCalls.length, 1);
    assert.equal(result.filter((r) => r.status === 200).length, 1);
    assert.ok(result.filter((r) => r.status === 409).every((r) => ["already_sending", "already_requested", "contact_in_flight", "cooldown"].includes(r.body.code)));
  });
});

// ── Flags (R9) ─────────────────────────────────────────────────────────────

describe("pós-venda — matriz de flags (19/R9)", () => {
  const cases = [
    { ui: "false", send: "false", uiVisible: false, sendCode: "ui_disabled", sendStatus: 403, previewStatus: 403 },
    { ui: "true",  send: "false", uiVisible: true,  sendCode: "review_disabled", sendStatus: 403, previewStatus: 200 },
    { ui: "true",  send: "true",  uiVisible: true,  sendCode: null, sendStatus: 200, previewStatus: 200 },
    { ui: "false", send: "true",  uiVisible: false, sendCode: "ui_disabled", sendStatus: 403, previewStatus: 403 },
  ];
  for (const c of cases) {
    test(`19/R9. UI=${c.ui} · ENVIO=${c.send}`, async () => {
      const phone = `55129700019${c.ui === "true" ? 1 : 0}${c.send === "true" ? 1 : 0}`;
      setReviewEnv(); // prepara (UI ligada) para semear
      await resolveAttended(phone);
      const id = await resolutionIdOf(phone);
      setReviewEnv({ POST_SALE_REVIEW_UI: c.ui, POST_SALE_REVIEW_ENABLED: c.send });
      const q = await callQueue();
      assert.equal(q.postSaleConfig.uiVisible, c.uiVisible);
      assert.equal(q.postSaleConfig.sendEnabled, c.sendCode === null);
      assert.equal(q.conversations.find((x) => x.phone === phone).postSale === null, !c.uiVisible);
      const prev = await callPostSale({ action: "preview", phone, resolutionId: id });
      assert.equal(prev.status, c.previewStatus);
      const { result, metaCalls } = await withMeta(acceptMeta(), () => sendReview(phone));
      assert.equal(result.status, c.sendStatus);
      if (c.sendCode) assert.equal(result.body.code, c.sendCode);
      assert.equal(metaCalls.length, c.sendCode ? 0 : 1);
      // Endpoint sempre autenticado, qualquer combinação
      assert.equal((await callPostSale({ action: "send", phone, resolutionId: id }, { auth: false })).status, 401);
    });
  }

  test("19. envio sem URL/template configurados é recusado; padrão sem variáveis = tudo desligado", async () => {
    const phone = "5512970000199";
    await resolveAttended(phone);
    setReviewEnv({ GOOGLE_REVIEW_URL: "" });
    const out = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(out.result.body.code, "review_url_not_configured");
    assert.equal(out.metaCalls.length, 0);
    const cfg = getReviewConfig({});
    assert.deepEqual([cfg.uiVisible, cfg.enabled, cfg.cooldownDays, cfg.templateName], [false, false, 90, "sartec_avaliacao_google_v1"]);
    assert.equal(configBlockReason(getReviewConfig({ POST_SALE_REVIEW_ENABLED: "true" })), "ui_disabled");
  });
});

// ── Callbacks (20/21/R5) ───────────────────────────────────────────────────

describe("pós-venda — callbacks de entrega da Meta", () => {
  async function sentReview(phone, msgId) {
    await resolveAttended(phone);
    await withMeta(acceptMeta(msgId), () => sendReview(phone));
    return resolutionIdOf(phone);
  }

  test("20. callback duplicado é aplicado uma única vez", async () => {
    const phone = "5512970000020";
    const id = await sentReview(phone, "wamid_dup");
    await postWebhook(statusBody(phone, "wamid_dup", "delivered", t0 + 5));
    const firstAt = (await record(id)).reviewRequest.deliveryStatusAt;
    await postWebhook(statusBody(phone, "wamid_dup", "delivered", t0 + 9));
    const rr = (await record(id)).reviewRequest;
    assert.equal(rr.deliveryStatus, "delivered");
    assert.equal(rr.deliveryStatusAt, firstAt);
  });

  test("21. callbacks fora de ordem não rebaixam; falha de entrega temporária libera o contato, restrição não", async () => {
    const phone = "5512970000021";
    const id = await sentReview(phone, "wamid_ooo");
    await postWebhook(statusBody(phone, "wamid_ooo", "read", t0 + 10));
    await postWebhook(statusBody(phone, "wamid_ooo", "delivered", t0 + 5));
    await postWebhook(statusBody(phone, "wamid_ooo", "failed", t0 + 4, [{ code: 131026, title: "Message undeliverable" }]));
    assert.deepEqual([(await record(id)).reviewRequest.deliveryStatus, (await record(id)).reviewRequest.state], ["read", "requested"]);

    const p2 = "5512970000121";
    const id2 = await sentReview(p2, "wamid_unr");
    await postWebhook(statusBody(p2, "wamid_unr", "failed", t0 + 3, [{ code: 131026, title: "Message undeliverable" }]));
    let rr = (await record(id2)).reviewRequest;
    assert.deepEqual([rr.state, rr.error.category], ["failed", "recipient_unreachable"]);
    assert.equal((await queueEntry(p2)).postSale.reason, "no_retry");
    assert.equal((await guard(p2)).lastAttempt.state, "failed");
    await postWebhook(statusBody(p2, "wamid_unr", "delivered", t0 + 6));
    rr = (await record(id2)).reviewRequest;
    assert.equal(rr.state, "requested", "entrega posterior prevalece");

    const p3 = "5512970000221";
    await sentReview(p3, "wamid_res");
    await postWebhook(statusBody(p3, "wamid_res", "failed", t0 + 3, [{ code: 131049, title: "healthy ecosystem" }]));
    await reopenAndResolve(p3);
    assert.equal((await queueEntry(p3)).postSale.reason, "restriction", "131049 na entrega não libera o contato");
  });

  test("R5. callback recebido antes da finalização do envio é aplicado na finalização", async () => {
    const phone = "5512970000501";
    await resolveAttended(phone);
    const id = await resolutionIdOf(phone);
    // Assim que o índice da mensagem é gravado (Meta já aceitou, finalização ainda
    // não rodou), a Meta entrega o callback "delivered".
    const origSet = FakeRedis.prototype.set;
    let fired = false;
    FakeRedis.prototype.set = async function (key, ...rest) {
      const r = await origSet.call(this, key, ...rest);
      if (!fired && String(key) === reviewMessageKey("wamid_early")) {
        fired = true;
        await postWebhook(statusBody(phone, "wamid_early", "delivered", t0 + 1));
      }
      return r;
    };
    try {
      await withMeta(acceptMeta("wamid_early"), () => sendReview(phone));
    } finally {
      FakeRedis.prototype.set = origSet;
    }
    assert.equal(fired, true);
    const rr = (await record(id)).reviewRequest;
    assert.deepEqual([rr.state, rr.deliveryStatus], ["requested", "delivered"]);
    assert.equal((await getSession(phone)).postSaleFeedback.review.deliveryStatus, "delivered");
  });

  test("R5. callback de resolução anterior atualiza só o registro antigo, nunca o mais recente", async () => {
    const phone = "5512970000502";
    const r1 = await sentReview(phone, "wamid_old");
    await expireContactBlock(phone);
    await reopenAndResolve(phone);
    const r2 = await resolutionIdOf(phone);
    await withMeta(acceptMeta("wamid_new"), () => sendReview(phone));
    const guardBefore = await guard(phone);
    const r2Before = await record(r2);
    await postWebhook(statusBody(phone, "wamid_old", "read", t0 + 50));
    assert.equal((await record(r1)).reviewRequest.deliveryStatus, "read");
    assert.deepEqual((await record(r2)).reviewRequest, r2Before.reviewRequest);
    assert.deepEqual((await guard(phone)).lastAttempt, guardBefore.lastAttempt);
    const s = await getSession(phone);
    assert.equal(s.postSaleFeedback.resolutionId, r2);
    assert.equal(s.postSaleFeedback.review.deliveryStatus, "accepted");
  });

  test("R5. callback após o fim do intervalo (chave do contato expirada) ainda correlaciona pelo índice", async () => {
    const phone = "5512970000503";
    const id = await sentReview(phone, "wamid_late");
    await rawClient.del(reviewGuardKey(phone)); // intervalo expirou
    await postWebhook(statusBody(phone, "wamid_late", "delivered", t0 + 60));
    assert.equal((await record(id)).reviewRequest.deliveryStatus, "delivered");
    assert.equal(await rawClient.get(reviewGuardKey(phone)), null, "não recria bloqueio vencido");
  });

  test("R5. callback desconhecido ou de outra mensagem não altera nada", async () => {
    const phone = "5512970000504";
    const id = await sentReview(phone, "wamid_mine");
    const before = await rawClient.get(`${FEEDBACK_KEY_PREFIX}${id}`);
    await postWebhook(statusBody(phone, "wamid_someone_else", "read", t0 + 5));
    assert.equal(await rawClient.get(`${FEEDBACK_KEY_PREFIX}${id}`), before);
  });

  test("callback do template de avaliação não sobrescreve o status do último template comercial", async () => {
    const phone = "5512970000022";
    await sentReview(phone, "wamid_iso");
    await forceSetSession(phone, (s) => { s.lastTemplateDeliveryStatus = "read"; s.lastTemplateType = "attendance_resume"; });
    await postWebhook(statusBody(phone, "wamid_iso", "failed", t0 + 2, [{ code: 131026, title: "x" }]));
    const s = await getSession(phone);
    assert.deepEqual([s.lastTemplateDeliveryStatus, s.lastTemplateType], ["read", "attendance_resume"]);
  });
});

// ── Painel e espelho (22/23/R8) ────────────────────────────────────────────

describe("pós-venda — indicadores, filtro e consistência do espelho", () => {
  test("22/23. indicador por estado e contador de pendentes atualizam após o envio (PF e PJ)", async () => {
    const pf1 = "5512970000221", pf2 = "5512970000222", pj1 = "5512970000223", pf3 = "5512970000224";
    await resolveAttended(pf1); await makeDue(pf1);
    await resolveAttended(pf2); await makeDue(pf2);
    await resolveAttended(pj1, { type: "pj", demandType: "cotacao_pj" }); await makeDue(pj1);
    await resolveAttended(pf3); // recém-resolvido, sem ajuste de prazo
    const count = (convs, type) => convs.filter((c) => (c.clientType || "pf") === type && c.postSale?.actionable).length;
    let q = await callQueue();
    assert.deepEqual([count(q.conversations, "pf"), count(q.conversations, "pj")], [3, 1]);
    assert.equal(q.conversations.find((c) => c.phone === pf3).postSale.state, "pending");
    await withMeta(acceptMeta("wamid_k"), () => sendReview(pf1));
    q = await callQueue();
    assert.equal(count(q.conversations, "pf"), 2);
    assert.equal(q.conversations.find((c) => c.phone === pf1).postSale.state, "requested");
  });

  test("R8. dois atendentes vendo o mesmo contato: ambos veem o estado novo; tela antiga não reenvia", async () => {
    const phone = "5512970000801";
    await resolveAttended(phone);
    const idOnScreen = await resolutionIdOf(phone);
    const headersA = await newAuthHeaders();
    const headersB = await newAuthHeaders();
    const { default: conversationHandler } = await import("../api/conversation.js");
    const view = async (headers) => (await invoke(conversationHandler, { method: "GET", headers, query: { phone } }))._body.postSale;
    assert.equal((await view(headersA)).state, "pending");
    assert.equal((await view(headersB)).state, "pending");
    await withMeta(acceptMeta("wamid_two"), () => sendReview(phone, "Ana"));
    assert.equal((await view(headersA)).state, "requested");
    assert.equal((await view(headersB)).state, "requested");
    const late = await withMeta(acceptMeta(), () => callPostSale({ action: "send", phone, resolutionId: idOnScreen, attendantName: "Bruno" }));
    assert.equal(late.result.body.code, "already_requested");
    assert.equal(late.metaCalls.length, 0);
  });

  test("R8. fim do intervalo atualiza o indicador sem nova resolução; mudança de preferência atualiza o espelho", async () => {
    const phone = "5512970000802";
    await resolveAttended(phone);
    await withMeta(acceptMeta(), () => sendReview(phone));
    await reopenAndResolve(phone);
    await makeDue(phone);
    assert.equal((await queueEntry(phone)).postSale.reason, "cooldown");
    // O relógio passa do fim do intervalo — sem resolver de novo
    await forceSetSession(phone, (s) => { s.postSaleFeedback.contactBlock.until = ago(60e3); });
    const q = await queueEntry(phone);
    assert.equal(q.postSale.state, "pending");
    assert.equal(q.postSale.actionable, true);
    // Preferência registrada → espelho atualizado imediatamente
    await callPostSale({ action: "preference", phone, change: "review_opt_out", note: "Pediu por telefone", confirmed: true });
    assert.equal((await queueEntry(phone)).postSale.reason, "opt_out");
  });

  test("R8. espelho defasado nunca libera envio: o servidor relê contato e preferência", async () => {
    const phone = "5512970000803";
    await resolveAttended(phone);
    // Preferência gravada direto no Redis (ex.: por outro processo), espelho ainda antigo
    await rawClient.set(reviewPreferenceKey(phone), JSON.stringify({ phone, reviewOptOut: true }));
    assert.equal((await queueEntry(phone)).postSale.state, "pending");
    const { result, metaCalls } = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(result.body.code, "opt_out");
    assert.equal(metaCalls.length, 0);
    assert.equal((await queueEntry(phone)).postSale.reason, "opt_out", "a recusa corrigiu o espelho");
  });

  test("funções do painel refletem o servidor (extraídas de painel/index.html)", () => {
    const html = readFileSync(path.join(REPO, "painel", "index.html"), "utf8");
    const grab = (re, label) => { const m = html.match(re); assert.ok(m, label); return m[0]; };
    const src = [
      grab(/const esc = \(s\) =>[\s\S]*?;\r?\n/, "esc"),
      grab(/const PS_ICONS = \{[\s\S]*?\n\};/, "PS_ICONS"),
      grab(/const PS_DELIVERY_LABELS = \{[\s\S]*?\n\};/, "PS_DELIVERY_LABELS"),
      grab(/function psIsActionable\([\s\S]*?\n\}\r?\n/, "psIsActionable"),
      grab(/function psBlockText\([\s\S]*?\n\}\r?\n/, "psBlockText"),
      grab(/function psApplyFilter\([\s\S]*?\n\}\r?\n/, "psApplyFilter"),
      grab(/function psFmtDate\([\s\S]*?\n\}\r?\n/, "psFmtDate"),
      grab(/function psCardIndicatorHTML\([\s\S]*?\n\}\r?\n/, "psCardIndicatorHTML"),
    ].join("\n");
    const env = new Function(`let _postSaleConfig = { uiVisible: true }; let _psFilter = false;
      ${src}
      return { psApplyFilter, psCardIndicatorHTML, psBlockText, setFilter(v) { _psFilter = v; }, setUi(v) { _postSaleConfig.uiVisible = v; } };`)();
    const cards = [
      { phone: "1", postSale: { state: "pending", actionable: true } },
      { phone: "2", postSale: { state: "failed", actionable: true, error: "x" } },
      { phone: "3", postSale: { state: "failed", actionable: false, error: "restrição" } },
      { phone: "4", postSale: { state: "requested", deliveryStatus: "delivered" } },
      { phone: "5", postSale: { state: "unknown" } },
      { phone: "6", postSale: null },
    ];
    assert.equal(env.psApplyFilter(cards).length, 6, "sem filtro nada muda");
    env.setFilter(true);
    assert.deepEqual(env.psApplyFilter(cards).map((c) => c.phone), ["1", "2"], "filtro usa a decisão do servidor");
    assert.match(env.psCardIndicatorHTML(cards[0]), /Pós-venda pendente/);
    assert.match(env.psCardIndicatorHTML(cards[3]), /Avaliação solicitada/);
    assert.doesNotMatch(env.psCardIndicatorHTML(cards[3]).replace(/Não confirma que o cliente avaliou\./, ""), /avaliou/i);
    assert.match(env.psCardIndicatorHTML(cards[4]), /não reenviar/);
    assert.match(env.psBlockText("pending_attempt"), /possivelmente enviada/);
    env.setUi(false);
    assert.equal(env.psCardIndicatorHTML(cards[0]), "");
  });

  test("painel: botão do modal sai de 'Enviando…' após falha e só reabilita quando o servidor libera", () => {
    const html = readFileSync(path.join(REPO, "painel", "index.html"), "utf8");
    const fn = html.match(/function psSendButtonAfterFailure\([\s\S]*?\n\}\r?\n/);
    assert.ok(fn, "psSendButtonAfterFailure");
    const decide = new Function(`${fn[0]}; return psSendButtonAfterFailure;`)();
    const now = Date.parse("2026-12-01T12:00:00Z");
    // 132001 (template): recusa confirmada, nova tentativa imediata
    assert.deepEqual(decide({ state: "failed", retryable: true, retryAt: null, metaCode: 132001 }, now), { disabled: false, text: "Tentar novamente" });
    // temporária com prazo futuro / passado
    assert.equal(decide({ state: "failed", retryable: true, retryAt: "2026-12-01T12:15:00Z" }, now).disabled, true);
    assert.equal(decide({ state: "failed", retryable: true, retryAt: "2026-12-01T11:00:00Z" }, now).disabled, false);
    // definitiva, indeterminada, conflito, conexão: travado, mas nunca "Enviando…"
    for (const d of [{ state: "failed", retryable: false }, { state: "unknown" }, { error: "already_requested" }, null]) {
      const s = decide(d, now);
      assert.equal(s.disabled, true);
      assert.doesNotMatch(s.text, /Enviando/);
    }
    // o caminho de falha aplica o estado ao botão
    const send = html.match(/async function confirmPostSaleSend\([\s\S]*?\n\}\r?\n/)[0];
    const failPath = send.slice(send.indexOf("// Falha:"));
    assert.match(failPath, /sendBtn\.textContent = btnState\.text/);
    assert.match(send, /if \(!ctx \|\| _psBusy\) return;/, "trava de clique duplo preservada");
  });

  test("painel: sem nova coluna, textos exigidos e sem botão de 'não foi enviada'", () => {
    const html = readFileSync(path.join(REPO, "painel", "index.html"), "utf8");
    for (const constName of ["PF_COLS", "PJ_COLS"]) {
      const block = html.match(new RegExp(`const ${constName} = \\[[\\s\\S]*?\\];`))[0];
      assert.doesNotMatch(block, /pos.?venda|avalia/i);
    }
    for (const t of ["Este atendimento está disponível para uma solicitação de avaliação no Google.", "Solicitar avaliação", "Enviar template", "Pós-venda pendente ("]) {
      assert.ok(html.includes(t), t);
    }
    assert.ok(!html.includes("Não foi enviada"));
    assert.ok(!html.includes("not_sent"));
  });
});

// ── Disponibilidade imediata após a resolução (regra de 30/11/2026) ────────

describe("pós-venda — disponível imediatamente após resolver", () => {
  const conversationView = async (phone) => {
    const { default: conversationHandler } = await import("../api/conversation.js");
    return (await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } }))._body.postSale;
  };

  test("I1. atendimento elegível recém-resolvido fica pendente na hora: card, filtro, contador, conversa e envio", async () => {
    const phone = "5512970000901";
    await resolveAttended(phone); // resolução real; nenhum ajuste de prazo
    const q = await callQueue();
    const entry = q.conversations.find((c) => c.phone === phone);
    assert.equal(entry.postSale.state, "pending");
    assert.equal(entry.postSale.actionable, true, "entra no filtro e no contador");
    assert.equal(q.conversations.filter((c) => c.postSale?.actionable).length, 1);
    assert.equal((await conversationView(phone)).state, "pending", "seção visível na conversa");
    const { result, metaCalls } = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(metaCalls.length, 1);
  });

  test("I2. sem autorização registrada: oportunidade visível e envio manual liberado, sem etapa de autorização no modal", async () => {
    const phone = "5512970000902";
    await resolveAttended(phone, { consent: false });
    const v = (await queueEntry(phone)).postSale;
    assert.deepEqual([v.state, v.actionable, v.canSend, v.reason], ["pending", true, true, null]);
    assert.equal((await conversationView(phone)).canSend, true);
    const preview = await callPostSale({ action: "preview", phone, resolutionId: await resolutionIdOf(phone) });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.sendBlockedReason, null);
    const { result, metaCalls } = await withMeta(acceptMeta(), () => sendReview(phone));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(metaCalls.length, 1);
    // Modal: só título, cliente, prévia, aviso curto e botões — sem formulário/aviso de autorização.
    const html = readFileSync(path.join(REPO, "painel", "index.html"), "utf8");
    const modal = html.match(/async function openPostSaleModal\(prefix\) \{[\s\S]*?\r?\n\}\r?\n/)[0];
    for (const gone of ["Autorização não registrada", "Registrar autorização", "ps-consent", "consentMissing", "Evidência", "Confirmo que o próprio cliente", "consentSources"]) {
      assert.ok(!modal.includes(gone), `modal não deve conter: ${gone}`);
    }
    for (const kept of ["Solicitar avaliação no Google", "Cliente:", "ps-preview-bubble", "O atendimento continuará resolvido.", ">Cancelar<", ">Enviar template<"]) {
      assert.ok(modal.includes(kept), `modal deve conter: ${kept}`);
    }
    assert.ok(!html.includes("confirmPostSaleConsent"), "formulário de autorização removido");
    assert.ok(!html.includes("Registre a autorização do cliente antes de enviar"));
  });

  test("I3. sem intervenção humana no ciclo continua inelegível (inclui cliente recorrente encaminhado pelo agente)", async () => {
    const bot = "5512970000903";
    await resolveAttended(bot, { human: false, consent: false });
    assert.equal((await queueEntry(bot)).postSale, null);
    assert.equal(await conversationView(bot), null);

    // Reproduz o atendimento de teste de 30/11: humano só em ciclo ANTERIOR; no ciclo
    // atual, cliente + resposta automática de encaminhamento (handoff), sem atendente.
    const recurring = "5512970000904";
    const cycleStart = ago(10 * 60e3);
    await forceSetSession(recurring, (s) => Object.assign(s, {
      clientName: "Cliente Sintético", clientType: "pj", demandType: "cotacao_pj", pipelineStatus: "confirmado",
      status: "aguardando_humano", handoffDone: true, handoffAt: cycleStart, cycleStartedAt: cycleStart, currentCycleStartedAt: cycleStart,
      history: [
        { role: "assistant", content: "Atendimento antigo", sentByHuman: true, attendantName: "Ana", createdAt: ago(7 * DAY) },
        { role: "user", content: "Bom dia!", createdAt: cycleStart },
        { role: "assistant", content: "Encaminhei para a equipe PJ.", createdAt: cycleStart },
        { role: "user", content: "Preciso de um orçamento", createdAt: ago(9 * 60e3) },
      ],
    }));
    await callResolve(recurring);
    const s = await getSession(recurring);
    assert.equal(s.status, "resolvido");
    assert.equal(s.postSaleFeedback ?? null, null, "sem marcador: humano de ciclo anterior não conta");
    assert.equal((await queueEntry(recurring)).postSale, null);
  });

  test("I4. registros agendados antes da mudança aparecem pendentes; agendamento do Gate 1 é preservado", async () => {
    const phone = "5512970000905";
    await resolveAttended(phone);
    const id = await resolutionIdOf(phone);
    const rec = await record(id);
    assert.equal(rec.status, "scheduled", "registro do Gate 1 inalterado");
    assert.ok(new Date(rec.scheduledAt) > new Date(), "prazo futuro continua gravado");
    assert.ok(await rawClient.zscore(FEEDBACK_DUE_ZSET_KEY, id), "ZSET de agendamento preservado");
    assert.equal((await getSession(phone)).postSaleFeedback.state, "scheduled", "marcador da sessão inalterado");
    // Marcador antigo com prazo bem no futuro: a visão já trata como pendente.
    await forceSetSession(phone, (s) => { s.postSaleFeedback.scheduledAt = new Date(Date.now() + 5 * DAY).toISOString(); });
    const v = (await queueEntry(phone)).postSale;
    assert.deepEqual([v.state, v.actionable], ["pending", true]);
    assert.equal(await rawClient.zcard(FEEDBACK_DUE_ZSET_KEY), 1, "sem duplicar agendamento");
  });

  test("I5. disponibilidade imediata não fura os bloqueios: intervalo de 90 dias, recusa e envio em aberto", async () => {
    const cooldown = "5512970000906";
    await resolveAttended(cooldown);
    await withMeta(acceptMeta("wamid_i5"), () => sendReview(cooldown));
    await reopenAndResolve(cooldown);
    const c = (await queueEntry(cooldown)).postSale;
    assert.deepEqual([c.state, c.reason, c.actionable], ["not_eligible", "cooldown", false]);
    const again = await withMeta(acceptMeta(), () => sendReview(cooldown));
    assert.equal(again.metaCalls.length, 0);

    const optOut = "5512970000907";
    await resolveAttended(optOut);
    await callPostSale({ action: "dismiss", phone: optOut, resolutionId: await resolutionIdOf(optOut), reason: "opt_out", attendantName: "Ana" });
    await reopenAndResolve(optOut);
    assert.equal((await queueEntry(optOut)).postSale.reason, "opt_out");

    const unknown = "5512970000908";
    await resolveAttended(unknown);
    await withMeta(async () => { throw Object.assign(new Error("timeout"), { name: "AbortError" }); }, () => sendReview(unknown));
    await reopenAndResolve(unknown);
    const u = (await queueEntry(unknown)).postSale;
    assert.equal(u.actionable, false);
    assert.equal(u.reason, "pending_attempt", "resultado indeterminado segue bloqueando o contato");
  });

  test("I6. painel (desktop e mobile): resolver relê a fila na hora, sem indicador 'Aguardando' e com o mesmo filtro nos dois layouts", () => {
    const html = readFileSync(path.join(REPO, "painel", "index.html"), "utf8");
    const resolveFn = html.match(/function resolveConversation\(prefix\) \{[\s\S]*?\r?\n\}\r?\n/)[0];
    const okBranch = resolveFn.slice(resolveFn.indexOf("if (res.ok)"), resolveFn.indexOf("} else {"));
    assert.match(okBranch, /await loadQueue\(\)/, "resolver pelo chat atualiza card, filtro e contador sem recarregar a página");
    for (const fn of ["quickResolveCard"]) {
      for (const m of html.matchAll(new RegExp(`function ${fn}\\(phone\\) \\{[\\s\\S]*?\\r?\\n\\}\\r?\\n`, "g"))) assert.match(m[0], /await loadQueue\(\)/, fn);
    }
    assert.ok(!/Aguardando pós-venda|Envio antecipado|ps-scheduled|"scheduled"/.test(html), "sem dependência de prazo no painel");
    // Desktop (renderPipelineTab) e mobile (renderMobStageCards) usam o mesmo filtro e contador do servidor.
    const desktop = html.match(/function renderPipelineTab\([\s\S]*?\r?\n\}\r?\n/)[0];
    const mobile = html.match(/function renderMobStageCards\([\s\S]*?\r?\n\}\r?\n/)[0];
    for (const [label, src] of [["desktop", desktop], ["mobile", mobile]]) {
      assert.match(src, /psApplyFilter\(/, `${label}: filtro`);
      assert.match(src, /buildPostSaleFilterChip\(/, `${label}: contador`);
    }
    // O polling normal continua relendo a fila (atualização sem recarregar).
    assert.match(html, /countdownVal <= 0\) \{[\s\S]{0,200}loadQueue\(\)/);
    // Indicador e filtro para pendente sem autorização (decisão do servidor).
    const grab = (re) => html.match(re)[0];
    const env = new Function(`let _postSaleConfig = { uiVisible: true }; let _psFilter = true;
      ${grab(/const esc = \(s\) =>[\s\S]*?;\r?\n/)}
      ${grab(/const PS_ICONS = \{[\s\S]*?\n\};/)}
      ${grab(/const PS_DELIVERY_LABELS = \{[\s\S]*?\n\};/)}
      ${grab(/function psIsActionable\([\s\S]*?\n\}\r?\n/)}
      ${grab(/function psApplyFilter\([\s\S]*?\n\}\r?\n/)}
      ${grab(/function psFmtDate\([\s\S]*?\n\}\r?\n/)}
      ${grab(/function psCardIndicatorHTML\([\s\S]*?\n\}\r?\n/)}
      return { psApplyFilter, psCardIndicatorHTML };`)();
    const card = { phone: "x", postSale: { state: "pending", actionable: true, canSend: false, reason: "consent_missing" } };
    assert.match(env.psCardIndicatorHTML(card), /Pós-venda pendente/);
    assert.equal(env.psApplyFilter([card]).length, 1);
  });
});

// ── Atendimento preservado e comportamento do agente (24–27) ───────────────

describe("pós-venda — atendimento preservado e respostas do cliente", () => {
  async function requestedResolvedHoursAgo(phone, hours = 8) {
    await resolveAttended(phone);
    await withMeta(acceptMeta("wamid_" + phone), () => sendReview(phone));
    await forceSetSession(phone, (s) => { s.resolvedAt = ago(hours * HOUR); s.postSaleFeedback.createdAt = s.resolvedAt; });
  }

  test("24. o envio preserva o atendimento resolvido (status, pipeline, posse, PF/PJ, janela de template)", async () => {
    const phone = "5512970000024";
    await resolveAttended(phone, { pipelineStatus: "finalizado" });
    await forceSetSession(phone, (s) => { s.activeAttendant = { id: "ana", name: "Ana" }; s.lastTemplateType = null; });
    const before = await getSession(phone);
    await withMeta(acceptMeta(), () => sendReview(phone, "Bruno"));
    const s = await getSession(phone);
    for (const k of ["status", "pipelineStatus", "resolvedAt", "clientType", "demandType", "handoffDone", "cardTitle", "activeAttendant", "templateWaitingReply", "lastTemplateType"]) {
      assert.deepEqual(s[k], before[k], k);
    }
  });

  test("25. agradecimento/confirmação da avaliação: continua resolvido, sem IA e sem resposta", async () => {
    const phone = "5512970000025";
    await requestedResolvedHoursAgo(phone);
    for (const txt of ["Avaliei! Muito obrigada", "Pronto, deixei 5 estrelas ⭐", "Ok, vou avaliar sim"]) {
      const r = await sendText(phone, txt);
      assert.equal(outboundMessages(r.calls).length, 0, txt);
      assert.equal((await getSession(phone)).status, "resolvido", txt);
    }
    assert.equal(anthropicSpy.calls.length, 0);
  });

  test("26. reclamação após a solicitação: vai para o atendimento humano", async () => {
    const phone = "5512970000026";
    await requestedResolvedHoursAgo(phone);
    await sendText(phone, "Não gostei do atendimento");
    const s = await getSession(phone);
    assert.deepEqual([s.status, s.handoffReason], ["aguardando_humano", "reclamacao"]);
    assert.equal(anthropicSpy.calls.length, 0);
  });

  test("27. nova demanda comercial: segue a regra existente de novo ciclo (não é descartada)", async () => {
    const phone = "5512970000027";
    await requestedResolvedHoursAgo(phone);
    await sendText(phone, "Vocês têm caderno de 10 matérias?");
    await callBurstSweep().catch(() => {});
    const s = await getSession(phone);
    assert.notEqual(s.status, "resolvido");
    assert.ok(s.returning);
    assert.ok(s.history.some((m) => m.content === "Vocês têm caderno de 10 matérias?"));
  });

  test("fora do contexto de avaliação, a classificação de retorno não muda", () => {
    assert.equal(classifyReturnMessage("Avaliei! Muito obrigada"), "new");
    assert.equal(classifyReturnMessage("Avaliei! Muito obrigada", { reviewContext: true }), "ack");
    assert.equal(classifyReturnMessage("Não gostei do atendimento", { reviewContext: true }), "human");
    assert.equal(classifyReturnMessage("Avaliei, tem caneta azul?", { reviewContext: true }), "new");
    assert.equal(classifyReturnMessage("obrigada"), "ack");
  });
});

// ── Segurança, persistência e regressão (28–32) ────────────────────────────

describe("pós-venda — segurança, persistência e regressões", () => {
  test("28. acesso não autorizado é negado sem efeito; entradas inválidas recusadas", async () => {
    const phone = "5512970000028";
    await resolveAttended(phone);
    const { result, metaCalls } = await withMeta(acceptMeta(), async () =>
      callPostSale({ action: "send", phone, resolutionId: await resolutionIdOf(phone) }, { auth: false }));
    assert.equal(result.status, 401);
    assert.equal(metaCalls.length, 0);
    assert.equal((await callPostSale({ action: "send", phone: "abc", resolutionId: "x" })).status, 400);
    assert.equal((await callPostSale({ action: "blast", phone, resolutionId: await resolutionIdOf(phone) })).body.code, "invalid_action");
    assert.equal((await callPostSale({ action: "preference", phone, change: "tudo", confirmed: true })).body.code, "invalid_change");
  });

  test("29. persistência compatível com o shadow write: registro mapeia sem campos desconhecidos", async () => {
    const phone = "5512970000029";
    await resolveAttended(phone);
    await withMeta(acceptMeta("wamid_sw"), () => sendReview(phone));
    const rec = await record(await resolutionIdOf(phone));
    const mapped = mapPostSaleFeedback({
      record: rec,
      customerId: deterministicUuid("sartec-customer", phone),
      conversationId: deterministicUuid("sartec-conversation", `sartec:${phone}`),
    });
    assert.deepEqual(mapped.unmappedFields, []);
    assert.equal(mapped.feedback.status, "requested");
    assert.equal(mapped.feedback.legacy_feedback.reviewRequest.metaMessageId, "wamid_sw");
    for (const key of [reviewGuardKey(phone), reviewPreferenceKey(phone), reviewMessageKey("wamid_sw")]) {
      assert.equal(key.startsWith("sartec:feedback:"), false, key);
      assert.ok(key.includes(":feedback:"), key);
    }
    const q = await callQueue();
    assert.equal(q.conversations.some((c) => c.phone.includes("postsale")), false);
  });

  test("30. fluxos comerciais PF/PJ preservados: resolver não altera pipeline nem tipo", async () => {
    for (const [phone, type, pipe] of [["5512970000301", "pf", "finalizado"], ["5512970000302", "pj", "entregue"]]) {
      const s = await resolveAttended(phone, { type, pipelineStatus: pipe, demandType: type === "pj" ? "cotacao_pj" : "produto" });
      assert.deepEqual([s.pipelineStatus, s.clientType], [pipe, type]);
    }
  });

  test("31. demais templates preservados; avaliação não passa pelo send-template", async () => {
    const phone = "5512970000031";
    await seedAttended(phone);
    const ok = await callSendTemplate({ to: phone, templateType: "attendance_resume", variables: ["Cliente"] });
    assert.equal(ok.res._status, 200);
    assert.equal((await getSession(phone)).lastTemplateType, "attendance_resume");
    assert.equal((await callSendTemplate({ to: phone, templateType: "google_review_request" })).res._status, 400);
  });

  test("32. nenhum disparo automático: resolver, cron e prazo vencido não enviam", async () => {
    const phone = "5512970000032";
    const { metaCalls } = await withMeta(acceptMeta(), async () => {
      await resolveAttended(phone);
      await makeDue(phone);
      await callBurstSweep().catch(() => {});
      await callQueue();
    });
    assert.equal(metaCalls.filter((c) => c.template?.name === "sartec_avaliacao_google_v1").length, 0);
    const offenders = [];
    for (const dir of ["api", "lib", "scripts"]) {
      const walk = (d) => {
        for (const ent of readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walk(p);
          else if (p.endsWith(".js") && readFileSync(p, "utf8").includes("requestGoogleReview(")) offenders.push(path.relative(REPO, p).replace(/\\/g, "/"));
        }
      };
      walk(path.join(REPO, dir));
    }
    assert.deepEqual(offenders.sort(), ["api/post-sale.js", "lib/post-sale/review-service.js"]);
    const vercel = JSON.parse(readFileSync(path.join(REPO, "vercel.json"), "utf8"));
    assert.equal((vercel.crons || []).some((c) => /post-sale/.test(c.path)), false);
  });

  test("resolutionId defasado (tela antiga) é recusado", async () => {
    const phone = "5512970000041";
    await resolveAttended(phone);
    const r = await callPostSale({ action: "send", phone, resolutionId: "22222222-2222-4222-8222-222222222222" });
    assert.equal(r.body.code, "stale_resolution");
  });
});

