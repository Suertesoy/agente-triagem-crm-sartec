// Cliente conhecido que volta só com uma saudação — funções puras.
//
// Quando a pessoa manda apenas "oi", já falou com a loja nos últimos 30 dias e
// o setor anterior (PF/PJ) está identificado e disponível, o atendimento vai
// direto para esse setor com UMA frase curta (sem reapresentação, sem
// instruções de envio, sem pedido de CNPJ).
//
// Nada aqui grava no Redis nem fala com o cliente; quem decide e envia é o
// webhook, depois de gravar o encaminhamento.
import { normalizeForMatch } from "./approved-replies.js";

export const RETURN_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

// ─── Saudação pura ───────────────────────────────────────────────────────────
const GREETING_WORDS = new Set([
  "oi", "oii", "oiii", "oie", "ola", "hey", "hi", "hello", "opa", "eae", "salve", "fala",
  "bom", "boa", "boas", "dia", "tarde", "noite", "tudo", "td", "bem", "e", "ai", "ei",
  "sartec", "pessoal", "gente",
]);
const GREETING_CORE = new Set(["oi", "oii", "oiii", "oie", "ola", "hey", "hi", "hello", "opa", "eae", "ai", "salve", "fala", "bom", "boa", "boas", "tudo", "td"]);

/** true só se a mensagem inteira é cumprimento ("oi", "bom dia, tudo bem?", "olá!"…). */
export function isGreetingOnly(text) {
  if (typeof text !== "string") return false;
  const cleaned = normalizeForMatch(text).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false; // só emoji/pontuação não é saudação textual
  const words = cleaned.split(" ");
  if (words.length > 6) return false;
  if (!words.every((w) => GREETING_WORDS.has(w))) return false;
  return words.some((w) => GREETING_CORE.has(w));
}

// ─── Histórico anterior à mensagem recebida agora ────────────────────────────
function entryTime(entry) {
  const t = entry?.createdAt ? new Date(entry.createdAt).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}

// Mensagem que prova contato REAL: do cliente ou de atendente humano.
// Mensagens automáticas da loja (bot, templates, avisos) não contam.
function isRealContact(entry) {
  if (!entry) return false;
  if (entry.role === "user") return entry.messageType !== "reaction_event";
  if (entry.role === "assistant") return entry.sentByHuman === true;
  return false;
}

/**
 * Último contato real (cliente ou humano) ANTES de `now`.
 * → { at: ms|null, recent: boolean }
 */
export function lastRealContact(history, now = new Date(), windowDays = RETURN_WINDOW_DAYS) {
  const nowMs = now.getTime();
  let last = null;
  for (const entry of Array.isArray(history) ? history : []) {
    if (!isRealContact(entry)) continue;
    const t = entryTime(entry);
    if (t === null || t >= nowMs) continue; // futuro/igual a agora = a própria mensagem atual
    if (last === null || t > last) last = t;
  }
  return { at: last, recent: last !== null && nowMs - last <= windowDays * DAY_MS };
}

// A equipe já atendeu essa pessoa? (handoff anterior ou resposta humana)
export function hadPriorAttendance(session) {
  if (!session) return false;
  if (session.handoffAt || session.handoff || session.status === "resolvido") return true;
  if (Array.isArray(session.previousCycles) && session.previousCycles.some((c) => c?.handoffAt)) return true;
  return Array.isArray(session.history) && session.history.some((m) => m?.role === "assistant" && m.sentByHuman === true);
}

// Última atividade de qualquer tipo (inclui avisos automáticos): protege uma triagem em andamento.
function lastAnyActivity(history, nowMs) {
  let last = null;
  for (const entry of Array.isArray(history) ? history : []) {
    if (entry?.messageType === "internal_note" || entry?.role === "system") continue;
    const t = entryTime(entry);
    if (t === null || t >= nowMs) continue;
    if (last === null || t > last) last = t;
  }
  return last;
}

/** Setor anterior: o da sessão e, na falta, o do contato. */
export function previousSector(session, contactClientType = null) {
  const s = session?.clientType;
  if (s === "pf" || s === "pj") return s;
  return contactClientType === "pf" || contactClientType === "pj" ? contactClientType : null;
}

/** Disponibilidade do setor. PJ pausa no almoço (modo almoço PJ); PF não tem pausa. */
export function sectorAvailable(sector, { pjLunchEnabled = false } = {}) {
  if (sector === "pj") return !pjLunchEnabled;
  if (sector === "pf") return true;
  return false;
}

/**
 * Decide se a saudação deve virar "retorno de cliente conhecido".
 *   text           — mensagem recebida agora
 *   session        — sessão ANTES de registrar a mensagem atual
 *   resolvedMode   — "new_cycle" quando a conversa estava resolvida e abriu novo ciclo
 * → { eligible, reason, sector? }
 */
export function assessReturningGreeting({
  text, session, now = new Date(), contactClientType = null, pjLunchEnabled = false, resolvedMode = null,
}) {
  if (!isGreetingOnly(text)) return { eligible: false, reason: "not_greeting_only" };
  if (!session || session.handoffDone) return { eligible: false, reason: "already_with_human" };

  const contact = lastRealContact(session.history, now);
  if (!contact.recent) return { eligible: false, reason: contact.at === null ? "no_previous_contact" : "outside_30_days" };

  if (!hadPriorAttendance(session)) return { eligible: false, reason: "never_attended" };

  // Triagem em andamento (mensagem do bot/cliente há pouco): não é um "retorno".
  // Conversa que acabou de ser reaberta como novo ciclo (resolvedMode) já passou pela regra de 6h/dia.
  if (resolvedMode !== "new_cycle") {
    const lastAny = lastAnyActivity(session.history, now.getTime());
    if (lastAny !== null && now.getTime() - lastAny < SIX_HOURS_MS) return { eligible: false, reason: "conversation_in_progress" };
  }

  const sector = previousSector(session, contactClientType);
  if (!sector) return { eligible: false, reason: "sector_unknown" };
  if (!sectorAvailable(sector, { pjLunchEnabled })) return { eligible: false, reason: "sector_unavailable", sector };

  return { eligible: true, reason: "returning_greeting", sector, lastContactAt: new Date(contact.at).toISOString() };
}
