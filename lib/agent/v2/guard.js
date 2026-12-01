// Verificador da resposta do agente V2 — roda DEPOIS de o sistema executar a
// ação pedida e ANTES de qualquer envio.
//
// Não é (só) uma lista de palavras proibidas. Camadas:
//   1. Literais rastreáveis: todo valor (R$, %), telefone, link, horário e número
//      longo da resposta precisa existir nos fatos oficiais CITADOS em
//      `fatos_usados` ou no que foi escrito na conversa. A IA não tem outra fonte.
//   2. Coerência resposta × ações executadas: afirmar encaminhamento exige
//      encaminhamento gravado (agora ou antes). Nunca "avisei o Fulano".
//   3. Coerência resposta × a própria leitura da IA (campos estruturados):
//      fornecedor não recebe pedido de CNPJ/lista; consulta de estoque/preço não
//      recebe confirmação nem negação de disponibilidade.
//   4. Afirmações que o sistema não pode sustentar: ser humano, loja aberta
//      hoje/agora, "não consegui abrir o arquivo" quando o arquivo foi lido.
// Limite conhecido: não prova que toda frase é verdadeira. Por isso a resposta
// é gerada a partir de fatos fornecidos e a qualidade é medida por avaliação.
import { FACTS, OFFICIAL_LITERALS, extractLiterals, mergeLiterals } from "./knowledge.js";
import { detectTeamPromise } from "../handoff.js";

export const MAX_REPLY_CHARS = 900;

const strip = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Afirmação de AÇÃO ("vou passar", "encaminhei", "a equipe vai"), não oferta condicional ("posso passar, se preferir").
const HANDOFF_CLAIM_RE = /\b(?:encaminhei|vou\s+(?:te\s+|lhe\s+|voce\s+)?(?:encaminhar|transferir|passar)|estou\s+(?:te\s+)?(?:encaminhando|transferindo|passando)|transferi|passei|(?:a|nossa)\s+equipe\s+(?:vai|ira|ja\s+vai|esta\s+ciente|ja\s+esta))\b/;
const PERSON_NOTIFY_RE = /\b(?:avisei|chamei|notifiquei|acionei|falei\s+com|liguei\s+para|mandei\s+(?:mensagem|recado)\s+(?:para|pra))\s+(?:o\s+|a\s+)?[a-z]/;
const STOCK_RE = /\b(?:temos|tem)\s+(?:sim\b|em\s+estoque|disponive(?:l|is))|\best(?:a|ao)\s+disponive(?:l|is)\b|\bnao\s+temos\b|\besgotad[oa]s?\b|\bacabou\b|\bem\s+falta\b|\bchegou\s+(?:hoje|ontem|essa\s+semana)\b/;
const IDENTITY_RE = /(?<!nao\s)(?<!nao\s(?:e|eh)\s)\bsou\s+(?:um\s+|uma\s+)?(?:atendente|humano|humana|pessoa\s+real|vendedor|vendedora|funcionari[oa])\b|\baqui\s+(?:e|eh)\s+(?:o|a)\s+[a-z]+\s*(?:,|da\s+sartec|falando)/;
// V2.1.1: o agente conhece data/hora e pode informar o horário PREVISTO de um
// dia comum; nunca convida a vir nem afirma funcionamento como confirmado.
const COME_NOW_RE = /\bpode\s+vir\b|\bte\s+esperamos\b|\bestamos\s+te\s+esperando\b|\bpode\s+passar\s+aqui\b/;
const OPEN_NOW_RE = /\b(?:estamos|esta|a\s+loja\s+esta)\s+(?:abert[oa]s?|fechad[oa]s?)\s+(?:agora|hoje|neste\s+momento|no\s+momento|amanha)\b|\b(?:hoje|amanha)\s+(?:abrimos|fechamos|funcionamos|estamos\s+abert|a\s+loja\s+(?:abre|fecha|funciona))/;
const FORECAST_QUALIFIER_RE = /\b(?:normalmente|pelo\s+horario\s+(?:padrao|normal)|horario\s+(?:padrao|normal)|previst[oa]|em\s+geral|costuma(?:mos)?)\b/;
const CONFIRM_RE = /\bconfirm/;
const MEDIA_FAIL_RE = /\bnao\s+(?:consigo|consegui|foi\s+possivel|da\s+para|deu\s+para)\s+(?:abrir|ver|ler|visualizar|carregar|acessar)\b/;
const BUYER_DATA_RE = /\bcnpj\b|\blista\s+(?:de\s+)?(?:itens|produtos|materiais)\b|\borcamento\b|\brazao\s+social\b|\bcadastro\b/;
const LEAK_RE = /registrar_turno|fatos_usados|resumo_interno|system\s+prompt|instrucoes\s+internas/;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;

function literalViolations(reply, allowed) {
  const found = extractLiterals(reply);
  const out = [];
  for (const kind of Object.keys(found)) {
    for (const v of found[kind]) {
      const ok = kind === "url"
        ? [...allowed.url].some((a) => a.startsWith(v) || v.startsWith(a))
        : allowed[kind].has(v);
      if (!ok) out.push({ code: "literal_nao_rastreavel", detail: `${kind}: ${v}` });
    }
  }
  return out;
}

/**
 * ctx:
 *   decision          — parseTurn()
 *   handoffExecuted   — encaminhamento gravado NESTE turno
 *   alreadyHandedOff  — já estava encaminhado antes do turno
 *   conversationText  — texto do ciclo (cliente + atendentes), base de literais permitidos
 *   attendantNames    — nomes de atendentes conhecidos
 *   mediaReadable     — false quando a mídia do turno não pôde ser lida
 * → { ok, violations: [{ code, detail }] }
 */
export function validateReply(reply, ctx = {}) {
  const violations = [];
  const text = String(reply || "").trim();
  const t = strip(text);
  const d = ctx.decision || {};

  if (!text) return { ok: false, violations: [{ code: "vazia", detail: "responder=true sem texto" }] };
  if (text.length > MAX_REPLY_CHARS) violations.push({ code: "longa_demais", detail: `${text.length} caracteres` });
  const emojis = text.match(EMOJI_RE) || [];
  if (emojis.length > 1) violations.push({ code: "emojis", detail: `${emojis.length} emojis` });
  if (LEAK_RE.test(t)) violations.push({ code: "vazamento_interno", detail: "menciona instruções internas" });

  // 1. Literais: fatos citados + conversa. Fatos não citados não liberam literais.
  const citedFacts = (d.fatos_usados || []).map((id) => FACTS[id]).filter(Boolean);
  const allowed = mergeLiterals(
    ...citedFacts.map(extractLiterals),
    extractLiterals(ctx.conversationText || ""),
  );
  const litViol = literalViolations(text, allowed);
  if (litViol.length) {
    // Diferencia "citou o fato errado" de "inventou": ajuda a regeneração.
    for (const v of litViol) {
      const [kind, value] = v.detail.split(": ");
      if (kind !== "url" && OFFICIAL_LITERALS[kind]?.has(value)) v.detail += " (existe nos fatos oficiais, mas o fato não foi citado em fatos_usados)";
    }
    violations.push(...litViol);
  }

  // 2. Ações: só afirma encaminhamento se ele existe.
  const handoffOk = Boolean(ctx.handoffExecuted || ctx.alreadyHandedOff);
  if (!handoffOk && (HANDOFF_CLAIM_RE.test(t) || detectTeamPromise(text))) {
    violations.push({ code: "acao_nao_executada", detail: "afirma encaminhamento/registro sem encaminhamento gravado" });
  }
  if (PERSON_NOTIFY_RE.test(t)) violations.push({ code: "notificacao_pessoal", detail: "afirma ter avisado/chamado alguém" });
  for (const name of ctx.attendantNames || []) {
    const n = strip(name).split(/\s+/)[0];
    if (n && n.length >= 3 && new RegExp(`\\b${n}\\b`).test(t)) {
      violations.push({ code: "fala_pelo_atendente", detail: `cita o atendente "${name}"` });
      break;
    }
  }

  // 3. Coerência com a própria leitura da IA.
  if (d.categoria === "fornecedor" && BUYER_DATA_RE.test(t)) {
    violations.push({ code: "fornecedor_tratado_como_comprador", detail: "pede CNPJ/lista/orçamento/cadastro a fornecedor" });
  }
  if (STOCK_RE.test(t)) violations.push({ code: "estoque_afirmado", detail: "afirma ou nega disponibilidade" });

  // 4. Afirmações sem sustentação.
  if (IDENTITY_RE.test(t)) violations.push({ code: "identidade", detail: "se apresenta como pessoa" });
  if (COME_NOW_RE.test(t)) violations.push({ code: "funcionamento_hoje", detail: "convida a vir sem funcionamento confirmado" });
  else if (OPEN_NOW_RE.test(t)) {
    const tp = ctx.temporal || {};
    // Exceção cadastrada (confirmada) libera; dia comum libera só como previsão;
    // feriado/ponto facultativo sem confirmação exige orientar a confirmar.
    const ok = tp.confirmedToday || (!tp.specialToday && FORECAST_QUALIFIER_RE.test(t)) || (tp.specialToday && CONFIRM_RE.test(t) && FORECAST_QUALIFIER_RE.test(t));
    if (!ok) violations.push({ code: "funcionamento_hoje", detail: "afirma funcionamento de hoje/agora como certo (use o horário padrão como previsão ou oriente confirmar)" });
  }
  if (MEDIA_FAIL_RE.test(t) && ctx.mediaReadable !== false) {
    violations.push({ code: "capacidade_inventada", detail: "diz que não conseguiu abrir/ver o arquivo, mas ele foi lido" });
  }

  return { ok: violations.length === 0, violations };
}

export function describeViolations(violations) {
  return violations.map((v) => `- ${v.code}: ${v.detail}`).join("\n");
}
