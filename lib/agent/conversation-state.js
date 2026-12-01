// Transições de estado da conversa (retorno pós-resolução, novo ciclo,
// reabertura, triagem visível) — funções puras sobre o objeto de sessão.
// Nada aqui grava no Redis nem fala com o cliente.
import { sameSaoPauloDay } from "./clock.js";
import { ACTORS, newCycleId, recordEvent } from "./events.js";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
export const MAX_PREVIOUS_CYCLES = 10;

/**
 * "continuation" — resolvido há < 6h no MESMO DIA em São Paulo
 * "new_cycle"    — resolvido há ≥ 6h ou em outro dia (São Paulo)
 * null           — sessão não está resolvida
 *
 * A comparação de dia usa America/Sao_Paulo. Antes usava a data UTC, que vira
 * às 21h de Brasília: uma conversa resolvida às 22h e retomada às 23h do
 * mesmo dia operacional era tratada como "outro dia".
 */
export function getResolvedReturnMode(session, now = new Date()) {
  if (session.status !== "resolvido") return null;
  if (!session.resolvedAt) return "new_cycle";

  const resolvedMs = new Date(session.resolvedAt).getTime();
  if (Number.isNaN(resolvedMs)) return "new_cycle";
  const diffMs = now.getTime() - resolvedMs;
  if (diffMs < SIX_HOURS_MS && sameSaoPauloDay(session.resolvedAt, now)) return "continuation";
  return "new_cycle";
}

// Guarda o que o ciclo anterior tinha (nada do atendimento passado é perdido
// quando um novo ciclo começa).
function snapshotCycle(session) {
  return {
    cycleId: session.cycleId || null,
    startedAt: session.currentCycleStartedAt || session.cycleStartedAt || null,
    handoffAt: session.handoffAt || null,
    resolvedAt: session.resolvedAt || null,
    status: session.status || null,
    pipelineStatus: session.pipelineStatus || null,
    demandType: session.demandType || null,
    cardTitle: session.cardTitle || "",
    agentSummary: session.agentSummary || null,
    briefing: session.briefing || null,
    handoffReason: session.handoffReason || null,
    activeAttendant: session.activeAttendant || null,
    priorityManual: session.priorityManual || null,
    dataLimite: session.dataLimite || null,
    formaEntrega: session.formaEntrega || null,
    endereco: session.endereco || null,
    observacoes: session.observacoes || null,
    escola: session.escola || null,
    serie: session.serie || null,
    schoolList: session.schoolList || null,
    historyLength: Array.isArray(session.history) ? session.history.length : 0,
  };
}

/**
 * Reseta campos operacionais para um novo ciclo de atendimento.
 * history é preservado; os dados do ciclo anterior vão para previousCycles.
 * A conversa passa a ficar VISÍVEL no painel como "em triagem · retorno".
 */
export function resetToNewCycle(session, now = new Date(), { visible = true } = {}) {
  const previous = snapshotCycle(session);
  if (!Array.isArray(session.previousCycles)) session.previousCycles = [];
  session.previousCycles.push(previous);
  if (session.previousCycles.length > MAX_PREVIOUS_CYCLES) {
    session.previousCycles.splice(0, session.previousCycles.length - MAX_PREVIOUS_CYCLES);
  }

  // Novo ciclo volta ao painel do perfil comercial (a transferência era do ciclo anterior).
  delete session.panelType;
  session.previousResolvedAt    = session.resolvedAt || null;
  session.currentCycleStartedAt = now.toISOString();
  session.cycleId               = newCycleId();
  session.cycleStartedAt        = now.toISOString();
  session.cycleSeq              = 0;
  session.returning             = {
    previousCycleId: previous.cycleId,
    previousResolvedAt: previous.resolvedAt,
    startedAt: now.toISOString(),
  };
  session.handoffDone           = false;
  session.postHandoffReplySent  = false;
  session.handoffAt             = null;
  session.handoff               = null;
  session.handoffReason         = null;
  session.handoffPriority       = null;
  session.agentSummary          = null;
  session.agentItems            = null;
  session.briefing              = null;
  session.resolvedAt            = null;
  session.status                = "ativo";
  session.pipelineStatus        = "novo";
  session.cardTitle             = "";
  session.demandType            = "outro";
  session.priorityManual        = null;
  session.dataLimite            = null;
  session.formaEntrega          = null;
  session.endereco              = null;
  session.observacoes           = null;
  session.escola                = null;
  session.serie                 = null;
  session.schoolList            = null;
  session.templateWaitingReply  = false;
  session.lastTemplateType      = null;
  session.audioCount            = 0;
  session.firstHumanReplyAt     = null;
  session.triageVisible         = Boolean(visible);

  recordEvent(session, "cycle_started", {
    actor: ACTORS.client(),
    returning: true,
    previousCycleId: previous.cycleId,
  }, now);
  if (visible) {
    recordEvent(session, "triage_visible", {
      actor: ACTORS.system(),
      reason: "returning_client",
    }, now);
  }
  return session;
}

/**
 * Reabre uma conversa resolvida para o atendimento humano (continuação,
 * problema, pagamento, urgência…). Sem mensagem ao cliente — quem decide
 * responder é o chamador.
 */
export function reopenForHuman(session, now = new Date(), { reason = "client_message", silent = true, fromStatus = null } = {}) {
  const prev = fromStatus || session.status || null;
  session.status               = "aguardando_humano";
  session.pipelineStatus       = "novo";
  session.previousResolvedAt   = session.resolvedAt || session.previousResolvedAt || null;
  session.resolvedAt           = null;
  session.handoffDone          = true;
  session.postHandoffReplySent = Boolean(silent);
  session.handoffAt            = now.toISOString(); // novo período de espera na fila
  session.triageVisible        = false;
  session.reopenedAt           = now.toISOString();
  recordEvent(session, "reopened", {
    actor: ACTORS.client(),
    reason,
    from: prev,
    to: "aguardando_humano",
  }, now);
  recordEvent(session, "queue_entered", {
    actor: ACTORS.system(),
    status: "aguardando_humano",
    pipelineStatus: session.pipelineStatus,
  }, now);
  return session;
}

/**
 * Torna a triagem em andamento visível no painel (coluna "Novo", selo
 * "Em triagem") assim que o cliente disse algo de substantivo.
 */
export function markTriageVisible(session, now = new Date(), reason = "client_request") {
  if (session.handoffDone || session.status === "resolvido") return false;
  if (session.triageVisible) return false;
  session.triageVisible = true;
  session.triageStartedAt = session.triageStartedAt || now.toISOString();
  recordEvent(session, "triage_visible", { actor: ACTORS.system(), reason }, now);
  return true;
}
