// Recebimento durável de mensagens do WhatsApp (A1).
//
// Problema: a mensagem só era gravada na sessão DENTRO do lock da sessão. Se o lock não ficava
// disponível, a mensagem era descartada (e o cliente recebia o aviso de problema técnico).
//
// Aqui o recebimento NÃO depende do lock: antes de qualquer processamento, o payload da Meta é
// gravado em chave própria, de forma atômica (SET NX). Só depois o webhook processa e confirma (200).
// Se o registro não puder ser gravado, o webhook responde erro e a Meta reentrega.
//
// Estados de uma mensagem (id = wamid):
//   sartec:inbox:msg:<id>    payload bruto + tentativas   → existe enquanto NÃO concluída (pendente)
//   sartec:inbox:done:<id>   marcador de conclusão         → deduplica reentregas por 7 dias
//   sartec:inbox:lease:<id>  posse temporária do processamento (SET NX EX) → evita processamento concorrente
//   sartec:inbox:pending     conjunto de ids pendentes     → varredura de recuperação (cron)
//   sartec:inbox:dead        conjunto de ids que esgotaram as tentativas (payload preservado)
//
// "Duplicado" só descarta a reentrega quando a conclusão foi registrada. Pendente com posse expirada
// (processamento interrompido) é RETOMADO, nunca descartado.
import { randomUUID } from "node:crypto";
import { REDIS_LOCK_RELEASE_SCRIPT } from "./redis-lock.js";

export const INBOX_PENDING_SET = "sartec:inbox:pending";
export const INBOX_DEAD_SET = "sartec:inbox:dead";
export const INBOX_TTL_SECONDS = 7 * 24 * 3600;
export const INBOX_LEASE_SECONDS = 90;
export const INBOX_MAX_ATTEMPTS = 6;

export const inboxMsgKey = (id) => `sartec:inbox:msg:${id}`;
export const inboxPhoneKey = (phone) => `sartec:inbox:phone:${phone}`; // ids pendentes do telefone
export const inboxDoneKey = (id) => `sartec:inbox:done:${id}`;
export const inboxLeaseKey = (id) => `sartec:inbox:lease:${id}`;

/** O processamento não pôde terminar agora (lock/Redis indisponível): fica pendente e será retomado. */
export class DeferredProcessingError extends Error {
  constructor(cause) {
    super(`processamento adiado: ${cause?.message || cause}`);
    this.name = "DeferredProcessingError";
    this.code = "PROCESSING_DEFERRED";
    this.cause = cause;
  }
}

export const isLockTimeout = (err) => err?.code === "REDIS_LOCK_TIMEOUT";

/**
 * Grava o recebimento. Lança se o Redis não confirmar (o chamador NÃO deve confirmar à Meta).
 * → { status: "new" | "duplicate_done" | "existing_pending" }
 */
export async function recordInbound(redis, { id, from, name = null, message, now = Date.now() }) {
  if (await redis.get(inboxDoneKey(id))) return { status: "duplicate_done" };
  const payload = JSON.stringify({ id, from, name, message, receivedAt: new Date(now).toISOString(), attempts: 0 });
  const created = await redis.set(inboxMsgKey(id), payload, "EX", INBOX_TTL_SECONDS, "NX");
  if (!created) {
    // Outra entrega gravou antes (pendente) — ou já concluiu entre a checagem e o SET.
    if (await redis.get(inboxDoneKey(id))) return { status: "duplicate_done" };
    return { status: "existing_pending" };
  }
  await redis.sadd(INBOX_PENDING_SET, id);
  if (from) await redis.sadd(inboxPhoneKey(from), id);
  // Conclusão registrada entre a primeira checagem e o SET: o registro recém-criado é sobra.
  if (await redis.get(inboxDoneKey(id))) {
    await redis.del(inboxMsgKey(id));
    await redis.srem(INBOX_PENDING_SET, id);
    if (from) await redis.srem(inboxPhoneKey(from), id);
    return { status: "duplicate_done" };
  }
  return { status: "new" };
}

/** Posse do processamento desta mensagem (null = outra instância está processando agora). */
export async function acquireInboundLease(redis, id, ttlSeconds = INBOX_LEASE_SECONDS) {
  const token = randomUUID();
  const ok = await redis.set(inboxLeaseKey(id), token, "NX", "EX", ttlSeconds);
  return ok ? token : null;
}

export async function releaseInboundLease(redis, id, token) {
  if (!token) return 0;
  try { return await redis.eval(REDIS_LOCK_RELEASE_SCRIPT, 1, inboxLeaseKey(id), token); } catch { return 0; }
}

/** Conclusão: marca ANTES de apagar o payload (queda no meio nunca reabre uma mensagem concluída). */
export async function completeInbound(redis, id, token, from = null) {
  await redis.set(inboxDoneKey(id), "1", "EX", INBOX_TTL_SECONDS);
  await redis.del(inboxMsgKey(id));
  await redis.srem(INBOX_PENDING_SET, id);
  if (from) await redis.srem(inboxPhoneKey(from), id);
  await releaseInboundLease(redis, id, token);
}

/** Falha/adiamento: conta a tentativa, libera a posse e deixa pendente (ou arquiva como "dead" ao esgotar). */
export async function failInbound(redis, id, token, reason, { maxAttempts = INBOX_MAX_ATTEMPTS } = {}) {
  let attempts = 0;
  let dead = false;
  try {
    const raw = await redis.get(inboxMsgKey(id));
    if (raw) {
      const rec = JSON.parse(raw);
      rec.attempts = (rec.attempts || 0) + 1;
      rec.lastError = String(reason || "").slice(0, 160);
      rec.lastAttemptAt = new Date().toISOString();
      attempts = rec.attempts;
      dead = attempts >= maxAttempts;
      await redis.set(inboxMsgKey(id), JSON.stringify(rec), "EX", INBOX_TTL_SECONDS);
      if (dead) {
        await redis.sadd(INBOX_DEAD_SET, id);
        await redis.srem(INBOX_PENDING_SET, id);
        if (rec.from) await redis.srem(inboxPhoneKey(rec.from), id);
      }
    }
  } finally {
    await releaseInboundLease(redis, id, token);
  }
  return { attempts, dead };
}

/**
 * Mensagens deste telefone recebidas e AINDA em processamento (inclusive mídia sendo baixada/enviada ao R2).
 * Enquanto houver, o agente não fecha o turno: não pode concluir "nenhuma imagem chegou".
 * Só conta registros recentes (`maxAgeMs`): um registro preso não bloqueia o atendimento para sempre.
 * → [{ id, type, receivedAt, attempts }]
 */
export async function listPendingForPhone(redis, phone, { maxAgeMs = 90_000, now = Date.now() } = {}) {
  const ids = await redis.smembers(inboxPhoneKey(phone));
  const out = [];
  for (const id of ids) {
    const raw = await redis.get(inboxMsgKey(id));
    if (!raw || await redis.get(inboxDoneKey(id))) { await redis.srem(inboxPhoneKey(phone), id); continue; }
    let rec;
    try { rec = JSON.parse(raw); } catch { continue; }
    if (now - new Date(rec.receivedAt).getTime() > maxAgeMs) continue;
    out.push({ id, type: rec.message?.type || null, receivedAt: rec.receivedAt, attempts: rec.attempts || 0 });
  }
  return out;
}

/** Ids pendentes elegíveis à recuperação (sem posse ativa, recebidos há mais de `olderThanMs`). */
export async function listRecoverableInbound(redis, { olderThanMs = 20000, now = Date.now(), limit = 25 } = {}) {
  const ids = await redis.smembers(INBOX_PENDING_SET);
  const out = [];
  for (const id of ids) {
    if (out.length >= limit) break;
    const raw = await redis.get(inboxMsgKey(id));
    if (!raw) { await redis.srem(INBOX_PENDING_SET, id); continue; } // órfão
    if (await redis.get(inboxDoneKey(id))) { await redis.del(inboxMsgKey(id)); await redis.srem(INBOX_PENDING_SET, id); continue; }
    let rec;
    try { rec = JSON.parse(raw); } catch { continue; }
    if (now - new Date(rec.receivedAt).getTime() < olderThanMs) continue;
    out.push(rec);
  }
  return out;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Recebe e processa UMA mensagem de forma durável.
 *   processFn()  processa a mensagem (idempotente); lançar DeferredProcessingError = tentar de novo depois.
 * → { status: "processed" | "duplicate" | "in_progress" | "deferred" | "failed" }
 * Lança SOMENTE se o recebimento não pôde ser gravado (o chamador responde erro à Meta).
 */
export async function receiveInboundDurably(redis, item, processFn, { retryDelaysMs = [1500, 3500], sleep = defaultSleep, logger = console } = {}) {
  const rec = await recordInbound(redis, item);
  if (rec.status === "duplicate_done") return { status: "duplicate" };
  const token = await acquireInboundLease(redis, item.id);
  if (!token) return { status: "in_progress" }; // outra instância processa; se ela cair, a varredura retoma
  return runWithLease(redis, item.id, token, processFn, { retryDelaysMs, sleep, logger, from: item.from });
}

/** Retomada pela varredura: a mesma execução, para um registro já pendente. */
export async function resumeInbound(redis, rec, processFn, opts = {}) {
  const token = await acquireInboundLease(redis, rec.id);
  if (!token) return { status: "in_progress" };
  if (await redis.get(inboxDoneKey(rec.id))) { await releaseInboundLease(redis, rec.id, token); return { status: "duplicate" }; }
  return runWithLease(redis, rec.id, token, processFn, { retryDelaysMs: [], sleep: opts.sleep || defaultSleep, logger: opts.logger || console, from: rec.from });
}

async function runWithLease(redis, id, token, processFn, { retryDelaysMs, sleep, logger, from = null }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await processFn();
      await completeInbound(redis, id, token, from);
      return { status: "processed" };
    } catch (err) {
      const deferrable = err instanceof DeferredProcessingError || isLockTimeout(err);
      if (deferrable && attempt < retryDelaysMs.length) { await sleep(retryDelaysMs[attempt]); continue; }
      const r = await failInbound(redis, id, token, err?.message);
      logger.error?.(`[Inbox] ${deferrable ? "⏳ adiada" : "❌ falhou"} ${String(id).slice(-8)} tentativa=${r.attempts}${r.dead ? " (esgotou as tentativas)" : ""}: ${err?.message}`);
      return { status: deferrable ? "deferred" : "failed", ...r };
    }
  }
}
