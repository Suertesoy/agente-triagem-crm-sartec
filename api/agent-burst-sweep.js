// ============================================================
// Sartec Papelaria — Fechamento do burst PF (agregação/debounce)
// Vercel Serverless Function: /api/agent-burst-sweep.js
//
// Disparado por um Vercel Cron Job de 1 em 1 minuto (ver "crons" em
// vercel.json). Não guarda nenhuma lógica de negócio própria — só decide
// QUANDO um turno pendente já pode ser respondido e delega a decisão ao
// agente (api/webhook.js), a mesma usada para a resposta imediata.
//
// Segurança: exige SEMPRE o header Authorization: Bearer <CRON_SECRET> —
// enviado automaticamente pelo Vercel em toda invocação de cron quando a env
// var CRON_SECRET existe no projeto (docs oficiais de Cron Jobs). Falha
// fechada: sem CRON_SECRET configurado (>= 16 caracteres) o endpoint responde
// 503 e NÃO executa — nunca roda anonimamente.
//
// Fechamento em TRÊS fases, para nunca segurar o lock da sessão durante a
// chamada ao modelo nem durante o envio ao WhatsApp:
//   1. (lock)   valida o turno, carrega a sessão, prepara a chamada;
//   2. (sem lock) pergunta ao modelo;
//   3. (lock)   revalida (mensagem nova? humano assumiu?) e só então aplica o
//               resultado e consome o turno;
//   4. (sem lock) envia — assim o vínculo do ID da Meta com a mensagem pode
//               adquirir o lock normalmente (antes era um auto-deadlock que
//               deixava 79% das respostas sem status de entrega).
// ============================================================

import {
  getPendingBurstPhones,
  getBurstRecord,
  clearBurst,
  removeOrphanPending,
  recordBurstAttempt,
} from "../lib/agent-burst.js";
import { withSessionLock } from "../lib/redis-lock.js";
import { cronAuthStatus } from "../lib/auth/guard.js";
import { runShadowMaintenance } from "../lib/crm-shadow-write/maintenance.js";
import { deterministicHandoffTrigger } from "../lib/agent/handoff.js";
import { ACTORS, logEventNow, recordEvent } from "../lib/agent/events.js";
import {
  getRedis,
  loadSession,
  saveSession,
  dispatchAgentReply,
  prepareAgentCall,
  requestAgentDecision,
  applyAgentDecision,
  commitHandoff,
  pendingUserTurn,
  detectExplicitHumanRequest,
  planConversationalTurnV2,
  applyConversationalTurnV2,
  loadPendingTurnMediaV2,
  processRecoveredInbound,
} from "./webhook.js";
import { listRecoverableInbound, resumeInbound, listPendingForPhone } from "../lib/inbox.js";
import { runWithDeadline, INVOCATION_BUDGET_MS } from "../lib/deadline.js";
import { isConversationalV2Enabled } from "../lib/agent/v2/config.js";
import { ownershipFingerprint, deriveAttendanceState, publicReplyAllowed } from "../lib/agent/v2/attendance.js";
import { applyAiInitialColor } from "../lib/agent/card-color.js";
import { cycleClientTexts, pendingClientMessages } from "../lib/agent/v2/context.js";

// Turno que ficou pendente além disso (cron parado) não recebe resposta tardia
// com contexto velho: vai direto para a fila humana.
const STALE_BURST_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;
// Triagem sem atividade há mais que isto vira "Solicitação incompleta" (persistido aqui,
// com lock — antes o GET /api/queue gravava isso sem lock).
const TRIAGE_INACTIVE_MS = 5 * 60 * 1000;
const TRIAGE_SCAN_EVERY_S = 240;

export const SWEEP_HEARTBEAT_KEY = "crm-health:lastSweep";

/**
 * Fecha o turno pendente de UM telefone. Retorna o resultado:
 * "processed" | "not_due" | "orphan" | "already_handled" | "discarded" |
 * "stale_to_human" | "retry" | "escalated" | "nothing_to_answer"
 */
export async function closeBurstForPhone(redis, phone, now = Date.now()) {
  return closeBurst(redis, phone, now);
}

async function closeBurst(redis, phone, now) {
  // ── Fase 1 (lock): validar e preparar ──────────────────────────────────────
  const plan = await withSessionLock(redis, phone, async () => {
    const fresh = await getBurstRecord(redis, phone);
    if (!fresh) {
      await removeOrphanPending(redis, phone);
      return { kind: "orphan" };
    }
    if (fresh.dueAt > now) return { kind: "not_due" }; // uma mensagem nova estendeu o turno
    // A2: mensagem/mídia deste telefone ainda sendo processada (ex.: foto baixando/subindo ao R2): o agente não
    // pode concluir que "nenhuma imagem chegou". Espera; um registro preso por >90 s deixa de bloquear.
    if ((await listPendingForPhone(redis, phone, { now })).length) return { kind: "inbound_pending" };

    const session = await loadSession(phone);
    // V2: turno agrupado de conversa já encaminhada (aguardando a equipe) — vale
    // enquanto a IA ainda pode falar; se um atendente assumiu, vira irrelevante.
    const postHandoffTurn = Boolean(fresh.postHandoff) && session.handoffDone && isConversationalV2Enabled() &&
      publicReplyAllowed(deriveAttendanceState(session).state);
    if (session.handoffDone && !postHandoffTurn) {
      await clearBurst(redis, phone); // virou irrelevante (humano assumiu / PJ instantâneo)
      return { kind: "already_handled" };
    }
    if (postHandoffTurn && now - fresh.dueAt > STALE_BURST_MS) {
      await clearBurst(redis, phone); // já está na fila da equipe: só descarta a resposta tardia
      return { kind: "stale_to_human" };
    }

    // Cron parado: não responde tarde com contexto velho; a conversa vai para a fila humana.
    if (now - fresh.dueAt > STALE_BURST_MS) {
      await commitHandoff(phone, session, {
        reason: "atraso_assistente",
        trigger: "burst_stale",
        noMessage: true,
      });
      await clearBurst(redis, phone);
      logEventNow(phone, "burst_expired_to_human", { lateSeconds: Math.round((now - fresh.dueAt) / 1000) });
      return { kind: "stale_to_human" };
    }

    // Nada pendente do cliente (já respondido, ex.: retomada/reentrega): não gera outra resposta.
    if (isConversationalV2Enabled() && !pendingClientMessages(session).length) {
      await clearBurst(redis, phone);
      return { kind: "nothing_to_answer" };
    }
    if (isConversationalV2Enabled()) {
      // V2: o contexto é montado a partir desta mesma sessão, fora do lock (fase 2).
      return { kind: "run_v2", generation: fresh.generation, histLen: session.history.length, session, postHandoff: postHandoffTurn, events: fresh.events || [] };
    }

    const prep = await prepareAgentCall(phone, session, {});
    if (!prep.messages) {
      await clearBurst(redis, phone);
      return { kind: "nothing_to_answer" };
    }
    return {
      kind: "run",
      generation: fresh.generation,
      histLen: session.history.length,
      messages: prep.messages,
      effectiveText: prep.effectiveText,
      attempts: fresh.attempts || 0,
    };
  });
  if (plan.kind === "run_v2") return closeBurstV2(redis, phone, plan);
  if (plan.kind !== "run") return plan.kind;

  // ── Fase 2 (sem lock): modelo ──────────────────────────────────────────────
  let outcome;
  try {
    outcome = await requestAgentDecision(plan.messages);
  } catch (err) {
    const attempts = await recordBurstAttempt(redis, phone);
    console.error(`[BurstSweep] ⚠️ modelo falhou +${phone} (tentativa ${attempts}/${MAX_ATTEMPTS}): ${err.message}`);
    if (attempts < MAX_ATTEMPTS) return "retry"; // o turno continua pendente
    // Esgotou as tentativas: encaminha para a equipe (estado gravado antes do aviso).
    const escalated = await withSessionLock(redis, phone, async () => {
      const session = await loadSession(phone);
      if (session.handoffDone) { await clearBurst(redis, phone); return null; }
      const reply = await commitHandoff(phone, session, { reason: "erro_tecnico", trigger: "agent_unavailable" });
      await clearBurst(redis, phone);
      return reply;
    });
    if (escalated) await dispatchAgentReply(phone, escalated);
    return "escalated";
  }

  // ── Fase 3 (lock): revalidar e aplicar ────────────────────────────────────
  const applied = await withSessionLock(redis, phone, async () => {
    const rec = await getBurstRecord(redis, phone);
    if (!rec) return { discarded: "burst_gone" }; // consumido por outra invocação
    const session = await loadSession(phone);
    if (session.handoffDone) {
      await clearBurst(redis, phone);
      return { discarded: "already_handled" };
    }
    if (rec.generation !== plan.generation || session.history.length !== plan.histLen) {
      // Chegou mensagem nova durante a chamada ao modelo: a resposta ficou velha.
      return { discarded: "stale_result" };
    }

    await prepareAgentCall(phone, session, {}); // reaplica herança de clientType na sessão atual
    const turnText = pendingUserTurn(session).text;
    const forced = deterministicHandoffTrigger(turnText, { explicitHuman: detectExplicitHumanRequest(turnText) });
    const reply = await applyAgentDecision(phone, session, outcome, {
      effectiveText: plan.effectiveText,
      forcedTrigger: forced,
    });
    await clearBurst(redis, phone); // só depois de aplicado e gravado
    return { reply };
  });

  if (applied.discarded) {
    console.log(`[BurstSweep] ↩️ resultado descartado +${phone}: ${applied.discarded}`);
    return "discarded";
  }

  // ── Envio (sem lock) ──────────────────────────────────────────────────────
  if (applied.reply) await dispatchAgentReply(phone, applied.reply);
  return "processed";
}

/**
 * Fechamento do turno no agente conversacional V2: modelo FORA do lock; ações,
 * verificação e gravação DENTRO do lock, descartando o resultado se chegou
 * mensagem nova ou se um atendente assumiu durante a chamada.
 */
async function closeBurstV2(redis, phone, plan) {
  // Todas as fotos/PDFs do turno vão juntas com o texto (fora do lock, como a chamada ao modelo).
  const { mediaPayload, mediaReadable, mediaRefs, extractionFiles, extractionRefs, mediaOverflow } = await loadPendingTurnMediaV2(plan.session);
  const v2 = await planConversationalTurnV2(phone, plan.session, { mediaPayload, mediaReadable, mediaRefs, extractionFiles, extractionRefs, mediaOverflow, events: plan.events || [] });
  // B1: decisão inválida/truncada (sem decisão completa) é tratada como falha TEMPORÁRIA: o turno continua
  // pendente e é refeito na próxima passada; só ao esgotar as tentativas cai no encaminhamento de segurança.
  const noDecision = !v2.skipped && !v2.decision;
  // Pedido explícito de humano/reclamação/urgência: o encaminhamento não depende do modelo. Com a IA indisponível
  // ou sem decisão válida, encaminha na hora pelo gatilho determinístico (texto aprovado) — sem "problema técnico".
  if ((v2.error || noDecision) && !v2.skipped) {
    const pendingText = pendingUserTurn(plan.session).text;
    v2.forcedTrigger = deterministicHandoffTrigger(pendingText, { explicitHuman: detectExplicitHumanRequest(pendingText) });
  }
  if ((v2.error || noDecision) && !v2.forcedTrigger) {
    const attempts = await recordBurstAttempt(redis, phone);
    const why = v2.error ? v2.error.message : `decisão inválida (${v2.failure?.reason || "sem_ferramenta"})`;
    console.error(`[BurstSweep] ⚠️ modelo (V2) falhou +${phone} (tentativa ${attempts}/${MAX_ATTEMPTS}): ${why}`);
    if (attempts < MAX_ATTEMPTS) return "retry";
  }
  const applied = await withSessionLock(redis, phone, async () => {
    const rec = await getBurstRecord(redis, phone);
    if (!rec) return { discarded: "burst_gone" };
    const session = await loadSession(phone);
    if (session.handoffDone && !v2.error && !plan.postHandoff) {
      await clearBurst(redis, phone);
      return { discarded: "already_handled" };
    }
    if (rec.generation !== plan.generation || session.history.length !== plan.histLen) return { discarded: "stale_result" };
    // A2: chegou mensagem/mídia (ainda em processamento) durante a geração — o resultado é obsoleto.
    if ((await listPendingForPhone(redis, phone)).length) return { discarded: "inbound_pending" };
    if (ownershipFingerprint(session) !== v2.startedFingerprint) {
      await clearBurst(redis, phone);
      return { discarded: "ownership_changed" };
    }
    const reply = await applyConversationalTurnV2(phone, session, v2);
    await clearBurst(redis, phone);
    return { reply };
  });
  if (applied.discarded) {
    console.log(`[BurstSweep] ↩️ resultado V2 descartado +${phone}: ${applied.discarded}`);
    return "discarded";
  }
  if (applied.reply) await dispatchAgentReply(phone, applied.reply);
  return v2.error || noDecision ? "escalated" : "processed";
}

/**
 * Marca como "triagem_incompleta" as conversas ativas paradas há > 5 min.
 * Roda no máximo a cada ~4 min (SET NX), POR BAIXO do lock de cada sessão.
 */
async function markStaleTriage(redis, now) {
  const gate = await redis.set("crm-health:triageScanAt", String(now), "NX", "EX", TRIAGE_SCAN_EVERY_S);
  if (!gate) return 0;

  const keys = [];
  let cursor = "0";
  do {
    const [next, found] = await redis.scan(cursor, "MATCH", "sartec:*", "COUNT", 200);
    cursor = next;
    for (const k of found) {
      if (/^sartec:(archive|contact|feedback|burst|settings|metrics|pending_status|pipelineOrder)/.test(k)) continue;
      if (k.includes(":archive:") || k.includes(":contact:") || k.includes(":feedback:")) continue;
      keys.push(k);
    }
  } while (cursor !== "0");
  if (!keys.length) return 0;

  const values = await redis.mget(...keys);
  let marked = 0;
  for (let i = 0; i < keys.length && marked < 50; i++) {
    if (!values[i]) continue;
    let s;
    try { s = JSON.parse(values[i]); } catch { continue; }
    if (!Array.isArray(s.history) || !s.history.length) continue;
    if ((s.status || "ativo") !== "ativo" || s.handoffDone || s.outOfScopeOnly) continue;
    const last = s.lastActivityAt ? new Date(s.lastActivityAt).getTime() : null;
    if (!last || now - last <= TRIAGE_INACTIVE_MS) continue;
    if (!s.history.some((m) => m.role === "user")) continue;

    const phone = keys[i].replace("sartec:", "");
    try {
      await withSessionLock(redis, phone, async () => {
        const session = await loadSession(phone);
        // Reconfere por baixo do lock: pode ter havido handoff/atividade desde o MGET.
        if ((session.status || "ativo") !== "ativo" || session.handoffDone || session.outOfScopeOnly) return;
        const lastAct = session.lastActivityAt ? new Date(session.lastActivityAt).getTime() : null;
        if (!lastAct || Date.now() - lastAct <= TRIAGE_INACTIVE_MS) return;
        // V2.1.1: o agente perguntou se a pessoa queria incluir mais itens e ela não
        // respondeu — o pedido já organizado vai para a equipe (sem mensagem ao cliente).
        const pc = session.pendingConsolidation;
        if (pc && (pc.cycleId || null) === (session.cycleId || null)) {
          applyAiInitialColor(session, pc.cor_inicial, { clientMessages: cycleClientTexts(session) });
          delete session.pendingConsolidation;
          recordEvent(session, "consolidation_timeout", { actor: ACTORS.system(), rounds: pc.rounds || 0 });
          await commitHandoff(phone, session, {
            reason: pc.reason || "estoque_preco", trigger: "consolidation_timeout", noMessage: true,
            summary: session.agentSummary || undefined, items: session.agentItems || [],
          });
          marked++;
          return;
        }
        session.status = "triagem_incompleta";
        session.triageVisible = true;
        recordEvent(session, "triage_incomplete", { actor: ACTORS.system(), reason: "inactive_5min" });
        await saveSession(phone, session);
        marked++;
      }, { attempts: 4 });
    } catch (err) {
      console.error(`[BurstSweep] ⚠️ marcação de triagem +${phone}: ${err.message}`);
    }
  }
  return marked;
}

function sweepPasses() {
  const env = Number(process.env.BURST_SWEEP_PASSES);
  if (Number.isInteger(env) && env >= 1 && env <= 4) return env;
  // Na Vercel o cron dispara de 1 em 1 minuto; duas passadas por invocação
  // (t=0 e t=30s) reduzem à metade o atraso do desalinhamento com o relógio.
  return process.env.VERCEL ? 2 : 1;
}

function passGapMs() {
  const v = Number(process.env.BURST_SWEEP_PASS_GAP_MS);
  return Number.isFinite(v) && v >= 0 ? v : 30000;
}

/**
 * A1: retoma mensagens recebidas (gravadas no recebimento durável) cujo processamento foi interrompido
 * ou adiado (lock/Redis indisponível, função encerrada). Só mexe em registros sem posse ativa.
 */
export async function recoverInboundMessages(redis, { now = Date.now(), olderThanMs = Number(process.env.INBOX_RECOVERY_MIN_AGE_MS ?? 20000) } = {}) {
  const out = { resumed: 0, still_failing: 0, duplicates: 0, busy: 0 };
  const recs = await listRecoverableInbound(redis, { olderThanMs, now });
  for (const rec of recs) {
    try {
      const r = await resumeInbound(redis, rec, () => processRecoveredInbound(rec));
      if (r.status === "processed") out.resumed++;
      else if (r.status === "duplicate") out.duplicates++;
      else if (r.status === "in_progress") out.busy++;
      else out.still_failing++;
    } catch (err) {
      out.still_failing++;
      console.error(`[Inbox] ⚠️ retomada ${String(rec.id).slice(-8)}: ${err.message}`);
    }
  }
  return out;
}

async function runPass(redis) {
  const now = Date.now();
  let inbox = { resumed: 0, still_failing: 0, duplicates: 0, busy: 0 };
  try { inbox = await recoverInboundMessages(redis, { now }); }
  catch (err) { console.error(`[Inbox] ⚠️ varredura de recebimento: ${err.message}`); }
  const phones = await getPendingBurstPhones(redis);

  const counts = { processed: 0, skipped: 0, orphans: 0, stale: 0, retried: 0, discarded: 0 };
  const errors = [];

  for (const phone of phones) {
    try {
      const result = await closeBurst(redis, phone, now);
      if (result === "processed" || result === "escalated") counts.processed++;
      else if (result === "orphan") counts.orphans++;
      else if (result === "stale_to_human") counts.stale++;
      else if (result === "retry") counts.retried++;
      else if (result === "discarded") counts.discarded++;
      else counts.skipped++;
    } catch (err) {
      console.error(`[BurstSweep] ❌ +${phone}: ${err.message}`);
      errors.push({ phone, error: err.message });
      try { await recordBurstAttempt(redis, phone); } catch { /* best-effort */ }
    }
  }

  let triageMarked = 0;
  try { triageMarked = await markStaleTriage(redis, now); }
  catch (err) { console.error(`[BurstSweep] ⚠️ varredura de triagem: ${err.message}`); }

  // Heartbeat: permite ao painel avisar quando o cron para (foram 47 dias sem ninguém notar).
  try {
    await redis.set(
      SWEEP_HEARTBEAT_KEY,
      JSON.stringify({ at: now, pending: phones.length, ...counts, errors: errors.length, triageMarked, inbox }),
      "EX", 86400
    );
  } catch (err) {
    console.error(`[BurstSweep] ⚠️ heartbeat: ${err.message}`);
  }

  console.log(
    `[BurstSweep] ✅ pendentes=${phones.length} processados=${counts.processed} adiados=${counts.skipped}` +
    ` órfãos=${counts.orphans} atrasados=${counts.stale} novas_tentativas=${counts.retried}` +
    ` descartados=${counts.discarded} erros=${errors.length} triagem_marcada=${triageMarked}` +
    ` inbox_retomadas=${inbox.resumed} inbox_falhando=${inbox.still_failing}`
  );
  return { pending: phones.length, ...counts, errors, triageMarked };
}

// O prazo cobre as DUAS passadas (t=0 e t=30 s): a segunda não começa turnos que não cabem nos 60 s da função.
export default function handler(req, res) {
  return runWithDeadline(INVOCATION_BUDGET_MS, () => sweepHandler(req, res));
}

async function sweepHandler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }
  const auth = cronAuthStatus(req);
  if (auth === "unconfigured") {
    console.error("[BurstSweep] ❌ CRON_SECRET ausente/curto — execução bloqueada");
    return res.status(503).json({ error: "Cron não configurado" });
  }
  if (auth !== "ok") {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const redis = getRedis();
  // Dual-write (Gate F): drain da outbox em paralelo, com orçamento de tempo. Flags desligadas => null, sem nenhuma chamada.
  const shadowPromise = runShadowMaintenance(redis).catch(() => null);
  const passes = sweepPasses();
  let last = null;
  const errors = [];
  let pending = 0, processed = 0, skipped = 0;

  for (let p = 0; p < passes; p++) {
    if (p > 0) await new Promise((r) => setTimeout(r, passGapMs()));
    last = await runPass(redis);
    pending = Math.max(pending, last.pending);
    processed += last.processed;
    skipped += last.skipped;
    errors.push(...last.errors);
  }

  const shadow = await shadowPromise;
  return res.status(200).json({ ok: true, pending, processed, skipped, errors, passes, ...(shadow ? { shadow } : {}) });
}
