// Contrato de saída do agente V2: UMA ferramenta por turno com a compreensão
// (intenção, perfil, categoria, sinais), a ação pedida ao sistema e a RESPOSTA
// redigida pela própria IA. O código executa a ação, confirma, valida a
// resposta (guard.js) e só então envia.
import { FACT_IDS } from "./knowledge.js";
import { HANDOFF_REASONS } from "../handoff.js";

export const TURN_TOOL_NAME = "registrar_turno";

export const INTENTS = [
  "cumprimento", "compra_produto", "orcamento_lista", "lista_escolar", "consulta_estoque_preco",
  "duvida_informacao", "xerox_impressao", "pedido_humano", "pergunta_identidade", "reclamacao_atendimento",
  "problema_pedido", "fornecedor", "pos_venda_avaliacao", "agradecimento", "complemento_informacao",
  "fora_do_escopo", "outro",
];
export const PROFILES = ["pf", "pj", "desconhecido"];
export const CATEGORIES = ["cliente", "fornecedor", "outro"];
export const ACTIONS = ["nenhuma", "encaminhar_humano", "sinalizar_atencao"];
export const V2_HANDOFF_REASONS = [...new Set([...HANDOFF_REASONS, "fornecedor"])];

export const TURN_TOOL = {
  name: TURN_TOOL_NAME,
  description:
    "Registra a sua leitura do turno e a resposta ao cliente. Chame SEMPRE esta ferramenta, uma vez por turno. " +
    "Você escreve a resposta; o sistema executa a ação pedida, confere a resposta e envia.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      intencao: { type: "string", enum: INTENTS, description: "Intenção principal da(s) mensagem(ns) recebida(s) agora." },
      perfil: { type: "string", enum: PROFILES, description: "pf = uso pessoal; pj = compra para empresa/órgão; desconhecido se não der para saber (não pergunte se não for necessário)." },
      categoria: { type: "string", enum: CATEGORIES, description: "fornecedor = quer VENDER para a Sartec ou falar com compras como fornecedor/representante. Independe de PF/PJ." },
      sinais: {
        type: "object",
        additionalProperties: false,
        properties: {
          frustracao: { type: "boolean" },
          mudanca_de_assunto: { type: "boolean" },
          cliente_repetiu_informacao: { type: "boolean" },
          urgencia: { type: "boolean" },
        },
        required: ["frustracao", "mudanca_de_assunto", "cliente_repetiu_informacao", "urgencia"],
      },
      acao: {
        type: "string",
        enum: ACTIONS,
        description:
          "encaminhar_humano = o sistema grava o encaminhamento para a equipe AGORA (só use se ainda não estiver encaminhado); " +
          "sinalizar_atencao = já encaminhado e precisa de atenção (reclamação, demora, urgência): o sistema destaca o card; nenhuma = só responder ou ficar em silêncio.",
      },
      motivo: {
        type: "string",
        enum: [...V2_HANDOFF_REASONS, "nenhum"],
        description: "Motivo quando acao=encaminhar_humano (use 'fornecedor' para fornecedores); 'nenhum' nos demais casos.",
      },
      prioridade: { type: "string", enum: ["normal", "alta"] },
      responder: { type: "boolean", description: "false = silêncio deliberado (ex.: complemento simples enquanto aguarda a equipe)." },
      resposta: {
        type: "string",
        description: "Mensagem ao cliente, em português brasileiro natural. Vazia quando responder=false. Escreva assumindo que a acao pedida foi executada.",
      },
      fatos_usados: {
        type: "array",
        items: { type: "string", enum: FACT_IDS },
        description: "Ids dos fatos oficiais em que a resposta se apoia (vazio se nenhum).",
      },
      resumo_interno: {
        type: "string",
        description: "1–2 frases para a equipe: quem é, o que quer, o que já informou, o que falta. Nunca é enviado ao cliente.",
      },
      itens: {
        type: "array",
        items: { type: "string" },
        description: "Itens/produtos citados pelo cliente neste ciclo, um por entrada, com os detalhes que ele deu.",
      },
    },
    required: ["intencao", "perfil", "categoria", "sinais", "acao", "motivo", "prioridade", "responder", "resposta", "fatos_usados", "resumo_interno", "itens"],
  },
};

const clip = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** Extrai e normaliza a saída da ferramenta. null = resposta sem a ferramenta / formato inválido. */
export function parseTurn(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const block = blocks.find((b) => b?.type === "tool_use" && b?.name === TURN_TOOL_NAME);
  const input = block?.input;
  if (!input || typeof input !== "object") return null;
  if (!INTENTS.includes(input.intencao) || !ACTIONS.includes(input.acao)) return null;
  const sinais = input.sinais && typeof input.sinais === "object" ? input.sinais : {};
  const resposta = typeof input.resposta === "string" ? input.resposta.trim() : "";
  return {
    intencao: input.intencao,
    perfil: PROFILES.includes(input.perfil) ? input.perfil : "desconhecido",
    categoria: CATEGORIES.includes(input.categoria) ? input.categoria : "cliente",
    sinais: {
      frustracao: Boolean(sinais.frustracao),
      mudanca_de_assunto: Boolean(sinais.mudanca_de_assunto),
      cliente_repetiu_informacao: Boolean(sinais.cliente_repetiu_informacao),
      urgencia: Boolean(sinais.urgencia),
    },
    acao: input.acao,
    motivo: V2_HANDOFF_REASONS.includes(input.motivo) ? input.motivo : null,
    prioridade: input.prioridade === "alta" ? "alta" : "normal",
    responder: Boolean(input.responder) && resposta.length > 0,
    resposta,
    fatos_usados: Array.isArray(input.fatos_usados) ? input.fatos_usados.filter((f) => FACT_IDS.includes(f)) : [],
    resumo_interno: clip(input.resumo_interno, 300),
    itens: Array.isArray(input.itens) ? input.itens.map((i) => clip(i, 100)).filter(Boolean).slice(0, 20) : [],
  };
}
