// Modelo FALSO do laboratório (LAB_FAKE_MODEL=true): valida o encanamento sem
// custo. NÃO representa a qualidade do modelo real — as respostas são marcadas
// com "[ensaio]" e vêm de regras simples sobre a última mensagem do cliente.
const est = (s) => Math.ceil(String(s || "").length / 4);

function lastClientText(req) {
  const text = req.messages?.[0]?.content?.map?.((c) => c.text || "").join("\n") || "";
  const tail = text.split("## 5. Mensagem recebida")[1] || "";
  return tail.toLowerCase();
}

function decide(msg) {
  const base = {
    intencao: "outro", perfil: "desconhecido", categoria: "cliente",
    sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
    acao: "nenhuma", motivo: "nenhum", prioridade: "normal", responder: true,
    resposta: "[ensaio] Como posso ajudar?", fatos_usados: [], resumo_interno: "[ensaio] resumo", itens: [],
  };
  if (/fornecedor|representante/.test(msg)) return { ...base, intencao: "fornecedor", categoria: "fornecedor", acao: "encaminhar_humano", motivo: "fornecedor", resposta: "[ensaio] Vou encaminhar você para a nossa equipe dar continuidade." };
  if (/humano\?|rob[oô]/.test(msg)) return { ...base, intencao: "pergunta_identidade", resposta: "[ensaio] Não, sou o assistente virtual da Sartec. Se preferir, posso passar você para a equipe." };
  if (/atendente|pessoa|humano/.test(msg)) return { ...base, intencao: "pedido_humano", acao: "encaminhar_humano", motivo: "pedido_humano", resposta: "[ensaio] Vou passar você para a nossa equipe." };
  if (/n[aã]o adiantou|demora|ningu[eé]m/.test(msg)) return { ...base, intencao: "reclamacao_atendimento", sinais: { ...base.sinais, frustracao: true }, acao: "sinalizar_atencao", resposta: "[ensaio] Poxa, desculpe. Deixei seu atendimento destacado para a equipe." };
  if (/tem |têm|pre[cç]o|quanto/.test(msg)) return { ...base, intencao: "consulta_estoque_preco", acao: "encaminhar_humano", motivo: "estoque_preco", resposta: "[ensaio] Vou passar para a equipe conferir esse item e o valor." };
  if (/lista/.test(msg)) return { ...base, intencao: "lista_escolar", itens: ["[ensaio] item"], acao: "encaminhar_humano", motivo: "orcamento_lista", resposta: "[ensaio] Recebi a lista, vou passar para a equipe montar o orçamento." };
  if (/hor[aá]rio|que horas/.test(msg)) return { ...base, intencao: "duvida_informacao", fatos_usados: ["horario_padrao"], resposta: "[ensaio] Funcionamos de segunda a sexta das 8h30 às 18h30 e sábado das 9h às 14h. Em feriados, confirme com a equipe." };
  if (/obrigad|valeu/.test(msg)) return { ...base, intencao: "agradecimento", responder: false, resposta: "" };
  return base;
}

export default class Anthropic {
  constructor() {}
  get messages() {
    return {
      create: async (req) => {
        await new Promise((r) => setTimeout(r, 150));
        const sys = (req.system || []).map((b) => b.text).join("");
        const msgText = JSON.stringify(req.messages || []);
        if (!req.tools) return { content: [{ type: "text", text: "{}" }], usage: { input_tokens: est(msgText), output_tokens: 2 } };
        const input = decide(lastClientText(req));
        return {
          content: [{ type: "tool_use", id: "toolu_lab", name: "registrar_turno", input }],
          usage: { input_tokens: est(msgText), output_tokens: est(JSON.stringify(input)), cache_read_input_tokens: est(sys) + 900, cache_creation_input_tokens: 0 },
          stop_reason: "tool_use",
        };
      },
    };
  }
}
