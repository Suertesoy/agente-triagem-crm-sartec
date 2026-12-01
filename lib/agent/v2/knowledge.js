// Conhecimento OFICIAL da Sartec para o agente conversacional V2.
//
// Cada fato é uma informação verificada que a IA pode comunicar com as próprias
// palavras. O validador (guard.js) usa os MESMOS fatos: todo valor, telefone,
// link ou horário que aparecer numa resposta precisa existir aqui ou no que o
// cliente escreveu — a IA não tem outra fonte de números.
//
// Origem: prompt v7.8 e lib/agent/approved-replies.js (informações comerciais
// válidas em 30/11/2026). Alterar aqui altera o prompt e o validador juntos.

export const STORE = Object.freeze({
  name: "Sartec Papelaria",
  city: "São José dos Campos (SJC/SP)",
  address: "Av. Andrômeda, 1805 — Jardim Satélite, São José dos Campos/SP, ao lado do Banco do Brasil",
  phone: "(12) 3934-1666",
  xeroxWhatsapp: "https://wa.me/551239341666",
  pixKey: "CNPJ 06.241.041/0001-56 (Banco do Brasil)",
});

// id → texto do fato. Os ids aparecem no prompt e a IA informa quais usou.
export const FACTS = Object.freeze({
  endereco: `Endereço: ${STORE.address}.`,
  telefone: `Telefone da loja: ${STORE.phone}.`,
  horario_padrao:
    "Horário padrão: segunda a sexta das 8h30 às 18h30; sábado das 9h às 14h; domingo fechado. " +
    "Em feriados e datas comemorativas o funcionamento pode mudar e só a equipe confirma.",
  pagamento:
    "Formas de pagamento: PIX, dinheiro, débito, crédito à vista e parcelado em até 3x (parcela mínima de R$50). " +
    "Não aceitamos cheque. Boleto em 28 dias só para empresas cadastradas (a equipe faz o cadastro).",
  pix: `Chave PIX: ${STORE.pixKey}.`,
  entrega:
    "Entrega em São José dos Campos: acima de R$100 é grátis; de R$50,01 a R$99,99 custa R$5; abaixo de R$50 custa R$10. " +
    "Fora de SJC a equipe avalia caso a caso. Endereço, prazo e horário de uma entrega específica são combinados com a equipe.",
  descontos:
    "Desconto de 10% para empresas cadastradas, profissionais liberais e aposentados, com comprovação feita pela equipe.",
  xerox_setor:
    `Xerox, cópias, impressão, encadernação, plastificação e escaneamento são atendidos pelo setor de cópias neste WhatsApp: ${STORE.xeroxWhatsapp}.`,
  xerox_precos:
    "Valores do setor de cópias: cópia P&B A4 R$0,50, A3 R$1,00, a partir de 100 cópias do mesmo original R$0,30 cada; " +
    "impressão P&B A4 R$1,50, A3 R$3,00; impressão colorida A4 R$3,50, A3 R$6,00; " +
    "impressão em Canson P&B A4 R$2, A3 R$4; Canson colorida A4 R$4, A3 R$8; " +
    "foto P&B A4 R$2,25; foto colorida A4 R$4,50; " +
    "encadernação até 100 folhas R$10, até 300 folhas R$15, até 500 folhas R$20; " +
    "plastificação documento R$7, A5 R$8, A4 R$10, A3 R$15; escaneamento R$4 a cada 5 páginas (um arquivo); corte: consultar.",
  catalogo:
    "Categorias que fazem parte do catálogo (isso NÃO significa que um item específico está em estoque): cadernos (inclusive desenho e música), " +
    "lápis de cor, lápis grafite, giz de cera, borrachas, apontadores, réguas, estojos, mochilas, colas (branca, transparente, tecido, madeira, isopor), " +
    "tintas (óleo, guache, tecido, aquarela), papéis (vergê, opaline, kraft, triplex, duplex, seda, mágico, moldura, textura visual, sulfite, canson, carbono, contact, presente), " +
    "EVA, argila, pincéis, rolo de pintura, baldinho de praia, slime, copos descartáveis, transparência, stencil, plástico bolha, caixa de presente, " +
    "mouse, teclado, fone de ouvido, mousepad, lapiseiras, livros infantis, canetas (permanente, marca-texto, posca, tecido), corretivo, agendas, planners, " +
    "quadro branco, quadro negro, telas de pintura, fitas (crepe, dupla face, durex, demarcação, espuma, massa acrílica), blocos adesivos.",
  como_vendemos:
    "Como alguns itens são vendidos: papel contact em 0,5 m ou rolo inteiro; papel kraft em folha, metro ou rolo; plástico bolha por metro ou rolo fechado; " +
    "papel sulfite em resma de 100, resma de 500 ou caixa.",
  restricoes_servico: "Vendemos papel contact, mas não aplicamos. Vendemos papel de presente, mas não embrulhamos.",
});

export const FACT_IDS = Object.freeze(Object.keys(FACTS));

// ── Literais verificáveis ───────────────────────────────────────────────────
// Extrai de um texto os elementos que a IA NÃO pode inventar: valores em
// dinheiro, percentuais, telefones, links, horários e números longos (CNPJ etc.).
const MONEY_RE = /R\$\s?\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?/gi;
const PERCENT_RE = /\b\d{1,3}(?:,\d+)?\s?%/g;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+|\bwa\.me\/\S+/gi;
const PHONE_RE = /(?:\(?\b\d{2}\)?\s?)?\b\d{4,5}-?\d{4}\b/g;
const HOUR_RE = /\b\d{1,2}h(?:\d{2})?\b|\b\d{1,2}:\d{2}\b/gi;
const LONG_NUMBER_RE = /\b\d[\d./-]{7,}\d\b/g;

function normalizeMoney(m) {
  return m.replace(/\s/g, "").replace(/^r\$/i, "R$").replace(/,00$/, "");
}
function digitsOnly(s) {
  return s.replace(/\D/g, "");
}

export function extractLiterals(text) {
  const t = String(text || "");
  const out = { money: new Set(), percent: new Set(), url: new Set(), phone: new Set(), hour: new Set(), long: new Set() };
  for (const m of t.match(MONEY_RE) || []) out.money.add(normalizeMoney(m));
  for (const m of t.match(PERCENT_RE) || []) out.percent.add(m.replace(/\s/g, ""));
  for (const m of t.match(URL_RE) || []) out.url.add(m.replace(/^https?:\/\//i, "").replace(/[).,;!?]+$/, "").toLowerCase());
  for (const m of t.match(PHONE_RE) || []) { const d = digitsOnly(m); if (d.length >= 8) out.phone.add(d.slice(-8)); }
  for (const m of t.match(HOUR_RE) || []) out.hour.add(m.toLowerCase().replace(":00", "h").replace(/:(\d{2})/, "h$1").replace(/h00$/, "h"));
  for (const m of t.match(LONG_NUMBER_RE) || []) { const d = digitsOnly(m); if (d.length >= 9) out.long.add(d); }
  return out;
}

export function mergeLiterals(...sets) {
  const out = { money: new Set(), percent: new Set(), url: new Set(), phone: new Set(), hour: new Set(), long: new Set() };
  for (const s of sets) for (const k of Object.keys(out)) for (const v of s[k] || []) out[k].add(v);
  return out;
}

// Literais oficiais (todos os fatos). Calculado uma vez.
export const OFFICIAL_LITERALS = mergeLiterals(...Object.values(FACTS).map(extractLiterals));
