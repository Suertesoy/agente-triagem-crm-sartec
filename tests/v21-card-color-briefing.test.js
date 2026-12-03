// V2.1 — cor do card (IA no encaminhamento → etapa após movimentação humana),
// briefing do atendimento e simplificação do card. Dados SINTÉTICOS.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, sendText, callBurstSweep, callQueue, callResolve,
  getSession, forceSetSession, invoke, newAuthHeaders, REPO,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME, TURN_TOOL, parseTurn } from "../lib/agent/v2/tool.js";
import {
  STAGE_COLORS, stageColor, applyStageColor, applyAiInitialColor, validateInitialColor, checkRedEvidence, resolveCardColor,
} from "../lib/agent/card-color.js";
import { buildBriefingView } from "../lib/agent/briefing.js";
import { resetToNewCycle, reopenForHuman } from "../lib/agent/conversation-state.js";

const { default: updateStatusHandler } = await import("../api/update-status.js");
const { default: updateCardHandler } = await import("../api/update-card.js");
const { default: conversationHandler } = await import("../api/conversation.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const texts = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const queueEntry = async (phone) => (await callQueue()).conversations.find((c) => c.phone === phone) || null;

// ── Ferramenta simulada ───────────────────────────────────────────────────
const turn = (over = {}) => ({
  intencao: "outro", perfil: "pf", categoria: "cliente",
  sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
  acao: "nenhuma", motivo: "nenhum", prioridade: "normal", responder: true, resposta: "",
  fatos_usados: [], resumo_interno: "resumo de teste", itens: [],
  briefing: { pedido_atual: "", informacoes_coletadas: [], pendencias: [] },
  cor_inicial: { cor: "branco", evidencia: "", triagem_incompleta: false },
  ...over,
});
const toolResponse = (input) => ({
  content: [{ type: "tool_use", id: "toolu_v21", name: TURN_TOOL_NAME, input: completeTurn(input) }],
  usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 },
  stop_reason: "tool_use",
});
function script(...turns) {
  const queue = [...turns];
  const seen = [];
  anthropicSpy.setResponder(async (params) => {
    if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
    seen.push(params);
    return toolResponse(queue.length > 1 ? queue.shift() : queue[0]);
  });
  return seen;
}
// Envia e, se o turno ficou agrupado (rajada), fecha a rajada.
async function say(phone, text, msgId) {
  const r = await sendText(phone, text, { msgId });
  if (outboundMessages(r.calls).length) return r;
  await sleep(70);
  return callBurstSweep();
}
const handoffTurn = (cor, over = {}) => turn({
  intencao: "pedido_humano", acao: "encaminhar_humano", motivo: "pedido_humano",
  resposta: "Certo, vou passar você para a nossa equipe continuar por aqui.", cor_inicial: cor, ...over,
});
async function moveStage(phone, pipelineStatus, clientType = "pf") {
  const res = await invoke(updateStatusHandler, { method: "PUT", headers: await newAuthHeaders(), body: { phone, pipelineStatus, clientType } });
  assert.equal(res._status, 200);
}

beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  process.env.AGENT_CONVERSATIONAL_V2 = "true";
  process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_FAST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
});
after(() => {
  for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_FAST_QUIET_MS", "AGENT_BURST_MAX_MS"]) delete process.env[k];
});

// ══════════════════════════════════════════════════════════════════════════
describe("V2.1 — regra de cor (pura)", () => {
  test("mapeamento pelas chaves reais das etapas: branco, branco, amarelo, verde, verde", () => {
    assert.deepEqual(Object.entries(STAGE_COLORS.pf), [
      ["novo", "branco"], ["em_atendimento", "branco"], ["orcamento_enviado", "amarelo"], ["confirmado", "verde"], ["finalizado", "verde"],
    ]);
    assert.deepEqual(Object.entries(STAGE_COLORS.pj), [
      ["novo", "branco"], ["em_cotacao", "branco"], ["proposta_enviada", "amarelo"], ["confirmado", "verde"], ["entregue", "verde"],
    ]);
    // As mesmas chaves que a rota de etapa aceita.
    const src = readFileSync(`${REPO}/api/update-status.js`, "utf8");
    assert.match(src, /VALID_PF = \["novo", "em_atendimento", "orcamento_enviado", "confirmado", "finalizado"\]/);
    assert.match(src, /VALID_PJ = \["novo", "em_cotacao", "proposta_enviada", "confirmado", "entregue"\]/);
    assert.equal(stageColor("pf", "resolvido"), null, "Resolvidos mantém o visual próprio");
  });

  test("o painel usa exatamente o mesmo mapeamento do servidor", () => {
    const html = readFileSync(`${REPO}/painel/index.html`, "utf8");
    const m = html.match(/const STAGE_COLORS = (\{[\s\S]*?\n\});/);
    assert.ok(m, "STAGE_COLORS no painel");
    const panel = Function(`return (${m[1]});`)();
    assert.deepEqual(panel, STAGE_COLORS);
  });

  test("etapa movida por humano prevalece sobre a cor inicial; voltar de etapa volta a cor", () => {
    const s = { cycleId: "c1", clientType: "pf", status: "aguardando_humano", pipelineStatus: "novo" };
    applyAiInitialColor(s, { cor: "amarelo" });
    assert.equal(resolveCardColor(s), "amarelo");
    for (const [stage, color] of Object.entries(STAGE_COLORS.pf)) {
      s.pipelineStatus = stage; applyStageColor(s, stage);
      assert.equal(resolveCardColor(s), color, stage);
    }
    s.pipelineStatus = "novo"; applyStageColor(s, "novo");
    assert.equal(resolveCardColor(s), "branco", "voltou para Novo → branco (não volta ao amarelo da IA)");
    assert.equal(applyAiInitialColor(s, { cor: "vermelho", evidencia: "isso é um absurdo total, estou muito insatisfeita" }, { clientMessages: ["isso é um absurdo total, estou muito insatisfeita"] }), null,
      "a IA não sobrescreve a cor posta por humano no mesmo ciclo");
    assert.equal(resolveCardColor(s), "branco");
  });

  test("novo ciclo: a cor do ciclo anterior deixa de valer e a IA pode classificar de novo", () => {
    const s = { cycleId: "c1", clientType: "pf", status: "aguardando_humano", pipelineStatus: "confirmado", history: [] };
    applyStageColor(s, "confirmado");
    s.status = "resolvido"; s.resolvedAt = hoursAgo(20);
    assert.equal(resolveCardColor(s), "resolvido");
    resetToNewCycle(s, new Date());
    assert.notEqual(s.cycleId, "c1");
    assert.equal(resolveCardColor(s), "branco");
    assert.ok(applyAiInitialColor(s, { cor: "amarelo", evidencia: "", triagem_incompleta: true }));
    assert.equal(resolveCardColor(s), "amarelo");
  });

  test("reabertura sem humano mover (volta a Novo): cor de etapa antiga não fica presa", () => {
    const s = { cycleId: "c1", clientType: "pf", status: "aguardando_humano", pipelineStatus: "finalizado" };
    applyStageColor(s, "finalizado");
    s.status = "resolvido"; s.resolvedAt = hoursAgo(1);
    reopenForHuman(s, new Date());
    assert.equal(s.pipelineStatus, "novo");
    assert.equal(resolveCardColor(s), "branco");
  });

  test("sem cor no ciclo: triagem incompleta = amarelo; card antigo usa a etapa; priorityManual histórico é ignorado", () => {
    assert.equal(resolveCardColor({ status: "triagem_incompleta", pipelineStatus: "novo" }), "amarelo");
    assert.equal(resolveCardColor({ status: "aguardando_humano", clientType: "pj", pipelineStatus: "proposta_enviada", priorityManual: "alta" }), "amarelo");
    assert.equal(resolveCardColor({ status: "aguardando_humano", pipelineStatus: "novo", priorityManual: "alta" }), "branco");
  });
});

describe("V2.1 — validação do vermelho (insatisfação intensa e inequívoca)", () => {
  const msgs = ["Estou extremamente insatisfeita, é a terceira vez que o pedido vem errado e ninguém resolve"];
  test("evidência literal, longa, do cliente neste ciclo → vermelho", () => {
    const v = validateInitialColor({ cor: "vermelho", evidencia: "é a terceira vez que o pedido vem errado e ninguém resolve" }, { clientMessages: msgs });
    assert.equal(v.color, "vermelho");
  });
  const ambiguous = [
    ["mensagem curta", "???", ["???"]],
    ["emoji", "😡😡😡", ["😡😡😡"]],
    ["pontuação", "!!!!!!", ["!!!!!!"]],
    ["caixa alta isolada", "OI", ["OI"]],
    ["curta com reclamação vaga", "ninguém responde?", ["ninguém responde?"]],
    ["pedido de atendente", "QUERO FALAR COM UM ATENDENTE", ["QUERO FALAR COM UM ATENDENTE"]],
    ["pedido de atendente educado", "quero falar com um atendente por favor", ["quero falar com um atendente por favor"]],
    ["ausência de resposta (sem evidência)", "", ["oi", "alô?"]],
    ["evidência que o cliente não escreveu", "vocês são uns incompetentes e eu vou processar", ["oi, queria saber o preço do caderno"]],
  ];
  for (const [label, evidencia, clientMessages] of ambiguous) {
    test(`ambígua (${label}) → nunca vermelho`, () => {
      const v = validateInitialColor({ cor: "vermelho", evidencia, triagem_incompleta: false }, { clientMessages });
      assert.notEqual(v.color, "vermelho");
      assert.ok(v.downgraded, "registra o motivo do rebaixamento");
    });
  }
  test("vermelho rebaixado com triagem incompleta vira amarelo", () => {
    assert.equal(validateInitialColor({ cor: "vermelho", evidencia: "???", triagem_incompleta: true }, { clientMessages: ["???"] }).color, "amarelo");
  });
  test("cor inválida ou ausente → branco", () => {
    assert.equal(validateInitialColor({ cor: "roxo" }).color, "branco");
    assert.equal(validateInitialColor(null).color, "branco");
    assert.equal(checkRedEvidence("", []).ok, false);
  });
});

describe("V2.1 — contrato da ferramenta (mesma chamada do Haiku, sem chamada extra)", () => {
  test("registrar_turno pede cor_inicial e briefing; não existe mais sinalizar_atencao", () => {
    const p = TURN_TOOL.input_schema;
    assert.ok(p.required.includes("cor_inicial") && p.required.includes("briefing"));
    assert.deepEqual(p.properties.cor_inicial.properties.cor.enum, ["branco", "amarelo", "vermelho"]);
    assert.ok(!p.properties.acao.enum.includes("sinalizar_atencao"));
    const d = parseTurn(toolResponse(turn({ briefing: { pedido_atual: " 2 cadernos ", informacoes_coletadas: ["retira na loja", "retira na loja"], pendencias: [] } })));
    assert.equal(d.briefing.pedido_atual, "2 cadernos");
    assert.deepEqual(d.briefing.informacoes_coletadas, ["retira na loja"]);
    assert.equal(d.cor_inicial.cor, "branco");
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("V2.1 — pelo webhook real (flag V2 ligada)", () => {
  test("encaminhamento normal → branco; uma única chamada ao modelo no turno", async () => {
    const phone = "+5512983000001";
    const seen = script(handoffTurn({ cor: "branco", evidencia: "", triagem_incompleta: false }));
    const r = await say(phone, "quero falar com um atendente", "c1");
    assert.equal(texts(r.calls).length, 1);
    assert.equal(seen.length, 1, "cor e briefing vêm no MESMO turno");
    const s = await getSession(phone);
    assert.deepEqual([s.cardColor.color, s.cardColor.source], ["branco", "ai"]);
    assert.equal((await queueEntry(phone)).cardColor, "branco");
  });

  test("triagem incompleta → amarelo", async () => {
    const phone = "+5512983000002";
    script(handoffTurn({ cor: "amarelo", evidencia: "", triagem_incompleta: true }));
    await say(phone, "quero falar com um atendente", "c2");
    assert.equal((await queueEntry(phone)).cardColor, "amarelo");
  });

  test("insatisfação intensa e inequívoca → vermelho (com evidência literal)", async () => {
    const phone = "+5512983000003";
    const msg = "Estou muito revoltada, é a terceira vez que meu pedido chega errado e ninguém resolve nada";
    script(turn({
      intencao: "problema_pedido", acao: "encaminhar_humano", motivo: "reclamacao",
      resposta: "Sinto muito por isso. Vou passar sua conversa para a equipe agora.",
      cor_inicial: { cor: "vermelho", evidencia: "é a terceira vez que meu pedido chega errado", triagem_incompleta: false },
    }));
    await say(phone, msg, "c3");
    const s = await getSession(phone);
    assert.equal(s.cardColor.color, "vermelho");
    assert.equal((await queueEntry(phone)).cardColor, "vermelho");
    assert.ok(s.events.some((e) => e.type === "card_color_set" && e.color === "vermelho"));
  });

  for (const [label, text] of [["pedido de atendente em caixa alta", "QUERO FALAR COM UM ATENDENTE"], ["só pontuação", "???"]]) {
    test(`ambígua pelo webhook (${label}): a IA pede vermelho, o código não aceita`, async () => {
      const phone = `+55129830001${label.length}`;
      // "???" sozinho nem chega ao modelo (vira botões PF/PJ): fica no ciclo e o turno é o pedido de atendente.
      await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pf", status: "ativo", currentCycleStartedAt: hoursAgo(0.2),
        history: [{ role: "user", content: text, createdAt: hoursAgo(0.1) }] }));
      script(handoffTurn({ cor: "vermelho", evidencia: text, triagem_incompleta: false }));
      await say(phone, "quero falar com um atendente", `amb${label.length}`);
      const s = await getSession(phone);
      assert.ok(s.handoffDone);
      assert.notEqual(s.cardColor.color, "vermelho");
      assert.equal(s.cardColor.proposed, "vermelho");
      assert.ok(s.cardColor.downgraded);
    });
  }

  test("movimentação humana em TODAS as etapas, volta de etapa, e a cor resiste a novas mensagens da IA", async () => {
    const phone = "+5512983000004";
    const msg = "Estou muito revoltada, é a terceira vez que meu pedido chega errado e ninguém resolve nada";
    script(turn({
      intencao: "problema_pedido", acao: "encaminhar_humano", motivo: "reclamacao", resposta: "Sinto muito. Vou passar para a equipe.",
      cor_inicial: { cor: "vermelho", evidencia: "é a terceira vez que meu pedido chega errado", triagem_incompleta: false },
    }));
    await say(phone, msg, "m1");
    assert.equal((await queueEntry(phone)).cardColor, "vermelho");

    for (const [stage, color] of Object.entries(STAGE_COLORS.pf)) {
      await moveStage(phone, stage);
      assert.equal((await queueEntry(phone)).cardColor, color, `etapa ${stage}`);
    }
    await moveStage(phone, "em_atendimento");
    assert.equal((await queueEntry(phone)).cardColor, "branco", "voltou de etapa → cor da etapa");

    // Nova mensagem do cliente: a IA lê de novo e até propõe vermelho — não muda a cor humana.
    script(turn({ intencao: "reclamacao_atendimento", resposta: "Entendo. Sua conversa continua com a equipe.",
      cor_inicial: { cor: "vermelho", evidencia: "é a terceira vez que meu pedido chega errado", triagem_incompleta: false } }));
    await say(phone, "e aí, alguém vai me responder? isso é um absurdo", "m2");
    const s = await getSession(phone);
    assert.equal(s.cardColor.source, "stage");
    assert.equal((await queueEntry(phone)).cardColor, "branco");
  });

  test("persistência: reload e outros atendentes veem a mesma cor (calculada no servidor); update-card também conta como movimentação", async () => {
    const phone = "+5512983000005";
    script(handoffTurn({ cor: "amarelo", evidencia: "", triagem_incompleta: true }));
    await say(phone, "quero falar com um atendente", "p1");
    await moveStage(phone, "orcamento_enviado");
    const a = await queueEntry(phone);             // atendente A
    const b = await queueEntry(phone);             // atendente B / recarregar
    assert.equal(a.cardColor, "amarelo");
    assert.equal(b.cardColor, a.cardColor);
    assert.equal((await getSession(phone)).cardColor.stage, "orcamento_enviado");
    const res = await invoke(updateCardHandler, { method: "PUT", headers: await newAuthHeaders(), body: { phone, pipelineStatus: "confirmado" } });
    assert.equal(res._status, 200);
    assert.equal((await queueEntry(phone)).cardColor, "verde");
  });

  test("PJ: etapas reais em_cotacao/proposta_enviada/entregue", async () => {
    const phone = "+5512983000006";
    await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pj", status: "aguardando_humano", handoffDone: true, pipelineStatus: "novo", cycleId: "cyc_pj", history: [{ role: "user", content: "cotação", createdAt: hoursAgo(1) }] }));
    for (const [stage, color] of Object.entries(STAGE_COLORS.pj)) {
      await moveStage(phone, stage, "pj");
      assert.equal((await queueEntry(phone)).cardColor, color, stage);
    }
  });

  test("novo ciclo: resolvido → retorno depois de horas → a IA classifica de novo", async () => {
    const phone = "+5512983000007";
    script(handoffTurn({ cor: "branco", evidencia: "", triagem_incompleta: false }));
    await say(phone, "quero falar com um atendente", "n1");
    await moveStage(phone, "finalizado");
    await callResolve(phone);
    await forceSetSession(phone, (s) => { s.resolvedAt = hoursAgo(20); });
    const oldCycle = (await getSession(phone)).cycleId;
    const angry = "Comprei ontem e o produto veio quebrado, estou extremamente insatisfeito com o atendimento de vocês";
    script(turn({ intencao: "problema_pedido", acao: "encaminhar_humano", motivo: "reclamacao", resposta: "Sinto muito. Vou passar para a equipe.",
      cor_inicial: { cor: "vermelho", evidencia: "estou extremamente insatisfeito com o atendimento de vocês", triagem_incompleta: false } }));
    await say(phone, angry, "n2");
    const s = await getSession(phone);
    assert.notEqual(s.cycleId, oldCycle);
    assert.equal(s.cardColor.cycleId, s.cycleId);
    assert.equal((await queueEntry(phone)).cardColor, "vermelho");
  });

  test("V2.1: urgência/frustração não destacam o card (sem selo 'Urgente', sem prioridade alta pela IA após o encaminhamento)", async () => {
    const phone = "+5512983000008";
    script(handoffTurn({ cor: "branco", evidencia: "", triagem_incompleta: false }));
    await say(phone, "quero falar com um atendente", "u1");
    script(turn({ intencao: "reclamacao_atendimento", resposta: "Entendo. Sua conversa continua com a equipe.",
      sinais: { frustracao: true, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: true } }));
    await say(phone, "preciso disso urgente, ninguém me responde!!", "u2");
    const card = await queueEntry(phone);
    assert.ok(!card.tags.includes("Urgente"));
    assert.equal(card.cardColor, "branco");
    assert.ok(!JSON.stringify(card.operationalDetails || {}).includes("urgente"));
    assert.ok(!/urgente/i.test(card.operationalSummary || ""));
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("V2.1 — briefing do atendimento", () => {
  test("seções na ordem pedida, sem vazias, sem repetição e sem horário", () => {
    const v = buildBriefingView({
      cycleId: "c2", clientName: "Joana Teste", clientType: "pf", returning: { previousCycleId: "c1" },
      agentSummary: "Quer material escolar do 5º ano", agentItems: ["2 cadernos 10 matérias, capa azul", "1 estojo duplo"],
      briefing: { cycleId: "c2", pedidoAtual: "Material escolar do 5º ano", informacoes: ["Retirada na loja", "2 cadernos 10 matérias, capa azul"], pendencias: ["Confirmar disponibilidade e preço"], updatedAt: new Date().toISOString() },
      previousCycles: [{ cycleId: "c1", resolvedAt: "2026-11-14T15:00:00.000Z", agentSummary: "Comprou 2 cadernos de desenho A3" }],
    });
    assert.deepEqual(v, {
      identificacao: "Joana Teste",
      perfil: "Pessoa física · Cliente recorrente",
      pedidoAtual: "Material escolar do 5º ano",
      produtos: ["2 cadernos 10 matérias, capa azul", "1 estojo duplo"],
      cancelados: [],
      informacoes: ["Retirada na loja"],
      pendencias: ["Confirmar disponibilidade e preço"],
      contextoAnterior: "14/11/2026: Comprou 2 cadernos de desenho A3",
    });
    const json = JSON.stringify(v);
    assert.ok(!/updatedAt|Atualizado|T\d\d:\d\d/.test(json), "sem metadado de atualização");
    assert.ok(!/urgente|frustra|sentimento|alerta/i.test(json), "sem alertas");
  });

  test("não mistura ciclos: briefing de outro ciclo é ignorado; nome genérico/telefone não vira identificação", () => {
    const v = buildBriefingView({ cycleId: "c3", clientName: "Cliente", briefing: { cycleId: "c2", pedidoAtual: "pedido antigo", informacoes: ["x"], pendencias: [] } });
    assert.equal(v.pedidoAtual, "");
    assert.deepEqual(v.informacoes, []);
    assert.equal(v.identificacao, "");
    assert.equal(buildBriefingView({ clientName: "+55 12 99999-0000" }).identificacao, "");
  });

  test("atualização contínua: cada turno da IA atualiza o briefing e a conversa expõe a versão nova (sem updatedAt)", async () => {
    const phone = "+5512983000009";
    script(handoffTurn({ cor: "branco", evidencia: "", triagem_incompleta: false }, {
      briefing: { pedido_atual: "Quer falar com a equipe", informacoes_coletadas: [], pendencias: [] } }));
    await say(phone, "quero falar com um atendente", "b1");
    script(turn({ intencao: "complemento_informacao", responder: false, itens: ["3 resmas de sulfite A4"],
      briefing: { pedido_atual: "3 resmas de sulfite A4 para retirar amanhã", informacoes_coletadas: ["Retirada na loja"], pendencias: ["Confirmar preço"] } }));
    await say(phone, "são 3 resmas de sulfite A4, retiro amanhã", "b2");
    const res = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } });
    const b = res._body.briefing;
    assert.equal(b.pedidoAtual, "3 resmas de sulfite A4 para retirar amanhã");
    assert.deepEqual(b.produtos, ["3 resmas de sulfite A4"]);
    assert.deepEqual(b.informacoes, ["Retirada na loja"]);
    assert.deepEqual(b.pendencias, ["Confirmar preço"]);
    assert.ok(!("updatedAt" in b));
    assert.ok((await getSession(phone)).briefing.updatedAt, "o backend guarda o horário (não exibido)");
    // Turno sem nada novo não apaga o briefing.
    script(turn({ intencao: "agradecimento", responder: false }));
    await say(phone, "obrigado", "b3");
    assert.equal((await getSession(phone)).briefing.pedidoAtual, "3 resmas de sulfite A4 para retirar amanhã");
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("V2.1 — painel (estrutura)", () => {
  const html = readFileSync(`${REPO}/painel/index.html`, "utf8");
  const buildCard = html.slice(html.indexOf("function buildCard("), html.indexOf("// Card resolvido — bloqueia edição"));

  test("sem bolinha de cor manual, sem menu de prioridade e sem gravação de priorityManual", () => {
    for (const s of ["card-status-dot", "priority-picker", "openPriorityPicker", "setPriorityManual", "pri-option"]) assert.ok(!html.includes(s), s);
    assert.ok(!/priorityManual\s*:/.test(html), "o painel não envia priorityManual");
    const upd = readFileSync(`${REPO}/api/update-card.js`, "utf8");
    assert.ok(!/^\s*"priorityManual",/m.test(upd), "update-card não aceita mais priorityManual");
  });

  test("card sem o título 'Cliente:'; nome como título (2 linhas) e telefone como reserva", () => {
    assert.ok(!buildCard.includes("client-label") && !buildCard.includes(">Cliente:<"));
    assert.match(html, /\.card-name \{[^}]*-webkit-line-clamp: 2;/);
    assert.match(buildCard, /_hasName \? c\.clientName : formatPhoneDisplay\(c\.phone\)/);
  });

  test("sem engrenagem de classificações; categorias existentes continuam atribuíveis", () => {
    assert.ok(!buildCard.includes("btn-cat-mgr") && !buildCard.includes("openCatManager"));
    assert.match(buildCard, /class="demand-select/);
    assert.match(buildCard, /Object\.entries\(getCategories\(\)\)/);
    for (const k of ["produto", "lista", "cotacao_pj", "duvida", "outro", "fornecedor"]) assert.match(html, new RegExp(`${k}\\s*:`), k);
  });

  test("briefing sem alertas e sem metadados de atualização", () => {
    for (const s of ["Atualizado há", "Atualizado pela IA", "Pedido urgente", "buildSummaryHTML"]) assert.ok(!html.includes(s), s);
    const fn = html.slice(html.indexOf("function buildBriefingHTML"), html.indexOf("function renderBriefing"));
    assert.ok(!/relTime|updatedAt|urgent|frustra/i.test(fn));
  });
});
