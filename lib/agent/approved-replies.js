// Respostas APROVADAS que podem chegar ao WhatsApp — funções/constantes puras.
//
// Princípio (rodada 1 de melhorias do agente): o modelo identifica a intenção,
// aponta qual informação falta e escreve o resumo INTERNO; o código valida a
// decisão, confere o estado da conversa e escolhe o texto abaixo. Nenhum texto
// escrito pelo modelo é enviado ao cliente.
//
// Todas as informações vêm do próprio projeto (SYSTEM_PROMPT / regras da loja).
// Preço, estoque, desconto, prazo e status de pedido NÃO são respondidos aqui:
// dependem de fonte atual ou de confirmação humana → encaminhamento.

const XEROX_LINK = "https://wa.me/551239341666";
const XEROX_SUFFIX =
  `\n\nO setor de cópias atende por este número: ${XEROX_LINK}` +
  "\nEra só esse serviço ou você também precisa de produtos, lista escolar ou orçamento?";

// ─── Frases fixas ─────────────────────────────────────────────────────────────
export const OUT_OF_SCOPE_REPLY = "Por aqui posso ajudar com produtos, pedidos e serviços da Sartec.";
export const RETURNING_GREETING_REPLY = "Oi! Vou passar você para a equipe que já te atendeu.";
export const STOCK_PRICE_REPLY = "Vou passar para a equipe conferir se temos esse item e te informar o valor.";

// ─── Tópicos de resposta direta (acao="responder") ───────────────────────────
export const REPLY_TOPICS = {
  horario_padrao:
    "Nosso horário padrão é:\nSegunda a sexta: das 8h30 às 18h30\nSábado: das 9h às 14h\nDomingo: fechado.\n\n" +
    "Em feriados e datas comemorativas, o funcionamento pode mudar e precisa ser confirmado pela equipe. " +
    "Para uma confirmação mais rápida, ligue para a loja no (12) 3934-1666 antes de se deslocar.",
  horario_hoje:
    "Eu não consigo confirmar se a loja está aberta hoje ou neste momento. Em feriados e datas especiais, " +
    "o funcionamento pode mudar. Para evitar perder a viagem, ligue para a loja no (12) 3934-1666 antes de se deslocar. " +
    "Se preferir aguardar pelo WhatsApp, posso encaminhar sua conversa para a equipe.",
  deslocamento:
    "Ainda não houve confirmação de que a loja está aberta hoje. Para evitar perder a viagem, ligue para a loja " +
    "no (12) 3934-1666 antes de sair ou aguarde a confirmação da nossa equipe pelo WhatsApp.",
  endereco: "Ficamos na Av. Andrômeda, 1805 — Jardim Satélite, SJC/SP, ao lado do Banco do Brasil 📍",
  telefone: "O telefone da loja é (12) 3934-1666.",
  pagamento:
    "Aceitamos PIX, dinheiro, débito, crédito à vista e parcelado em até 3x (mínimo de R$50 por parcela). " +
    "Não aceitamos cheque. Boleto em 28 dias só para empresas cadastradas.",
  pix: "Nossa chave PIX é o CNPJ 06.241.041/0001-56 (Banco do Brasil).",
  entrega:
    "Entrega em São José dos Campos:\n• Abaixo de R$ 50,00: frete de R$ 10,00\n• De R$ 50,00 a R$ 99,99: frete de R$ 5,00\n• A partir de R$ 100,00: frete grátis\n" +
    "Fora de São José dos Campos, a equipe avalia.",
  xerox_geral: `Para xerox, impressão, encadernação e plastificação, o setor de cópias atende por este número: ${XEROX_LINK}` +
    "\nEra só esse serviço ou você também precisa de produtos, lista escolar ou orçamento?",
  xerox_copia: `Cópia P&B: A4 R$0,50 | A3 R$1,00 | a partir de 100 do mesmo, R$0,30 cada.${XEROX_SUFFIX}`,
  xerox_impressao: `Impressão P&B: A4 R$1,50 | A3 R$3,00. Impressão colorida: A4 R$3,50 | A3 R$6,00.${XEROX_SUFFIX}`,
  xerox_impressao_canson: `Impressão em Canson P&B: A4 R$2 | A3 R$4. Colorida: A4 R$4 | A3 R$8.${XEROX_SUFFIX}`,
  xerox_foto: `Impressão de foto P&B: A4 R$2,25. Colorida: A4 R$4,50.${XEROX_SUFFIX}`,
  xerox_encadernacao: `Encadernação: até 100 folhas R$10 | até 300 folhas R$15 | até 500 folhas R$20.${XEROX_SUFFIX}`,
  xerox_plastificacao: `Plastificação: documento R$7 | A5 R$8 | A4 R$10 | A3 R$15.${XEROX_SUFFIX}`,
  xerox_escaneamento: `Escaneamento: R$4 a cada 5 páginas (em 1 arquivo).${XEROX_SUFFIX}`,
};
export const REPLY_TOPIC_IDS = Object.keys(REPLY_TOPICS);

// ─── Perguntas curtas (acao="perguntar") ─────────────────────────────────────
export const QUESTIONS = {
  lista_itens: "Claro. Pode me enviar a lista dos itens que você precisa.",
  identificar_produto:
    "Recebi a foto, mas não consegui identificar com segurança qual produto você está procurando. " +
    "Pode me dizer o nome do item ou mandar uma foto mostrando o produto inteiro?",
  foto_etiqueta:
    "Recebi a foto, mas ela mostra só uma etiqueta ou detalhe do item. Pode me mandar uma foto do produto inteiro ou me dizer o nome?",
  foto_ilegivel: "A foto ficou difícil de ler. Pode mandar uma foto mais nítida ou me confirmar os itens principais?",
  pf_ou_pj: "Só para confirmar: você está comprando para uso pessoal ou para uma empresa?",
  intencao: "Pode me informar melhor o que você precisa para eu direcionar corretamente?",
  esclarecer_escopo:
    "Você precisa de algo da Sartec relacionado a isso, como impressão, cópia ou algum produto?",
};
export const QUESTION_IDS = Object.keys(QUESTIONS);

// ─── Catálogo conhecido (CATÁLOGO CONHECIDO do prompt) ───────────────────────
// Saber que a CATEGORIA faz parte do catálogo NÃO é saber que o item está em estoque.
const CATALOG_CATEGORIES = [
  { label: "cadernos", re: /\bcadernos?\b/ },
  { label: "lápis de cor", re: /\blapis\s+de\s+cor\b/ },
  { label: "lápis grafite", re: /\blapis\s+grafite\b/ },
  { label: "giz de cera", re: /\bgiz(?:es)?\s+de\s+cera\b/ },
  { label: "borrachas", re: /\bborrachas?\b/ },
  { label: "apontadores", re: /\bapontadores?\b/ },
  { label: "réguas", re: /\breguas?\b/ },
  { label: "estojos", re: /\bestojos?\b/ },
  { label: "mochilas", re: /\bmochilas?\b/ },
  { label: "colas", re: /\bcolas?\b/ },
  { label: "tintas", re: /\btintas?\b/ },
  { label: "papéis", re: /\bpapel\b|\bpapeis\b|\bsulfite\b|\bcanson\b|\bkraft\b|\bpapel\s+contact\b/ },
  { label: "EVA", re: /\beva\b/ },
  { label: "argila", re: /\bargila\b/ },
  { label: "pincéis", re: /\bpinceis\b|\bpincel\b/ },
  { label: "rolo de pintura", re: /\brolos?\s+de\s+pintura\b/ },
  { label: "baldinhos de praia", re: /\bbaldinhos?\b/ },
  { label: "slime", re: /\bslimes?\b/ },
  { label: "copos descartáveis", re: /\bcopos?\s+descartaveis\b|\bcopos?\s+descartavel\b/ },
  { label: "transparência", re: /\btransparencias?\b/ },
  { label: "stencil", re: /\bstencils?\b/ },
  { label: "plástico bolha", re: /\bplasticos?\s+bolha\b/ },
  { label: "caixas de presente", re: /\bcaixas?\s+de\s+presente\b/ },
  { label: "mouse", re: /\bmouse\b/ },
  { label: "teclado", re: /\bteclados?\b/ },
  { label: "fones de ouvido", re: /\bfones?\s+de\s+ouvido\b/ },
  { label: "mousepad", re: /\bmousepads?\b/ },
  { label: "lapiseiras", re: /\blapiseiras?\b/ },
  { label: "livros infantis", re: /\blivros?\s+infantis?\b/ },
  { label: "canetas", re: /\bcanetas?\b|\bmarca\s+texto\b|\bposca\b/ },
  { label: "corretivo", re: /\bcorretivos?\b/ },
  { label: "agendas e planners", re: /\bagendas?\b|\bplanners?\b/ },
  { label: "quadros", re: /\bquadros?\s+(?:branco|negro)s?\b/ },
  { label: "telas de pintura", re: /\btelas?\s+de\s+pintura\b/ },
  { label: "fitas", re: /\bfitas?\b/ },
  { label: "blocos adesivos", re: /\bblocos?\s+adesivos?\b/ },
];

const stripAccents = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");
export const normalizeForMatch = (s) => stripAccents(String(s || "").toLowerCase());

/** Primeira categoria do catálogo conhecido citada no texto, ou null. */
export function matchCatalogCategory(text) {
  const t = normalizeForMatch(text);
  if (!t) return null;
  const hit = CATALOG_CATEGORIES.find((c) => c.re.test(t));
  return hit ? hit.label : null;
}

// Restrições de serviço (alertar sempre que o produto for citado).
const SERVICE_RESTRICTIONS = [
  { re: /\bcontact\b/, text: "Só um aviso: vendemos papel contact, mas não aplicamos." },
  { re: /\bpapel\s+de\s+presente\b|\bpapeis\s+de\s+presente\b/, text: "Só um aviso: vendemos papel de presente, mas não embrulhamos." },
];

export function serviceRestrictionNotes(text) {
  const t = normalizeForMatch(text);
  return SERVICE_RESTRICTIONS.filter((r) => r.re.test(t)).map((r) => r.text);
}

/**
 * Aviso de encaminhamento para disponibilidade/preço. Nunca afirma estoque:
 *  - só categoria conhecida → diz exatamente isso (e que a equipe confere o item);
 *  - qualquer outro caso → frase curta de encaminhamento.
 * `text` é o texto do CLIENTE (e itens citados) — o código decide, não o modelo.
 */
export function buildStockPriceAck(text = "") {
  const category = matchCatalogCategory(text);
  const base = category
    ? `Trabalhamos com ${category} no catálogo. ${STOCK_PRICE_REPLY}`
    : STOCK_PRICE_REPLY;
  const notes = serviceRestrictionNotes(text);
  return notes.length ? `${base} ${notes.join(" ")}` : base;
}

// ─── Pedido fora do atendimento ──────────────────────────────────────────────
// Sinais de que a mensagem PODE ser um pedido legítimo (impressão, produto,
// pedido…). Se houver algum, "fora de escopo" é vetado pelo código: o texto
// vai para a equipe em vez de receber a resposta de escopo.
const IN_SCOPE_SIGNAL_RE = new RegExp(
  [
    "imprim\\w*", "xerox", "xerocar", "copia\\w*", "copiar", "plastific\\w*", "encadern\\w*", "escane\\w*", "scanner",
    "pedido", "orcamento", "comprar", "preco", "quanto custa", "estoque",
    "entrega", "retirar", "retirada", "horario", "endereco", "loja", "sartec", "papelaria",
  ].join("|"),
  "i"
);

export function hasInScopeSignal(text) {
  const t = normalizeForMatch(text);
  if (!t) return false;
  return IN_SCOPE_SIGNAL_RE.test(t) || matchCatalogCategory(t) !== null;
}
