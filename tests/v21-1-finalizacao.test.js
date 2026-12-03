// V2.1.1 — finalização: frete, contexto temporal e feriados, catálogo × estoque,
// consolidação de itens, posse humana, integridade do briefing, janela do
// briefing e cor sem interferência do template. Dados SINTÉTICOS.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, sendText, callBurstSweep, callQueue,
  getSession, forceSetSession, invoke, newAuthHeaders, REPO,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { deliveryFeeCents, parseBRLToCents, deliveryHintsFromText, DELIVERY_POLICY_TEXT } from "../lib/agent/delivery.js";
import { easterSunday, holidaysFor, lookupDate, HOLIDAY_YEARS, HOLIDAY_BASE_VERSION, HOLIDAY_SOURCES } from "../lib/agent/calendar/holidays-sjc.js";
import { buildTemporalContext, localParts } from "../lib/agent/calendar/store-hours.js";
import { FACTS } from "../lib/agent/v2/knowledge.js";
import { STATIC_SYSTEM_PROMPT } from "../lib/agent/v2/prompt.js";
import { TURN_TOOL_NAME, TURN_TOOL } from "../lib/agent/v2/tool.js";
import { validateReply } from "../lib/agent/v2/guard.js";
import { applyPolicy, MAX_CONSOLIDATION_ROUNDS, decideTurn } from "../lib/agent/v2/engine.js";
import { deriveAttendanceState, ATTENDANCE_STATES } from "../lib/agent/v2/attendance.js";
import { buildTurnContext } from "../lib/agent/v2/context.js";
import { mergeItems, buildBriefingView } from "../lib/agent/briefing.js";
import { resolveCardColor } from "../lib/agent/card-color.js";
import { getV2Model, DEFAULT_V2_MODEL } from "../lib/agent/v2/config.js";
import { REPLY_TOPICS as APPROVED_REPLIES } from "../lib/agent/approved-replies.js";

const { default: activeAttendantHandler } = await import("../api/active-attendant.js");
const { default: conversationHandler } = await import("../api/conversation.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const minAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
const texts = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const queueEntry = async (phone) => (await callQueue()).conversations.find((c) => c.phone === phone) || null;

const item = (produto, quantidade = "", caracteristicas = "", situacao = "ativo") => ({ produto, quantidade, caracteristicas, situacao });
const turn = (over = {}) => ({
  intencao: "outro", perfil: "pf", categoria: "cliente",
  sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
  acao: "nenhuma", motivo: "nenhum", prioridade: "normal", responder: true, resposta: "",
  fatos_usados: [], resumo_interno: "resumo de teste", itens: [], consolidacao: "nao_se_aplica",
  briefing: { pedido_atual: "", informacoes_coletadas: [], pendencias: [] },
  cor_inicial: { cor: "branco", evidencia: "", triagem_incompleta: false },
  ...over,
});
const toolResponse = (input) => ({
  content: [{ type: "tool_use", id: "toolu_v211", name: TURN_TOOL_NAME, input: completeTurn(input) }],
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
async function say(phone, text, msgId) {
  const r = await sendText(phone, text, { msgId });
  if (outboundMessages(r.calls).length) return r;
  await sleep(70);
  return callBurstSweep();
}

beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  process.env.AGENT_CONVERSATIONAL_V2 = "true";
  delete process.env.AGENT_V2_MODEL;
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_FAST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
});
after(() => {
  for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_BURST_QUIET_MS", "AGENT_BURST_FAST_QUIET_MS", "AGENT_BURST_MAX_MS"]) delete process.env[k];
});

// ══════════════════════════════════════════════════════════════════════════
describe("Política oficial de entrega (centavos)", () => {
  test("exemplos obrigatórios nos limites", () => {
    const fee = (v) => deliveryFeeCents(parseBRLToCents(v)).feeCents;
    assert.equal(fee("R$ 49,99"), 1000);
    assert.equal(fee("R$ 50,00"), 500);
    assert.equal(fee("R$ 99,99"), 500);
    assert.equal(fee("R$ 100,00"), 0);
    assert.equal(deliveryFeeCents(10000).free, true);
    assert.equal(fee("R$ 0,01"), 1000);
    assert.equal(fee("R$ 1.250,00"), 0);
  });
  test("fora de São José dos Campos: sem valor, a equipe avalia", () => {
    assert.deepEqual(deliveryFeeCents(3000, { inSJC: false }), { feeCents: null, free: false, rule: "fora_de_sjc", needsTeam: true });
    assert.throws(() => deliveryFeeCents(49.99));
  });
  test("conversão em centavos sem ponto flutuante", () => {
    assert.equal(parseBRLToCents("49,99"), 4999);
    assert.equal(parseBRLToCents("R$50"), 5000);
    assert.equal(parseBRLToCents("R$ 1.000,5"), 100050);
  });
  test("o contexto recebe o frete calculado pelo código para o valor citado", () => {
    assert.deepEqual(deliveryHintsFromText("minha compra deu R$ 49,99, quanto fica a entrega?"), ["compra de R$ 49,99 em São José dos Campos → frete de R$ 10,00"]);
    assert.deepEqual(deliveryHintsFromText("e se der 100,00 o frete?"), ["compra de R$ 100,00 em São José dos Campos → frete grátis"]);
    assert.deepEqual(deliveryHintsFromText("quero 50 cadernos"), [], "sem menção a frete/entrega não calcula");
  });
  test("conhecimento oficial (V2) e resposta aprovada (V1) com a política nova; nada de R$ 50,01", () => {
    assert.equal(FACTS.entrega, DELIVERY_POLICY_TEXT);
    for (const s of ["abaixo de R$ 50,00", "R$ 10,00", "a partir de R$ 50,00 e abaixo de R$ 100,00", "R$ 5,00", "a partir de R$ 100,00", "grátis", "Fora de São José dos Campos"]) assert.ok(FACTS.entrega.includes(s), s);
    assert.ok(!/50,01/.test(APPROVED_REPLIES.entrega) && /R\$ 50,00/.test(APPROVED_REPLIES.entrega));
    assert.ok(!readFileSync(`${REPO}/api/webhook.js`, "utf8").includes("R$50,01"));
  });
  test("o verificador aceita os valores do frete quando o fato é citado e recusa valor inventado", () => {
    const ok = validateReply("Para compras a partir de R$ 50,00 e abaixo de R$ 100,00 o frete é R$ 5,00.", { decision: { fatos_usados: ["entrega"] } });
    assert.equal(ok.ok, true, JSON.stringify(ok.violations));
    const bad = validateReply("O frete fica R$ 7,00.", { decision: { fatos_usados: ["entrega"] } });
    assert.equal(bad.ok, false);
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("Calendário de feriados (base local versionada)", () => {
  test("Páscoa e feriados móveis", () => {
    assert.deepEqual(easterSunday(2026), { year: 2026, month: 4, day: 5 });
    assert.deepEqual(easterSunday(2027), { year: 2027, month: 3, day: 28 });
    assert.deepEqual(easterSunday(2028), { year: 2028, month: 4, day: 16 });
    const d27 = holidaysFor(2027);
    assert.ok(d27.some((h) => h.date === "2027-03-26" && /Sexta-feira Santa/.test(h.name)));
    assert.ok(d27.some((h) => h.date === "2027-05-27" && h.name === "Corpus Christi"));
  });
  test("2026 confere com o calendário oficial da Prefeitura (Circular 006-SGAF/2025)", () => {
    const y = holidaysFor(2026);
    const by = (type) => y.filter((h) => h.type === type).map((h) => h.date);
    assert.deepEqual(by("feriado_municipal"), ["2026-03-19", "2026-04-03", "2026-06-04", "2026-07-27"]);
    assert.deepEqual(by("feriado_estadual"), ["2026-07-09"]);
    assert.deepEqual(by("feriado_nacional"), ["2026-01-01", "2026-04-21", "2026-05-01", "2026-09-07", "2026-10-12", "2026-11-02", "2026-11-15", "2026-11-20", "2026-12-25"]);
    assert.deepEqual(by("ponto_facultativo"), ["2026-02-17", "2026-10-30", "2026-12-24", "2026-12-31"]);
  });
  test("tipos diferenciados, anos e fontes declarados; fora da base não presume nada", () => {
    assert.ok(lookupDate("2026-05-10").some((h) => h.name === "Dia das Mães" && h.type === "data_comemorativa"));
    assert.deepEqual(HOLIDAY_YEARS, [2026, 2027, 2028]);
    assert.ok(HOLIDAY_BASE_VERSION && Object.keys(HOLIDAY_SOURCES).length >= 6);
    assert.equal(lookupDate("2031-12-25"), null);
    assert.equal(holidaysFor(2027).filter((h) => h.type === "ponto_facultativo").length, 0, "2027: calendário municipal ainda não publicado");
  });
});

describe("Contexto temporal (America/Sao_Paulo)", () => {
  test("dia comum: data, hora, dia da semana e horário padrão como PREVISÃO", () => {
    const t = buildTemporalContext(new Date("2026-12-01T13:32:00Z"));
    assert.equal(localParts(new Date("2026-12-01T13:32:00Z")).time, "10:32");
    const txt = t.lines.join("\n");
    assert.match(txt, /terça-feira, 01\/12\/2026, 10:32 \(fuso America\/Sao_Paulo/);
    assert.match(txt, /horário padrão previsto: 8h30 às 18h30/);
    assert.match(txt, /previsão, não confirmação\), agora estaria dentro/);
    assert.match(txt, /Exceções de funcionamento cadastradas: nenhuma/);
  });
  test("virada de dia no fuso: 01:30 UTC ainda é o dia anterior em Brasília", () => {
    assert.equal(localParts(new Date("2026-12-02T01:30:00Z")).iso, "2026-12-01");
  });
  test("feriado sem exceção: funcionamento NÃO confirmado, sem previsão de 'agora'", () => {
    const t = buildTemporalContext(new Date("2026-07-27T15:00:00Z"));
    const txt = t.lines.join("\n");
    assert.match(txt, /Aniversário de São José dos Campos — feriado municipal/);
    assert.match(txt, /Funcionamento NÃO confirmado/);
    assert.ok(!/agora estaria/.test(txt));
    assert.equal(t.special, true);
  });
  test("ponto facultativo e véspera aparecem nos próximos dias; domingo fechado", () => {
    const txt = buildTemporalContext(new Date("2026-12-20T13:00:00Z")).lines.join("\n");
    assert.match(txt, /domingo, 20\/12\/2026/);
    assert.match(txt, /fechado \(domingo\)/);
    assert.match(txt, /Véspera de Natal — ponto facultativo/);
    assert.match(txt, /Natal — feriado nacional/);
  });
  test("exceção cadastrada vira horário CONFIRMADO", () => {
    const t = buildTemporalContext(new Date("2026-12-24T12:00:00Z"), { exceptions: { "2026-12-24": { aberto: true, abre: "08:30", fecha: "13:00", nota: "véspera de Natal" } } });
    const txt = t.lines.join("\n");
    assert.match(txt, /horário CONFIRMADO pela equipe: 8h30 às 13h/);
    assert.match(txt, /está dentro do horário/);
  });
  test("o prompt não diz mais que o agente nunca sabe o dia; o contexto traz data e hora", () => {
    assert.ok(!/nunca sabe o dia/i.test(STATIC_SYSTEM_PROMPT));
    assert.ok(!/\d{2}\/\d{2}\/\d{4}/.test(STATIC_SYSTEM_PROMPT), "prompt estático sem data (cache)");
    const ctx = buildTurnContext({ history: [{ role: "user", content: "vocês abrem amanhã?", createdAt: new Date().toISOString() }] }, { now: new Date("2026-12-01T13:32:00Z"), attendance: { state: "triagem" } });
    assert.match(ctx.contextText, /Data e hora \(calculadas pelo sistema\)/);
    assert.match(ctx.contextText, /amanhã \(quarta-feira, 02\/12\/2026\): horário padrão previsto/);
  });
  test("verificador: horário padrão como previsão passa; afirmação categórica, convite e feriado sem confirmar não", () => {
    const dec = { decision: { fatos_usados: ["horario_padrao"] } };
    assert.equal(validateReply("Pelo horário normal, hoje abrimos às 8h30 e fechamos às 18h30.", { ...dec, temporal: { specialToday: false } }).ok, true);
    assert.equal(validateReply("Hoje abrimos às 8h30.", { ...dec, temporal: { specialToday: false } }).ok, false);
    assert.equal(validateReply("Pode vir que estamos abertos.", { ...dec, temporal: { specialToday: false } }).ok, false);
    assert.equal(validateReply("Pelo horário normal hoje abrimos às 8h30.", { ...dec, temporal: { specialToday: true } }).ok, false);
    assert.equal(validateReply("Hoje é feriado, então é melhor confirmar com a equipe; pelo horário normal hoje abrimos às 8h30.", { ...dec, temporal: { specialToday: true } }).ok, true);
    assert.equal(validateReply("Hoje abrimos às 8h30.", { ...dec, temporal: { confirmedToday: true } }).ok, true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("Catálogo × estoque e consolidação (política)", () => {
  const D = (over) => ({ ...turn(), ...over });
  const triage = { state: ATTENDANCE_STATES.TRIAGE };
  test("pergunta de categoria do catálogo: responde sem encaminhar", () => {
    const p = applyPolicy({ decision: D({ intencao: "compra_produto", fatos_usados: ["catalogo"] }), session: {}, attendance: triage, pendingText: "vocês vendem papel contact?" });
    assert.equal(p.action.type, "none");
    assert.equal(validateReply("Vendemos sim! Trabalhamos com meio metro ou rolo inteiro.", { decision: { fatos_usados: ["catalogo", "como_vendemos"] } }).ok, true);
    assert.equal(validateReply("Temos sim em estoque!", { decision: {} }).ok, false, "afirmar estoque continua proibido");
  });
  test("preço/disponibilidade: a IA pode consolidar; o código limita", () => {
    const p = applyPolicy({ decision: D({ intencao: "consulta_estoque_preco", consolidacao: "perguntando_mais_itens" }), session: {}, attendance: triage, pendingText: "quanto custa o transparente?" });
    assert.deepEqual([p.action.type, p.consolidating, p.consolidationReason], ["none", true, "estoque_preco"]);
    // sem consolidar → continua encaminhando
    assert.equal(applyPolicy({ decision: D({ intencao: "consulta_estoque_preco" }), session: {}, attendance: triage }).action.type, "handoff");
  });
  test("sem consolidação para PJ, fornecedor, pedido de atendente, reclamação; e no máximo N rodadas", () => {
    const ask = { consolidacao: "perguntando_mais_itens" };
    assert.equal(applyPolicy({ decision: D({ ...ask, intencao: "consulta_estoque_preco", perfil: "pj" }), session: { clientType: "pj" }, attendance: triage }).action.reason, "pj");
    assert.equal(applyPolicy({ decision: D({ ...ask, intencao: "consulta_estoque_preco", categoria: "fornecedor" }), session: {}, attendance: triage }).action.reason, "fornecedor");
    assert.equal(applyPolicy({ decision: D({ ...ask, intencao: "pedido_humano" }), session: {}, attendance: triage }).action.reason, "pedido_humano");
    assert.equal(applyPolicy({ decision: D({ ...ask, intencao: "consulta_estoque_preco" }), session: {}, attendance: triage, pendingText: "o pedido veio errado, quanto custa outro?" }).action.type, "handoff");
    const p = applyPolicy({ decision: D({ ...ask, intencao: "consulta_estoque_preco" }), session: { pendingConsolidation: { rounds: MAX_CONSOLIDATION_ROUNDS, reason: "estoque_preco" } }, attendance: triage });
    assert.deepEqual([p.action.type, p.action.source], ["handoff", "policy_consolidation_limit"]);
  });
  test("'só isso' durante a consolidação encaminha mesmo se a IA esquecer a ação", () => {
    const p = applyPolicy({ decision: D({ intencao: "complemento_informacao", consolidacao: "pedido_completo" }), session: { pendingConsolidation: { rounds: 2, reason: "estoque_preco" } }, attendance: triage });
    assert.deepEqual([p.action.type, p.action.reason], ["handoff", "estoque_preco"]);
  });
});

describe("Consolidação pelo webhook real (exemplo do papel contact)", () => {
  test("pergunta de catálogo → preço → mais um item → 'só isso': um encaminhamento, itens organizados", async () => {
    const phone = "+5512984000001";
    await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pf", status: "ativo", history: [] }));
    script(turn({ intencao: "compra_produto", resposta: "Vendemos sim! Trabalhamos com meio metro ou rolo inteiro.", fatos_usados: ["catalogo", "como_vendemos"] }));
    const r1 = await say(phone, "Vocês vendem papel contact?", "k1");
    assert.equal(texts(r1.calls).length, 1);
    assert.ok(!(await getSession(phone)).handoffDone);

    script(turn({ intencao: "consulta_estoque_preco", consolidacao: "perguntando_mais_itens", itens: [item("papel contact", "", "transparente")],
      resposta: "Quer que eu anote mais algum produto para verificar os valores e a disponibilidade ou seria só o contact?" }));
    await say(phone, "Quanto custa o transparente?", "k2");
    let s = await getSession(phone);
    assert.ok(!s.handoffDone, "não encaminha antes de organizar");
    assert.equal(s.pendingConsolidation.rounds, 1);

    script(turn({ intencao: "consulta_estoque_preco", consolidacao: "perguntando_mais_itens", resposta: "Beleza! Mais algum item?",
      itens: [item("papel contact", "", "transparente"), item("cartolina", "2", "branca")] }));
    await say(phone, "Preciso também de duas cartolinas brancas", "k3");
    assert.equal((await getSession(phone)).pendingConsolidation.rounds, 2);

    script(turn({ intencao: "complemento_informacao", consolidacao: "pedido_completo", acao: "encaminhar_humano", motivo: "estoque_preco",
      resposta: "Vou te encaminhar para nossa equipe conferir os valores.", itens: [item("papel contact", "", "transparente"), item("cartolina", "2", "branca")],
      briefing: { pedido_atual: "Valores e disponibilidade de papel contact e cartolina", informacoes_coletadas: [], pendencias: ["Conferir valores e disponibilidade"] } }));
    const r4 = await say(phone, "Só isso mesmo", "k4");
    assert.equal(texts(r4.calls).length, 1);
    s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.equal(s.handoffReason, "estoque_preco");
    assert.equal(s.pendingConsolidation, undefined);
    assert.deepEqual(s.agentItems, ["papel contact, transparente", "2 cartolina, branca"]);
  });

  test("sem resposta à pergunta de itens: a varredura de inatividade encaminha (sem mensagem) com a cor proposta", async () => {
    const phone = "+5512984000002";
    await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pf", status: "ativo", history: [] }));
    script(turn({ intencao: "consulta_estoque_preco", consolidacao: "perguntando_mais_itens", itens: [item("caderno de desenho", "1", "A3")],
      resposta: "Quer incluir mais algum item na consulta?", cor_inicial: { cor: "branco", evidencia: "", triagem_incompleta: false } }));
    await say(phone, "Quanto custa o caderno de desenho A3?", "i1");
    assert.ok((await getSession(phone)).pendingConsolidation);
    await forceSetSession(phone, (s) => { s.lastActivityAt = minAgo(9); });
    await rawClient.del("crm-health:triageScanAt"); // a varredura de inatividade roda no máximo a cada ~4 min
    const sw = await callBurstSweep();
    assert.equal(texts(sw.calls).length, 0, "nada é enviado ao cliente");
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.equal(s.handoff.trigger, "consolidation_timeout");
    assert.equal(s.status, "aguardando_humano");
    assert.equal((await queueEntry(phone)).cardColor, "branco");
    assert.deepEqual(s.agentItems, ["1 caderno de desenho, A3"]);
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("Posse do atendimento humano", () => {
  const hist = (min) => ({ role: "assistant", sentByHuman: true, attendantName: "Ana", attendantId: "ana", content: "Vou preparar o orçamento", createdAt: minAgo(min) });
  test("resposta humana há horas continua sendo posse; só 'Liberar' devolve; nova resposta reassume", () => {
    const base = { cycleId: "c1", handoffDone: true, status: "aguardando_humano", currentCycleStartedAt: minAgo(600) };
    assert.equal(deriveAttendanceState({ ...base, history: [hist(240)] }).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    const released = { ...base, history: [hist(240)], humanOwnership: { cycleId: "c1", assumedAt: null, releasedAt: minAgo(10) } };
    assert.equal(deriveAttendanceState(released).state, ATTENDANCE_STATES.RETURNED);
    assert.equal(deriveAttendanceState({ ...released, history: [hist(240), hist(2)] }).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    // "Assumir" sem escrever também é posse persistente
    assert.equal(deriveAttendanceState({ ...base, history: [], humanOwnership: { cycleId: "c1", assumedAt: minAgo(300), releasedAt: null } }).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    // posse de outro ciclo não vale
    assert.equal(deriveAttendanceState({ ...base, history: [], humanOwnership: { cycleId: "c0", assumedAt: minAgo(30), releasedAt: null } }).state, ATTENDANCE_STATES.WAITING);
  });

  test("pelo painel e webhook: assumir → 3h depois o cliente escreve → IA calada (briefing atualizado); liberar → IA pode responder", async () => {
    const phone = "+5512984000003";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", handoffDone: true, status: "aguardando_humano", cycleId: "cyc_x", currentCycleStartedAt: minAgo(400),
      handoff: { id: "hof_x", reason: "estoque_preco", priority: "normal", requestedAt: minAgo(390) },
      history: [{ role: "user", content: "quanto custa a agenda 2027?", createdAt: minAgo(395) }],
    }));
    const att = { id: "ana", name: "Ana" };
    let res = await invoke(activeAttendantHandler, { method: "POST", headers: await newAuthHeaders(), body: { phone, attendant: att } });
    assert.equal(res._status, 200);
    // 3 horas sem renovar a posse no painel
    await forceSetSession(phone, (s) => { s.activeAttendantAt = minAgo(180); s.humanOwnership.assumedAt = minAgo(180); });
    const seen = script(turn({ intencao: "complemento_informacao", responder: true, resposta: "não deveria sair",
      itens: [item("agenda 2027", "3", "capa preta")], briefing: { pedido_atual: "Preço de 3 agendas 2027 capa preta", informacoes_coletadas: [], pendencias: [] } }));
    const r0 = await sendText(phone, "oi?", { msgId: "own0" });
    assert.deepEqual(texts(r0.calls), []);
    assert.equal(seen.length, 0, "padrão: sem chamada ao modelo durante a condução humana");
    process.env.AGENT_V2_SILENT_BRIEFING = "true";
    let r;
    try { r = await sendText(phone, "são 3 agendas, capa preta", { msgId: "own1" }); }
    finally { delete process.env.AGENT_V2_SILENT_BRIEFING; }
    assert.deepEqual(texts(r.calls), [], "silêncio público durante a condução humana");
    assert.equal(seen.length, 1, "com a flag ligada: briefing silencioso");
    let s = await getSession(phone);
    assert.equal(s.briefing.pedidoAtual, "Preço de 3 agendas 2027 capa preta");
    assert.ok(!s.history.some((m) => m.agentV2));

    res = await invoke(activeAttendantHandler, { method: "POST", headers: await newAuthHeaders(), body: { action: "clear", phone, attendant: att } });
    assert.equal(res._body.success, true);
    s = await getSession(phone);
    assert.equal(deriveAttendanceState(s).state, ATTENDANCE_STATES.RETURNED);
    script(turn({ intencao: "duvida_informacao", resposta: "Você pode pagar com PIX, dinheiro, débito ou crédito.", fatos_usados: ["pagamento"] }));
    // V2.1.2: devolvida ao agente, a resposta sai pelo turno agrupado (sweep).
    const r2 = await sendText(phone, "posso pagar no pix?", { msgId: "own2" });
    assert.deepEqual(texts(r2.calls), []);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(texts((await callBurstSweep()).calls).length, 1, "devolvida ao agente: a IA volta a responder");
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("Integridade do briefing", () => {
  test("mensagens do período humano continuam no contexto de um retorno futuro", () => {
    const old = (min, m) => ({ ...m, createdAt: minAgo(min) });
    const s = {
      cycleId: "c2", currentCycleStartedAt: minAgo(5),
      previousCycles: [{ cycleId: "c1", resolvedAt: minAgo(60), agentSummary: "Orçamento de 30 agendas" }],
      history: [
        old(200, { role: "user", content: "Preciso de 30 agendas" }),
        old(150, { role: "assistant", sentByHuman: true, attendantName: "Ana", content: "Fechado: 30 agendas por R$ 600,00, retirada sexta" }),
        old(3, { role: "user", content: "oi, sobre aquele pedido das agendas" }),
      ],
    };
    const ctx = buildTurnContext(s, { now: new Date(), attendance: { state: "triagem" } });
    assert.match(ctx.contextText, /Atendente \(Ana\)[^\n]*30 agendas por R\$ 600,00/);
    assert.match(ctx.contextText, /resumo: Orçamento de 30 agendas/);
  });

  test("correção de quantidade, mudança de característica, cancelamento e pedido novo que não apaga o anterior", () => {
    let l = mergeItems([], [item("caderno 10 matérias", "2", "capa azul"), item("estojo", "1")]);
    l = mergeItems(l, [item("caderno 10 matérias", "3", "capa azul")]);
    assert.equal(l.find((i) => i.produto === "caderno 10 matérias").quantidade, "3");
    l = mergeItems(l, [item("Caderno 10 Matérias", "3", "capa verde")]);
    assert.equal(l.length, 2, "mesmo produto (sem diferenciar maiúsculas) não duplica");
    assert.equal(l[0].caracteristicas, "capa verde");
    l = mergeItems(l, [item("estojo", "1", "", "cancelado")]);
    assert.equal(l.find((i) => i.produto === "estojo").situacao, "cancelado");
    l = mergeItems(l, [item("cola branca", "1")]);
    assert.deepEqual(l.map((i) => i.produto), ["Caderno 10 Matérias", "estojo", "cola branca"], "item novo não apaga os anteriores (vale a grafia mais recente)");
    const v = buildBriefingView({ cycleId: "c", briefing: { cycleId: "c", itens: l, informacoes: [], pendencias: [] } });
    assert.deepEqual(v.produtos, ["3 Caderno 10 Matérias, capa verde", "1 cola branca"]);
    assert.deepEqual(v.cancelados, ["1 estojo"]);
  });

  test("sem inferência por palavra solta: o briefing não deduz setor/urgência (o card também não)", async () => {
    const phone = "+5512984000004";
    script(turn({ intencao: "pedido_humano", acao: "encaminhar_humano", motivo: "pedido_humano", resposta: "Vou passar para a equipe.",
      briefing: { pedido_atual: "Quer falar com a equipe", informacoes_coletadas: [], pendencias: [] } }));
    await say(phone, "preciso falar com alguém do setor ti urgente pra minha filha", "inf1");
    const res = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } });
    const json = JSON.stringify(res._body.briefing);
    assert.ok(!/setor|ti\b|urgente/i.test(json), json);
  });

  test("silêncio público com informação nova: o briefing incorpora; dois atendentes leem a mesma versão", async () => {
    const phone = "+5512984000005";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", handoffDone: true, status: "aguardando_humano", cycleId: "cyc_b", currentCycleStartedAt: minAgo(20),
      handoff: { id: "hof_b", reason: "orcamento_lista", priority: "normal", requestedAt: minAgo(15) }, lastAgentV2ReplyAt: minAgo(1),
      history: [{ role: "user", content: "lista do 3º ano", createdAt: minAgo(16) }],
    }));
    script(turn({ intencao: "complemento_informacao", responder: false, itens: [item("lápis de cor", "1", "24 cores")],
      briefing: { pedido_atual: "Lista do 3º ano", informacoes_coletadas: ["Retira na loja"], pendencias: [] } }));
    const r = await sendText(phone, "o lápis de cor é de 24 cores, e eu retiro aí", { msgId: "sil1" });
    assert.deepEqual(texts(r.calls), []);
    await new Promise((res) => setTimeout(res, 70));
    assert.deepEqual(texts((await callBurstSweep()).calls), [], "turno agrupado, silêncio público");
    const a = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } });
    const b = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } });
    assert.deepEqual(a._body.briefing, b._body.briefing);
    assert.deepEqual(a._body.briefing.produtos, ["1 lápis de cor, 24 cores"]);
    assert.deepEqual(a._body.briefing.informacoes, ["Retira na loja"]);
    assert.equal(a._body.handoffId, "hof_b");
  });
});

// ══════════════════════════════════════════════════════════════════════════
describe("Cor do card × template; janela do briefing; modelo", () => {
  test("aguardar resposta de template não muda a cor (servidor e painel)", () => {
    const s = { status: "aguardando_humano", pipelineStatus: "novo", conversationWindowStatus: "waiting_template_reply", templateWaitingReply: true };
    assert.equal(resolveCardColor(s), "branco");
    const html = readFileSync(`${REPO}/painel/index.html`, "utf8");
    const buildCard = html.slice(html.indexOf("function buildCard("), html.indexOf("// Card resolvido — bloqueia edição"));
    assert.ok(!buildCard.includes("card-template-waiting") && !buildCard.includes("isTemplateWaiting"));
    assert.match(html, /waiting_template_reply/, "o controle interno de espera por template continua no painel");
  });

  test("janela do briefing: uma vez por encaminhamento, com 'Continuar atendimento', fora do polling", () => {
    const html = readFileSync(`${REPO}/painel/index.html`, "utf8");
    const fn = html.slice(html.indexOf("function maybeShowBriefingPopup"), html.indexOf("function _briefingPopupEsc"));
    assert.match(fn, /data\.handoffId/);
    assert.match(fn, /briefingHasContent\(data\.briefing\)/, "sem briefing não abre (não bloqueia o atendimento)");
    assert.match(fn, /localStorage\.setItem\(key/);
    assert.match(html, /const _briefingPopupKey = \(data\) => "sartec_briefing_popup:" \+ data\.phone \+ ":" \+ \(data\.cycleId \|\| ""\) \+ ":" \+ \(data\.handoffId \|\| ""\)/);
    assert.match(fn, /Continuar atendimento/);
    assert.ok(!/relTime|updatedAt|urgen|\bIA\b|gerad/.test(fn), "sem horário, alerta ou marca de IA");
    const render = html.slice(html.indexOf("function renderBriefing"), html.indexOf("function renderModal"));
    assert.ok(render.indexOf("maybeShowBriefingPopup(data)") > render.indexOf("block.dataset.phone !== convKey"), "só ao abrir um atendimento, não a cada polling");
  });

  test("Haiku 5.5 é o padrão e não há troca automática de modelo", async () => {
    assert.equal(DEFAULT_V2_MODEL, "claude-haiku-5-5");
    assert.equal(getV2Model({}), "claude-haiku-5-5");
    const models = [];
    const client = { messages: { create: async (p) => { models.push(p.model); return { content: [{ type: "text", text: "sem ferramenta" }], usage: {}, stop_reason: "end_turn" }; } } };
    const out = await decideTurn({ client, model: getV2Model({}), effort: "low", session: { history: [] }, attendance: { state: "triagem" } });
    assert.equal(out.decision, null);
    assert.deepEqual(models, ["claude-haiku-5-5", "claude-haiku-5-5"], "a nova tentativa usa o MESMO modelo");
  });

  test("ferramenta: itens estruturados e consolidação no mesmo turno", () => {
    const p = TURN_TOOL.input_schema;
    assert.deepEqual(p.properties.itens.items.required, ["produto", "quantidade", "caracteristicas", "situacao"]);
    assert.deepEqual(p.properties.consolidacao.enum, ["nao_se_aplica", "perguntando_mais_itens", "pedido_completo"]);
  });
});
