// Decisão estruturada do agente.
//
// O modelo responde chamando a ferramenta `registrar_decisao` (tool_choice
// forçado). Ele IDENTIFICA a intenção (acao, motivo, topico/pergunta), diz qual
// informação falta e escreve o resumo INTERNO para a atendente. NADA do que o
// modelo escreve em texto livre chega ao WhatsApp: o código valida a decisão,
// confere o estado da conversa e escolhe uma resposta aprovada
// (lib/agent/approved-replies.js). Decisão ausente, inválida ou fora do
// conjunto permitido → fallback definido no código (encaminhar à equipe).
import { HANDOFF_REASONS } from "./handoff.js";
import {
  OUT_OF_SCOPE_REPLY, QUESTIONS, QUESTION_IDS, REPLY_TOPICS, REPLY_TOPIC_IDS, hasInScopeSignal,
} from "./approved-replies.js";

// Motivos do agente anterior (V1): "fornecedor" é exclusivo do V2.
const V1_HANDOFF_REASONS = HANDOFF_REASONS.filter((r) => r !== "fornecedor");

export const DECISION_TOOL_NAME = "registrar_decisao";
export const DECISION_ACTIONS = ["responder", "perguntar", "encaminhar", "fora_escopo"];

export const DECISION_TOOL = {
  name: DECISION_TOOL_NAME,
  description:
    "Registra a decisão operacional do atendimento. Você NÃO escreve a mensagem ao cliente: " +
    "escolha o tópico/pergunta aprovado e o sistema envia o texto. Chame SEMPRE esta ferramenta.",
  input_schema: {
    type: "object",
    properties: {
      acao: {
        type: "string",
        enum: DECISION_ACTIONS,
        description:
          "responder = informação direta aprovada (informe `topico`); perguntar = uma única pergunta curta aprovada (informe `pergunta`); " +
          "encaminhar = passar o atendimento para a equipe humana agora (informe `motivo`); " +
          "fora_escopo = pedido claramente fora do atendimento da loja (ex.: resolver equação, tarefa escolar) sem nenhum pedido de produto/serviço.",
      },
      topico: {
        type: "string",
        enum: REPLY_TOPIC_IDS,
        description: "Obrigatório quando acao=responder. Tópico de informação aprovada a enviar.",
      },
      pergunta: {
        type: "string",
        enum: QUESTION_IDS,
        description: "Obrigatório quando acao=perguntar. Pergunta curta aprovada que falta ao atendimento.",
      },
      motivo: {
        type: "string",
        enum: V1_HANDOFF_REASONS,
        description: "Obrigatório quando acao=encaminhar. Motivo principal do encaminhamento.",
      },
      prioridade: {
        type: "string",
        enum: ["normal", "alta"],
        description: "alta somente para urgência declarada ou reclamação/problema com pedido anterior.",
      },
      resumo: {
        type: "string",
        description:
          "Uma frase objetiva e INTERNA para a atendente: o que o cliente quer, nome e detalhes dos produtos que ele citou, " +
          "gatilhos (urgência, reclamação). Nunca é enviada ao cliente. Sem dados pessoais desnecessários.",
      },
      itens: {
        type: "array",
        items: { type: "string" },
        description: "Itens ou produtos citados pelo cliente, um por entrada, com os detalhes que ele deu (opcional).",
      },
    },
    required: ["acao", "resumo"],
  },
};

const clip = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

// → { acao, motivo, prioridade, topico, pergunta, resumo, itens } | null
// null = resposta sem a ferramenta (modelo antigo, fake de teste, erro de formato).
export function extractDecision(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const block = blocks.find((b) => b?.type === "tool_use" && b?.name === DECISION_TOOL_NAME);
  const input = block?.input;
  if (!input || typeof input !== "object") return null;
  if (!DECISION_ACTIONS.includes(input.acao)) return null;

  const items = Array.isArray(input.itens)
    ? input.itens.map((i) => clip(i, 80)).filter(Boolean).slice(0, 12)
    : [];

  return {
    acao: input.acao,
    motivo: V1_HANDOFF_REASONS.includes(input.motivo) ? input.motivo : "outro",
    prioridade: input.prioridade === "alta" ? "alta" : "normal",
    topico: REPLY_TOPIC_IDS.includes(input.topico) ? input.topico : null,
    pergunta: QUESTION_IDS.includes(input.pergunta) ? input.pergunta : null,
    resumo: clip(input.resumo, 200),
    itens: items,
  };
}

/**
 * Escolhe o texto aprovado que pode ir ao cliente para uma decisão
 * responder / perguntar / fora_escopo, conferindo o estado da conversa.
 *   decision — saída de extractDecision() (ou null)
 *   ctx.clientType       — PF/PJ já conhecido (impede repetir a pergunta PF/PJ)
 *   ctx.lastAssistantText— última mensagem do assistente (impede repetir a mesma resposta)
 *   ctx.userText         — texto do cliente no turno (veta "fora de escopo" com sinal de pedido legítimo)
 * → { ok: true, id, text, kind } | { ok: false, reason }
 */
export function resolvePublicReply(decision, { clientType = null, lastAssistantText = "", userText = "" } = {}) {
  if (!decision) return { ok: false, reason: "no_structured_decision" };

  let id = null;
  let text = null;
  let kind = decision.acao;

  if (decision.acao === "responder") {
    if (!decision.topico) return { ok: false, reason: "invalid_topic" };
    id = decision.topico;
    text = REPLY_TOPICS[id];
  } else if (decision.acao === "perguntar") {
    if (!decision.pergunta) return { ok: false, reason: "invalid_question" };
    id = decision.pergunta;
    // Estado: não refaz a pergunta PF/PJ quando o tipo já é conhecido.
    if (id === "pf_ou_pj" && (clientType === "pf" || clientType === "pj")) id = "intencao";
    text = QUESTIONS[id];
  } else if (decision.acao === "fora_escopo") {
    // Pedido legítimo que só parece fora de escopo (ex.: "imprimir uma folha com equação") nunca recebe a resposta de escopo.
    if (hasInScopeSignal(userText)) return { ok: false, reason: "scope_vetoed" };
    id = "fora_escopo";
    text = OUT_OF_SCOPE_REPLY;
  } else {
    return { ok: false, reason: "not_a_public_reply" };
  }

  if (!text) return { ok: false, reason: "unknown_reply_id" };
  if (typeof lastAssistantText === "string" && lastAssistantText.trim() === text.trim()) {
    return { ok: false, reason: "duplicate_reply" };
  }
  return { ok: true, id, text, kind };
}

// Primeiro bloco de texto da resposta (só para log/diagnóstico — NUNCA é enviado ao cliente).
export function extractText(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const t = blocks.find((b) => b?.type === "text");
  return typeof t?.text === "string" ? t.text : "";
}
