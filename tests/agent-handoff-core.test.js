// Núcleo puro do encaminhamento: detector de promessa, gatilhos, política de
// retorno, relógio de São Paulo, decisão estruturada, eventos e textos.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  detectTeamPromise,
  deterministicHandoffTrigger,
  classifyReturnMessage,
  classifyClientSignals,
  isSubstantiveText,
  buildHandoffAck,
  sanitizeOpening,
  neutralErrorReply,
  applyHandoffState,
  HANDOFF_REASONS,
} from "../lib/agent/handoff.js";
import { extractDecision, extractText, DECISION_TOOL, DECISION_TOOL_NAME } from "../lib/agent/decision.js";
import { getResolvedReturnMode, resetToNewCycle, reopenForHuman, markTriageVisible } from "../lib/agent/conversation-state.js";
import { saoPauloDateKey, sameSaoPauloDay } from "../lib/agent/clock.js";
import { recordEvent, flushEvents, phoneRef, ACTORS, MAX_SESSION_EVENTS, discardPendingEvents } from "../lib/agent/events.js";

describe("detectTeamPromise — promessas de equipe que antes passavam batido", () => {
  const PROMISES = [
    // as 4 literais antigas
    "Anotado! Vou passar para a equipe checar disponibilidade e preço em instantes 🤝",
    "Claro! Vou passar você para nossa equipe agora 🤝",
    "Vou chamar nossa equipe para te atender",
    "Fique tranquilo, a equipe vai te atender em breve",
    // observadas em produção e NÃO reconhecidas (caso Eduarda e população)
    "Entendo. Recebi que os pincéis não chegaram. Vou passar isso para a equipe para resolvermos isso com você 🤝",
    "Vou passar essas informações para a equipe",
    "Vou passar sua solicitação para a nossa equipe",
    "Entendido. Vou avisar à equipe sobre a urgência 🤝",
    "Vou passar para nossa equipe agora",
    "Vou encaminhar sua lista para a equipe responsável",
    "Vou checar com a equipe se temos esse item. Precisa de mais alguma coisa?",
    "Tem sim! Sobre essa cor, vou checar com a equipe. Precisa de mais alguma coisa?",
    "Recebi seu arquivo 📎 Vou passar para a equipe dar uma olhada 🤝",
    "Perfeito! Já vou direcionar seu atendimento para a equipe.",
    "Perfeito, registrei as informações. Vou passar para nossa equipe responsável por empresas.",
    "Sou o assistente virtual da Sartec e vou chamar nossa equipe para te atender diretamente 🤝",
    "A equipe já vai te responder",
    "Já chamei a equipe 🤝",
    "Passei sua solicitação para a equipe",
    "Vou verificar com o atendente e já retorno",
    "Vou pedir para a equipe confirmar o preço",
    "Vou solicitar à equipe a verificação do estoque",
  ];
  for (const text of PROMISES) {
    test(`reconhece: ${text.slice(0, 60)}`, () => assert.equal(detectTeamPromise(text), true));
  }

  const NOT_PROMISES = [
    "Ainda não houve confirmação de que a loja está aberta hoje. Para evitar perder a viagem, ligue para a loja no (12) 3934-1666 antes de sair ou aguarde a confirmação da nossa equipe pelo WhatsApp.",
    "O setor específico de cópias atende pelo número: https://wa.me/551239341666. Vou passar para a equipe? não",
    "Perfeito! Me conte o que você precisa. Pode mandar texto, fotos, áudio ou arquivo — vou reunir as informações para te ajudar.",
    "Pagamento: PIX, dinheiro, débito, crédito à vista, parcelado até 3x.",
    "Entrega acima de R$100 é grátis em SJC.",
    "Tem sim! Precisa de mais alguma coisa?",
    "Pode me informar melhor o que você precisa para eu direcionar corretamente?",
    "Olá! Eu sou o assistente virtual da Sartec Papelaria. Para direcionar seu atendimento, escolha uma opção:",
    "Descontos de 10% com comprovação pela equipe para aposentados.",
    "Nossa equipe já está ciente e vai te atender em breve 🤝".replace("vai te atender", "responde"),
    "",
    null,
    undefined,
  ];
  for (const text of NOT_PROMISES) {
    test(`não confunde: ${String(text).slice(0, 60) || "(vazio)"}`, () => assert.equal(detectTeamPromise(text), false));
  }
});

describe("sinais determinísticos do cliente", () => {
  test("reclamação/problema", () => {
    for (const t of ["Os pincéis não vieram 😭", "E os palitos de madeira não eram os que pedi", "faltou um item no meu pedido", "veio errado", "o produto veio quebrado", "quero reembolso"]) {
      assert.equal(classifyClientSignals(t).problem, true, t);
    }
  });
  test("urgência", () => {
    for (const t of ["Estou precisando com urgência", "preciso pra hoje", "o quanto antes por favor", "é urgente"]) {
      assert.equal(classifyClientSignals(t).urgent, true, t);
    }
  });
  test("perguntas comuns NÃO são gatilho", () => {
    for (const t of ["Vocês têm caneta azul?", "Qual o horário de funcionamento?", "quanto custa a resma?", "Tem papel contact?"]) {
      assert.equal(deterministicHandoffTrigger(t), null, t);
    }
  });
  test("gatilho: problema > urgência > pedido de humano; urgência+problema = prioridade alta", () => {
    assert.deepEqual(deterministicHandoffTrigger("Os pincéis não vieram"), { reason: "reclamacao", priority: "normal" });
    assert.deepEqual(deterministicHandoffTrigger("Os pincéis não vieram, preciso com urgência"), { reason: "reclamacao", priority: "alta" });
    assert.deepEqual(deterministicHandoffTrigger("Preciso disso urgente"), { reason: "urgencia", priority: "alta" });
    assert.deepEqual(deterministicHandoffTrigger("quero falar com atendente", { explicitHuman: true }), { reason: "pedido_humano", priority: "normal" });
  });
});

describe("classifyReturnMessage — política conservadora após resolução", () => {
  test("agradecimento/ok → ack", () => {
    for (const t of ["obrigada", "Obrigado!", "ok", "👍", "🙏", "Valeu, muito obrigada 🙏", "Perfeito, obrigada!", "ok obrigado", "Muito obrigada, ótimo"]) {
      assert.equal(classifyReturnMessage(t), "ack", t);
    }
  });
  test("continuação / problema / pagamento / urgência / pedido de humano / arquivo → human", () => {
    for (const t of ["Os pincéis não vieram", "meu pedido ainda não chegou", "Já fiz o pix", "Segue o comprovante", "Preciso com urgência", "sobre o orçamento de ontem"]) {
      assert.equal(classifyReturnMessage(t), "human", t);
    }
    assert.equal(classifyReturnMessage("quero falar com um atendente", { explicitHuman: true }), "human");
    assert.equal(classifyReturnMessage("", { hasMedia: true }), "human");
    assert.equal(classifyReturnMessage("obrigada", { hasMedia: true }), "human");
    assert.equal(classifyReturnMessage(""), "human");
  });
  test("cumprimento, pergunta e pedido novo → new (triagem curta)", () => {
    for (const t of ["Bom dia", "Oi", "Vocês têm tinta acrílica em bisnaga?", "Preciso de 3 cadernos", "obrigada, mas vocês têm caneta?", "Tudo bem?"]) {
      assert.equal(classifyReturnMessage(t), "new", t);
    }
  });
  test("resposta curta que não é agradecimento ('sim', 'pode ser') não vira ack", () => {
    for (const t of ["sim", "pode ser", "isso mesmo"]) assert.equal(classifyReturnMessage(t), "new", t);
  });
});

describe("isSubstantiveText", () => {
  test("cumprimentos e escolha PF/PJ não são substantivos", () => {
    for (const t of ["Oi", "Bom dia!", "Tudo bem?", "Pessoa física", "sou pessoa física", "PJ", "obrigada", "ok", ""]) {
      assert.equal(isSubstantiveText(t), false, t);
    }
  });
  test("pedido real é substantivo", () => {
    for (const t of ["Preciso de canetas", "Vocês têm tinta acrílica?", "Bom dia, quero cadernos", "lista escolar do 5º ano"]) {
      assert.equal(isSubstantiveText(t), true, t);
    }
  });
});

describe("relógio operacional de São Paulo (e não a virada UTC)", () => {
  test("saoPauloDateKey usa America/Sao_Paulo", () => {
    // 01:30 UTC de 22/10 = 22:30 de 21/10 em São Paulo
    assert.equal(saoPauloDateKey(new Date("2026-10-22T01:30:00Z")), "2026-10-21");
    assert.equal(saoPauloDateKey(new Date("2026-10-21T02:59:00Z")), "2026-10-20");
    assert.equal(saoPauloDateKey(new Date("2026-10-21T03:00:00Z")), "2026-10-21");
  });

  test("resolvida 22h e retomada 23h do MESMO dia em SP = continuação (a data UTC dizia 'outro dia')", () => {
    const resolvedAt = "2026-10-22T01:00:00Z"; // 22:00 BRT de 21/10
    const now = new Date("2026-10-22T02:10:00Z"); //  23:10 BRT de 21/10 (já é dia 22 em UTC)
    assert.equal(resolvedAt.slice(0, 10) === now.toISOString().slice(0, 10), true, "mesma data UTC (cenário sem bug)");
    // Cenário que quebrava: resolvida 20:30 BRT (23:30 UTC) e retomada 21:30 BRT (00:30 UTC do dia seguinte)
    const r2 = "2026-10-21T23:30:00Z"; // 20:30 BRT de 21/10
    const n2 = new Date("2026-10-22T00:30:00Z"); // 21:30 BRT de 21/10
    assert.notEqual(r2.slice(0, 10), n2.toISOString().slice(0, 10), "datas UTC diferentes");
    assert.equal(sameSaoPauloDay(r2, n2), true);
    assert.equal(getResolvedReturnMode({ status: "resolvido", resolvedAt: r2 }, n2), "continuation");
  });

  test("resolvida há <6h mas em outro dia de SP = novo ciclo", () => {
    const resolvedAt = "2026-10-21T02:00:00Z"; // 23:00 BRT de 20/10
    const now = new Date("2026-10-21T04:30:00Z"); // 01:30 BRT de 21/10 (2h30 depois)
    assert.equal(getResolvedReturnMode({ status: "resolvido", resolvedAt }, now), "new_cycle");
  });

  test("resolvida há ≥6h = novo ciclo; sem resolvedAt = novo ciclo; não resolvida = null", () => {
    const now = new Date("2026-10-21T20:00:00Z");
    assert.equal(getResolvedReturnMode({ status: "resolvido", resolvedAt: "2026-10-21T12:00:00Z" }, now), "new_cycle");
    assert.equal(getResolvedReturnMode({ status: "resolvido" }, now), "new_cycle");
    assert.equal(getResolvedReturnMode({ status: "aguardando_humano", resolvedAt: "2026-10-21T19:00:00Z" }, now), null);
  });
});

describe("decisão estruturada (ferramenta registrar_decisao)", () => {
  test("a ferramenta exige acao e resumo, e lista todos os motivos", () => {
    assert.equal(DECISION_TOOL.name, DECISION_TOOL_NAME);
    assert.deepEqual(DECISION_TOOL.input_schema.required, ["acao", "resumo"]);
    assert.deepEqual(DECISION_TOOL.input_schema.properties.motivo.enum, HANDOFF_REASONS);
  });
  const resp = (input) => ({ content: [{ type: "tool_use", name: DECISION_TOOL_NAME, input }] });
  test("extrai e normaliza a decisão", () => {
    const d = extractDecision(resp({ acao: "encaminhar", motivo: "estoque_preco", prioridade: "alta", mensagem: "  Tem sim!  ", resumo: "caneta de tecido laranja", itens: ["caneta laranja", "", 7] }));
    assert.deepEqual(d, { acao: "encaminhar", motivo: "estoque_preco", prioridade: "alta", mensagem: "Tem sim!", resumo: "caneta de tecido laranja", itens: ["caneta laranja"] });
  });
  test("valores inválidos caem em defaults seguros", () => {
    const d = extractDecision(resp({ acao: "responder", motivo: "inventado", prioridade: "máxima", mensagem: 42, resumo: "x" }));
    assert.equal(d.motivo, "outro");
    assert.equal(d.prioridade, "normal");
    assert.equal(d.mensagem, "");
  });
  test("sem ferramenta, ação desconhecida ou input inválido → null (caminho legado)", () => {
    assert.equal(extractDecision({ content: [{ type: "text", text: "oi" }] }), null);
    assert.equal(extractDecision(resp({ acao: "vender" })), null);
    assert.equal(extractDecision({ content: [{ type: "tool_use", name: "outra", input: { acao: "responder" } }] }), null);
    assert.equal(extractDecision(null), null);
    assert.equal(extractDecision({}), null);
  });
  test("extractText pega o primeiro bloco de texto", () => {
    assert.equal(extractText({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), "a");
    assert.equal(extractText({ content: [] }), "");
  });
});

describe("textos de encaminhamento gerados pelo sistema", () => {
  const emojiCount = (t) => (t.match(/\p{Extended_Pictographic}/gu) || []).length;
  test("todo motivo tem texto, com no máximo 1 emoji e sem pedir mais nada ao cliente", () => {
    for (const reason of HANDOFF_REASONS) {
      const t = buildHandoffAck({ reason });
      assert.ok(t.length > 10, reason);
      assert.ok(emojiCount(t) <= 1, `${reason}: ${t}`);
      assert.doesNotMatch(t, /mais alguma coisa/i, reason);
      assert.doesNotMatch(t, /\?/, reason);
    }
  });
  test("reclamação com urgência cita a urgência; abertura 'Tem sim!' entra no texto de estoque", () => {
    assert.match(buildHandoffAck({ reason: "reclamacao", priority: "alta" }), /urg[eê]ncia/i);
    assert.match(buildHandoffAck({ reason: "estoque_preco", opening: "Tem sim!" }), /^Tem sim! Vou passar para a equipe/);
  });
  test("sanitizeOpening recusa abertura longa, com quebra de linha ou que promete equipe", () => {
    assert.equal(sanitizeOpening("Tem sim!"), "Tem sim!");
    assert.equal(sanitizeOpening("Tem sim! Vou checar com a equipe"), null);
    assert.equal(sanitizeOpening("x".repeat(80)), null);
    assert.equal(sanitizeOpening("a\nb"), null);
    assert.equal(sanitizeOpening(""), null);
    assert.equal(sanitizeOpening(null), null);
  });
  test("o texto neutro de erro não promete atendimento humano", () => {
    assert.equal(detectTeamPromise(neutralErrorReply()), false);
    assert.doesNotMatch(neutralErrorReply(), /equipe|atendente/i);
  });
});

describe("applyHandoffState / eventos", () => {
  test("define o estado completo e registra handoff_requested → handoff_persisted → queue_entered", () => {
    const s = { history: [], status: "ativo" };
    const now = new Date("2026-10-21T12:00:00Z");
    const h = applyHandoffState(s, { reason: "reclamacao", priority: "alta", trigger: "deterministic_trigger", summary: "pincéis não vieram", items: ["pincéis"], fromStatus: "ativo" }, now);
    assert.equal(s.handoffDone, true);
    assert.equal(s.status, "aguardando_humano");
    assert.equal(s.handoffAt, now.toISOString());
    assert.equal(s.handoffReason, "reclamacao");
    assert.equal(s.handoffPriority, "alta");
    assert.equal(s.agentSummary, "pincéis não vieram");
    assert.equal(s.pipelineStatus, "novo");
    assert.equal(s.triageVisible, false);
    assert.equal(h.reason, "reclamacao");
    assert.deepEqual(s.events.map((e) => e.type), ["handoff_requested", "handoff_persisted", "queue_entered"]);
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 3]);
    assert.ok(s.events.every((e) => e.cycleId === s.cycleId));
    discardPendingEvents(s);
  });
  test("motivo desconhecido vira 'outro'; handoffAt existente é preservado", () => {
    const s = { history: [], handoffAt: "2026-01-01T00:00:00.000Z" };
    applyHandoffState(s, { reason: "xyz" }, new Date());
    assert.equal(s.handoffReason, "outro");
    assert.equal(s.handoffAt, "2026-01-01T00:00:00.000Z");
    discardPendingEvents(s);
  });
  test("eventos não carregam texto de mensagem nem telefone; o log usa referência opaca", () => {
    const s = { history: [{ role: "user", content: "meu cartão é 4111 1111 1111 1111" }] };
    applyHandoffState(s, { reason: "outro", summary: "resumo útil" }, new Date());
    const lines = [];
    const orig = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try { flushEvents("+5512999990000", s); } finally { console.log = orig; }
    const blob = lines.join("\n") + JSON.stringify(s.events);
    assert.ok(lines.length >= 3);
    assert.ok(lines.every((l) => l.startsWith("[evt] ")));
    assert.ok(!blob.includes("4111"));
    assert.ok(!blob.includes("5512999990000"));
    assert.ok(lines[0].includes(phoneRef("+5512999990000")));
    assert.equal(flushEvents("+5512999990000", s), 0, "log só é emitido uma vez");
  });
  test("a trilha da sessão é limitada", () => {
    const s = { history: [] };
    for (let i = 0; i < MAX_SESSION_EVENTS + 30; i++) recordEvent(s, "x", {});
    assert.equal(s.events.length, MAX_SESSION_EVENTS);
    assert.equal(s.events.at(-1).seq, MAX_SESSION_EVENTS + 30);
    discardPendingEvents(s);
  });
  test("ator do painel NÃO carrega identidade individual (senha compartilhada)", () => {
    const actor = ACTORS.panel({ auth: { sessionRef: "abc12345", identified: false }, body: { attendantId: "larissa", attendantName: "Larissa" } });
    assert.deepEqual(actor, { kind: "panel", auth: "shared_session", identified: false, sessionRef: "abc12345" });
    assert.equal("id" in actor || "name" in actor, false);
  });
});

describe("transições de conversa", () => {
  const resolved = () => ({
    history: [{ role: "user", content: "pedido antigo" }, { role: "assistant", content: "ok" }],
    status: "resolvido", handoffDone: true, handoffAt: "2026-10-20T14:00:00Z", resolvedAt: "2026-10-20T18:47:00Z",
    pipelineStatus: "finalizado", demandType: "produto", cardTitle: "Produtos — bolinhas de isopor",
    escola: "Colégio X", serie: "5º", schoolList: { items: ["a"] }, priorityManual: "alta", cycleId: "cyc_old",
    activeAttendant: { id: "ana", name: "Ana" }, dataLimite: "2026-10-25", formaEntrega: "retirada", observacoes: "nota enviada",
  });

  test("resetToNewCycle guarda o ciclo anterior inteiro e deixa a nova triagem visível", () => {
    const s = resolved();
    const now = new Date("2026-10-21T11:41:52Z");
    resetToNewCycle(s, now);
    assert.equal(s.history.length, 2, "histórico preservado");
    assert.equal(s.status, "ativo");
    assert.equal(s.handoffDone, false);
    assert.equal(s.pipelineStatus, "novo");
    assert.equal(s.triageVisible, true);
    assert.notEqual(s.cycleId, "cyc_old");
    assert.equal(s.returning.previousCycleId, "cyc_old");
    assert.equal(s.previousCycles.length, 1);
    const prev = s.previousCycles[0];
    assert.equal(prev.cardTitle, "Produtos — bolinhas de isopor");
    assert.equal(prev.escola, "Colégio X");
    assert.deepEqual(prev.schoolList, { items: ["a"] });
    assert.equal(prev.activeAttendant.id, "ana");
    assert.equal(prev.resolvedAt, "2026-10-20T18:47:00Z");
    assert.equal(prev.observacoes, "nota enviada");
    assert.deepEqual(s.events.map((e) => e.type), ["cycle_started", "triage_visible"]);
    discardPendingEvents(s);
  });

  test("previousCycles é limitado a 10", () => {
    const s = resolved();
    for (let i = 0; i < 14; i++) { s.status = "resolvido"; resetToNewCycle(s, new Date()); }
    assert.equal(s.previousCycles.length, 10);
    discardPendingEvents(s);
  });

  test("reopenForHuman recoloca na fila com novo período de espera e evento de reabertura", () => {
    const s = resolved();
    const now = new Date("2026-10-21T11:00:00Z");
    reopenForHuman(s, now, { reason: "client_message_continuation" });
    assert.equal(s.status, "aguardando_humano");
    assert.equal(s.resolvedAt, null);
    assert.equal(s.handoffAt, now.toISOString());
    assert.equal(s.previousResolvedAt, "2026-10-20T18:47:00Z");
    assert.deepEqual(s.events.map((e) => e.type), ["reopened", "queue_entered"]);
    discardPendingEvents(s);
  });

  test("markTriageVisible é idempotente e não age em conversa já encaminhada/resolvida", () => {
    const s = { history: [], status: "ativo" };
    assert.equal(markTriageVisible(s), true);
    assert.equal(markTriageVisible(s), false);
    assert.equal(markTriageVisible({ history: [], handoffDone: true }), false);
    assert.equal(markTriageVisible({ history: [], status: "resolvido" }), false);
    discardPendingEvents(s);
  });
});
