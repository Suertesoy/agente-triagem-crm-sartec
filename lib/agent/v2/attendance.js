// Estado operacional do atendimento, DERIVADO dos campos que já existem no CRM
// (nenhum estado novo é gravado). Fontes:
//   • status / handoffDone / resolvedAt         — fila e resolução (webhook, painel);
//   • activeAttendant + activeAttendantAt        — posse no painel: gravada ao abrir a
//     conversa, renovada por "touch" (vale 5 min), limpa ao fechar e regravada a cada
//     envio do atendente (api/active-attendant.js, api/send.js);
//   • mensagens sentByHuman do ciclo atual       — atuação real do atendente;
//   • currentCycleStartedAt / cycleStartedAt     — fronteira do ciclo.
//
//   • session.humanOwnership { cycleId, attendantId, attendantName, assumedAt,
//     releasedAt } — V2.1.1: gravado ao clicar "Assumir atendimento" e ao
//     clicar "Liberar atendimento" (api/active-attendant.js).
//
// Estados (V2.1.1 — a posse humana NÃO expira por tempo):
//   triagem              — ainda não encaminhado: a IA conduz.
//   aguardando_atendente — encaminhado, ninguém assumiu neste ciclo: a IA compreende,
//                          registra e responde só quando agrega.
//   atendente_conduzindo — conversa ASSUMIDA neste ciclo (botão "Assumir atendimento",
//                          resposta de um atendente ou posse fresca no painel). Vale
//                          até o atendimento ser resolvido ou o atendente LIBERAR —
//                          um orçamento pode levar horas. NENHUMA resposta pública.
//   devolvida_ao_agente  — o atendente clicou "Liberar atendimento" depois de assumir:
//                          a conversa continua na fila; a IA volta a poder responder
//                          como em aguardando_atendente. Nova resposta ou novo
//                          "Assumir" volta a ser atendente_conduzindo.
//   resolvido            — tratado pelo fluxo de retorno pós-resolução.
//
// atendimento_pausado (posse expirada após 30 min) foi extinto: a IA reassumia
// conversas que ainda estavam com um atendente.

export const OWNERSHIP_FRESH_MS = 5 * 60 * 1000;   // mesmo prazo do "touch" do painel
export const HUMAN_ACTIVE_MS = 30 * 60 * 1000;     // só informativo (contexto); NÃO devolve a conversa à IA

export const ATTENDANCE_STATES = Object.freeze({
  TRIAGE: "triagem",
  WAITING: "aguardando_atendente",
  HUMAN_ACTIVE: "atendente_conduzindo",
  HUMAN_PAUSED: "atendimento_pausado", // extinto na V2.1.1 (mantido só por compatibilidade de leitura)
  RETURNED: "devolvida_ao_agente",
  RESOLVED: "resolvido",
});

const ms = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };

export function currentCycleStart(session) {
  return session?.currentCycleStartedAt || session?.cycleStartedAt || null;
}

export function humanMessagesInCycle(session) {
  const start = ms(currentCycleStart(session));
  return (session?.history || []).filter((m) =>
    m.role === "assistant" && m.sentByHuman && (start == null || (ms(m.createdAt) ?? 0) >= start));
}

export function deriveAttendanceState(session, now = new Date()) {
  const nowMs = now.getTime();
  if (!session) return { state: ATTENDANCE_STATES.TRIAGE };
  if (session.status === "resolvido") return { state: ATTENDANCE_STATES.RESOLVED };

  const owner = session.activeAttendant || null;
  const ownerAt = ms(session.activeAttendantAt);
  const ownerFresh = Boolean(owner && ownerAt != null && nowMs - ownerAt < OWNERSHIP_FRESH_MS);

  const humans = humanMessagesInCycle(session);
  const lastHuman = humans.at(-1) || null;
  const lastHumanAt = ms(lastHuman?.createdAt);
  const humanRecent = lastHumanAt != null && nowMs - lastHumanAt < HUMAN_ACTIVE_MS;

  const base = {
    ownerName: owner?.name || null,
    ownerFresh,
    humanRepliesInCycle: humans.length,
    lastHumanAt: lastHuman?.createdAt || null,
    lastHumanName: lastHuman?.attendantName || null,
    handoffAt: session.handoffAt || null,
    handoffReason: session.handoffReason || null,
  };

  // Posse do ciclo: última vez que alguém ASSUMIU (resposta humana ou botão) × liberação.
  const own = session.humanOwnership && (session.humanOwnership.cycleId || null) === (session.cycleId || null) ? session.humanOwnership : null;
  const assumedAt = ms(own?.assumedAt);
  const releasedAt = ms(own?.releasedAt);
  const lastClaim = Math.max(lastHumanAt ?? -Infinity, assumedAt ?? -Infinity);
  const claimed = Number.isFinite(lastClaim);
  const released = claimed && releasedAt != null && releasedAt >= lastClaim;
  base.humanRecent = humanRecent;
  base.assumedBy = own?.attendantName || null;

  if (ownerFresh) return { ...base, state: ATTENDANCE_STATES.HUMAN_ACTIVE };
  if (claimed && !released) return { ...base, state: ATTENDANCE_STATES.HUMAN_ACTIVE };
  if (released) return { ...base, state: ATTENDANCE_STATES.RETURNED };
  if (session.handoffDone) return { ...base, state: ATTENDANCE_STATES.WAITING };
  return { ...base, state: ATTENDANCE_STATES.TRIAGE };
}

// A IA pode enviar mensagem pública neste estado?
export function publicReplyAllowed(state) {
  return state !== ATTENDANCE_STATES.HUMAN_ACTIVE && state !== ATTENDANCE_STATES.RESOLVED;
}

// Assinatura do "quem está atendendo" usada para detectar corrida entre o início
// do turno da IA e o envio: se mudou, a resposta é descartada. Não inclui o
// status (o próprio encaminhamento feito pela IA o altera).
export function ownershipFingerprint(session) {
  const humans = (session?.history || []).filter((m) => m.role === "assistant" && m.sentByHuman);
  return JSON.stringify([
    session?.activeAttendant?.id || null,
    session?.activeAttendantAt || null,
    humans.length,
    session?.humanOwnership?.assumedAt || null,
    session?.humanOwnership?.releasedAt || null,
  ]);
}

/** "Assumir atendimento": marca a posse do ciclo (persistente até liberar/resolver). */
export function markAssumed(session, attendant, now = new Date()) {
  session.humanOwnership = {
    cycleId: session.cycleId || null, attendantId: attendant?.id || null, attendantName: attendant?.name || null,
    assumedAt: now.toISOString(), releasedAt: null,
  };
  return session.humanOwnership;
}

/** "Liberar atendimento": devolve a conversa ao agente (só se havia posse no ciclo). */
export function markReleased(session, now = new Date()) {
  const own = session.humanOwnership && (session.humanOwnership.cycleId || null) === (session.cycleId || null) ? session.humanOwnership : null;
  const hadHuman = humanMessagesInCycle(session).length > 0;
  if (!own && !hadHuman) return null;
  session.humanOwnership = { ...(own || { cycleId: session.cycleId || null, attendantId: null, attendantName: null, assumedAt: null }), releasedAt: now.toISOString() };
  return session.humanOwnership;
}

// O painel grava a posse (api/active-attendant.js) SEM o lock da sessão. Antes de
// gravar o turno, o webhook relê esses campos do Redis para não sobrescrevê-los.
export function mergeLiveOwnership(session, live) {
  if (!live) return false;
  const changed = (live.activeAttendant?.id || null) !== (session.activeAttendant?.id || null) ||
    (live.activeAttendantAt || null) !== (session.activeAttendantAt || null) ||
    JSON.stringify(live.humanOwnership || null) !== JSON.stringify(session.humanOwnership || null);
  session.activeAttendant = live.activeAttendant ?? null;
  session.activeAttendantAt = live.activeAttendantAt ?? null;
  session.humanOwnership = live.humanOwnership ?? null;
  return changed;
}
