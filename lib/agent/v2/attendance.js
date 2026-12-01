// Estado operacional do atendimento, DERIVADO dos campos que já existem no CRM
// (nenhum estado novo é gravado). Fontes:
//   • status / handoffDone / resolvedAt         — fila e resolução (webhook, painel);
//   • activeAttendant + activeAttendantAt        — posse no painel: gravada ao abrir a
//     conversa, renovada por "touch" (vale 5 min), limpa ao fechar e regravada a cada
//     envio do atendente (api/active-attendant.js, api/send.js);
//   • mensagens sentByHuman do ciclo atual       — atuação real do atendente;
//   • currentCycleStartedAt / cycleStartedAt     — fronteira do ciclo.
//
// Estados:
//   triagem             — ainda não encaminhado: a IA conduz.
//   aguardando_atendente— encaminhado, ninguém assumiu: a IA compreende, registra e
//                         responde só quando agrega (pergunta, frustração, mudança de assunto).
//   atendente_conduzindo— alguém está com a conversa (posse fresca no painel OU resposta
//                         humana recente): NENHUMA resposta automática pública.
//   atendimento_pausado — um atendente respondeu neste ciclo, mas não há posse nem resposta
//                         há mais de HUMAN_ACTIVE_MS: a IA só fala diante de frustração ou
//                         pergunta direta, sem prometer nada em nome do atendente.
//   resolvido           — tratado pelo fluxo de retorno pós-resolução.

export const OWNERSHIP_FRESH_MS = 5 * 60 * 1000;   // mesmo prazo do "touch" do painel
export const HUMAN_ACTIVE_MS = 30 * 60 * 1000;     // resposta humana recente = conduzindo

export const ATTENDANCE_STATES = Object.freeze({
  TRIAGE: "triagem",
  WAITING: "aguardando_atendente",
  HUMAN_ACTIVE: "atendente_conduzindo",
  HUMAN_PAUSED: "atendimento_pausado",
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

  if (ownerFresh || humanRecent) return { ...base, state: ATTENDANCE_STATES.HUMAN_ACTIVE };
  if (humans.length > 0) return { ...base, state: ATTENDANCE_STATES.HUMAN_PAUSED };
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
  ]);
}

// O painel grava a posse (api/active-attendant.js) SEM o lock da sessão. Antes de
// gravar o turno, o webhook relê esses campos do Redis para não sobrescrevê-los.
export function mergeLiveOwnership(session, live) {
  if (!live) return false;
  const changed = (live.activeAttendant?.id || null) !== (session.activeAttendant?.id || null) ||
    (live.activeAttendantAt || null) !== (session.activeAttendantAt || null);
  session.activeAttendant = live.activeAttendant ?? null;
  session.activeAttendantAt = live.activeAttendantAt ?? null;
  return changed;
}
