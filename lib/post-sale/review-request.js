// ============================================================
// Sartec Papelaria — Pós-venda manual: solicitação de avaliação no Google
//
// Camada pura (sem Redis, sem rede): configuração, elegibilidade, estados
// derivados para o painel, classificação das falhas da Meta e payload do
// template. Quem grava e envia é lib/post-sale/review-service.js + api/post-sale.js.
//
// Princípios (decisão de produto):
//   • nada é disparado automaticamente — o agendamento do Gate 1 (próximo dia
//     útil às 10h) só decide quando a oportunidade entra em "pendente";
//   • elegibilidade = atendimento humano no ciclo; nunca sentimento,
//     satisfação presumida ou IA (sem review gating);
//   • uma solicitação por resolução + bloqueio por CONTATO (intervalo, envio
//     em andamento/indeterminado, restrição da Meta) + preferência do contato
//     (recusa e autorização de mensagens de marketing), que não expira.
// ============================================================

export const REVIEW_KIND = "google_review_request";
export const REVIEW_TEMPLATE_TYPE = "google_review_request";
export const REVIEW_LABEL = "Avaliação no Google";

// Estados do ciclo de vida da solicitação (independente do pipeline comercial).
export const REVIEW_STATES = Object.freeze({
  NOT_ELIGIBLE: "not_eligible", // bloqueado (motivo em `reason`)
  SCHEDULED:    "scheduled",    // legado: a visão não emite mais (pós-venda disponível logo após resolver)
  PENDING:      "pending",      // resolução elegível — ação disponível imediatamente
  SENDING:      "sending",      // reservado / em processamento
  REQUESTED:    "requested",    // aceito pela Meta (≠ entregue, ≠ avaliado)
  FAILED:       "failed",       // falha confirmada (nova tentativa conforme a categoria)
  UNKNOWN:      "unknown",      // resultado indeterminado — bloqueado, sem reenvio
  DISMISSED:    "dismissed",    // dispensado com motivo operacional
});

// Reserva "sending" mais velha que isso (processo congelado, falha de
// persistência após a Meta aceitar…) passa a ser tratada como indeterminada —
// nunca como "não enviada".
export const SENDING_STALE_MS = 2 * 60 * 1000;

// Janela em que uma resposta do cliente é lida no contexto da avaliação.
export const REVIEW_REPLY_CONTEXT_MS = 7 * 24 * 60 * 60 * 1000;

// Motivos operacionais para dispensar. Lista fechada de propósito: nenhum
// motivo ligado a satisfação/insatisfação (dispensar não é filtro de avaliação).
// "opt_out" também grava a PREFERÊNCIA do contato (permanente, ver review-service).
export const DISMISS_REASONS = Object.freeze({
  opt_out:       "Cliente pediu para não receber solicitações de avaliação",
  wrong_contact: "Número incorreto ou não é cliente",
  internal_test: "Conversa interna ou de teste",
  duplicate:     "Atendimento duplicado",
  other_channel: "Avaliação já solicitada por outro canal",
});

// Origem de uma autorização (opt-in) de mensagens de marketing registrada pela
// equipe. A existência de um atendimento NUNCA é tratada como autorização.
export const CONSENT_SOURCES = Object.freeze({
  whatsapp_conversation: "Cliente autorizou por escrito nesta conversa do WhatsApp",
  in_person:             "Cliente autorizou presencialmente ou por telefone",
  signup_form:           "Cadastro/formulário com autorização registrada",
});

// Escopo da autorização registrada: pedidos de avaliação e mensagens de
// pós-venda da Sartec. Não exige (nem concede) aceite de campanhas promocionais.
export const CONSENT_SCOPE = "review_post_sale";

// Corpo do template sartec_avaliacao_google_v1 (pt_BR, Marketing, sem cabeçalho,
// rodapé ou variáveis). Versão com o link NO CORPO e sem botão: o botão CTA abria
// o navegador interno do WhatsApp (sem login no Google); o link no corpo abre o
// navegador externo. A Meta renderiza o próprio conteúdo aprovado; este texto
// serve à prévia do modal e ao histórico do CRM, e deve mudar junto com o template.
// PUBLICAR SÓ DEPOIS de confirmada a aprovação desta edição na Meta.
export const REVIEW_TEMPLATE_TEXT =
  "Muito obrigado por escolher a Sartec Papelaria!\n\n" +
  "Sua opinião é muito importante para nós.\n" +
  "Que tal compartilhar sua experiência com a nossa loja no Google?\n\n" +
  "https://g.page/sartecpapelaria/review\n\n" +
  "Agradecemos pela sua confiança!";
// Template sem botão: a prévia e o histórico não desenham botão.
export const REVIEW_BUTTON_TEXT = null;

const DEFAULT_TEMPLATE_NAME = "sartec_avaliacao_google_v1";
const DEFAULT_COOLDOWN_DAYS = 90;
const MAX_COOLDOWN_DAYS = 730;

function flag(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

// ── Configuração e matriz de flags ─────────────────────────────────────────
//   UI   | ENVIO | resultado
//   off  | off   | tudo oculto; endpoint recusa todas as ações (ui_disabled)
//   on   | off   | interface visível (homologação); envio recusado (review_disabled)
//   on   | on    | funcionalidade completa
//   off  | on    | combinação inconsistente → tratada como TUDO desligado
// O envio só é possível com as DUAS flags ligadas — nenhuma flag sozinha envia.
export function getReviewConfig(env = process.env) {
  const uiVisible = flag(env.POST_SALE_REVIEW_UI);
  const sendFlag = flag(env.POST_SALE_REVIEW_ENABLED);
  const rawDays = Number.parseInt(String(env.GOOGLE_REVIEW_COOLDOWN_DAYS ?? ""), 10);
  const cooldownDays = Number.isFinite(rawDays) && rawDays >= 1
    ? Math.min(rawDays, MAX_COOLDOWN_DAYS)
    : DEFAULT_COOLDOWN_DAYS;
  const reviewUrl = String(env.GOOGLE_REVIEW_URL || "").trim();
  return {
    uiVisible,
    sendFlag,
    enabled: uiVisible && sendFlag,
    inconsistentFlags: sendFlag && !uiVisible,
    templateName: String(env.TEMPLATE_GOOGLE_REVIEW_NAME || DEFAULT_TEMPLATE_NAME).trim(),
    languageCode: String(env.TEMPLATE_LANGUAGE_CODE || "pt_BR").trim(),
    reviewUrl: /^https:\/\//i.test(reviewUrl) ? reviewUrl : "",
    cooldownDays,
  };
}

// Motivo pelo qual o ENVIO está bloqueado pela configuração (ou null).
export function configBlockReason(config) {
  if (!config.uiVisible) return "ui_disabled";
  if (!config.sendFlag) return "review_disabled";
  if (!config.templateName) return "template_not_configured";
  if (!config.reviewUrl) return "review_url_not_configured";
  return null;
}

// ── Chaves (todas com o infixo ":feedback:" → fora de fila/métricas/sweep/
// exportação; nenhuma começa com "sartec:feedback:" → fora do migrador) ─────
// Estado do contato (TTL = intervalo): última tentativa e bloqueio temporal.
export function reviewGuardKey(phone) {
  return `sartec:postsale:feedback:${phone}`;
}
// Preferência do contato (SEM TTL): recusa de avaliações e autorização de marketing.
export function reviewPreferenceKey(phone) {
  return `sartec:postsale:feedback:pref:${phone}`;
}
// Índice durável msgId → resolução (correlação de callbacks; mesma retenção do registro).
export function reviewMessageKey(msgId) {
  return `sartec:postsale:feedback:msg:${msgId}`;
}

// ── Interação legítima (regra aprovada) ────────────────────────────────────
// Encaminhamento ao humano + ao menos uma mensagem de atendente NESTE ciclo.
// Vale para compra, orçamento ou dúvida atendida. Mover o card para uma etapa
// final (finalizado/entregue) não comprova interação — é só uma ação de painel.
function cycleStartMs(session) {
  const iso = session.currentCycleStartedAt || session.cycleStartedAt || null;
  const ms = iso ? new Date(iso).getTime() : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function hasHumanMessageInCycle(session) {
  const history = Array.isArray(session?.history) ? session.history : [];
  const start = cycleStartMs(session);
  return history.some((m) => {
    if (!m || m.sentByHuman !== true || m.role !== "assistant") return false;
    if (start == null) return true;
    const at = m.createdAt ? new Date(m.createdAt).getTime() : NaN;
    return !Number.isFinite(at) || at >= start;
  });
}

export function isLegitimateInteraction(session) {
  if (!session || session.outOfScopeOnly) return false;
  if (!session.handoffDone) return false;
  return hasHumanMessageInCycle(session);
}

// ── Classificação das falhas da Meta ───────────────────────────────────────
// Fonte: developers.facebook.com/documentation/business-messaging/whatsapp/
// support/error-codes (atualizada em 24/11/2026). Política por categoria:
//   retry:    "after" (nova tentativa manual após retryAfterMs) | "never"
//   contact:  efeito no contato — "none" | "block" (conta como tentativa: o
//             contato fica bloqueado pelo intervalo, sem liberação automática)
//             | "marketing_revoked" (preferência permanente do contato)
export const FAILURE_CATEGORIES = Object.freeze({
  TEMPORARY:             "temporary",
  CONFIGURATION:         "configuration",
  TEMPLATE:              "template",
  META_RESTRICTION:      "meta_restriction",
  RECIPIENT_REFUSAL:     "recipient_refusal",
  RECIPIENT_UNREACHABLE: "recipient_unreachable",
  DEFINITIVE:            "definitive",
});

const MIN = 60 * 1000;
export const FAILURE_POLICY = Object.freeze({
  temporary:             { retry: "after", retryAfterMs: 15 * MIN, contact: "none" },
  // Configuração/template: a Meta RECUSOU (erro confirmado, nada foi aceito).
  // Depois que a equipe corrige a causa, a nova tentativa manual é liberada na
  // hora — sem espera artificial (decisão de 30/11/2026).
  configuration:         { retry: "after", retryAfterMs: 0, contact: "none" },
  template:              { retry: "after", retryAfterMs: 0, contact: "none" },
  // 131049 e afins: bloqueio do contato pelo intervalo (90 dias), sem nova
  // tentativa. Decisão de produto da Sartec (30/11/2026), não prazo da Meta.
  meta_restriction:      { retry: "never", contact: "block" },
  recipient_refusal:     { retry: "never", contact: "marketing_revoked" },
  recipient_unreachable: { retry: "never", contact: "none" },
  definitive:            { retry: "never", contact: "none" },
});

const CODE_CATEGORY = new Map([
  // Temporárias — a Meta orienta tentar mais tarde
  [1, "temporary"], [2, "temporary"], [4, "temporary"], [130429, "temporary"],
  [131000, "temporary"], [131016, "temporary"], [131056, "temporary"], [131057, "temporary"],
  // Configuração da conta/app/requisição — exige correção pela equipe técnica
  [0, "configuration"], [3, "configuration"], [10, "configuration"], [100, "configuration"],
  [190, "configuration"], [131005, "configuration"], [131008, "configuration"],
  [131009, "configuration"], [131037, "configuration"], [131042, "configuration"],
  [131045, "configuration"], [133010, "configuration"], [135000, "configuration"],
  // Template inexistente, não aprovado, pausado, desativado ou fora de padrão
  [132000, "template"], [132001, "template"], [132005, "template"], [132007, "template"],
  [132012, "template"], [132015, "template"], [132016, "template"],
  // Restrições impostas pela Meta (não liberar nova tentativa automaticamente)
  [131049, "meta_restriction"], [131066, "meta_restriction"], [131048, "meta_restriction"],
  [131064, "meta_restriction"], [368, "meta_restriction"], [131031, "meta_restriction"],
  [130497, "meta_restriction"], [130472, "meta_restriction"],
  // Recusa: o destinatário parou de receber marketing da empresa / empresa bloqueou o usuário
  [131050, "recipient_refusal"], [130403, "recipient_refusal"],
  // Destinatário inalcançável neste momento
  [131026, "recipient_unreachable"], [131021, "recipient_unreachable"],
]);

const CATEGORY_MESSAGES = {
  temporary:             "Instabilidade ou limite temporário da Meta.",
  configuration:         "Erro de configuração da conta ou do aplicativo na Meta. Avise o responsável técnico.",
  template:              "Template não encontrado, não aprovado, pausado ou desativado na Meta. Avise o responsável técnico.",
  meta_restriction:      "A Meta não entregou a mensagem de marketing para este contato agora (restrição da plataforma). Não reenviar.",
  recipient_refusal:     "O cliente optou por não receber mensagens de marketing da Sartec. Não reenviar.",
  recipient_unreachable: "Número indisponível no WhatsApp (não usa WhatsApp, versão antiga ou termos não aceitos).",
  definitive:            "A Meta recusou a mensagem. Não é possível tentar novamente para este atendimento.",
};

function categoryForCode(code, httpStatus) {
  const n = Number(code);
  if (Number.isFinite(n)) {
    if (CODE_CATEGORY.has(n)) return CODE_CATEGORY.get(n);
    if (n >= 200 && n <= 299) return "configuration"; // permissões (200-299)
  }
  if (httpStatus === 429) return "temporary";
  return "definitive";
}

export function classifyMetaError(err, httpStatus = null) {
  const code = err?.code ?? httpStatus ?? null;
  const category = categoryForCode(err?.code, httpStatus);
  return {
    code,
    category,
    message: CATEGORY_MESSAGES[category],
    metaTitle: String(err?.title || err?.message || "").slice(0, 160) || null,
    // Detalhes técnicos da Meta para diagnóstico (sem dados do cliente nem token).
    subcode: err?.error_subcode ?? null,
    details: String(err?.error_data?.details || "").replace(/\d{8,}/g, "[n]").slice(0, 300) || null,
    fbtraceId: String(err?.fbtrace_id || "").slice(0, 64) || null,
    httpStatus: httpStatus ?? null,
  };
}

export function retryPolicyFor(category) {
  return FAILURE_POLICY[category] || FAILURE_POLICY.definitive;
}

// Momento a partir do qual a nova tentativa manual é permitida. Categorias sem
// espera (retryAfterMs 0) ignoram um retryAt antigo já gravado — registros
// criados quando a regra era de 60 min passam a ser liberados na hora.
export function effectiveRetryAt(review) {
  const policy = retryPolicyFor(review?.error?.category);
  if (policy.retry !== "after" || !policy.retryAfterMs) return null;
  return review?.retryAt || null;
}

export function computeRetryAt(policy, fromMs) {
  return policy.retry === "after" && policy.retryAfterMs > 0 ? new Date(fromMs + policy.retryAfterMs).toISOString() : null;
}

// Resposta síncrona da Meta ao envio:
//  accepted — 2xx (aceite ≠ entrega)
//  failed   — erro confirmado (4xx com corpo de erro): classificado por categoria
//  unknown  — timeout, rede, 5xx ou resposta sem prova de recusa
export function classifyMetaSendResult({ ok, status, body, thrown }) {
  if (thrown) return { outcome: "unknown", error: { code: thrown.name === "AbortError" ? "timeout" : "network", category: "unknown", message: "Sem resposta confirmada da Meta." } };
  if (ok) return { outcome: "accepted", messageId: body?.messages?.[0]?.id || null };
  const err = body?.error || null;
  if (status >= 400 && status < 500 && err) return { outcome: "failed", error: classifyMetaError(err, status) };
  return { outcome: "unknown", error: { code: status || "unknown", category: "unknown", message: "Resposta inesperada da Meta." } };
}

// ── Estado derivado para o painel ──────────────────────────────────────────
// Lê somente o espelho gravado na sessão (session.postSaleFeedback), para o
// polling do Kanban não fazer leituras extras no Redis. Expirações de prazo,
// intervalo e nova tentativa são calculadas aqui com o relógio atual, então
// os indicadores mudam sozinhos, sem nova resolução. O servidor revalida tudo
// contra o registro, a chave do contato e a preferência antes de enviar.
function ms(iso) {
  const v = iso ? new Date(iso).getTime() : NaN;
  return Number.isFinite(v) ? v : null;
}

export function derivePostSaleView(session, opts = {}) {
  const view = deriveView(session, opts);
  // O painel só exibe: quem decide se há ação disponível é o servidor.
  return view ? { ...view, actionable: isPostSaleActionable(view) } : null;
}

function deriveView(session, { now = new Date(), config = getReviewConfig() } = {}) {
  if (!session || session.status !== "resolvido") return null;
  const pf = session.postSaleFeedback;
  if (!pf || !pf.resolutionId) return null;
  // Marcador de uma resolução anterior (esta resolução não gerou pós-venda).
  if (pf.createdAt && session.resolvedAt && pf.createdAt !== session.resolvedAt) return null;

  const nowMs = now.getTime();
  const review = pf.review || {};
  const pref = pf.contactPref || {};
  const block = pf.contactBlock || null;
  const base = {
    resolutionId: pf.resolutionId,
    scheduledAt: pf.scheduledAt || null,
    requestedAt: review.requestedAt || null,
    deliveryStatus: review.deliveryStatus || null,
    deliveryStatusAt: review.deliveryStatusAt || null,
    error: review.error?.message || null,
    errorCode: review.error?.code ?? null, // código exato da Meta (ex.: 132001)
    failureCategory: review.error?.category || null,
    retryAt: null,
    retryable: false,
    sentByName: review.sentByName || null,
    dismissReason: review.dismissReason || null,
    blockedUntil: null,
    consent: pref.consent || "none",
    canSend: false,
    reason: null,
  };
  const sendAllowed = !configBlockReason(config);

  if (review.state === REVIEW_STATES.REQUESTED) return { ...base, state: REVIEW_STATES.REQUESTED };
  if (review.state === REVIEW_STATES.DISMISSED) return { ...base, state: REVIEW_STATES.DISMISSED };
  if (review.state === REVIEW_STATES.UNKNOWN)   return { ...base, state: REVIEW_STATES.UNKNOWN };
  if (review.state === REVIEW_STATES.SENDING) {
    const at = ms(review.attemptAt);
    const stale = at == null || nowMs - at > SENDING_STALE_MS;
    return { ...base, state: stale ? REVIEW_STATES.UNKNOWN : REVIEW_STATES.SENDING };
  }

  // Preferência do contato (permanente) e autorização de marketing revogada.
  if (pref.reviewOptOut) return { ...base, state: REVIEW_STATES.NOT_ELIGIBLE, reason: "opt_out" };
  if (pref.consent === "revoked") return { ...base, state: REVIEW_STATES.NOT_ELIGIBLE, reason: "marketing_revoked" };

  // Bloqueio temporal do contato (intervalo / tentativa em aberto / restrição Meta).
  const blockUntil = ms(block?.until);
  if (block && (blockUntil == null || blockUntil > nowMs)) {
    return { ...base, state: REVIEW_STATES.NOT_ELIGIBLE, reason: block.reason || "cooldown", blockedUntil: block.until || null };
  }

  // A falta de autorização registrada não bloqueia (decisão de 30/11/2026: a
  // responsabilidade é do atendente). Só recusas explícitas, acima, bloqueiam.
  if (review.state === REVIEW_STATES.FAILED) {
    const policy = retryPolicyFor(review.error?.category);
    const retryAt = effectiveRetryAt(review);
    const retryAtMs = ms(retryAt);
    const retryable = policy.retry === "after";
    const retryNow = retryable && (retryAtMs == null || retryAtMs <= nowMs);
    return {
      ...base,
      state: REVIEW_STATES.FAILED,
      retryable,
      retryAt: retryable ? retryAt : null,
      canSend: sendAllowed && retryNow,
      reason: !retryable ? "no_retry" : (!retryNow ? "retry_later" : null),
    };
  }

  // Pós-venda é manual: a oportunidade fica pendente assim que a resolução
  // elegível acontece (regra de 30/11/2026). O `scheduledAt` do Gate 1
  // (próximo dia útil 10h) segue gravado no registro e no ZSET para outros
  // tipos de feedback, mas não condiciona esta visão — registros antigos com
  // prazo futuro também aparecem como pendentes.
  return {
    ...base,
    state: REVIEW_STATES.PENDING,
    canSend: sendAllowed,
    reason: null,
  };
}

// Entra no filtro "Pós-venda pendente": ação disponível agora — resolução
// elegível sem pedido feito ou falha confirmada cuja nova tentativa já é permitida.
export function isPostSaleActionable(view) {
  if (!view) return false;
  if (view.state === REVIEW_STATES.PENDING) return true;
  if (view.state === REVIEW_STATES.FAILED) return view.retryable && view.reason !== "retry_later";
  return false;
}

// ── Payload do template ────────────────────────────────────────────────────
// Sem botão (link no corpo) e corpo sem variáveis: nenhum componente. É o mesmo
// payload da versão com botão de URL estática, que também não levava componentes.
export function buildReviewTemplatePayload(phone, config) {
  return {
    messaging_product: "whatsapp",
    to: String(phone).replace(/\D/g, ""),
    type: "template",
    template: {
      name: config.templateName,
      language: { code: config.languageCode },
    },
  };
}

export function buildReviewPreview({ clientName, config }) {
  return {
    clientName: clientName || "—",
    templateName: config.templateName,
    languageCode: config.languageCode,
    text: REVIEW_TEMPLATE_TEXT,
    buttonText: REVIEW_BUTTON_TEXT,
    buttonUrl: config.reviewUrl || null,
    notice: "O envio não reabre o atendimento nem altera o pipeline.",
  };
}

// Ranking do status de entrega da solicitação. "failed" fica entre "sent" e
// "delivered": substitui sent/accepted, mas nunca rebaixa delivered/read;
// callbacks repetidos ou fora de ordem com rank ≤ atual são ignorados.
export const REVIEW_DELIVERY_RANK = Object.freeze({ accepted: 0, sent: 1, failed: 1.5, delivered: 2, read: 3 });

export function shouldApplyDeliveryStatus(current, incoming) {
  const next = REVIEW_DELIVERY_RANK[incoming];
  if (next == null) return false;
  const cur = REVIEW_DELIVERY_RANK[current] ?? -1;
  return next > cur;
}

export function hasRecentReviewRequest(session, now = new Date()) {
  const review = session?.postSaleFeedback?.review;
  if (!review || review.state !== REVIEW_STATES.REQUESTED) return false;
  const at = ms(review.requestedAt);
  return at != null && now.getTime() - at >= 0 && now.getTime() - at <= REVIEW_REPLY_CONTEXT_MS;
}

export function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}
