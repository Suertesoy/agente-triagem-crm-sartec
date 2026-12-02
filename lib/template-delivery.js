// Entrega de templates: transições de estado e pendência operacional derivada.
//
// Duas ideias separadas:
//  1. STATUS HISTÓRICO de entrega (sent/delivered/read/failed): fica gravado na mensagem e em
//     session.lastTemplate* e NUNCA é apagado por esta lógica.
//  2. PENDÊNCIA OPERACIONAL ATIVA (templateFailureActive): derivada, só leitura. Um template que falhou
//     deixa de ser pendência quando há PROVA de que a comunicação foi restabelecida — não pelo relógio.
//
// Módulo puro (sem Redis, sem I/O): usado pelo webhook, pelo envio de template e pelas APIs de leitura.

export const DELIVERY_RANK = { accepted: 0, sent: 1, delivered: 2, read: 3 };

const RESUME_TYPE = "attendance_resume";

const ms = (v) => {
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

// Mensagem de template COMERCIAL do CRM (a avaliação do pós-venda tem estado próprio no registro de feedback).
export function isTemplateMessage(msg) {
  if (!msg || msg.postSaleReview) return false;
  return msg.messageType === "template" || msg.sentByTemplate === true;
}

export function normalizeMetaStatusError(errors) {
  if (!errors?.length) return null;
  const e = errors[0];
  const code = e?.code ?? null;
  const title = e?.title ?? null;
  const message = e?.message ?? null;
  const details = e?.error_data?.details ?? null;
  if (!code && !title && !message && !details) return null;
  return { code, title, message, details };
}

// ── Transições de estado ──────────────────────────────────────────────────

// Regras (valem para a mensagem e para a sessão):
//  - nunca rebaixa (read → delivered, delivered → sent);
//  - `failed` nunca sobrescreve delivered/read (a Meta não entrega e falha a mesma mensagem; evento fora de ordem);
//  - repetir o mesmo status é no-op (webhook duplicado);
//  - depois de `failed`, só delivered/read (prova de entrega) revertem; `sent`/`accepted` atrasados não.
function nextStatus(current, incoming) {
  if (incoming === "failed") {
    if (current === "failed" || current === "delivered" || current === "read") return null;
    return "failed";
  }
  const inRank = DELIVERY_RANK[incoming];
  if (inRank === undefined) return null;
  if (current === "failed") return inRank >= DELIVERY_RANK.delivered ? incoming : null;
  const curRank = DELIVERY_RANK[current] ?? 0;
  return inRank > curRank ? incoming : null;
}

// Aplica o status a UMA mensagem do histórico. Retorna true se mudou algo.
export function applyStatusToMessage(msg, status, statusAt, errors) {
  const next = nextStatus(msg.deliveryStatus, status);
  if (!next) return false;
  msg.deliveryStatus = next;
  msg.deliveryStatusAt = statusAt;
  msg.deliveryError = next === "failed" ? (errors?.length && errors[0]?.title) || "Falha na entrega" : null;
  return true;
}

// O template é o ATUAL da sessão? Pelo ID Meta; em sessões legadas sem lastTemplateMessageId,
// só se for o template mais recente do histórico.
export function isCurrentTemplate(session, msgId) {
  if (session.lastTemplateMessageId) return session.lastTemplateMessageId === msgId;
  const history = Array.isArray(session.history) ? session.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (isTemplateMessage(history[i])) return history[i].metaMessageId === msgId;
  }
  return false;
}

// Aplica o status ao nível da SESSÃO (session.lastTemplate*). Só o template atual conta: o evento de um
// template antigo, mesmo chegando depois, atualiza apenas a mensagem dele. `msg` pode ser null (mensagem
// ainda não gravada no histórico): vale então o lastTemplateMessageId.
export function applyTemplateSessionStatus(session, msg, msgId, status, statusAt, errors) {
  if (msg && !isTemplateMessage(msg)) return false;
  if (!msg && session.lastTemplateMessageId !== msgId) return false;
  if (!isCurrentTemplate(session, msgId)) return false;

  const next = nextStatus(session.lastTemplateDeliveryStatus, status);
  if (!next) return false;

  session.lastTemplateDeliveryStatus = next;
  session.lastTemplateStatusAt = statusAt;
  session.lastTemplateError = next === "failed" ? normalizeMetaStatusError(errors) : null;
  if (next === "failed") {
    // Libera a UI: a janela passa a "closed" em vez de "waiting_template_reply".
    session.templateWaitingReply = false;
    session.templateSentAt = null;
  }
  return true;
}

export function getFriendlyTemplateErrorText(err) {
  if (!err) return null;
  let raw = null;
  if (typeof err === "string") raw = err;
  else if (typeof err === "object") raw = err.details || err.message || err.title || null;
  if (!raw) return null;
  const lower = String(raw).toLowerCase();
  if (lower.includes("recipient") && lower.includes("not registered")) return "este número não parece estar registrado no WhatsApp.";
  if (lower.includes("does not exist") || (lower.includes("invalid") && lower.includes("wa"))) return "número inválido ou indisponível para WhatsApp.";
  if (lower.includes("template") && (lower.includes("not found") || lower.includes("blocked"))) return "template não encontrado ou bloqueado na Meta.";
  if (lower.includes("rate limit") || lower.includes("too many")) return "limite de envios da Meta atingido. Aguarde alguns minutos.";
  const s = String(raw);
  return s.length > 80 ? s.slice(0, 80) + "…" : s;
}

// Registra no histórico o evento "template_status: failed" (uma vez por mensagem). Preserva o registro da falha.
export function injectFailedTemplateEvent(session, msgId, statusAt, errors) {
  if (!session.history) session.history = [];
  const history = session.history;
  const templateMsg = history.find((m) => m.metaMessageId === msgId);
  const isTemplate = (templateMsg && (templateMsg.messageType === "template" || templateMsg.sentByTemplate)) ||
    session.lastTemplateMessageId === msgId;
  if (!isTemplate) return false;
  if (history.some((m) => m.messageType === "template_status" && m.templateStatus === "failed" && m.relatedMessageId === msgId)) return false;

  const normErr = normalizeMetaStatusError(errors);
  const friendlyErr = getFriendlyTemplateErrorText(normErr);
  history.push({
    role: "system",
    content: "Falha na entrega do template. Motivo: " + (friendlyErr || "erro desconhecido"),
    messageType: "template_status",
    templateStatus: "failed",
    templateType: (templateMsg && templateMsg.templateType) || session.lastTemplateType || null,
    templateName: (templateMsg && templateMsg.templateName) || session.lastTemplateName || null,
    relatedMessageId: msgId,
    deliveryError: friendlyErr || (normErr ? (normErr.details || normErr.message || normErr.title) : null) || "Falha na entrega",
    createdAt: statusAt || new Date().toISOString(),
  });
  return true;
}

// ── Pendência operacional derivada ───────────────────────────────────────

// Finalidade do template que falhou. Sessões legadas perdem session.lastTemplateType (o novo ciclo zera o
// campo); então recorre-se à mensagem de origem e, por fim, ao nome do template.
export function resolveTemplateType(session, origin) {
  const direct = origin?.templateType || session.lastTemplateType;
  if (direct) return direct;
  const name = String(session.lastTemplateName || origin?.templateName || "");
  const resumeName = process.env.TEMPLATE_ATTENDANCE_RESUME_NAME;
  if (name && ((resumeName && name === resumeName) || /^retomar_atendimento/i.test(name))) return RESUME_TYPE;
  return null;
}

const INACTIVE = Object.freeze({
  templateFailureActive: false,
  templateFailureHistorical: false,
  templateFailureResolvedBy: null,
  templateFailureResolvedAt: null,
});

// Estado derivado (somente leitura) da falha do ÚLTIMO template.
//   templateFailureHistorical: o último template falhou (o registro segue em lastTemplate*).
//   templateFailureActive: ainda é pendência operacional — não há prova de comunicação restabelecida.
//   templateFailureResolvedBy: "client_replied" | "message_delivered" quando foi superada.
//
// Para templates de RETOMADA (attendance_resume) o objetivo é reabrir a comunicação: resposta do cliente ou
// uma mensagem da equipe entregue/lida depois da falha provam a recuperação. Para os demais (orçamento,
// prospecção) o conteúdo é o objetivo: nada além de um novo template entregue o substitui, e isso já troca
// o status da sessão. Sem tipo identificável ou sem data da falha, não há prova: a falha segue ativa.
export function deriveTemplateFailure(session) {
  if (!session || session.lastTemplateDeliveryStatus !== "failed") return { ...INACTIVE };
  const base = { ...INACTIVE, templateFailureHistorical: true, templateFailureActive: true };

  const history = Array.isArray(session.history) ? session.history : [];
  const originId = session.lastTemplateMessageId || null;
  const origin = originId ? history.find((m) => m.metaMessageId === originId) : null;

  if (resolveTemplateType(session, origin) !== RESUME_TYPE) return base;

  let failedAt = ms(session.lastTemplateStatusAt);
  if (!Number.isFinite(failedAt)) failedAt = ms(origin?.deliveryStatusAt);
  if (!Number.isFinite(failedAt)) failedAt = ms(origin?.createdAt);
  if (!Number.isFinite(failedAt)) return base;

  // 1. O cliente escreveu depois da falha (também cobre histórico aparado).
  let clientAt = ms(session.lastUserMessageAt);
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m?.role === "user") {
      const t = ms(m.createdAt);
      if (Number.isFinite(t) && (!Number.isFinite(clientAt) || t > clientAt)) clientAt = t;
      break;
    }
  }
  if (Number.isFinite(clientAt) && clientAt > failedAt) {
    return { ...base, templateFailureActive: false, templateFailureResolvedBy: "client_replied", templateFailureResolvedAt: new Date(clientAt).toISOString() };
  }

  // 2. Uma mensagem da equipe/agente (ou outro template) foi entregue/lida depois da falha.
  let deliveredAt = NaN;
  for (const m of history) {
    if (!m || m.metaMessageId === originId) continue;
    if (m.role === "user" || m.messageType === "template_status" || m.messageType === "internal_note") continue;
    if (m.deliveryStatus !== "delivered" && m.deliveryStatus !== "read") continue;
    const t = ms(m.deliveryStatusAt) || ms(m.createdAt);
    if (Number.isFinite(t) && t > failedAt && (!Number.isFinite(deliveredAt) || t < deliveredAt)) deliveredAt = t;
  }
  if (Number.isFinite(deliveredAt)) {
    return { ...base, templateFailureActive: false, templateFailureResolvedBy: "message_delivered", templateFailureResolvedAt: new Date(deliveredAt).toISOString() };
  }

  return base;
}
