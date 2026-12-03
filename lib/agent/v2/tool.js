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
// V2.1: "sinalizar_atencao" foi removida — não há mais destaque automático do card
// por urgência/frustração depois do encaminhamento.
export const ACTIONS = ["nenhuma", "encaminhar_humano"];
export const INITIAL_COLORS = ["branco", "amarelo", "vermelho"];
export const CONSOLIDATION = ["nao_se_aplica", "perguntando_mais_itens", "pedido_completo"];
export const ITEM_STATUS = ["ativo", "cancelado"];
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
          "nenhuma = só responder ou ficar em silêncio.",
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
        description: "Lista COMPLETA e atual dos produtos/serviços do pedido deste ciclo (não só o que mudou). Mesmo nome de produto ao atualizar; correção substitui; desistência = situacao \"cancelado\". Só o que o cliente disse.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            produto: { type: "string", description: "Nome do produto/serviço, como o cliente disse (ex.: \"caderno 10 matérias\")." },
            quantidade: { type: "string", description: "Quantidade informada (ex.: \"2\", \"meio metro\"); vazio se não disse." },
            caracteristicas: { type: "string", description: "Cor, tamanho, marca etc. informados; vazio se não disse." },
            situacao: { type: "string", enum: ITEM_STATUS },
          },
          required: ["produto", "quantidade", "caracteristicas", "situacao"],
        },
      },
      consolidacao: {
        type: "string", enum: CONSOLIDATION,
        description: "perguntando_mais_itens = você está perguntando se a pessoa quer incluir mais itens antes de encaminhar (acao=nenhuma); pedido_completo = a pessoa terminou (encaminhe); nao_se_aplica nos demais casos.",
      },
      briefing: {
        type: "object",
        additionalProperties: false,
        description: "Briefing para o atendente, sobre o pedido ATUAL (este ciclo). Só o que o cliente disse ou o contexto mostra; nada inventado; sem repetir o que já está em itens. Listas vazias quando não houver.",
        properties: {
          pedido_atual: { type: "string", description: "Uma frase: o que o cliente quer agora. Vazio se ainda não disse." },
          informacoes_coletadas: { type: "array", items: { type: "string" }, description: "Dados já informados úteis ao atendente (escola/série, prazo citado, retirada/entrega, empresa/setor, forma de pagamento…), um por entrada." },
          pendencias: { type: "array", items: { type: "string" }, description: "O que ainda falta para a equipe dar andamento (ex.: \"confirmar disponibilidade e preço\"), um por entrada." },
        },
        required: ["pedido_atual", "informacoes_coletadas", "pendencias"],
      },
      cor_inicial: {
        type: "object",
        additionalProperties: false,
        description: "Cor inicial do card na fila (o sistema só usa no encaminhamento e o código valida). Na dúvida, branco ou amarelo.",
        properties: {
          cor: {
            type: "string", enum: INITIAL_COLORS,
            description: "branco = atendimento normal; amarelo = triagem incompleta (não deu para entender o pedido); vermelho = SOMENTE insatisfação intensa, clara e inequívoca do cliente. Nunca vermelho por mensagem curta, emoji, pontuação, letras maiúsculas isoladas, pedido de atendente ou falta de resposta.",
          },
          evidencia: { type: "string", description: "Para vermelho: trecho LITERAL de uma mensagem do cliente deste ciclo que mostra a insatisfação. Vazio nos outros casos." },
          triagem_incompleta: { type: "boolean", description: "true se o pedido ainda não ficou claro." },
        },
        required: ["cor", "evidencia", "triagem_incompleta"],
      },
    },
    required: ["intencao", "perfil", "categoria", "sinais", "acao", "motivo", "prioridade", "responder", "resposta", "fatos_usados", "resumo_interno", "itens", "consolidacao", "briefing", "cor_inicial"],
  },
};

// ── Validação da resposta do modelo (B1) ──────────────────────────────────
// Uma decisão só vale se a resposta terminou normalmente E a estrutura completa exigida pelo schema está
// presente. Campo AUSENTE (chave inexistente) indica corte/erro; campo VAZIO ("", [], false) é informação
// legítima — o schema marca tudo como obrigatório, então "nada a informar" sempre vem como valor vazio.
const REQUIRED_TOP = TURN_TOOL.input_schema.required;
const isStr = (v) => typeof v === "string";
const isBool = (v) => typeof v === "boolean";
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** → { missing: ["campo", "briefing.pendencias"], invalid: ["intencao"] } (só nomes de campos — nada do conteúdo). */
export function validateTurnInput(input) {
  const missing = [];
  const invalid = [];
  if (!isObj(input)) return { missing: ["(entrada)"], invalid: [] };
  for (const k of REQUIRED_TOP) if (!(k in input)) missing.push(k);
  const chk = (path, ok) => { if (!ok) invalid.push(path); };
  if ("intencao" in input) chk("intencao", INTENTS.includes(input.intencao));
  if ("perfil" in input) chk("perfil", PROFILES.includes(input.perfil));
  if ("categoria" in input) chk("categoria", CATEGORIES.includes(input.categoria));
  if ("acao" in input) chk("acao", ACTIONS.includes(input.acao));
  if ("motivo" in input) chk("motivo", input.motivo === "nenhum" || V2_HANDOFF_REASONS.includes(input.motivo));
  if ("prioridade" in input) chk("prioridade", input.prioridade === "normal" || input.prioridade === "alta");
  if ("responder" in input) chk("responder", isBool(input.responder));
  if ("resposta" in input) chk("resposta", isStr(input.resposta));
  if ("resumo_interno" in input) chk("resumo_interno", isStr(input.resumo_interno));
  if ("consolidacao" in input) chk("consolidacao", CONSOLIDATION.includes(input.consolidacao));
  if ("fatos_usados" in input) chk("fatos_usados", Array.isArray(input.fatos_usados));
  if ("sinais" in input) {
    if (!isObj(input.sinais)) invalid.push("sinais");
    else for (const k of ["frustracao", "mudanca_de_assunto", "cliente_repetiu_informacao", "urgencia"]) {
      if (!(k in input.sinais)) missing.push(`sinais.${k}`); else chk(`sinais.${k}`, isBool(input.sinais[k]));
    }
  }
  if ("itens" in input) {
    if (!Array.isArray(input.itens)) invalid.push("itens");
    else input.itens.forEach((it, i) => {
      if (isStr(it)) return; // forma antiga (string) — parseItems aceita
      if (!isObj(it)) { invalid.push(`itens[${i}]`); return; }
      for (const k of ["produto", "quantidade", "caracteristicas", "situacao"]) {
        if (!(k in it)) missing.push(`itens[${i}].${k}`);
      }
      if ("situacao" in it) chk(`itens[${i}].situacao`, ITEM_STATUS.includes(it.situacao));
    });
  }
  if ("briefing" in input) {
    if (!isObj(input.briefing)) invalid.push("briefing");
    else {
      const b = input.briefing;
      if (!("pedido_atual" in b)) missing.push("briefing.pedido_atual"); else chk("briefing.pedido_atual", isStr(b.pedido_atual));
      if (!("informacoes_coletadas" in b)) missing.push("briefing.informacoes_coletadas"); else chk("briefing.informacoes_coletadas", Array.isArray(b.informacoes_coletadas));
      if (!("pendencias" in b)) missing.push("briefing.pendencias"); else chk("briefing.pendencias", Array.isArray(b.pendencias));
    }
  }
  if ("cor_inicial" in input) {
    if (!isObj(input.cor_inicial)) invalid.push("cor_inicial");
    else {
      const c = input.cor_inicial;
      if (!("cor" in c)) missing.push("cor_inicial.cor"); else chk("cor_inicial.cor", INITIAL_COLORS.includes(c.cor));
      if (!("evidencia" in c)) missing.push("cor_inicial.evidencia"); else chk("cor_inicial.evidencia", isStr(c.evidencia));
      if (!("triagem_incompleta" in c)) missing.push("cor_inicial.triagem_incompleta"); else chk("cor_inicial.triagem_incompleta", isBool(c.triagem_incompleta));
    }
  }
  return { missing, invalid };
}

/**
 * Diagnóstico da resposta inteira da API.
 * → { ok, reason: null|"max_tokens"|"refusal"|"sem_ferramenta"|"campos_ausentes"|"valores_invalidos",
 *     stopReason, missing: [], invalid: [] }
 * Uma resposta com stop_reason=max_tokens NUNCA é válida, mesmo que a ferramenta tenha vindo "quase completa".
 */
export function validateTurnResponse(response) {
  const stopReason = response?.stop_reason || null;
  const base = { ok: false, reason: null, stopReason, missing: [], invalid: [] };
  if (stopReason === "max_tokens") return { ...base, reason: "max_tokens" };
  if (stopReason === "refusal") return { ...base, reason: "refusal" };
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const block = blocks.find((b) => b?.type === "tool_use" && b?.name === TURN_TOOL_NAME);
  if (!block) return { ...base, reason: "sem_ferramenta" };
  const { missing, invalid } = validateTurnInput(block.input);
  if (missing.length) return { ...base, reason: "campos_ausentes", missing: missing.slice(0, 10), invalid: invalid.slice(0, 10) };
  if (invalid.length) return { ...base, reason: "valores_invalidos", invalid: invalid.slice(0, 10) };
  return { ...base, ok: true };
}

const clip = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** Itens estruturados (aceita também a forma antiga: string "2 cadernos azuis"). */
export function parseItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(0, 30)) {
    if (typeof raw === "string") { const p = clip(raw, 100); if (p) out.push({ produto: p, quantidade: "", caracteristicas: "", situacao: "ativo" }); continue; }
    if (!raw || typeof raw !== "object") continue;
    const produto = clip(raw.produto, 80);
    if (!produto) continue;
    out.push({
      produto, quantidade: clip(raw.quantidade, 30), caracteristicas: clip(raw.caracteristicas, 120),
      situacao: ITEM_STATUS.includes(raw.situacao) ? raw.situacao : "ativo",
    });
  }
  return out;
}

const clipList = (v, n, max) => (Array.isArray(v) ? [...new Set(v.map((x) => clip(x, n)).filter(Boolean))].slice(0, max) : []);
function parseBriefing(b) {
  const o = b && typeof b === "object" ? b : {};
  return {
    pedido_atual: clip(o.pedido_atual, 240),
    informacoes_coletadas: clipList(o.informacoes_coletadas, 140, 10),
    pendencias: clipList(o.pendencias, 140, 6),
  };
}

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
    itens: parseItems(input.itens),
    consolidacao: CONSOLIDATION.includes(input.consolidacao) ? input.consolidacao : "nao_se_aplica",
    briefing: parseBriefing(input.briefing),
    cor_inicial: {
      cor: INITIAL_COLORS.includes(input.cor_inicial?.cor) ? input.cor_inicial.cor : "branco",
      evidencia: clip(input.cor_inicial?.evidencia, 300),
      triagem_incompleta: Boolean(input.cor_inicial?.triagem_incompleta),
    },
  };
}
