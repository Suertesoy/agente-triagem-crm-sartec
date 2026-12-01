// Núcleo do encaminhamento (handoff) para a equipe humana — funções puras.
//
// Princípio: a DECISÃO de encaminhar é estado do sistema, separada do TEXTO
// enviado ao cliente. O texto de encaminhamento é gerado aqui (modelos
// fixos), nunca pela IA, e só é enviado depois que o estado foi gravado.
import { recordEvent, ACTORS } from "./events.js";
import { buildStockPriceAck } from "./approved-replies.js";

export const HANDOFF_REASONS = [
  "pedido_humano",
  "reclamacao",
  "urgencia",
  "estoque_preco",
  "orcamento_lista",
  "midia_nao_interpretada",
  "pj",
  "retorno",
  "erro_tecnico",
  "atraso_assistente",
  "fornecedor", // agente V2: quem quer vender para a Sartec (independe de PF/PJ)
  "outro",
];

export const HANDOFF_REASON_LABELS = {
  pedido_humano: "Pediu atendente",
  reclamacao: "Reclamação",
  urgencia: "Urgente",
  estoque_preco: "Estoque/preço",
  orcamento_lista: "Orçamento/lista",
  midia_nao_interpretada: "Arquivo",
  pj: "PJ",
  retorno: "Retorno",
  erro_tecnico: "Falha técnica",
  atraso_assistente: "Assistente atrasou",
  fornecedor: "Fornecedor",
  outro: "",
};

// ─── Promessa de equipe em texto livre (rede de segurança) ────────────────────
// Qualquer resposta que PROMETA acionar a equipe tem que corresponder a um
// estado de handoff gravado. O detector antigo exigia 4 frases literais e
// deixava passar "vou passar isso para a equipe", "vou avisar à equipe",
// "vou checar com a equipe"… (62 casos em 13 dias na auditoria).
const PROMISE_VERBS =
  "(?:passar|passarei|encaminhar|encaminharei|avisar|avisarei|chamar|chamarei|repassar|repassarei|acionar|acionarei|checar|verificar|consultar|confirmar|alertar|direcionar|transferir|informar|perguntar|falar|conversar|pedir|solicitar|combinar|alinhar)";
const TEAM_WORDS =
  "(?:equipe|atendente|atendentes|time|pessoal|setor|respons[aá]vel|vendedor|vendedora|colegas?)";
const PROMISE_RE_1 = new RegExp(
  `\\b(?:vou|irei|vamos|j[aá]\\s+vou|estou|estarei)\\b[^.!?\\n]{0,50}?\\b${PROMISE_VERBS}\\b[^.!?\\n]{0,50}?\\b${TEAM_WORDS}\\b`,
  "i"
);
const PROMISE_RE_2 = new RegExp(
  `\\b(?:equipe|atendente)s?\\s+(?:j[aá]\\s+)?(?:vai|ir[aá]|entrar[aá]|responder[aá]|confirmar[aá]|retornar[aá]|falar[aá]|te\\s+atender)\\b`,
  "i"
);
const PROMISE_RE_3 =
  /\b(?:chamei|acionei|avisei)\s+(?:a|nossa)\s+equipe\b|\bpassei\s+[^.!?\n]{0,30}\s+para\s+(?:a|nossa)\s+equipe\b/i;

export function detectTeamPromise(text) {
  if (typeof text !== "string" || !text) return false;
  const lower = text.toLowerCase();
  if (lower.includes("wa.me/551239341666")) return false; // redirecionamento de xerox ≠ handoff
  return PROMISE_RE_1.test(text) || PROMISE_RE_2.test(text) || PROMISE_RE_3.test(text);
}

// ─── Sinais do cliente (determinísticos, conservadores: só antecipam o humano) ─
const URGENT_RE =
  /\burgent[ea]s?\b|\burg[eê]ncia\b|\bo\s+quanto\s+antes\b|\bcom\s+pressa\b|\b(?:preciso|precisando|precisamos)\b[^.!?\n]{0,25}\b(?:hoje|agora|j[aá])\b|\b(?:pra|para)\s+hoje\b|\bé\s+pra\s+j[aá]\b/i;
const PROBLEM_RE =
  /\bn[aã]o\s+(?:chegou|chegaram|veio|vieram|recebi|recebemos|foi\s+entregue|foram\s+entregues|era|eram)\b|\bainda\s+n[aã]o\s+(?:chegou|veio|recebi)\b|\bfaltou\b|\bfaltando\b|\bfalta(?:m|ram)?\b[^.!?\n]{0,20}\b(?:item|itens|produto|pedido)\b|\b(?:errad[oa]s?|trocad[oa]s?|diferentes?)\b|\bquebrad[oa]s?\b|\bestragad[oa]s?\b|\bdefeito\b|\breclam\w*|\bp[eé]ssim\w*|\babsurdo\b|\bdevolu\w*|\breembols\w*|\bestorno\b|\batrasad[oa]\b|\bdemor\w*/i;
const PAYMENT_RE =
  /\bpix\b|\bpagamento\b|\bpaguei\b|\bcomprovante\b|\bboleto\b|\bcobran[cç]\w*|\bnota\s+fiscal\b|\bnf-?e?\b|\brecibo\b/i;
const CONTINUATION_RE =
  /\b(?:meu|nosso|o|aquele|esse)\s+pedido\b|\bpedido\s+de\s+(?:ontem|hoje|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|semana)\b|\bminha\s+compra\b|\b(?:sobre|do|da)\s+(?:o\s+|a\s+)?(?:or[cç]amento|compra|pedido)\b|\bconforme\s+(?:combinado|conversamos)\b|\bcomo\s+combinamos\b/i;

export function classifyClientSignals(text) {
  const t = typeof text === "string" ? text : "";
  return {
    urgent: URGENT_RE.test(t),
    problem: PROBLEM_RE.test(t),
    payment: PAYMENT_RE.test(t),
    continuation: CONTINUATION_RE.test(t),
  };
}

// Motivo/prioridade determinísticos a partir do texto do cliente (ou null).
export function deterministicHandoffTrigger(text, { explicitHuman = false } = {}) {
  const s = classifyClientSignals(text);
  if (s.problem) return { reason: "reclamacao", priority: s.urgent ? "alta" : "normal" };
  if (s.urgent) return { reason: "urgencia", priority: "alta" };
  if (explicitHuman) return { reason: "pedido_humano", priority: "normal" };
  return null;
}

// Mensagem do cliente depois de a conversa ser resolvida:
//   "ack"   — só agradecimento/confirmação (não reabre card);
//   "human" — continuação/problema/pagamento/urgência/pedido de humano → humano;
//   "new"   — pode ser demanda nova → triagem curta.
const ACK_WORDS = new Set([
  "obrigado", "obrigada", "obrigadao", "obrigadinho", "obrigadinha", "obg", "brigado", "brigada",
  "obrigados", "obrigadas", "valeu", "vlw", "ok", "okay", "oks", "blz", "beleza", "certo", "combinado",
  "perfeito", "show", "otimo", "legal", "entendi", "entendido", "tmj", "muito", "de", "nada",
  "disponha", "imagina", "grato", "grata", "agradeco", "fechado", "abraco",
]);

function stripAccents(s) {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// Contexto de pós-venda (houve solicitação de avaliação no Google há poucos
// dias): confirmações típicas ("avaliei", "pronto, deixei 5 estrelas") contam
// como agradecimento e manifestações de insatisfação vão para o humano. Só
// vale com reviewContext=true — fora dele a classificação é a de sempre.
const REVIEW_ACK_WORDS = new Set([
  "avaliei", "avaliado", "avaliada", "avaliacao", "avaliar", "avaliando", "vou", "ja", "feito", "feita",
  "pronto", "pronta", "deixei", "estrela", "estrelas", "5", "cinco", "nota", "sim", "claro", "com", "certeza",
  "pode", "deixar", "voces", "voce", "sao", "otimos", "otimas", "otima", "excelente", "excelentes",
  "adorei", "amei", "gostei", "recomendo", "sempre", "top", "atendimento", "bom", "boa", "muito",
  "maravilhoso", "maravilhosa", "parabens", "sucesso", "e", "o", "a", "os", "as", "de", "do", "da", "pelo", "pela", "nada",
  "nao", "ainda", "depois", "mais", "tarde", "logo",
]);
const REVIEW_COMPLAINT_RE =
  /\bn[aã]o\s+(?:gostei|gostamos|fiquei\s+satisfeit[oa]|fui\s+bem\s+atendid[oa])\b|\bruim\b|\bhorr[ií]ve(?:l|is)\b|\binsatisfeit[oa]s?\b|\bdecepcion\w*|\bmal\s+atendid[oa]\b|\bdesrespeit\w*|\bdescaso\b|\bfalta\s+de\s+respeito\b/i;

export function isReviewComplaint(text) {
  return typeof text === "string" && REVIEW_COMPLAINT_RE.test(text);
}

export function classifyReturnMessage(text, { hasMedia = false, explicitHuman = false, reviewContext = false } = {}) {
  if (hasMedia) return "human"; // arquivo/foto após resolução: conservador → humano
  const t = typeof text === "string" ? text.trim() : "";
  if (!t) return "human";
  if (explicitHuman) return "human";
  const sig = classifyClientSignals(t);
  if (sig.urgent || sig.problem || sig.payment || sig.continuation) return "human";
  if (reviewContext && isReviewComplaint(t)) return "human";

  // Só emoji/pontuação (👍 🙏 ❤️)?
  const lettersOnly = stripAccents(t.toLowerCase()).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!lettersOnly) return /\?/.test(t) ? "new" : "ack";
  if (/\?/.test(t)) return "new";
  const words = lettersOnly.split(" ");
  const isAck = (w) => ACK_WORDS.has(w) || ACK_WORDS.has(stripAccents(w)) || (reviewContext && REVIEW_ACK_WORDS.has(w));
  if (words.length <= (reviewContext ? 10 : 6) && words.every(isAck)) return "ack";
  return "new";
}

// Texto "substantivo": mais do que cumprimento, escolha PF/PJ ou agradecimento.
const NOISE_RE =
  /\b(oi+|ol[aá]|hey|hi|bom\s+dia|boa\s+tarde|boa\s+noite|boas|tudo\s+bem|td\s+bem|e\s+a[ií]|eae|opa|hello|pessoa\s+f[ií]sica|pessoa\s+jur[ií]dica|sou\s+pf|sou\s+pj|\bpf\b|\bpj\b|uso\s+pessoal|para\s+uso\s+pessoal)\b/gi;
export function isSubstantiveText(text) {
  if (typeof text !== "string") return false;
  const stripped = text.replace(NOISE_RE, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (stripped.length < 6) return false;
  return classifyReturnMessage(stripped) !== "ack";
}

// ─── Textos de encaminhamento gerados pelo sistema ────────────────────────────
const ACK_TEXTS = {
  pedido_humano: "Claro! Já chamei a equipe 🤝",
  reclamacao: "Sinto muito pelo transtorno. Registrei sua solicitação e já chamei a equipe 🤝",
  urgencia: "Entendido, registrei a urgência. Já chamei a equipe 🤝",
  estoque_preco: "Vou passar para a equipe conferir se temos esse item e te informar o valor.",
  orcamento_lista: "Recebi sua lista. Já passei para a equipe montar o orçamento 🤝",
  midia_nao_interpretada: "Recebi seu arquivo 📎 Já passei para a equipe dar uma olhada.",
  pj: "Perfeito! Já vou direcionar seu atendimento para a equipe.",
  retorno: "Recebi sua mensagem. Já chamei a equipe para continuar com você 🤝",
  erro_tecnico: "Tive um problema técnico, mas já registrei seu atendimento e chamei a equipe 🤝",
  atraso_assistente: "Anotado! Já passei para a equipe 🤝",
  outro: "Anotado! Já passei para a equipe 🤝",
};

const NEUTRAL_ERROR_TEXT =
  "Desculpe, tive um problema técnico agora. Pode reenviar sua mensagem em alguns instantes? 🙏";

export function neutralErrorReply() {
  return NEUTRAL_ERROR_TEXT;
}

// `context` = texto do CLIENTE (e itens citados) usado só para escolher variações aprovadas
// (categoria do catálogo, restrição de serviço). Nunca recebe texto escrito pelo modelo.
export function buildHandoffAck({ reason = "outro", priority = "normal", context = "" } = {}) {
  if (reason === "estoque_preco") return buildStockPriceAck(context);
  if (reason === "reclamacao" && priority === "alta") {
    return "Sinto muito pelo transtorno. Registrei sua solicitação com urgência e já chamei a equipe 🤝";
  }
  return ACK_TEXTS[reason] || ACK_TEXTS.outro;
}

// ─── Estado de handoff (única definição) ──────────────────────────────────────
// Aplica o estado de "encaminhado" na sessão em memória e registra os eventos
// na trilha da sessão. NÃO grava no Redis — quem grava é commitHandoff().
export function applyHandoffState(session, info = {}, now = new Date(), { silentAfter = false } = {}) {
  const reason = HANDOFF_REASONS.includes(info.reason) ? info.reason : "outro";
  const priority = info.priority === "alta" ? "alta" : "normal";
  const ts = now.toISOString();

  recordEvent(session, "handoff_requested", {
    actor: ACTORS.agent(),
    reason,
    priority,
    trigger: info.trigger || "agent_decision",
  }, now);

  const id = `hof_${Math.random().toString(36).slice(2, 10)}${now.getTime().toString(36)}`;
  session.handoffDone = true;
  session.postHandoffReplySent = Boolean(silentAfter);
  session.status = "aguardando_humano";
  session.handoffAt = session.handoffAt || ts;
  session.triageVisible = false;
  if (!session.pipelineStatus) session.pipelineStatus = "novo";
  session.handoffReason = reason;
  session.handoffPriority = priority;
  session.handoff = {
    id,
    requestedAt: ts,
    persistedAt: ts, // gravado na mesma escrita do estado
    reason,
    priority,
    trigger: info.trigger || "agent_decision",
  };

  if (info.summary) session.agentSummary = String(info.summary).slice(0, 200);
  if (Array.isArray(info.items) && info.items.length) session.agentItems = info.items.slice(0, 12);

  recordEvent(session, "handoff_persisted", {
    actor: ACTORS.system(),
    handoffId: id,
    reason,
    priority,
    from: info.fromStatus || null,
    to: "aguardando_humano",
  }, now);
  recordEvent(session, "queue_entered", {
    actor: ACTORS.system(),
    status: "aguardando_humano",
    pipelineStatus: session.pipelineStatus,
  }, now);

  return session.handoff;
}
