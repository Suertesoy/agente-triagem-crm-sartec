// Fixtures do agente V2: o schema de registrar_turno marca TODOS os campos como obrigatórios e a validação
// (B1) rejeita decisões incompletas. Os testes escrevem só o que importa; os campos "vazios legítimos"
// (consolidação não aplicável, briefing vazio, cor branca) são completados aqui, como a API faria.
export const EMPTY_TURN_FIELDS = Object.freeze({
  intencao: "outro",
  perfil: "desconhecido",
  categoria: "cliente",
  acao: "nenhuma",
  responder: false,
  resposta: "",
  sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
  motivo: "nenhum",
  prioridade: "normal",
  fatos_usados: [],
  resumo_interno: "",
  itens: [],
  consolidacao: "nao_se_aplica",
  briefing: { pedido_atual: "", informacoes_coletadas: [], pendencias: [] },
  cor_inicial: { cor: "branco", evidencia: "", triagem_incompleta: false },
});

export const completeTurn = (input) => ({ ...structuredClone(EMPTY_TURN_FIELDS), ...input });

/** Resposta da API com a ferramenta registrar_turno, terminada normalmente. */
export const turnApiResponse = (toolName, input, { id = "toolu_test", stop_reason = "tool_use", usage } = {}) => ({
  content: [{ type: "tool_use", id, name: toolName, input: completeTurn(input) }],
  usage: usage || { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 },
  stop_reason,
});
