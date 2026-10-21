// Decisão estruturada do agente.
//
// O modelo responde chamando a ferramenta `registrar_decisao` (tool_choice
// forçado): a decisão operacional (responder / perguntar / encaminhar) vem em
// campos validados, separada do texto. O texto de encaminhamento é do sistema.
//
// Compatibilidade: se a resposta não trouxer a ferramenta (modelo antigo,
// fake de teste, erro de formato), extractDecision() devolve null e o chamador
// cai no caminho legado de texto livre — onde detectTeamPromise() ainda
// impede promessa sem estado.
import { HANDOFF_REASONS } from "./handoff.js";

export const DECISION_TOOL_NAME = "registrar_decisao";

export const DECISION_TOOL = {
  name: DECISION_TOOL_NAME,
  description:
    "Registra a decisão operacional do atendimento e a mensagem a enviar ao cliente. " +
    "Chame SEMPRE esta ferramenta para responder.",
  input_schema: {
    type: "object",
    properties: {
      acao: {
        type: "string",
        enum: ["responder", "perguntar", "encaminhar"],
        description:
          "responder = resposta direta e informativa; perguntar = uma única pergunta curta necessária; " +
          "encaminhar = passar o atendimento para a equipe humana agora.",
      },
      motivo: {
        type: "string",
        enum: HANDOFF_REASONS,
        description: "Obrigatório quando acao=encaminhar. Motivo principal do encaminhamento.",
      },
      prioridade: {
        type: "string",
        enum: ["normal", "alta"],
        description: "alta somente para urgência declarada ou reclamação/problema com pedido anterior.",
      },
      mensagem: {
        type: "string",
        description:
          "Texto para o cliente quando acao é responder ou perguntar. Quando acao=encaminhar, deixe vazio " +
          "(o sistema envia o aviso de encaminhamento) — exceto a abertura curta permitida para itens do catálogo (ex.: \"Tem sim!\").",
      },
      resumo: {
        type: "string",
        description:
          "Uma frase objetiva para a atendente: o que o cliente quer, itens, gatilhos (urgência, reclamação) " +
          "e o que você já informou a ele. Sem dados pessoais desnecessários.",
      },
      itens: {
        type: "array",
        items: { type: "string" },
        description: "Itens ou produtos citados pelo cliente, um por entrada (opcional).",
      },
    },
    required: ["acao", "resumo"],
  },
};

const clip = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

// → { acao, motivo, prioridade, mensagem, resumo, itens } | null
export function extractDecision(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const block = blocks.find((b) => b?.type === "tool_use" && b?.name === DECISION_TOOL_NAME);
  const input = block?.input;
  if (!input || typeof input !== "object") return null;
  if (!["responder", "perguntar", "encaminhar"].includes(input.acao)) return null;

  const items = Array.isArray(input.itens)
    ? input.itens.map((i) => clip(i, 80)).filter(Boolean).slice(0, 12)
    : [];

  return {
    acao: input.acao,
    motivo: HANDOFF_REASONS.includes(input.motivo) ? input.motivo : "outro",
    prioridade: input.prioridade === "alta" ? "alta" : "normal",
    mensagem: typeof input.mensagem === "string" ? input.mensagem.trim().slice(0, 1200) : "",
    resumo: clip(input.resumo, 200),
    itens: items,
  };
}

// Primeiro bloco de texto da resposta (caminho legado).
export function extractText(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const t = blocks.find((b) => b?.type === "text");
  return typeof t?.text === "string" ? t.text : "";
}
