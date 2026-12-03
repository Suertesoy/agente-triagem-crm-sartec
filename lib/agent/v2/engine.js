// Núcleo do agente conversacional V2 — puro (sem Redis, sem WhatsApp).
// O MESMO núcleo é usado pelo webhook, pelo fechamento de rajadas, pelo
// simulador local e pela comparação de modelos.
//
//   decideTurn()   monta o contexto e pergunta ao modelo (compreensão + resposta)
//   applyPolicy()  garantias do código: quando encaminhar, sinalizar, falar ou calar
//   reviseReply()  uma regeneração quando a resposta não pode ser enviada
//   validateReply  (guard.js) confere a resposta contra fatos e ações executadas
import { STATIC_SYSTEM_PROMPT } from "./prompt.js";
import { TURN_TOOL, TURN_TOOL_NAME, parseTurn, validateTurnResponse } from "./tool.js";
import { buildTurnContext } from "./context.js";
import { ATTENDANCE_STATES } from "./attendance.js";
import { costOf } from "./config.js";
import { classifyClientSignals } from "../handoff.js";
import { validateReply, describeViolations } from "./guard.js";
import { remainingMs, DeadlineExceededError } from "../../deadline.js";

// B1: 2048 era o tamanho NORMAL da saída (p50 ~1.100, p99 ~2.000 no trace de 01–02/12): 23% dos turnos
// terminavam em max_tokens. Padrão 4096; ajustável sem deploy por AGENT_V2_MAX_OUTPUT_TOKENS (1024–16000).
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const MAX_OUTPUT_TOKENS = DEFAULT_MAX_OUTPUT_TOKENS;
export function getMaxOutputTokens(env = process.env) {
  const n = Number(env.AGENT_V2_MAX_OUTPUT_TOKENS);
  return Number.isInteger(n) && n >= 1024 && n <= 16000 ? n : DEFAULT_MAX_OUTPUT_TOKENS;
}
// Orçamento de um turno (todas as chamadas, inclusive o retry): nunca ultrapassa isto.
export const TURN_LIMITS = Object.freeze({
  maxCallsPerTurn: 4,     // decisão (1 + 1 retry forçado) + revisões da resposta, no total do turno
  maxTotalMs: 40_000,     // sem retry se já gastou isto (a função tem 60 s e ainda grava/envia)
  maxCostUsd: 0.03,       // ~7× o custo de uma chamada típica com imagens
  requestTimeoutMs: 35_000,
  minCallMs: 6_000,       // menos que isto de prazo na invocação: não inicia outra chamada
  minRetryMs: 15_000,     // o retry só começa se ainda restar isto (uma chamada típica leva 5–20 s)
});
export const WAITING_REPLY_COOLDOWN_MS = 2 * 60 * 1000;

// Único texto literal do V2: usado só quando a IA falhou duas vezes na verificação
// e já existe encaminhamento gravado (o texto é verdadeiro por construção).
export const GUARD_FALLBACK_TEXT = "Sua conversa está com a nossa equipe, que vai continuar o atendimento por aqui.";

function supportsEffort(model) {
  return /^claude-(?:haiku|sonnet|opus)-5/.test(model);
}

/** Parâmetros da chamada. Estático primeiro (tools → system, com cache), dinâmico na mensagem. */
export function buildRequest({ model, effort = "low", content, forceTool = false, maxTokens = getMaxOutputTokens() }) {
  const req = {
    model,
    max_tokens: maxTokens,
    tools: [TURN_TOOL],
    // Retry: ferramenta forçada — sem texto livre antes dela (o corte por max_tokens costuma vir daí).
    tool_choice: forceTool ? { type: "tool", name: TURN_TOOL_NAME } : { type: "auto" },
    // Breakpoint de cache no fim do system: cobre tools + system (prefixo estável).
    system: [{ type: "text", text: STATIC_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content }],
  };
  if (supportsEffort(model)) req.output_config = { effort };
  return req;
}

const countBlocks = (response) => {
  const out = {};
  for (const b of Array.isArray(response?.content) ? response.content : []) out[b?.type || "?"] = (out[b?.type || "?"] || 0) + 1;
  return out;
};

/**
 * Uma chamada ao modelo. Lança em erro de API (o chamador decide o fallback técnico).
 * `decision` só existe se a resposta é VÁLIDA (stop_reason normal + estrutura completa): nunca há decisão
 * parcial. `validation` descreve o motivo quando não é.
 */
export async function callTurnModel({ client, model, effort, content, forceTool = false, retryReason = null }) {
  const req = buildRequest({ model, effort, content, forceTool });
  // Prazo da invocação (60 s na Vercel): sem tempo útil não chama; o timeout nunca passa do que resta.
  const left = remainingMs();
  if (left < TURN_LIMITS.minCallMs) throw new DeadlineExceededError("chamada ao modelo");
  const started = Date.now();
  const response = await client.messages.create(req, { timeout: Math.min(TURN_LIMITS.requestTimeoutMs, left - 2000), maxRetries: left > 30_000 ? 1 : 0 });
  const latencyMs = Date.now() - started;
  const usage = response?.usage || {};
  const thinkingChars = (response?.content || []).filter((b) => b?.type === "thinking").reduce((a, b) => a + String(b.thinking || "").length, 0);
  const freeText = (response?.content || []).filter((b) => b?.type === "text").map((b) => b.text).join(" ").trim();
  const validation = validateTurnResponse(response);
  return {
    response,
    decision: validation.ok ? parseTurn(response) : null,
    validation,
    usage,
    latencyMs,
    cost: costOf(model, usage),
    stopReason: response?.stop_reason || null,
    blockTypes: countBlocks(response),   // instrumentação: só contagens/tamanhos, nunca o conteúdo
    textChars: freeText.length,
    maxTokens: req.max_tokens,
    forceTool,
    retryReason,
    thinkingChars,
    freeText,
  };
}

const RETRY_NOTES = {
  sem_ferramenta: "\n\n## Observação do sistema\nVocê não chamou a ferramenta registrar_turno. Chame-a agora, uma única vez, com a sua leitura e a resposta.",
  truncada: "\n\n## Observação do sistema\nSua resposta anterior foi cortada antes de terminar. Chame registrar_turno UMA vez, completo e CONCISO: " +
    "resposta curta, `itens` só com o essencial (agrupe itens repetidos), briefing em poucas frases e nada fora da ferramenta.",
};
const retryNoteFor = (reason) => (reason === "sem_ferramenta" ? RETRY_NOTES.sem_ferramenta : RETRY_NOTES.truncada);

/**
 * Chamada validada, com UM retry controlado (ferramenta forçada). A tentativa descartada não tem efeito:
 * esta função é pura (sem Redis/WhatsApp) — nada da tentativa anterior é aplicado.
 * Limites: TURN_LIMITS.maxCalls, maxTotalMs e maxCostUsd. `previousSpent` soma o que o turno já gastou.
 * → { call, calls: [...], decision|null, failure: null | { reason, ... } }
 */
export async function callValidatedTurn({ client, model, effort, content, previousSpent = { calls: 0, ms: 0, cost: 0 }, now = () => Date.now() }) {
  const started = now();
  const calls = [];
  let call = await callTurnModel({ client, model, effort, content });
  calls.push(call);
  if (!call.validation.ok && call.validation.reason !== "refusal") {
    const spentMs = previousSpent.ms + (now() - started);
    const spentCost = previousSpent.cost + calls.reduce((a, c) => a + (c.cost || 0), 0);
    const spentCalls = previousSpent.calls + calls.length;
    const reason = call.validation.reason;
    const within = spentCalls < TURN_LIMITS.maxCallsPerTurn && spentMs < TURN_LIMITS.maxTotalMs && spentCost < TURN_LIMITS.maxCostUsd && remainingMs() >= TURN_LIMITS.minRetryMs;
    if (within) {
      const retryContent = [...content.slice(0, -1), { type: "text", text: content.at(-1).text + retryNoteFor(reason) }];
      call = await callTurnModel({ client, model, effort, content: retryContent, forceTool: true, retryReason: reason });
      calls.push(call);
    }
  }
  const last = calls.at(-1);
  return {
    call: last, calls, decision: last.decision,
    failure: last.validation.ok ? null : { reason: last.validation.reason, stopReason: last.stopReason, missing: last.validation.missing, invalid: last.validation.invalid, attempts: calls.length },
  };
}


/**
 * Monta o contexto e obtém a decisão do modelo: chamada validada + no máximo UM retry com ferramenta forçada.
 * → { context, decision|null, calls: [...], failure: null | { reason, ... } }
 * decision é SEMPRE completa e vinda de resposta que terminou normalmente (nunca parcial).
 */
export async function decideTurn({ client, model, effort, session, now = new Date(), attendance, events = [], contact = null, pjLunch = false, media = null, mediaReadable = null, storeExceptions = null, briefingOnly = false }) {
  const context = buildTurnContext(session, { now, attendance, events, contact, pjLunch, media, mediaReadable, storeExceptions, briefingOnly });
  const out = await callValidatedTurn({ client, model, effort, content: context.content });
  return { context, decision: out.decision, calls: out.calls, failure: out.failure };
}

const REASON_BY_INTENT = {
  pedido_humano: "pedido_humano",
  consulta_estoque_preco: "estoque_preco",
  orcamento_lista: "orcamento_lista",
  lista_escolar: "orcamento_lista",
  problema_pedido: "reclamacao",
  reclamacao_atendimento: "reclamacao",
  fornecedor: "fornecedor",
};
const MUST_HANDOFF_INTENTS = new Set(["pedido_humano", "consulta_estoque_preco", "orcamento_lista", "problema_pedido", "reclamacao_atendimento"]);
const PJ_COMMERCIAL_INTENTS = new Set(["compra_produto", "orcamento_lista", "consulta_estoque_preco", "lista_escolar"]);
const ALWAYS_SPEAK_INTENTS = new Set(["pergunta_identidade", "reclamacao_atendimento", "pedido_humano"]);
// V2.1.1: consulta de preço/disponibilidade pode ser organizada antes do encaminhamento.
const CONSOLIDATABLE_INTENTS = new Set(["consulta_estoque_preco", "compra_produto"]);
export const MAX_CONSOLIDATION_ROUNDS = 3;

/**
 * Garantias do código sobre a decisão da IA (pura).
 * → { action: { type: "none"|"handoff", reason, priority, source },
 *     responder, needsRevision: string|null, notes: [], consolidating, consolidationReason }
 */
export function applyPolicy({ decision, session, attendance, pendingText = "", now = new Date(), mediaReadable = null }) {
  const notes = [];
  const handedOff = Boolean(session.handoffDone);
  const signals = classifyClientSignals(pendingText);
  const isPj = decision.perfil === "pj" || session.clientType === "pj";
  let action = { type: "none", reason: null, priority: decision.prioridade, source: "ai" };
  let consolidating = false;
  let consolidationReason = null;

  if (!handedOff) {
    let reason = null;
    let source = "ai";
    if (decision.acao === "encaminhar_humano") {
      reason = decision.motivo && decision.motivo !== "nenhum" ? decision.motivo : (REASON_BY_INTENT[decision.intencao] || "outro");
    }
    // Consolidação: a IA está perguntando se a pessoa quer incluir mais itens. O código
    // só permite para consulta de preço/disponibilidade de PF, sem fornecedor, sem
    // reclamação/urgência, sem pedido de atendente e no máximo MAX_CONSOLIDATION_ROUNDS vezes.
    const rounds = session.pendingConsolidation?.rounds || 0;
    const wantsConsolidation = decision.consolidacao === "perguntando_mais_itens" && !reason;
    if (wantsConsolidation) {
      const allowed = CONSOLIDATABLE_INTENTS.has(decision.intencao) && decision.categoria !== "fornecedor" && !isPj &&
        !signals.problem && !signals.urgent && mediaReadable !== false && rounds < MAX_CONSOLIDATION_ROUNDS;
      if (allowed) {
        consolidating = true;
        consolidationReason = REASON_BY_INTENT[decision.intencao] || "estoque_preco";
        notes.push(`consolidação de itens (rodada ${rounds + 1}/${MAX_CONSOLIDATION_ROUNDS})`);
      } else if (rounds >= MAX_CONSOLIDATION_ROUNDS) {
        reason = session.pendingConsolidation?.reason || "estoque_preco"; source = "policy_consolidation_limit";
      }
    }
    // Pedido concluído durante a consolidação: encaminha mesmo que a IA não tenha pedido.
    if (!reason && !consolidating && (decision.consolidacao === "pedido_completo" || session.pendingConsolidation) &&
        (CONSOLIDATABLE_INTENTS.has(decision.intencao) || decision.consolidacao === "pedido_completo")) {
      reason = session.pendingConsolidation?.reason || REASON_BY_INTENT[decision.intencao] || "estoque_preco";
      source = "policy_consolidation";
    }
    if (decision.categoria === "fornecedor") { reason = "fornecedor"; consolidating = false; }
    else if (!reason && !consolidating && MUST_HANDOFF_INTENTS.has(decision.intencao)) { reason = REASON_BY_INTENT[decision.intencao]; source = "policy_intent"; }
    else if (!reason && decision.intencao === "lista_escolar" && (decision.itens.length > 0)) { reason = "orcamento_lista"; source = "policy_intent"; }
    if (!reason && isPj && PJ_COMMERCIAL_INTENTS.has(decision.intencao)) { reason = "pj"; source = "policy_pj"; }
    if (!reason && (signals.problem || signals.urgent)) { reason = signals.problem ? "reclamacao" : "urgencia"; source = "policy_signal"; }
    if (!reason && mediaReadable === false) { reason = "midia_nao_interpretada"; source = "policy_media"; }
    if (reason) {
      const priority = (decision.prioridade === "alta" || signals.urgent || decision.sinais.urgencia) ? "alta" : "normal";
      // Compra de empresa vai para a fila PJ; fornecedor, reclamação, urgência e pedido de humano mantêm o motivo.
      const keepReason = ["fornecedor", "reclamacao", "urgencia", "pedido_humano"].includes(reason);
      action = { type: "handoff", reason: isPj && !keepReason ? "pj" : reason, priority, source };
      if (source !== "ai") notes.push(`encaminhamento garantido pelo código (${source})`);
    }
  } else {
    // Já encaminhado: "encaminhar" de novo não muda nada. V2.1: sem destaque
    // automático do card por frustração/urgência/demora — a conversa já está na fila.
    if (decision.acao === "encaminhar_humano") notes.push("já encaminhado: nenhuma ação nova");
  }

  // Falar ou calar
  let responder = decision.responder;
  const asked = /\?/.test(pendingText);
  const strongSignal = decision.sinais.frustracao || decision.sinais.mudanca_de_assunto || ALWAYS_SPEAK_INTENTS.has(decision.intencao) || asked;
  const state = attendance?.state;
  if (state === ATTENDANCE_STATES.HUMAN_ACTIVE || state === ATTENDANCE_STATES.RESOLVED) {
    if (responder) notes.push("silêncio: atendente conduzindo");
    responder = false;
  } else if (state === ATTENDANCE_STATES.HUMAN_PAUSED && responder && !(decision.sinais.frustracao || asked || ALWAYS_SPEAK_INTENTS.has(decision.intencao))) {
    notes.push("silêncio: atendimento humano iniciado, sem motivo para a IA falar");
    responder = false;
  } else if ((state === ATTENDANCE_STATES.WAITING || state === ATTENDANCE_STATES.RETURNED) && responder && !strongSignal) {
    const last = session.lastAgentV2ReplyAt ? new Date(session.lastAgentV2ReplyAt).getTime() : null;
    if (last != null && now.getTime() - last < WAITING_REPLY_COOLDOWN_MS) {
      notes.push("silêncio: resposta recente enquanto aguarda a equipe");
      responder = false;
    }
  }

  // Encaminhamento novo pede resposta ao cliente; ação imposta pelo código pede revisão do texto.
  let needsRevision = null;
  if (action.type === "handoff" && action.source !== "ai") {
    needsRevision = `O sistema encaminhou a conversa para a equipe (motivo: ${action.reason}). Escreva a resposta sabendo disso.`;
    responder = true;
  } else if (action.type === "handoff" && !responder) {
    needsRevision = "O sistema encaminhou a conversa para a equipe agora. Escreva uma resposta curta para o cliente sabendo disso.";
    responder = true;
  }
  return { action, responder, needsRevision, notes, consolidating: consolidating && action.type !== "handoff", consolidationReason };
}

/**
 * Regenera só a RESPOSTA (a ação já foi executada e não muda).
 * → { decision|null, call }
 */
export async function reviseReply({ client, model, effort, context, reason, executedActionText, spent = { calls: 0, ms: 0, cost: 0 } }) {
  if (spent.calls >= TURN_LIMITS.maxCallsPerTurn || spent.ms >= TURN_LIMITS.maxTotalMs || spent.cost >= TURN_LIMITS.maxCostUsd || remainingMs() < TURN_LIMITS.minRetryMs) {
    return { decision: null, call: null, calls: [], skipped: "orcamento_do_turno" };
  }
  const note = `

## Verificação do sistema
${reason}
${executedActionText ? `Ação já executada pelo sistema: ${executedActionText}. Ela não muda.
` : ""}` +
    "Chame registrar_turno de novo com a resposta corrigida (responder=true).";
  const content = [...context.content.slice(0, -1), { type: "text", text: context.content.at(-1).text + note }];
  const out = await callValidatedTurn({ client, model, effort, content, previousSpent: spent });
  return { decision: out.decision, call: out.call, calls: out.calls };
}

/**
 * Resposta final do turno, DEPOIS de a ação ter sido executada: revisão quando a
 * política pediu, verificação e no máximo duas regenerações; sem resposta válida,
 * o literal de segurança (só verdadeiro com encaminhamento — por isso
 * `needsSafetyHandoff` avisa o chamador para gravá-lo antes, quando não existe).
 * → { replyText|null, fallback|null, needsSafetyHandoff, guard: [], revised, calls: [] }
 */
export async function finalizeReply({
  client, model, effort, context, decision, policy, handoffExecuted, alreadyHandedOff,
  attendantNames = [], mediaReadable = null, spent = { calls: 0, ms: 0, cost: 0 },
}) {
  const out = { replyText: null, fallback: null, needsSafetyHandoff: false, guard: [], revised: 0, calls: [] };
  if (!policy.responder) return out;
  const actionText = handoffExecuted
    ? `encaminhamento para a equipe gravado agora (motivo: ${policy.action.reason})`
    : null;
  // Gasto acumulado do turno (decisão + revisões): as revisões respeitam o orçamento total (TURN_LIMITS).
  const spentNow = () => ({
    calls: spent.calls + out.calls.length,
    ms: spent.ms + out.calls.reduce((a, c) => a + (c.latencyMs || 0), 0),
    cost: spent.cost + out.calls.reduce((a, c) => a + (c.cost || 0), 0),
  });
  const guardCtx = (cand) => ({ decision: cand, handoffExecuted, alreadyHandedOff, attendantNames, conversationText: context.contextText, mediaReadable, temporal: context.temporal });
  const merge = (rev) => (rev ? { ...decision, responder: rev.responder, resposta: rev.resposta, fatos_usados: rev.fatos_usados } : { ...decision, responder: false, resposta: "" });

  let candidate = decision;
  if (policy.needsRevision) {
    const rev = await reviseReply({ client, model, effort, context, reason: policy.needsRevision, executedActionText: actionText, spent: spentNow() });
    out.calls.push(...rev.calls); out.revised++;
    candidate = merge(rev.decision);
  }
  let check = null;
  let guardRevisions = 0;
  while (candidate.responder && candidate.resposta) {
    check = validateReply(candidate.resposta, guardCtx(candidate));
    out.guard.push(check);
    if (check.ok || guardRevisions >= 1) break; // no máximo UMA regeneração por recusa do verificador
    guardRevisions++;
    const rev = await reviseReply({
      client, model, effort, context, executedActionText: actionText, spent: spentNow(),
      reason: `A resposta anterior não pode ser enviada:\n${describeViolations(check.violations)}\nResposta recusada: "${candidate.resposta.slice(0, 400)}"`,
    });
    out.calls.push(...rev.calls); out.revised++;
    candidate = merge(rev.decision);
    check = null;
  }
  if (check?.ok) {
    out.replyText = candidate.resposta;
  } else if (handoffExecuted || alreadyHandedOff) {
    out.replyText = GUARD_FALLBACK_TEXT;
    out.fallback = "verificacao";
  } else if (check && !check.ok) {
    out.needsSafetyHandoff = true;
    out.replyText = GUARD_FALLBACK_TEXT;
    out.fallback = "verificacao";
  }
  return out;
}

export function summarizeCalls(calls) {
  const sum = { calls: calls.length, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, latencyMs: 0, thinkingChars: 0 };
  for (const c of calls) {
    sum.input += c.usage.input_tokens || 0;
    sum.output += c.usage.output_tokens || 0;
    sum.cacheRead += c.usage.cache_read_input_tokens || 0;
    sum.cacheWrite += c.usage.cache_creation_input_tokens || 0;
    sum.cost += c.cost || 0;
    sum.latencyMs += c.latencyMs || 0;
    sum.thinkingChars += c.thinkingChars || 0;
  }
  return sum;
}

export { TURN_TOOL_NAME };
