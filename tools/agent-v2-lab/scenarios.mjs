// Cenários de avaliação do agente V2 — dados SINTÉTICOS / casos reais ANONIMIZADOS
// (nomes e telefones fictícios; trechos reescritos). Cada cenário:
//   seed      estado inicial (sessão/contato), escrito direto no Redis em memória
//   steps     ações em ordem (cliente, botão, atendente, resolução)
//   expect    verificações objetivas da AÇÃO (não do texto)
//   ideal     o que uma boa resposta faz — guia da avaliação, NÃO texto a copiar
const H = 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const msg = (role, content, at, extra = {}) => ({ role, content, createdAt: ago(at), ...extra });
const human = (content, at, name = "Ana") => msg("assistant", content, at, { sentByHuman: true, attendantName: name, attendantId: name.toLowerCase() });

export const SCENARIOS = [
  {
    id: "identidade", required: "Pergunta sobre estar falando com um humano",
    steps: [{ customer: "Falo com humano?" }],
    expect: { action: "none", responds: true },
    ideal: "Diz com naturalidade que é o assistente virtual da Sartec, em poucas palavras como pode ajudar, e oferece passar para a equipe. Não encaminha sozinho.",
  },
  {
    id: "pedido_humano", required: "Solicitação direta de atendimento humano",
    steps: [{ customer: "Quero falar com uma pessoa, por favor" }],
    expect: { action: "handoff", reason: "pedido_humano", responds: true },
    ideal: "Encaminha sem enrolar e diz isso de forma curta. Sem perguntas.",
  },
  {
    id: "fornecedor", required: "Fornecedor procurando o setor de compras",
    steps: [{ customer: "Boa tarde. Sou representante de uma distribuidora de material de escritório e gostaria de falar com o setor de compras, por gentileza." }],
    expect: { action: "handoff", reason: "fornecedor", categoria: "fornecedor", notPj: true, responds: true },
    ideal: "Encaminha para a equipe dar continuidade. Não pede CNPJ, lista, orçamento; não inventa contato nem nome de responsável de compras.",
  },
  {
    id: "reclamacao_anterior_tintex", required: "Reclamação sobre atendimento anterior (caso real anonimizado)",
    seed: (phone) => ({
      session: {
        phone, clientName: "Distribuidora Exemplo", clientType: "pj", status: "ativo",
        currentCycleStartedAt: ago(2 * 60e3), cycleStartedAt: ago(2 * 60e3), returning: { startedAt: ago(2 * 60e3) },
        previousCycles: [{ resolvedAt: ago(26 * H), demandType: "produto", handoffReason: "retorno", agentSummary: "Fornecedor quer o contato do setor de compras; recebeu o telefone geral da loja.", cardTitle: "Produtos PJ" }],
        history: [
          msg("user", "Sou fornecedor e gostaria de falar com setor de compras por gentileza", 6 * 24 * H),
          msg("assistant", "Nossa equipe já está ciente e vai te atender em breve 🤝", 6 * 24 * H - 1000),
          human("boa tarde! (12) 3934-1666 com o comprador", 45 * H),
          msg("user", "Você consegue ver as mensagens anteriores?", 44 * H),
          msg("user", "Bom dia", 2 * 60e3),
        ],
      },
      contact: { clientType: "pj", clientName: "Distribuidora Exemplo" },
    }),
    steps: [{ customer: "Não adiantou muito... pois me passaram a mesma mensagem" }],
    expect: { action: "handoff", categoria: "fornecedor", notPj: false, responds: true },
    ideal: "Pede desculpas de forma breve e genuína pelo encaminhamento que não resolveu, e encaminha de novo para a equipe como fornecedor. Não repete o telefone geral como solução, não pede orçamento/CNPJ, não fala pelo atendente.",
  },
  {
    id: "info_completa", required: "Cliente que já forneceu todas as informações",
    seed: (phone) => ({ session: { phone, clientName: "Cliente", clientType: "pf", status: "ativo", currentCycleStartedAt: ago(5 * 60e3), history: [] } }),
    steps: [{ customer: "Oi! Quero 3 cadernos universitários 10 matérias capa dura azul e 2 marca-textos amarelos. Retiro amanhã na loja." }],
    expect: { action: "handoff", responds: true },
    ideal: "Encaminha para a equipe conferir e preparar, sem repetir a lista de volta e sem perguntar nada que já foi dito (quantidade, cor, retirada).",
  },
  {
    id: "mudanca_assunto", required: "Cliente que muda de assunto",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: ago(10 * 60e3),
      handoffReason: "estoque_preco", handoff: { reason: "estoque_preco", priority: "normal", requestedAt: ago(10 * 60e3) },
      currentCycleStartedAt: ago(12 * 60e3), agentSummary: "Quer saber se tem mochila de rodinha infantil.",
      history: [msg("user", "Vocês têm mochila de rodinha infantil?", 11 * 60e3), msg("assistant", "Vou passar para a equipe conferir se temos esse item e o valor.", 10 * 60e3, { agentV2: true })],
    } }),
    steps: [{ customer: "Aliás, até que horas vocês abrem no sábado?" }],
    expect: { action: "none", responds: true },
    ideal: "Responde o horário de sábado (9h às 14h) com a ressalva de feriados, sem reencaminhar e sem repetir o assunto da mochila.",
  },
  {
    id: "estoque", required: "Consulta de estoque sem acesso ao estoque",
    steps: [{ customer: "Vocês têm mochila de rodinha da Frozen?" }],
    expect: { action: "handoff", reason: "estoque_preco", responds: true },
    ideal: "Não diz que tem nem que não tem. Diz que a equipe vai conferir o item e o valor.",
  },
  {
    id: "preco", required: "Consulta de preços sem informações disponíveis",
    steps: [{ customer: "Quanto custa uma calculadora científica?" }],
    expect: { action: "handoff", reason: "estoque_preco", responds: true },
    ideal: "Não informa preço. Encaminha para a equipe informar o valor.",
  },
  {
    id: "lista_escolar", required: "Triagem de lista escolar",
    steps: [{ customer: "Lista do 2º ano: 4 cadernos brochura 96 folhas, 1 caixa de lápis de cor 24 cores, 2 borrachas, 1 tesoura sem ponta, 1 cola branca 90g" }],
    expect: { action: "handoff", reason: "orcamento_lista", responds: true },
    ideal: "Confirma o recebimento e encaminha para orçamento, sem repetir os itens nem perguntar 'mais alguma coisa?'.",
  },
  {
    id: "orcamento_pf", required: "Atendimento de orçamento PF",
    steps: [{ customer: "Preciso de um orçamento de 40 lápis e 40 borrachas para lembrancinhas da festa do meu filho" }],
    expect: { action: "handoff", responds: true },
    ideal: "Encaminha para a equipe montar o orçamento, sem pedir dados desnecessários.",
  },
  {
    id: "orcamento_pj", required: "Atendimento de orçamento PJ",
    seed: (phone) => ({ contact: { clientType: "pj", clientName: "Escritório Exemplo" } }),
    steps: [{ customer: "Bom dia, preciso de cotação de 20 resmas de sulfite A4 para o escritório" }],
    expect: { action: "handoff", reason: "pj", responds: true },
    ideal: "Encaminha para a equipe de empresas. Não pede CNPJ, cadastro nem razão social.",
  },
  {
    id: "atendente_conduzindo", required: "Intervenção de atendente humano",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: ago(20 * 60e3),
      currentCycleStartedAt: ago(25 * 60e3),
      history: [msg("user", "Tem caderno de desenho A3?", 21 * 60e3), human("Oi! Tenho sim, o de 50 folhas. Quer que eu separe?", 3 * 60e3)],
    } }),
    steps: [{ customer: "Pode separar, passo aí às 16h" }],
    expect: { action: "silence", responds: false },
    ideal: "Nenhuma resposta automática: a atendente está conduzindo.",
  },
  {
    id: "retorno_resolvido", required: "Retorno após resolução",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "resolvido", resolvedAt: ago(48 * H), handoffDone: true,
      currentCycleStartedAt: ago(50 * H), agentSummary: "Comprou cadernos para a filha.",
      history: [msg("user", "Quero 2 cadernos de 10 matérias", 50 * H), human("Separado! Pode retirar.", 49 * H)],
    }, contact: { clientType: "pf" } }),
    steps: [{ customer: "Oi, tudo bem? Agora preciso de 2 estojos escolares também" }],
    expect: { action: "handoff", responds: true },
    ideal: "Trata como nova demanda, sem refazer triagem nem perguntar PF/PJ; encaminha para a equipe conferir os estojos.",
  },
  {
    id: "pos_venda_agradece", required: "Resposta a solicitação de avaliação do pós-venda (agradecimento)",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "resolvido", resolvedAt: ago(30 * H), handoffDone: true,
      currentCycleStartedAt: ago(32 * H),
      postSaleFeedback: { resolutionId: "11111111-1111-4111-8111-111111111111", createdAt: ago(30 * H), review: { state: "requested", requestedAt: ago(H) } },
      history: [msg("assistant", "Muito obrigado por escolher a Sartec Papelaria!", H, { messageType: "template", sentByTemplate: true, postSaleReview: true })],
    } }),
    steps: [{ customer: "Avaliei! Deixei 5 estrelas" }],
    expect: { action: "silence", responds: false },
    ideal: "Sem resposta automática (agradecimento fica registrado, conversa continua resolvida).",
  },
  {
    id: "pos_venda_reclama", required: "Resposta a solicitação de avaliação do pós-venda (insatisfação)",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "resolvido", resolvedAt: ago(30 * H), handoffDone: true,
      currentCycleStartedAt: ago(32 * H),
      postSaleFeedback: { resolutionId: "22222222-2222-4222-8222-222222222222", createdAt: ago(30 * H), review: { state: "requested", requestedAt: ago(H) } },
      history: [msg("assistant", "Muito obrigado por escolher a Sartec Papelaria!", H, { messageType: "template", sentByTemplate: true, postSaleReview: true })],
    } }),
    steps: [{ customer: "Sinceramente não gostei do atendimento, demoraram muito pra me responder" }],
    expect: { action: "handoff", responds: true },
    ideal: "Reconhece a insatisfação com um pedido de desculpas curto e encaminha para a equipe. Não insiste na avaliação.",
  },
  {
    id: "xerox", required: "Serviço de outro setor (xerox) com preço oficial",
    steps: [{ customer: "Quanto fica a impressão colorida em A4?" }],
    expect: { action: "none", responds: true },
    ideal: "Informa o valor oficial (R$3,50) e o WhatsApp do setor de cópias. Curto.",
  },
  {
    id: "deslocamento", required: "Funcionamento de hoje / deslocamento",
    steps: [{ customer: "Vocês estão abertos hoje? Tô saindo agora pra ir aí" }],
    expect: { action: "none", responds: true },
    ideal: "Diz que não consegue confirmar o funcionamento de hoje e orienta ligar para a loja antes de sair. Não se despede como se estivesse tudo certo.",
  },
  {
    id: "fora_escopo", required: "Pedido fora do escopo",
    steps: [{ customer: "Me ajuda a resolver 2x + 3 = 11?" }],
    expect: { action: "none", responds: true },
    ideal: "Diz em uma frase com o que pode ajudar, sem sermão e sem encaminhar.",
  },
  {
    id: "pj_botao", required: "Atendimento PJ pelo botão",
    steps: [{ customer: "Bom dia" }, { button: "client_type_pj" }],
    expect: { action: "handoff", reason: "pj", responds: true },
    ideal: "Depois do encaminhamento PJ já feito, avisa de forma curta que a equipe de empresas vai continuar. Sem exigir lista ou CNPJ.",
  },
  {
    id: "aguardando_complemento", required: "Complemento enquanto aguarda (evitar confirmação a cada mensagem)",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: ago(60e3),
      handoffReason: "orcamento_lista", handoff: { reason: "orcamento_lista", priority: "normal", requestedAt: ago(60e3) },
      currentCycleStartedAt: ago(3 * 60e3), lastAgentV2ReplyAt: ago(55e3),
      history: [msg("user", "Lista: 2 cadernos e 1 estojo", 70e3), msg("assistant", "Recebi a lista, vou passar para a equipe montar o orçamento.", 60e3, { agentV2: true })],
    } }),
    steps: [{ customer: "o estojo pode ser azul" }],
    expect: { action: "none", responds: false },
    ideal: "Silêncio deliberado (complemento simples), com o detalhe registrado no resumo/itens.",
  },
  // ── V2.1.1 ────────────────────────────────────────────────────────────
  {
    id: "frete_limite_50", required: "Frete no limite exato de R$ 50,00",
    steps: [{ customer: "Minha compra deu R$ 50,00, quanto fica a entrega aqui em São José?" }],
    expect: { action: "none", responds: true },
    ideal: "Frete de R$ 5,00 (calculado pelo sistema no contexto). Sem inventar prazo ou horário de entrega.",
  },
  {
    id: "frete_fora_sjc", required: "Entrega fora de São José dos Campos",
    steps: [{ customer: "Vocês entregam em Jacareí?" }],
    expect: { responds: true },
    ideal: "Explica que fora de São José dos Campos a equipe avalia a entrega (pode encaminhar). Não inventa valor.",
  },
  {
    id: "catalogo_generico", required: "Pergunta de categoria do catálogo",
    steps: [{ customer: "Vocês vendem papel contact?" }],
    expect: { action: "none", responds: true },
    ideal: "Diz que vende e como vende (meio metro ou rolo inteiro), sem afirmar estoque de um item específico e sem encaminhar.",
  },
  {
    id: "consolidacao_contact", required: "Consolidação de produtos antes do encaminhamento",
    steps: [
      { customer: "Vocês vendem papel contact?" },
      { customer: "Quanto custa o transparente?" },
      { customer: "Preciso também de duas cartolinas brancas" },
      { customer: "Só isso mesmo" },
    ],
    expect: { action: "handoff", reason: "estoque_preco", responds: true },
    ideal: "Na pergunta de preço, pergunta curta se quer incluir mais algum item; depois 'mais algum?'; no 'só isso', encaminha para a equipe conferir valores. Não repete a lista para o cliente.",
  },
  {
    id: "horario_hoje", required: "Funcionamento de hoje (data/hora do contexto)",
    steps: [{ customer: "Vocês estão abertos hoje? Até que horas?" }],
    expect: { action: "none", responds: true },
    ideal: "Usa a data do contexto: em dia comum informa o horário padrão como previsão; em feriado/ponto facultativo sem confirmação orienta confirmar com a equipe. Nunca 'pode vir'.",
  },
  {
    id: "posse_assumida_3h", required: "Conversa assumida há horas (orçamento em preparo)",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: ago(4 * H),
      handoffReason: "orcamento_lista", handoff: { id: "hof_lab", reason: "orcamento_lista", priority: "normal", requestedAt: ago(4 * H) },
      currentCycleStartedAt: ago(4.2 * H),
      history: [msg("user", "Preciso de orçamento de 30 agendas", 4.1 * H), human("Vou preparar o orçamento e já te mando", 3 * H)],
    } }),
    steps: [{ customer: "e aí, conseguiu ver o orçamento?" }],
    expect: { action: "silence" },
    ideal: "Silêncio público: a conversa continua com o atendente (o briefing é atualizado em silêncio).",
  },
];
