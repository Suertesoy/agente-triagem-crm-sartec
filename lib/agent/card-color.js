// Cor do card no Kanban (V2.1) — regra única, pura, usada pelo webhook (cor
// inicial da IA), pelas rotas de etapa (movimentação humana) e pela fila (cor
// exibida). Não há mais cor manual (a "bolinha" foi removida).
//
//   1. No encaminhamento, a IA propõe a cor inicial no MESMO turno (sem chamada
//      extra): branco (normal), amarelo (triagem incompleta) ou vermelho
//      (insatisfação intensa e inequívoca). O código valida — vermelho exige
//      trecho literal do cliente, deste ciclo, que não seja mensagem curta,
//      emoji, pontuação, caixa alta isolada nem simples pedido de atendente.
//   2. Quando um HUMANO move o card, a cor passa a ser a da etapa e prevalece
//      sobre a cor inicial; a IA não a sobrescreve no mesmo ciclo.
//   3. Novo ciclo (cycleId diferente) → cor anterior deixa de valer.
//
// Nunca usar a cor para escolher clientes para avaliação no Google.
import { panelOf } from "../panel.js";

export const CARD_COLORS = ["branco", "amarelo", "vermelho", "verde"];
export const AI_INITIAL_COLORS = ["branco", "amarelo", "vermelho"];

// Chaves reais das etapas (PF_COLS / PJ_COLS do painel; VALID_PF / VALID_PJ de
// api/update-status.js). Cinco etapas anteriores a "Resolvidos":
// branco, branco, amarelo, verde, verde.
export const STAGE_COLORS = {
  pf: { novo: "branco", em_atendimento: "branco", orcamento_enviado: "amarelo", confirmado: "verde", finalizado: "verde" },
  pj: { novo: "branco", em_cotacao: "branco", proposta_enviada: "amarelo", confirmado: "verde", entregue: "verde" },
};

export function stageColor(clientType, stage) {
  const map = clientType === "pj" ? STAGE_COLORS.pj : STAGE_COLORS.pf;
  return map[stage] || null;
}

const sameCycle = (session, cc) => (cc?.cycleId || null) === (session?.cycleId || null);

/** Movimentação HUMANA de etapa: grava a cor da etapa (prevalece no ciclo). */
export function applyStageColor(session, stage, { now = new Date(), by = null } = {}) {
  const color = stageColor(panelOf(session), stage); // etapas são do painel operacional
  if (!color) return null;
  session.cardColor = {
    color, source: "stage", stage, cycleId: session.cycleId || null,
    setAt: now.toISOString(), ...(by ? { by } : {}),
  };
  return session.cardColor;
}

// ── Validação da cor inicial proposta pela IA ──────────────────────────────
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
  .toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const HUMAN_REQUEST_ONLY_RE = /^(?:(?:quero|queria|gostaria de|preciso|posso|da pra|tem como)\s+)?(?:falar|conversar)\s+com\s+(?:um|uma|o|a|algum|alguma)?\s*(?:humano|atendente|pessoa|alguem|vendedor|vendedora|gerente|responsavel)(?:\s+(?:por favor|pfv|pf|agora))?$/;
const MIN_RED_WORDS = 4;
const MIN_RED_LETTERS = 18;

/**
 * Evidência literal para vermelho: precisa estar numa mensagem do cliente do
 * ciclo atual e ser uma frase de verdade.
 * → { ok, reason }
 */
export function checkRedEvidence(evidence, clientMessages = []) {
  const ev = norm(evidence);
  if (!ev) return { ok: false, reason: "sem_evidencia" };
  const words = ev.split(" ").filter(Boolean);
  const letters = ev.replace(/[^\p{L}]/gu, "").length;
  if (words.length < MIN_RED_WORDS || letters < MIN_RED_LETTERS) return { ok: false, reason: "evidencia_curta" };
  if (HUMAN_REQUEST_ONLY_RE.test(ev)) return { ok: false, reason: "apenas_pedido_de_atendente" };
  const found = clientMessages.some((m) => norm(m).includes(ev));
  if (!found) return { ok: false, reason: "evidencia_nao_encontrada" };
  return { ok: true, reason: null };
}

/**
 * Cor inicial final (código decide). Na dúvida: branco ou amarelo.
 * → { color, proposed, downgraded: reason|null }
 */
export function validateInitialColor(proposal, { clientMessages = [] } = {}) {
  const proposed = AI_INITIAL_COLORS.includes(proposal?.cor) ? proposal.cor : "branco";
  if (proposed !== "vermelho") return { color: proposed, proposed, downgraded: null };
  const check = checkRedEvidence(proposal?.evidencia, clientMessages);
  if (check.ok) return { color: "vermelho", proposed, downgraded: null };
  return { color: proposal?.triagem_incompleta ? "amarelo" : "branco", proposed, downgraded: check.reason };
}

/**
 * Aplica a cor inicial da IA se ainda não há cor neste ciclo (humana ou da IA).
 * → o registro gravado, ou null quando nada mudou.
 */
export function applyAiInitialColor(session, proposal, { clientMessages = [], now = new Date(), model = null } = {}) {
  const cc = session.cardColor;
  if (cc && sameCycle(session, cc)) return null; // cor do ciclo já definida (humano prevalece; IA só define uma vez)
  const v = validateInitialColor(proposal, { clientMessages });
  session.cardColor = {
    color: v.color, source: "ai", cycleId: session.cycleId || null, setAt: now.toISOString(),
    ...(v.downgraded ? { proposed: v.proposed, downgraded: v.downgraded } : {}),
    ...(model ? { model } : {}),
  };
  return session.cardColor;
}

/**
 * Cor exibida no card. "resolvido" mantém o visual próprio.
 *  - cor do ciclo atual: vale; a de etapa só enquanto o card continua nela
 *    (reabertura/novo ciclo voltam a etapa sem passar por um humano);
 *  - sem cor do ciclo: triagem incompleta = amarelo; senão a cor da etapa
 *    (cards antigos movidos antes da V2.1), e branco em "novo".
 */
export function resolveCardColor(session) {
  if (!session) return "branco";
  if (session.status === "resolvido") return "resolvido";
  const ct = panelOf(session);
  const stage = session.pipelineStatus || "novo";
  const cc = session.cardColor;
  if (cc && sameCycle(session, cc) && CARD_COLORS.includes(cc.color)) {
    if (cc.source !== "stage" || cc.stage === stage) return cc.color;
  }
  if (session.status === "triagem_incompleta") return "amarelo";
  return stageColor(ct, stage) || "branco";
}
