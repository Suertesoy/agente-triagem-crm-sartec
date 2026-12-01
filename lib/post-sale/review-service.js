// ============================================================
// Sartec Papelaria — Pós-venda manual: operações com estado
//
// Reutiliza a fundação do Gate 1: o registro sartec:feedback:<resolutionId>
// (gravado via persistFeedbackRecord → dual-write/crm_feedback quando ligado)
// e o espelho session.postSaleFeedback (gravado via persistSession). Não cria
// um segundo subsistema: a solicitação de avaliação é o sub-objeto
// `reviewRequest` do registro de feedback da resolução.
//
// Três chaves auxiliares por contato/mensagem (ver review-request.js):
//   • estado do contato  (TTL = intervalo): última tentativa → bloqueio temporal
//     (intervalo, envio em andamento/indeterminado, restrição da Meta);
//   • preferência        (SEM TTL): recusa de avaliações e autorização de
//     marketing — não expira por prazo, só por mudança registrada ou exclusão;
//   • índice da mensagem (365 dias, como o registro): msgId → resolução, para
//     correlacionar callbacks sem depender da chave temporária do contato.
//
// Concorrência: toda transição acontece sob withSessionLock(phone) — o mesmo
// lock de webhook/resolve/send. A reserva grava "sending" no REGISTRO e no
// ESTADO DO CONTATO antes de chamar a Meta: outro atendente, um duplo clique
// ou outra resolução do mesmo telefone recebe 409.
// ============================================================

import { randomUUID } from "node:crypto";
import { withSessionLock } from "../redis-lock.js";
import { persistSession, persistFeedbackRecord } from "../crm-shadow-write/persist-session.js";
import { recordEvent, flushEvents } from "../agent/events.js";
import {
  FEEDBACK_TTL_SECONDS,
  feedbackKey,
  ensureFeedbackForResolution,
  resolveClientTypeForFeedback,
} from "../../api/_lib/feedback-service.js";
import {
  REVIEW_KIND,
  REVIEW_STATES,
  REVIEW_TEMPLATE_TYPE,
  REVIEW_LABEL,
  REVIEW_TEMPLATE_TEXT,
  REVIEW_BUTTON_TEXT,
  DISMISS_REASONS,
  CONSENT_SOURCES,
  CONSENT_SCOPE,
  SENDING_STALE_MS,
  reviewGuardKey,
  reviewPreferenceKey,
  reviewMessageKey,
  configBlockReason,
  derivePostSaleView,
  buildReviewTemplatePayload,
  classifyMetaSendResult,
  classifyMetaError,
  retryPolicyFor,
  effectiveRetryAt,
  computeRetryAt,
  shouldApplyDeliveryStatus,
  addDays,
} from "./review-request.js";

export const SESSION_TTL = 60 * 60 * 24 * 90; // mesmo TTL das rotas do CRM
export const META_TIMEOUT_MS = 10_000;
const STASH_TTL_SECONDS = 60 * 60;            // callback que chegou antes da finalização
const MAX_PREF_HISTORY = 50;

const stashKey = (msgId) => `sartec:postsale:feedback:stash:${msgId}`;

// ── Utilitários ────────────────────────────────────────────────────────────

async function readJson(redis, key) {
  try {
    const raw = await redis.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function sanitizeName(name) {
  const s = String(name || "").replace(/[\u0000-\u001f<>]/g, "").trim();
  return s ? s.slice(0, 60) : null;
}

function sanitizeNote(note) {
  const s = String(note || "").replace(/[\u0000-\u001f<>]/g, " ").trim();
  return s ? s.slice(0, 280) : null;
}

function fail(httpStatus, code, error, extra = {}) {
  return { httpStatus, body: { success: false, code, error, ...extra } };
}

async function loadSession(redis, phone) {
  return readJson(redis, `sartec:${phone}`);
}

// ── Estado do contato (bloqueio temporal) ──────────────────────────────────

export async function readReviewGuard(redis, phone) {
  return readJson(redis, reviewGuardKey(phone));
}

async function writeReviewGuard(redis, phone, guard, config) {
  const ttl = (config.cooldownDays + 1) * 24 * 60 * 60;
  await redis.set(reviewGuardKey(phone), JSON.stringify({ ...guard, phone, updatedAt: new Date().toISOString() }), "EX", ttl);
}

// Bloqueio do contato a partir da última tentativa registrada:
//   sending   → "in_flight" (ou "pending_attempt" se a reserva envelheceu)
//   unknown   → "pending_attempt" — pode ter sido enviada; nunca liberada por conferência subjetiva
//   requested → "cooldown"
//   failed    → "restriction" quando a categoria bloqueia o contato (restrição da Meta)
// Todos contados a partir da tentativa, pelo intervalo configurado.
export function computeContactBlock(guard, config, now = new Date()) {
  const la = guard?.lastAttempt;
  if (!la) return null;
  let reason = null;
  let fromIso = la.at;
  if (la.state === REVIEW_STATES.SENDING) {
    const at = new Date(la.at).getTime();
    reason = Number.isFinite(at) && now.getTime() - at <= SENDING_STALE_MS ? "in_flight" : "pending_attempt";
  } else if (la.state === REVIEW_STATES.UNKNOWN) {
    reason = "pending_attempt";
  } else if (la.state === REVIEW_STATES.REQUESTED) {
    reason = "cooldown";
    fromIso = la.requestedAt || la.at;
  } else if (la.state === REVIEW_STATES.FAILED && retryPolicyFor(la.category).contact === "block") {
    reason = "restriction";
  }
  if (!reason) return null;
  const from = new Date(fromIso);
  if (!Number.isFinite(from.getTime())) return { reason, until: null };
  const until = addDays(from, config.cooldownDays);
  if (until.getTime() <= now.getTime()) return null;
  return { reason, until: until.toISOString() };
}

// ── Preferência do contato (permanente) ────────────────────────────────────

export async function readContactPreference(redis, phone) {
  return readJson(redis, reviewPreferenceKey(phone));
}

async function writeContactPreference(redis, phone, pref) {
  // Sem TTL de propósito: a preferência vale até ser alterada pelo próprio
  // cliente (registrada pela equipe) ou removida num pedido de exclusão de dados.
  await redis.set(reviewPreferenceKey(phone), JSON.stringify({ ...pref, phone, updatedAt: new Date().toISOString() }));
}

function appendPrefHistory(pref, entry) {
  const list = Array.isArray(pref.history) ? pref.history : [];
  list.push(entry);
  pref.history = list.slice(-MAX_PREF_HISTORY);
}

export function summarizePreference(pref) {
  const consent = pref?.marketingConsent?.status;
  return {
    consent: consent === "granted" ? "granted" : consent === "revoked" ? "revoked" : "none",
    reviewOptOut: !!pref?.reviewOptOut,
  };
}

// Espelho na sessão: bloqueio do contato + resumo da preferência. Mantém o
// polling sem leituras extras; todo caminho que altera a chave do contato ou a
// preferência (resolução, envio, callback, dispensa, preferência) chama isto
// sob o lock da sessão.
export function refreshContactMirror(session, guard, pref, config, now = new Date()) {
  const pf = session?.postSaleFeedback;
  if (!pf) return false;
  const block = computeContactBlock(guard, config, now);
  if (block) pf.contactBlock = block; else delete pf.contactBlock;
  pf.contactPref = summarizePreference(pref);
  delete pf.cooldownUntil; // campos da versão anterior
  delete pf.optOut;
  return true;
}

// Usado por resolve.js ao criar o marcador de uma nova resolução.
export async function annotateContactState(redis, phone, session, config) {
  const [guard, pref] = await Promise.all([readReviewGuard(redis, phone), readContactPreference(redis, phone)]);
  refreshContactMirror(session, guard, pref, config);
}

// Pedido de exclusão de dados do contato: remove as chaves por contato do
// pós-venda (o registro de feedback segue a retenção do Gate 1, 365 dias).
export async function eraseContactPostSaleData(redis, phone) {
  return redis.del(reviewGuardKey(phone), reviewPreferenceKey(phone));
}

// ── Registro de feedback + espelho da solicitação ──────────────────────────

async function readRecord(redis, resolutionId) {
  return readJson(redis, feedbackKey(resolutionId));
}

async function saveRecord(redis, record) {
  record.updatedAt = new Date().toISOString();
  if (record.reviewRequest?.state) record.status = record.reviewRequest.state;
  await persistFeedbackRecord(redis, record, { ttl: FEEDBACK_TTL_SECONDS });
}

const MIRROR_FIELDS = [
  "state", "attemptId", "attemptAt", "requestedAt", "deliveryStatus", "deliveryStatusAt",
  "metaMessageId", "sentByName", "dismissReason", "dismissedAt", "error", "retryAt", "reconciled",
];

function mirrorReview(session, resolutionId, reviewRequest) {
  const pf = session?.postSaleFeedback;
  if (!pf || pf.resolutionId !== resolutionId) return false;
  const mirror = {};
  for (const k of MIRROR_FIELDS) if (reviewRequest[k] !== undefined) mirror[k] = reviewRequest[k];
  pf.review = mirror;
  return true;
}

// Garante o registro materializado da resolução atual (o Gate 1 pode ter
// deixado o marcador em "pending" por falha de materialização).
async function ensureRecordLocked(redis, phone, session) {
  const pf = session.postSaleFeedback;
  const record = await readRecord(redis, pf.resolutionId);
  if (record) return record;
  const { record: created } = await ensureFeedbackForResolution(redis, {
    resolutionId: pf.resolutionId,
    phone,
    clientName: session.clientName,
    clientType: resolveClientTypeForFeedback(session),
    demandType: session.demandType,
    saleCompletedAt: pf.createdAt || session.resolvedAt,
  });
  session.postSaleFeedback = { ...pf, state: "scheduled", feedbackId: pf.resolutionId, scheduledAt: created.scheduledAt };
  return created;
}

// Validação comum (sob lock) — o servidor nunca confia no estado do painel.
async function loadAndValidate(redis, phone, resolutionId, config, now) {
  const session = await loadSession(redis, phone);
  if (!session) return { error: fail(404, "not_found", "Conversa não encontrada") };
  if (session.status !== "resolvido") return { error: fail(409, "not_resolved", "O atendimento não está resolvido.") };
  const pf = session.postSaleFeedback;
  if (!pf?.resolutionId) return { error: fail(409, "not_eligible", "Este atendimento não está disponível para pós-venda.") };
  if (pf.resolutionId !== resolutionId) {
    return { error: fail(409, "stale_resolution", "O atendimento mudou desde que a tela foi carregada. Atualize e tente de novo.") };
  }
  const view = derivePostSaleView(session, { now, config });
  if (!view) return { error: fail(409, "not_eligible", "Este atendimento não está disponível para pós-venda.") };
  return { session, view };
}

const BLOCK_ERRORS = {
  in_flight:       [409, "contact_in_flight", "Já existe um envio de avaliação em andamento para este contato."],
  pending_attempt: [409, "contact_pending_result", "Há uma solicitação anterior a este contato com resultado não confirmado. Não reenviar."],
  cooldown:        [409, "cooldown", "Este contato já recebeu uma solicitação de avaliação recentemente."],
  restriction:     [409, "meta_restriction", "A Meta restringiu mensagens de marketing para este contato. Não reenviar."],
};

function applyFailure(rr, error, at) {
  const policy = retryPolicyFor(error.category);
  rr.state = REVIEW_STATES.FAILED;
  rr.error = { ...error, at };
  rr.retryAt = computeRetryAt(policy, new Date(at).getTime());
  return policy;
}

function guardAttempt(rr, resolutionId) {
  return {
    resolutionId,
    attemptId: rr.attemptId,
    state: rr.state,
    at: rr.attemptAt,
    requestedAt: rr.requestedAt || null,
    messageId: rr.metaMessageId || null,
    category: rr.error?.category || null,
  };
}

// Atualiza o estado do contato só se a última tentativa registrada for ESTA
// (uma tentativa/resolução mais antiga nunca sobrescreve a mais recente).
// Callbacks não recriam uma chave que já expirou (intervalo vencido);
// a finalização do envio e a conferência recriam (acabou de haver tentativa).
async function syncGuardForAttempt(redis, phone, resolutionId, rr, config, { createIfMissing = true } = {}) {
  const existing = await readReviewGuard(redis, phone);
  if (!existing && !createIfMissing) return null;
  const guard = existing || { phone };
  if (guard.lastAttempt && guard.lastAttempt.attemptId !== rr.attemptId) return guard;
  guard.lastAttempt = guardAttempt(rr, resolutionId);
  await writeReviewGuard(redis, phone, guard, config);
  return guard;
}

async function revokeMarketingFromMeta(redis, phone, code, at) {
  const pref = (await readContactPreference(redis, phone)) || { phone };
  pref.marketingConsent = { status: "revoked", source: `meta_${code}`, at, byName: null, byActor: { kind: "system", auth: "meta_signature" } };
  appendPrefHistory(pref, { at, change: "consent_revoked", source: `meta_${code}`, note: "Recusa informada pela Meta ao entregar mensagem de marketing." });
  await writeContactPreference(redis, phone, pref);
  return pref;
}

// ── Envio manual ───────────────────────────────────────────────────────────

export async function requestGoogleReview(redis, {
  phone, resolutionId, attendantName = null, actor = null, config,
  fetchImpl = (...a) => globalThis.fetch(...a), now = () => new Date(), timeoutMs = META_TIMEOUT_MS,
  env = process.env,
} = {}) {
  const blocked = configBlockReason(config);
  if (blocked) {
    const msg = {
      ui_disabled: "Pós-venda desativado nesta instalação.",
      review_disabled: "O envio de solicitações de avaliação está desativado.",
    }[blocked] || "Template ou link de avaliação não configurado.";
    return fail(blocked === "ui_disabled" || blocked === "review_disabled" ? 403 : 503, blocked, msg);
  }
  const PHONE_NUMBER_ID = env.WHATSAPP_PHONE_NUMBER_ID;
  const ACCESS_TOKEN = env.WHATSAPP_ACCESS_TOKEN;
  if (!PHONE_NUMBER_ID || !ACCESS_TOKEN) return fail(500, "whatsapp_not_configured", "Variáveis de ambiente do WhatsApp ausentes");

  const sentByName = sanitizeName(attendantName);
  let reservation = null;

  // 1) Revalidação + reserva atômica por resolução E por contato (sob lock).
  const reserveResult = await withSessionLock(redis, phone, async () => {
    const t = now();
    const { session, view, error } = await loadAndValidate(redis, phone, resolutionId, config, t);
    if (error) return error;

    if (view.state === REVIEW_STATES.SENDING) return fail(409, "already_sending", "Outro envio desta solicitação já está em andamento.", { state: view.state });
    if (view.state === REVIEW_STATES.REQUESTED) return fail(409, "already_requested", "A avaliação já foi solicitada para este atendimento.", { state: view.state });
    if (view.state === REVIEW_STATES.UNKNOWN) return fail(409, "unknown_result", "O envio anterior não foi confirmado. Ele permanece bloqueado — não reenviar.", { state: view.state });
    if (view.state === REVIEW_STATES.DISMISSED) return fail(409, "dismissed", "O pós-venda deste atendimento foi dispensado.", { state: view.state });

    // Contato e preferência: sempre relidos das chaves próprias (fonte de verdade).
    const [guard, pref] = await Promise.all([readReviewGuard(redis, phone), readContactPreference(redis, phone)]);
    const mirrorChanged = JSON.stringify([session.postSaleFeedback.contactBlock, session.postSaleFeedback.contactPref]);
    refreshContactMirror(session, guard, pref, config, t);
    const persistMirrorIfStale = async () => {
      if (JSON.stringify([session.postSaleFeedback.contactBlock, session.postSaleFeedback.contactPref]) !== mirrorChanged) {
        await persistSession(redis, phone, session, { ttl: SESSION_TTL });
      }
    };
    const prefSummary = summarizePreference(pref);
    if (prefSummary.reviewOptOut) { await persistMirrorIfStale(); return fail(409, "opt_out", "O cliente pediu para não receber solicitações de avaliação."); }
    if (prefSummary.consent === "revoked") { await persistMirrorIfStale(); return fail(409, "marketing_revoked", "O cliente não aceita mensagens de marketing da Sartec."); }
    const block = computeContactBlock(guard, config, t);
    if (block) {
      await persistMirrorIfStale();
      const [status, code, message] = BLOCK_ERRORS[block.reason];
      return fail(status, code, message, { blockedUntil: block.until });
    }
    // Decisão de produto (30/11/2026): a falta de autorização REGISTRADA não
    // bloqueia o envio manual — obter a autorização do cliente é
    // responsabilidade do atendente. O clique não é registrado como
    // consentimento. Recusas explícitas (opt_out, marketing_revoked) e os
    // bloqueios do contato acima continuam valendo.

    const record = await ensureRecordLocked(redis, phone, session);
    const prev = record.reviewRequest || {};
    if ([REVIEW_STATES.SENDING, REVIEW_STATES.REQUESTED, REVIEW_STATES.UNKNOWN, REVIEW_STATES.DISMISSED].includes(prev.state)) {
      return fail(409, "already_" + prev.state, "Estado da solicitação mudou. Atualize a tela.", { state: prev.state });
    }
    if (prev.state === REVIEW_STATES.FAILED) {
      const policy = retryPolicyFor(prev.error?.category);
      if (policy.retry !== "after") return fail(409, "no_retry", prev.error?.message || "Não é possível tentar novamente para este atendimento.", { state: prev.state });
      const retryAt = effectiveRetryAt(prev);
      if (retryAt && new Date(retryAt).getTime() > t.getTime()) {
        return fail(409, "retry_later", "Nova tentativa ainda não permitida.", { state: prev.state, retryAt });
      }
    }

    const attemptId = randomUUID();
    const attemptAt = t.toISOString();
    record.reviewRequest = {
      kind: REVIEW_KIND,
      state: REVIEW_STATES.SENDING,
      templateName: config.templateName,
      languageCode: config.languageCode,
      eligibleAt: record.saleCompletedAt || record.createdAt || null, // disponível desde a resolução
      attemptId,
      attemptAt,
      attemptCount: (prev.attemptCount || 0) + 1,
      sentByName,
      sentByActor: actor || null,
      consentSource: pref?.marketingConsent?.source || null,
      requestedAt: null,
      metaMessageId: null,
      deliveryStatus: null,
      deliveryStatusAt: null,
      error: null,
      retryAt: null,
      previousErrors: prev.error ? [...(prev.previousErrors || []), prev.error].slice(-5) : (prev.previousErrors || []),
      reconciliations: prev.reconciliations || [],
    };
    await saveRecord(redis, record);
    // Reserva por CONTATO: bloqueia outra resolução do mesmo telefone.
    const newGuard = { ...(guard || {}), lastAttempt: guardAttempt(record.reviewRequest, resolutionId) };
    await writeReviewGuard(redis, phone, newGuard, config);
    mirrorReview(session, resolutionId, record.reviewRequest);
    refreshContactMirror(session, newGuard, pref, config, t);
    recordEvent(session, "post_sale_review_reserved", { actor: actor || undefined, resolutionId, attemptId });
    await persistSession(redis, phone, session, { ttl: SESSION_TTL });
    flushEvents(phone, session);
    reservation = { attemptId, attemptAt };
    return null;
  });
  if (reserveResult) return reserveResult;

  // 2) Chamada à Meta — fora do lock, com timeout.
  const payload = buildReviewTemplatePayload(phone, config);
  let classified;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://graph.facebook.com/v19.0/${PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ACCESS_TOKEN}` },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    classified = classifyMetaSendResult({ ok: !!res.ok, status: res.status ?? (res.ok ? 200 : 0), body });
  } catch (err) {
    classified = classifyMetaSendResult({ thrown: err });
  } finally {
    clearTimeout(timer);
  }

  // 2b) Índice durável msgId → resolução, gravado assim que a Meta aceita —
  //     permite reconciliar por callback mesmo se a finalização falhar.
  if (classified.outcome === "accepted" && classified.messageId) {
    try {
      await redis.set(reviewMessageKey(classified.messageId), JSON.stringify({ phone, resolutionId, attemptId: reservation.attemptId }), "EX", FEEDBACK_TTL_SECONDS);
    } catch (err) {
      console.error(`[post-sale] ⚠️ índice da mensagem não gravado (${classified.messageId}): ${err.message}`);
    }
  }

  // 3) Finalização (sob lock). Se falhar depois de a Meta aceitar, a reserva
  //    fica em "sending" e vira "indeterminado" — nunca é reenviada sozinha.
  try {
    await withSessionLock(redis, phone, () => finalizeAttempt(redis, {
      phone, resolutionId, attemptId: reservation.attemptId, classified, config, actor, sentByName, now: now(),
    }));
  } catch (err) {
    console.error(`[post-sale] ❌ finalização não persistida (resolutionId=${resolutionId}, outcome=${classified.outcome}): ${err.message}`);
    if (classified.outcome === "accepted") {
      return {
        httpStatus: 200,
        body: {
          success: true, state: REVIEW_STATES.UNKNOWN, accepted: true, persisted: false,
          messageId: classified.messageId,
          warning: "A Meta aceitou o envio, mas o CRM não conseguiu registrar. Não reenvie; a confirmação de entrega da Meta atualiza o registro.",
        },
      };
    }
    return fail(502, "persist_failed", "Não foi possível registrar o resultado do envio.", { state: REVIEW_STATES.UNKNOWN });
  }

  if (classified.outcome === "accepted") {
    console.log(`[post-sale] ✅ avaliação solicitada resolutionId=${resolutionId} msgId=${classified.messageId || "n/a"}`);
    return { httpStatus: 200, body: { success: true, state: REVIEW_STATES.REQUESTED, accepted: true, persisted: true, messageId: classified.messageId } };
  }
  if (classified.outcome === "failed") {
    const policy = retryPolicyFor(classified.error.category);
    const e = classified.error;
    console.warn(`[post-sale] ⚠️ Meta recusou resolutionId=${resolutionId} code=${e.code} category=${e.category}` +
      ` http=${e.httpStatus} subcode=${e.subcode} fbtrace_id=${e.fbtraceId}` +
      ` template=${JSON.stringify(payload.template.name)} language=${JSON.stringify(payload.template.language.code)}` +
      ` details=${JSON.stringify(e.details)} title=${JSON.stringify(e.metaTitle)}`);
    return fail(502, "meta_rejected", classified.error.message, {
      state: REVIEW_STATES.FAILED,
      failureCategory: classified.error.category,
      metaCode: classified.error.code,
      retryable: policy.retry === "after",
      retryAt: computeRetryAt(policy, Date.now()),
    });
  }
  console.warn(`[post-sale] ⚠️ resultado indeterminado resolutionId=${resolutionId} (${classified.error?.code})`);
  return fail(504, "unknown_result",
    "Não houve confirmação da Meta. A solicitação fica bloqueada (pode ter sido enviada) — não reenviar.",
    { state: REVIEW_STATES.UNKNOWN });
}

function buildHistoryEntry({ at, sentByName, config, messageId, resolutionId, attemptId, reconciledBy = null }) {
  const who = sentByName || "atendente";
  const entry = {
    role: "system",
    content: reconciledBy === "meta_callback"
      ? `Solicitação de avaliação no Google enviada por ${who} (registrada pela confirmação da Meta).`
      : reconciledBy
        ? `Solicitação de avaliação no Google confirmada como enviada por ${who}.`
        : `Solicitação de avaliação no Google enviada por ${who}.`,
    messageType: "template",
    templateType: REVIEW_TEMPLATE_TYPE,
    templateName: config.templateName,
    templateLabel: REVIEW_LABEL,
    templateText: REVIEW_TEMPLATE_TEXT,
    templateButtonText: REVIEW_BUTTON_TEXT,
    templateButtonUrl: config.reviewUrl || null,
    sentByTemplate: true,
    sentByHuman: false,
    postSaleReview: true,
    resolutionId,
    attemptId,
    attendantName: sentByName || null,
    createdAt: at,
    deliveryStatus: reconciledBy && reconciledBy !== "meta_callback" ? null : "accepted",
    deliveryStatusAt: at,
    deliveryError: null,
  };
  if (messageId) entry.metaMessageId = messageId;
  return entry;
}

function addHistoryEntryOnce(session, entry) {
  if (!Array.isArray(session.history)) session.history = [];
  const dup = session.history.some((m) =>
    (entry.metaMessageId && m.metaMessageId === entry.metaMessageId) ||
    (m.postSaleReview && m.attemptId && m.attemptId === entry.attemptId));
  if (!dup) session.history.push(entry);
  return !dup;
}

function failureFromStatusErrors(errors, at) {
  const e = Array.isArray(errors) && errors[0] ? errors[0] : null;
  return classifyMetaError(e || {}, null);
}

// Aplica um status de entrega à solicitação (ranking já verificado).
function applyDeliveryToReview(rr, status, statusAt, errors) {
  rr.deliveryStatus = status;
  rr.deliveryStatusAt = statusAt;
  if (status === "failed") {
    return applyFailure(rr, failureFromStatusErrors(errors, statusAt), statusAt);
  }
  if (rr.state === REVIEW_STATES.FAILED) {
    // Entrega confirmada depois de uma falha (fora de ordem): prevalece a entrega.
    rr.state = REVIEW_STATES.REQUESTED;
    rr.error = null;
    rr.retryAt = null;
  }
  return null;
}

async function takeStash(redis, msgId) {
  const stash = await readJson(redis, stashKey(msgId));
  if (stash) { try { await redis.del(stashKey(msgId)); } catch {} }
  return stash;
}

async function finalizeAttempt(redis, { phone, resolutionId, attemptId, classified, config, actor, sentByName, now }) {
  const record = await readRecord(redis, resolutionId);
  if (!record?.reviewRequest || record.reviewRequest.attemptId !== attemptId) {
    throw new Error("reserva não encontrada ou substituída");
  }
  const rr = record.reviewRequest;
  const at = now.toISOString();
  let failurePolicy = null;

  if (classified.outcome === "accepted") {
    rr.state = REVIEW_STATES.REQUESTED;
    rr.requestedAt = at;
    rr.metaMessageId = classified.messageId || null;
    rr.deliveryStatus = "accepted";
    rr.deliveryStatusAt = at;
    rr.error = null;
    record.googleInviteSentAt = at;
    record.templateSentAt = at;
    // Callbacks que chegaram antes desta finalização (guardados pelo webhook).
    if (rr.metaMessageId) {
      const stash = await takeStash(redis, rr.metaMessageId);
      let generic = null;
      try { generic = await readJson(redis, `sartec:pending_status:${rr.metaMessageId}`); } catch {}
      for (const p of [stash, generic && { status: generic.status, statusAt: generic.deliveryStatusAt, errors: generic.deliveryError ? [{ title: generic.deliveryError }] : null }]) {
        if (p && shouldApplyDeliveryStatus(rr.deliveryStatus, p.status)) {
          failurePolicy = applyDeliveryToReview(rr, p.status, p.statusAt || at, p.errors) || failurePolicy;
        }
      }
      if (generic) { try { await redis.del(`sartec:pending_status:${rr.metaMessageId}`); } catch {} }
    }
  } else if (classified.outcome === "failed") {
    failurePolicy = applyFailure(rr, classified.error, at);
  } else {
    rr.state = REVIEW_STATES.UNKNOWN;
    rr.error = { ...classified.error, at };
  }

  await saveRecord(redis, record);
  const guard = await syncGuardForAttempt(redis, phone, resolutionId, rr, config);
  let pref = await readContactPreference(redis, phone);
  if (failurePolicy?.contact === "marketing_revoked") pref = await revokeMarketingFromMeta(redis, phone, rr.error.code, at);

  const session = await loadSession(redis, phone);
  if (session) {
    if (rr.state === REVIEW_STATES.REQUESTED || (classified.outcome === "accepted" && rr.metaMessageId)) {
      const entry = buildHistoryEntry({ at, sentByName, config, messageId: rr.metaMessageId, resolutionId, attemptId });
      if (rr.deliveryStatus !== "accepted") {
        entry.deliveryStatus = rr.deliveryStatus;
        entry.deliveryStatusAt = rr.deliveryStatusAt;
        entry.deliveryError = rr.deliveryStatus === "failed" ? (rr.error?.message || "Falha na entrega") : null;
      }
      addHistoryEntryOnce(session, entry);
    }
    mirrorReview(session, resolutionId, rr);
    refreshContactMirror(session, guard, pref, config, now);
    recordEvent(session, `post_sale_review_${rr.state}`, { actor: actor || undefined, resolutionId, attemptId, category: rr.error?.category || undefined });
    // Deliberadamente NÃO toca em status, pipelineStatus, templateWaitingReply,
    // lastTemplate*, handoff ou clientType: o envio não reabre o atendimento.
    await persistSession(redis, phone, session, { ttl: SESSION_TTL });
    flushEvents(phone, session);
  }
  if (rr.metaMessageId) {
    try {
      await redis.set(reviewMessageKey(rr.metaMessageId), JSON.stringify({ phone, resolutionId, attemptId }), "EX", FEEDBACK_TTL_SECONDS);
    } catch {}
  }
}

// ── Callback de entrega da Meta ────────────────────────────────────────────
// Correlação: índice durável msgId → resolução (primário); estado do contato
// (secundário, só se o índice não existir). O registro só é atualizado se a
// mensagem for a da tentativa correlacionada — callbacks de tentativas ou
// resoluções antigas nunca tocam solicitações mais recentes.
async function correlate(redis, phone, msgId) {
  const idx = await readJson(redis, reviewMessageKey(msgId));
  if (idx?.resolutionId) return { resolutionId: idx.resolutionId, attemptId: idx.attemptId || null, source: "index" };
  const guard = await readReviewGuard(redis, phone);
  const la = guard?.lastAttempt;
  if (la?.messageId === msgId && la.resolutionId) return { resolutionId: la.resolutionId, attemptId: la.attemptId, source: "contact" };
  return null;
}

export async function applyReviewDeliveryStatus(redis, { phone, msgId, status, statusAt, errors, config, now = () => new Date() }) {
  if (!phone || !msgId || !status) return false;
  const corr = await correlate(redis, phone, msgId);
  if (!corr) return false;

  return withSessionLock(redis, phone, async () => {
    const t = now();
    const record = await readRecord(redis, corr.resolutionId);
    const rr = record?.reviewRequest;
    if (!rr) return false;
    if (corr.attemptId && rr.attemptId !== corr.attemptId) return false;     // tentativa substituída
    if (rr.metaMessageId && rr.metaMessageId !== msgId) return false;        // mensagem de outra tentativa

    let recovered = false;
    if (rr.state === REVIEW_STATES.SENDING) {
      const attemptMs = new Date(rr.attemptAt).getTime();
      if (Number.isFinite(attemptMs) && t.getTime() - attemptMs <= SENDING_STALE_MS) {
        // Finalização ainda em curso: guarda para a finalização aplicar (melhor status).
        const prev = await readJson(redis, stashKey(msgId));
        if (!prev || shouldApplyDeliveryStatus(prev.status, status)) {
          await redis.set(stashKey(msgId), JSON.stringify({ status, statusAt, errors: errors || null }), "EX", STASH_TTL_SECONDS);
        }
        return "stashed";
      }
      // Finalização falhou: a própria Meta confirma que a mensagem saiu.
      rr.metaMessageId = msgId;
      rr.state = REVIEW_STATES.REQUESTED;
      rr.requestedAt = rr.attemptAt;
      rr.deliveryStatus = "accepted";
      rr.deliveryStatusAt = rr.attemptAt;
      rr.error = null;
      record.googleInviteSentAt = rr.attemptAt;
      record.templateSentAt = rr.attemptAt;
      rr.reconciliations = [...(rr.reconciliations || []), { outcome: "sent", source: "meta_callback", status, at: t.toISOString() }];
      rr.reconciled = { outcome: "sent", source: "meta_callback", at: t.toISOString() };
      recovered = true;
    } else if (rr.state === REVIEW_STATES.UNKNOWN && !rr.metaMessageId) {
      return false; // indeterminado sem msgId: nenhum callback pode ser correlacionado
    }

    let failurePolicy = null;
    if (shouldApplyDeliveryStatus(rr.deliveryStatus, status)) {
      failurePolicy = applyDeliveryToReview(rr, status, statusAt, errors);
    } else if (!recovered) {
      return false; // duplicado / fora de ordem
    }
    await saveRecord(redis, record);
    const guard = await syncGuardForAttempt(redis, phone, corr.resolutionId, rr, config, { createIfMissing: false });
    let pref = await readContactPreference(redis, phone);
    if (failurePolicy?.contact === "marketing_revoked") pref = await revokeMarketingFromMeta(redis, phone, rr.error.code, t.toISOString());

    const session = await loadSession(redis, phone);
    if (session) {
      if (recovered) {
        addHistoryEntryOnce(session, buildHistoryEntry({
          at: rr.attemptAt, sentByName: rr.sentByName, config, messageId: msgId,
          resolutionId: corr.resolutionId, attemptId: rr.attemptId, reconciledBy: "meta_callback",
        }));
        recordEvent(session, "post_sale_review_reconciled", { resolutionId: corr.resolutionId, outcome: "sent", source: "meta_callback" });
      }
      mirrorReview(session, corr.resolutionId, rr);
      refreshContactMirror(session, guard, pref, config, t);
      await persistSession(redis, phone, session, { ttl: SESSION_TTL });
      flushEvents(phone, session);
    }
    return true;
  });
}

// ── Dispensar ──────────────────────────────────────────────────────────────

export async function dismissPostSale(redis, { phone, resolutionId, reason, attendantName = null, actor = null, config, now = () => new Date() }) {
  if (!Object.prototype.hasOwnProperty.call(DISMISS_REASONS, reason)) {
    return fail(400, "invalid_reason", "Motivo inválido.", { valid: Object.keys(DISMISS_REASONS) });
  }
  return withSessionLock(redis, phone, async () => {
    const t = now();
    const { session, view, error } = await loadAndValidate(redis, phone, resolutionId, config, t);
    if (error) return error;
    if ([REVIEW_STATES.SENDING, REVIEW_STATES.REQUESTED, REVIEW_STATES.DISMISSED, REVIEW_STATES.UNKNOWN].includes(view.state)) {
      return fail(409, "invalid_state", "Não é possível dispensar neste estado.", { state: view.state });
    }
    const record = await ensureRecordLocked(redis, phone, session);
    const prev = record.reviewRequest || {};
    const who = sanitizeName(attendantName);
    record.reviewRequest = {
      ...prev,
      kind: REVIEW_KIND,
      state: REVIEW_STATES.DISMISSED,
      dismissReason: reason,
      dismissedAt: t.toISOString(),
      dismissedByName: who,
      dismissedByActor: actor || null,
    };
    await saveRecord(redis, record);

    let pref = await readContactPreference(redis, phone);
    if (reason === "opt_out") {
      pref = pref || { phone };
      pref.reviewOptOut = true;
      pref.reviewOptOutAt = t.toISOString();
      appendPrefHistory(pref, { at: t.toISOString(), change: "review_opt_out", source: "customer_request", note: "Registrado ao dispensar o pós-venda.", byName: who, byActor: actor || null, resolutionId });
      await writeContactPreference(redis, phone, pref);
    }
    mirrorReview(session, resolutionId, record.reviewRequest);
    refreshContactMirror(session, await readReviewGuard(redis, phone), pref, config, t);
    recordEvent(session, "post_sale_review_dismissed", { actor: actor || undefined, resolutionId, reason });
    await persistSession(redis, phone, session, { ttl: SESSION_TTL });
    flushEvents(phone, session);
    return { httpStatus: 200, body: { success: true, state: REVIEW_STATES.DISMISSED } };
  });
}

// ── Preferência manifestada pelo cliente ───────────────────────────────────
//   review_opt_out   — não quer receber solicitações de avaliação
//   review_opt_in    — voltou a aceitar (só por pedido do próprio cliente)
//   consent_granted  — autorizou receber pedidos de avaliação e mensagens de pós-venda
//                      da Sartec (escopo CONSENT_SCOPE; origem obrigatória). Não
//                      exige aceite de campanhas promocionais.
//   consent_revoked  — retirou a autorização
// Exige `confirmed: true` (o atendente confirma que o cliente manifestou isso).
const PREFERENCE_CHANGES = new Set(["review_opt_out", "review_opt_in", "consent_granted", "consent_revoked"]);

export async function setContactPreference(redis, { phone, change, source, note, confirmed, attendantName = null, actor = null, config, now = () => new Date() }) {
  if (!PREFERENCE_CHANGES.has(change)) return fail(400, "invalid_change", "Alteração de preferência inválida.");
  if (confirmed !== true) return fail(400, "confirmation_required", "Confirme que o próprio cliente manifestou esta preferência.");
  if (change === "consent_granted" && !Object.prototype.hasOwnProperty.call(CONSENT_SOURCES, source)) {
    return fail(400, "invalid_source", "Informe como o cliente autorizou.", { valid: Object.keys(CONSENT_SOURCES) });
  }
  const cleanNote = sanitizeNote(note);
  if (change === "consent_granted" && source === "whatsapp_conversation" && !cleanNote) {
    return fail(400, "evidence_required", "Descreva onde está a autorização na conversa (ex.: data/hora da mensagem do cliente).");
  }
  return withSessionLock(redis, phone, async () => {
    const t = now().toISOString();
    const who = sanitizeName(attendantName);
    const pref = (await readContactPreference(redis, phone)) || { phone };
    if (change === "review_opt_out") { pref.reviewOptOut = true; pref.reviewOptOutAt = t; }
    if (change === "review_opt_in") { pref.reviewOptOut = false; pref.reviewOptOutAt = null; }
    if (change === "consent_granted") pref.marketingConsent = { status: "granted", scope: CONSENT_SCOPE, source, note: cleanNote, at: t, byName: who, byActor: actor || null };
    if (change === "consent_revoked") pref.marketingConsent = { status: "revoked", scope: CONSENT_SCOPE, source: "customer_request", note: cleanNote, at: t, byName: who, byActor: actor || null };
    appendPrefHistory(pref, { at: t, change, scope: change.startsWith("consent_") ? CONSENT_SCOPE : undefined, source: change === "consent_granted" ? source : "customer_request", note: cleanNote, byName: who, byActor: actor || null });
    await writeContactPreference(redis, phone, pref);

    const session = await loadSession(redis, phone);
    if (session) {
      refreshContactMirror(session, await readReviewGuard(redis, phone), pref, config);
      recordEvent(session, "post_sale_contact_preference", { actor: actor || undefined, change });
      await persistSession(redis, phone, session, { ttl: SESSION_TTL });
      flushEvents(phone, session);
    }
    return { httpStatus: 200, body: { success: true, preference: summarizePreference(pref) } };
  });
}

// ── Resultado indeterminado ────────────────────────────────────────────────
// Não há fonte operacional confiável para provar que uma mensagem enviada pela
// API NÃO saiu (o app WhatsApp Business não garante mostrar envios da API).
// Por isso só existe a conferência no sentido conservador — "foi enviada" —,
// que nunca libera um novo envio. O caminho confiável é automático: callback
// da Meta correlacionado pelo índice da mensagem (applyReviewDeliveryStatus).

export async function reconcileUnknownReview(redis, { phone, resolutionId, outcome, evidence, attendantName = null, actor = null, config, now = () => new Date() }) {
  if (outcome !== "sent") {
    return fail(400, "unsupported_outcome", "Não é possível liberar um novo envio por conferência manual. A solicitação permanece bloqueada.");
  }
  const cleanEvidence = sanitizeNote(evidence);
  if (!cleanEvidence) return fail(400, "evidence_required", "Descreva a evidência de que a mensagem foi enviada.");
  return withSessionLock(redis, phone, async () => {
    const t = now();
    const { session, view, error } = await loadAndValidate(redis, phone, resolutionId, config, t);
    if (error) return error;
    if (view.state !== REVIEW_STATES.UNKNOWN) {
      return fail(409, "invalid_state", "Só é possível conferir um envio com resultado indeterminado.", { state: view.state });
    }
    const record = await ensureRecordLocked(redis, phone, session);
    const rr = record.reviewRequest || { kind: REVIEW_KIND };
    const at = t.toISOString();
    const who = sanitizeName(attendantName);
    const entry = { outcome: "sent", source: "manual", evidence: cleanEvidence, at, byName: who, byActor: actor || null };
    rr.reconciliations = [...(rr.reconciliations || []), entry];
    rr.reconciled = entry;
    rr.state = REVIEW_STATES.REQUESTED;
    rr.requestedAt = rr.attemptAt || at;
    rr.error = null;
    record.googleInviteSentAt = rr.requestedAt;
    record.templateSentAt = rr.requestedAt;
    record.reviewRequest = rr;
    await saveRecord(redis, record);
    const guard = await syncGuardForAttempt(redis, phone, resolutionId, rr, config);
    addHistoryEntryOnce(session, buildHistoryEntry({ at, sentByName: who, config, messageId: rr.metaMessageId, resolutionId, attemptId: rr.attemptId, reconciledBy: "manual" }));
    mirrorReview(session, resolutionId, rr);
    refreshContactMirror(session, guard, await readContactPreference(redis, phone), config, t);
    recordEvent(session, "post_sale_review_reconciled", { actor: actor || undefined, resolutionId, outcome: "sent", source: "manual" });
    await persistSession(redis, phone, session, { ttl: SESSION_TTL });
    flushEvents(phone, session);
    return { httpStatus: 200, body: { success: true, state: rr.state } };
  });
}

export { SENDING_STALE_MS };
