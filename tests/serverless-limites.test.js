// Limites da execução serverless (Vercel: maxDuration 60 s) — prazo único por invocação, recuperação pelo cron
// após interrupção (debounce ou chamada ao modelo), sem perder mensagem e sem resposta duplicada. Dados sintéticos.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, sendText, callBurstSweep, getSession, forceSetSession, REPO,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME } from "../lib/agent/v2/tool.js";
import { runWithDeadline, remainingMs, assertTimeLeft, DeadlineExceededError, INVOCATION_BUDGET_MS } from "../lib/deadline.js";
import { callTurnModel, callValidatedTurn, TURN_LIMITS } from "../lib/agent/v2/engine.js";
import { extractSchoolLists, LIST_TOOL_NAME } from "../lib/school-list/extraction.js";

const bodies = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPLY = "Recebi as informações, vou verificar para você.";
const okResp = () => ({ content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: completeTurn({ intencao: "duvida_informacao", perfil: "pj", responder: true, resposta: REPLY }) }], usage: { input_tokens: 900, output_tokens: 100 }, stop_reason: "tool_use" });
const cutResp = () => ({ ...okResp(), stop_reason: "max_tokens" });
const content = [{ type: "text", text: "contexto" }];
const fakeClient = (...rs) => { const reqs = []; const opts = []; const q = [...rs]; return { reqs, opts, messages: { create: async (r, o) => { reqs.push(r); opts.push(o); const x = q.length > 1 ? q.shift() : q[0]; if (x instanceof Error) throw x; return x; } } }; };

describe("prazo único por invocação", () => {
  test("configuração: funções com maxDuration 60 s e orçamento da invocação abaixo disso", () => {
    const v = JSON.parse(fs.readFileSync(path.join(REPO, "vercel.json"), "utf8"));
    for (const f of ["api/webhook.js", "api/agent-burst-sweep.js", "api/inbox.js"]) assert.equal(v.functions[f].maxDuration, 60, f);
    assert.ok(INVOCATION_BUDGET_MS < 60_000 && INVOCATION_BUDGET_MS >= 45_000);
    assert.deepEqual(v.crons, [{ path: "/api/agent-burst-sweep", schedule: "* * * * *" }]);
  });
  test("runWithDeadline: aninhar mantém o prazo mais curto; fora de invocação não há limite", async () => {
    assert.equal(remainingMs(), Infinity);
    await runWithDeadline(10_000, async () => {
      assert.ok(remainingMs() <= 10_000);
      await runWithDeadline(60_000, async () => assert.ok(remainingMs() <= 10_000, "o interno não estende o externo"));
      await runWithDeadline(1_000, async () => assert.ok(remainingMs() <= 1_000));
      assert.throws(() => assertTimeLeft(20_000, "x"), DeadlineExceededError);
    });
  });
  test("chamada ao modelo: sem tempo útil não chama; com tempo, o timeout nunca passa do que resta", async () => {
    const client = fakeClient(okResp());
    await assert.rejects(() => runWithDeadline(TURN_LIMITS.minCallMs - 1000, () => callTurnModel({ client, model: "claude-haiku-5-5", effort: "low", content })), DeadlineExceededError);
    assert.equal(client.reqs.length, 0, "nenhuma chamada iniciada");
    await runWithDeadline(12_000, () => callTurnModel({ client, model: "claude-haiku-5-5", effort: "low", content }));
    assert.ok(client.opts[0].timeout <= 12_000, `timeout ${client.opts[0].timeout}`);
    assert.equal(client.opts[0].maxRetries, 0, "sem retry do SDK perto do limite");
  });
  test("retry forçado só começa se ainda houver tempo (≥ 15 s)", async () => {
    const lowTime = fakeClient(cutResp(), okResp());
    const a = await runWithDeadline(10_000, () => callValidatedTurn({ client: lowTime, model: "claude-haiku-5-5", effort: "low", content }));
    assert.equal(lowTime.reqs.length, 1);
    assert.equal(a.decision, null);
    const withTime = fakeClient(cutResp(), okResp());
    const b = await runWithDeadline(40_000, () => callValidatedTurn({ client: withTime, model: "claude-haiku-5-5", effort: "low", content }));
    assert.equal(withTime.reqs.length, 2);
    assert.ok(b.decision);
  });
  test("extração de lista: sem tempo, para de abrir chamadas e marca incompleta (nunca 'completa')", async () => {
    const client = fakeClient({ content: [{ type: "tool_use", name: LIST_TOOL_NAME, input: { aluno: "", escola: "", serie: "", itens: [{ posicao: 1, produto: "A", quantidade: "1", caracteristicas: "", situacao: "ativo", observacao: "", grupo: "", categoria: "material", duvida: "" }], continua: true, ultimo_item: "A", instrucoes_do_cliente: [], cliente_pediu_ignorar_riscados: false, legibilidade: "boa", observacoes: "" } }], usage: { input_tokens: 100, output_tokens: 100 }, stop_reason: "tool_use" });
    const ex = await runWithDeadline(7_000, () => extractSchoolLists({ client, model: "claude-haiku-4-5-20251001", files: [{ mimeType: "image/png", base64: "AA==" }], userText: "" }));
    assert.equal(client.reqs.length, 0, "sem tempo: nenhuma chamada");
    assert.notEqual(ex.status, "completa");
    assert.ok(ex.issues.includes("prazo_da_invocacao"));
  });
});

describe("interrupção da instância: o cron recupera, sem perda e sem duplicidade", () => {
  beforeEach(() => {
    FakeRedis._reset();
    anthropicSpy.resetAnthropicSpy();
    process.env.AGENT_CONVERSATIONAL_V2 = "true";
    process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
    process.env.AGENT_BURST_QUIET_MS = "20";
    process.env.AGENT_BURST_MAX_MS = "300";
    process.env.AGENT_BURST_PJ_QUIET_MS = "20";
    process.env.INBOX_RECOVERY_MIN_AGE_MS = "0";
    delete process.env.AGENT_BURST_INLINE_MAX_MS;
  });
  after(() => { for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_MAX_MS", "AGENT_BURST_PJ_QUIET_MS", "INBOX_RECOVERY_MIN_AGE_MS", "AGENT_BURST_INLINE_MAX_MS"]) delete process.env[k]; });
  const seedPj = (phone) => forceSetSession(phone, (s) => Object.assign(s, { clientType: "pj", status: "ativo", history: [] }));
  const assistantCount = async (phone) => (await getSession(phone)).history.filter((m) => m.role === "assistant").length;

  test("instância morre DURANTE O DEBOUNCE (nunca fecha o turno): a mensagem está gravada e o cron responde UMA vez", async () => {
    process.env.AGENT_BURST_INLINE_MAX_MS = "0"; // a invocação termina sem fechar (simula a instância encerrada)
    const phone = "5519970000001";
    await seedPj(phone);
    anthropicSpy.setResponder(async (p) => (p.tools ? okResp() : anthropicSpy.textResponse("{}")));
    const r = await sendText(phone, "preciso de 100 canetas", { msgId: "sl_1" });
    assert.deepEqual(bodies(r.calls), []);
    assert.ok(await rawClient.get(`sartec:burst:${phone}`), "turno pendente");
    assert.equal((await getSession(phone)).history.filter((m) => m.role === "user").length, 1, "mensagem gravada");
    await sleep(40);
    const s1 = await callBurstSweep();
    assert.deepEqual(bodies(s1.calls), [REPLY]);
    const s2 = await callBurstSweep();
    assert.deepEqual(bodies(s2.calls), [], "o segundo cron não repete");
    assert.equal(await assistantCount(phone), 1);
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 1);
  });

  test("instância morre DURANTE A CHAMADA AO MODELO (nada aplicado nem enviado): o cron refaz e responde UMA vez", async () => {
    const phone = "5519970000002";
    await seedPj(phone);
    let n = 0;
    anthropicSpy.setResponder(async (p) => { if (!p.tools) return anthropicSpy.textResponse("{}"); n += 1; if (n <= 2) throw new Error("instância encerrada durante a chamada"); return okResp(); });
    const r = await sendText(phone, "preciso de 100 canetas", { msgId: "sl_2" });
    assert.deepEqual(bodies(r.calls), [], "nada enviado");
    let s = await getSession(phone);
    assert.equal(s.handoffDone ?? false, false, "nada aplicado à sessão");
    assert.equal(await assistantCount(phone), 0);
    assert.ok(await rawClient.get(`sartec:burst:${phone}`), "o turno continua pendente");
    await sleep(40);
    const sw = await callBurstSweep();
    const sent = [...bodies(sw.calls)];
    const sw2 = await callBurstSweep();
    sent.push(...bodies(sw2.calls));
    assert.deepEqual(sent, [REPLY], "exatamente uma resposta no total");
    assert.equal(await assistantCount(phone), 1);
  });

  test("prazo da invocação esgotado no sweep: nada é aplicado/enviado; a próxima invocação responde UMA vez", async () => {
    process.env.AGENT_BURST_INLINE_MAX_MS = "0";
    const phone = "5519970000003";
    await seedPj(phone);
    anthropicSpy.setResponder(async (p) => (p.tools ? okResp() : anthropicSpy.textResponse("{}")));
    await sendText(phone, "preciso de 100 canetas", { msgId: "sl_3" });
    await sleep(40);
    const starved = await runWithDeadline(3_000, () => callBurstSweep()); // a invocação já está sem tempo
    assert.deepEqual(bodies(starved.calls), []);
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 0, "sem tempo útil, nem chamou o modelo");
    assert.equal(await assistantCount(phone), 0);
    const fresh = await callBurstSweep();
    assert.deepEqual(bodies(fresh.calls), [REPLY]);
    assert.equal(await assistantCount(phone), 1);
  });

  test("fechamento imediato sem tempo para modelo + envio (<20 s): deixa para o cron, sem perder a mensagem", async () => {
    const phone = "5519970000004";
    await seedPj(phone);
    anthropicSpy.setResponder(async (p) => (p.tools ? okResp() : anthropicSpy.textResponse("{}")));
    const r = await runWithDeadline(15_000, () => sendText(phone, "preciso de 100 canetas", { msgId: "sl_4" }));
    assert.deepEqual(bodies(r.calls), []);
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 0);
    await sleep(40);
    assert.deepEqual(bodies((await callBurstSweep()).calls), [REPLY]);
  });
});
