// B1 — integridade das decisões do V2: limite de tokens, stop_reason, validação completa, retry controlado.
// Dados 100% sintéticos; nenhuma chamada real à Anthropic.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, sendText, sendInteractiveButton, callBurstSweep, getSession,
} from "./helpers/harness.js";
import { completeTurn, EMPTY_TURN_FIELDS } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME, validateTurnResponse, validateTurnInput, parseTurn } from "../lib/agent/v2/tool.js";
import {
  buildRequest, callTurnModel, callValidatedTurn, decideTurn, reviseReply, getMaxOutputTokens,
  DEFAULT_MAX_OUTPUT_TOKENS, TURN_LIMITS,
} from "../lib/agent/v2/engine.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sentBodies = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const usage = (out = 120) => ({ input_tokens: 900, output_tokens: out, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 });
const goodInput = (over = {}) => completeTurn({ intencao: "orcamento_lista", perfil: "pf", acao: "encaminhar_humano", motivo: "orcamento_lista", responder: true, resposta: "Recebi! Já passo para a equipe.", resumo_interno: "lista fictícia", ...over });
const apiOk = (input = goodInput()) => ({ content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input }], usage: usage(), stop_reason: "tool_use" });
// Resposta cortada: a ferramenta veio "quase completa" (só os últimos campos faltam), como no trace real.
const apiTruncated = (extra = {}) => {
  const { briefing, cor_inicial, consolidacao, ...partial } = goodInput(extra);
  return { content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: partial }], usage: usage(4096), stop_reason: "max_tokens" };
};
const apiTruncatedComplete = () => ({ ...apiOk(), usage: usage(4096), stop_reason: "max_tokens" }); // completa, MAS cortada
const apiTextOnly = () => ({ content: [{ type: "text", text: "pensando..." }], usage: usage(4096), stop_reason: "max_tokens" });

// Cliente fake do núcleo (sem Redis): devolve respostas em sequência e registra as requisições.
function fakeClient(...responses) {
  const reqs = [];
  const queue = [...responses];
  return { reqs, messages: { create: async (req) => { reqs.push(structuredClone(req)); const r = queue.length > 1 ? queue.shift() : queue[0]; if (r instanceof Error) throw r; return r; } } };
}
const content = [{ type: "text", text: "contexto de teste" }];

describe("B1 — limite de tokens e requisição", () => {
  test("padrão 4096; AGENT_V2_MAX_OUTPUT_TOKENS válido (1024–16000) é respeitado; inválido volta ao padrão", () => {
    assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 4096);
    assert.equal(getMaxOutputTokens({}), 4096);
    assert.equal(getMaxOutputTokens({ AGENT_V2_MAX_OUTPUT_TOKENS: "6144" }), 6144);
    assert.equal(getMaxOutputTokens({ AGENT_V2_MAX_OUTPUT_TOKENS: "10" }), 4096);
    assert.equal(getMaxOutputTokens({ AGENT_V2_MAX_OUTPUT_TOKENS: "999999" }), 4096);
    assert.equal(getMaxOutputTokens({ AGENT_V2_MAX_OUTPUT_TOKENS: "abc" }), 4096);
  });
  test("primeira chamada: tool_choice auto; retry: ferramenta forçada; ambas com o mesmo limite", () => {
    assert.deepEqual(buildRequest({ model: "claude-haiku-5-5", content }).tool_choice, { type: "auto" });
    const f = buildRequest({ model: "claude-haiku-5-5", content, forceTool: true });
    assert.deepEqual(f.tool_choice, { type: "tool", name: TURN_TOOL_NAME });
    assert.equal(f.max_tokens, 4096);
  });
});

describe("B1 — validação da resposta", () => {
  test("stop_reason=max_tokens NUNCA é válido — mesmo com a estrutura completa", () => {
    const v = validateTurnResponse(apiTruncatedComplete());
    assert.equal(v.ok, false);
    assert.equal(v.reason, "max_tokens");
  });
  test("campos ausentes (corte) são distintos de campos vazios legítimos", () => {
    const cut = validateTurnResponse({ ...apiTruncated(), stop_reason: "tool_use" }); // sem stop_reason de corte, mas incompleta
    assert.equal(cut.ok, false);
    assert.equal(cut.reason, "campos_ausentes");
    assert.ok(cut.missing.includes("briefing") && cut.missing.includes("cor_inicial") && cut.missing.includes("consolidacao"));
    // Tudo vazio, porém PRESENTE: válido (ausência legítima de informação).
    const empty = validateTurnResponse(apiOk(completeTurn({ intencao: "cumprimento", acao: "nenhuma", responder: false, resposta: "" })));
    assert.equal(empty.ok, true);
  });
  test("campo interno ausente (briefing.pendencias, itens[i].situacao) também invalida", () => {
    const a = goodInput(); delete a.briefing.pendencias;
    assert.deepEqual(validateTurnInput(a).missing, ["briefing.pendencias"]);
    const b = goodInput({ itens: [{ produto: "caderno", quantidade: "2", caracteristicas: "" }] });
    assert.deepEqual(validateTurnInput(b).missing, ["itens[0].situacao"]);
  });
  test("valor fora do enum invalida; sem ferramenta e refusal têm motivo próprio", () => {
    assert.equal(validateTurnResponse(apiOk(goodInput({ intencao: "inexistente" }))).reason, "valores_invalidos");
    assert.equal(validateTurnResponse(apiTextOnly()).reason, "max_tokens");
    assert.equal(validateTurnResponse({ content: [{ type: "text", text: "x" }], stop_reason: "end_turn" }).reason, "sem_ferramenta");
    assert.equal(validateTurnResponse({ content: [], stop_reason: "refusal" }).reason, "refusal");
  });
  test("parseTurn continua tolerante (compatibilidade) — a barreira é validateTurnResponse", () => {
    assert.ok(parseTurn(apiTruncated()), "parseTurn aceitaria o parcial; por isso o motor só o usa após validar");
  });
});

describe("B1 — retry controlado", () => {
  test("cortada na 1ª, válida na 2ª: usa a 2ª, forçando a ferramenta, 2 chamadas, motivo registrado", async () => {
    const client = fakeClient(apiTruncated(), apiOk());
    const out = await callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content });
    assert.equal(client.reqs.length, 2);
    assert.deepEqual(client.reqs[0].tool_choice, { type: "auto" });
    assert.deepEqual(client.reqs[1].tool_choice, { type: "tool", name: TURN_TOOL_NAME });
    assert.match(client.reqs[1].messages[0].content.at(-1).text, /cortada/);
    assert.equal(out.failure, null);
    assert.ok(out.decision);
    assert.equal(out.calls[0].validation.reason, "max_tokens");
    assert.equal(out.calls[1].retryReason, "max_tokens");
    assert.equal(out.calls[0].stopReason, "max_tokens");
  });
  test("a decisão da tentativa cortada NUNCA é usada, nem se a 2ª também falhar", async () => {
    const client = fakeClient(apiTruncatedComplete(), apiTruncated());
    const out = await callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content });
    assert.equal(out.decision, null);
    assert.equal(out.failure.reason, "max_tokens");
    assert.equal(out.failure.attempts, 2);
    assert.equal(client.reqs.length, 2, "limite explícito: no máximo um retry");
  });
  test("limite de duração: se a 1ª chamada já gastou o orçamento de tempo, não há retry", async () => {
    let t = 0;
    const client = fakeClient(apiTruncated());
    const slow = { messages: { create: async (r) => { t += TURN_LIMITS.maxTotalMs + 1; return client.messages.create(r); } } };
    const out = await callValidatedTurn({ client: slow, model: "claude-haiku-5-5", effort: "low", content, now: () => t });
    assert.equal(client.reqs.length, 1);
    assert.equal(out.decision, null);
    assert.equal(out.failure.attempts, 1);
  });
  test("limite de custo: acima do teto por turno, não há retry", async () => {
    const client = fakeClient(apiTruncated(), apiOk());
    const out = await callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content, previousSpent: { calls: 0, ms: 0, cost: TURN_LIMITS.maxCostUsd } });
    assert.equal(client.reqs.length, 1);
    assert.equal(out.decision, null);
  });
  test("limite de chamadas do turno: já no teto, não há retry", async () => {
    const client = fakeClient(apiTruncated(), apiOk());
    const out = await callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content, previousSpent: { calls: TURN_LIMITS.maxCallsPerTurn, ms: 0, cost: 0 } });
    assert.equal(client.reqs.length, 1);
    assert.equal(out.decision, null);
  });
  test("refusal não é repetido", async () => {
    const client = fakeClient({ content: [], usage: usage(), stop_reason: "refusal" });
    const out = await callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content });
    assert.equal(client.reqs.length, 1);
    assert.equal(out.failure.reason, "refusal");
  });
  test("erro de API continua subindo (o chamador decide) — sem retry silencioso do motor", async () => {
    const client = fakeClient(new Error("529 overloaded"));
    await assert.rejects(() => callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content }), /529/);
  });
  test("revisão de resposta: cortada vira falha (sem decisão), e respeita o orçamento do turno", async () => {
    const client = fakeClient(apiTruncatedComplete(), apiTruncated());
    const r = await reviseReply({ client, model: "claude-haiku-5-5", effort: "low", context: { content }, reason: "x" });
    assert.equal(r.decision, null);
    const skipped = await reviseReply({ client, model: "claude-haiku-5-5", effort: "low", context: { content }, reason: "x", spent: { calls: TURN_LIMITS.maxCallsPerTurn, ms: 0, cost: 0 } });
    assert.equal(skipped.skipped, "orcamento_do_turno");
    assert.equal(skipped.calls.length, 0);
  });
  test("instrumentação por chamada: stop_reason, tipos de bloco, tokens, duração — sem conteúdo", async () => {
    const client = fakeClient(apiTextOnly(), apiOk());
    const out = await callValidatedTurn({ client, model: "claude-haiku-5-5", effort: "low", content });
    const c0 = out.calls[0];
    assert.equal(c0.stopReason, "max_tokens");
    assert.deepEqual(c0.blockTypes, { text: 1 });
    assert.equal(c0.textChars, "pensando...".length);
    assert.equal(c0.usage.output_tokens, 4096);
    assert.equal(c0.maxTokens, 4096);
    assert.equal(typeof c0.latencyMs, "number");
    assert.deepEqual(out.calls[1].blockTypes, { tool_use: 1 });
  });
});

// ── Pelo webhook/sweep ────────────────────────────────────────────────────────
function script(...responses) {
  const queue = [...responses];
  const seen = [];
  anthropicSpy.setResponder(async (params) => {
    if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
    seen.push(params);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return typeof next === "function" ? next(params) : next;
  });
  return seen;
}
const trace = async (phone) => (await rawClient.lrange(`sartec:agentv2:trace:${phone}`, 0, -1)).map((x) => JSON.parse(x));
const pfRequest = async (phone, id) => {
  await sendText(phone, "Boa tarde", { msgId: `${id}a` });
  await sendInteractiveButton(phone, { id: "client_type_pf", msgId: `${id}b` });
  await sendText(phone, "preciso orçar a lista do meu filho", { msgId: `${id}c` });
  await sleep(70);
};

describe("B1 — pelo sweep (V2 ligado)", () => {
  beforeEach(() => {
    FakeRedis._reset();
    anthropicSpy.resetAnthropicSpy();
    process.env.AGENT_CONVERSATIONAL_V2 = "true";
    process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
    process.env.AGENT_BURST_QUIET_MS = "30";
    process.env.AGENT_BURST_MAX_MS = "300";
  });
  after(() => { for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_MAX_MS"]) delete process.env[k]; });

  test("caso Priscila: as duas chamadas cortadas → NENHUMA resposta/handoff; o turno é refeito e então sai normal", async () => {
    const phone = "+5519930000001";
    const seen = script(apiTruncated(), apiTextOnly(), apiOk()); // sweep 1: corta, corta · sweep 2: válida
    await pfRequest(phone, "p1");
    const sw1 = await callBurstSweep();
    assert.deepEqual(sentBodies(sw1.calls), [], "nada ao cliente com decisão inválida");
    let s = await getSession(phone);
    assert.notEqual(s.handoffReason, "erro_tecnico");
    assert.equal(s.handoffDone ?? false, false, "nenhum handoff baseado em decisão parcial");
    assert.equal(seen.length, 2, "tentativa inicial + 1 retry forçado");
    assert.deepEqual(seen[1].tool_choice, { type: "tool", name: TURN_TOOL_NAME });
    assert.ok(await rawClient.get(`sartec:burst:${phone}`), "turno continua pendente");

    await sleep(40);
    const sw2 = await callBurstSweep();
    assert.deepEqual(sentBodies(sw2.calls), ["Recebi! Já passo para a equipe."]);
    s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.notEqual(s.handoffReason, "erro_tecnico");
  });

  test("esgotadas as tentativas do sweep: encaminhamento de segurança (último recurso), com o motivo no trace", async () => {
    const phone = "+5519930000002";
    script(apiTruncated()); // sempre inválida
    await pfRequest(phone, "p2");
    for (let i = 0; i < 3; i++) { await callBurstSweep(); await sleep(40); }
    const s = await getSession(phone);
    assert.equal(s.handoffReason, "erro_tecnico");
    const t = (await trace(phone))[0];
    assert.equal(t.fallback, "sem_decisao");
    assert.equal(t.failure.reason, "max_tokens");
    assert.ok(t.calls.every((c) => c.valid === false && c.stopReason));
  });

  test("decisão válida: trace guarda stop_reason, tipos de bloco e validação (sem conteúdo)", async () => {
    const phone = "+5519930000003";
    script(apiOk());
    await pfRequest(phone, "p3");
    await callBurstSweep();
    const [t] = await trace(phone);
    assert.equal(t.calls[0].valid, true);
    assert.equal(t.calls[0].stopReason, "tool_use");
    assert.deepEqual(t.calls[0].blockTypes, { tool_use: 1 });
    assert.equal(t.calls[0].maxTokens, 4096);
    assert.equal(JSON.stringify(t.calls).includes("Recebi!"), false, "sem conteúdo da resposta no trace");
  });
});
