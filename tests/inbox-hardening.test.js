// A1 (endurecimento) — atomicidade, mensagens esgotadas visíveis e recuperáveis, idempotência dos efeitos colaterais.
// Dados 100% sintéticos.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, postWebhook, sendText, callBurstSweep, callQueue, getSession, forceSetSession,
  textWebhookBody, newAuthHeaders, invoke, REPO,
} from "./helpers/harness.js";
import { resetFakeRedisState } from "./helpers/fake-ioredis.js";
import {
  recordInbound, receiveInboundDurably, resumeInbound, listRecoverableInbound, listInboxAlerts, listInboxForPhone, reopenDeadInbound,
  DeferredProcessingError, inboxMsgKey, inboxDoneKey, inboxPhoneKey, INBOX_PENDING_SET, INBOX_PHONES_SET, INBOX_DEAD_SET, INBOX_MAX_ATTEMPTS,
} from "../lib/inbox.js";

const { default: inboxHandler } = await import(pathToFileURL(path.join(REPO, "api", "inbox.js")).href);
const { default: conversationHandler } = await import(pathToFileURL(path.join(REPO, "api", "conversation.js")).href);
const bodies = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const PHONE = "5519960000001";
const msg = (id, text = "oi", phone = PHONE) => ({ id, from: phone, name: "Cliente Teste", message: { id, from: phone, type: "text", text: { body: text } } });
const noSleep = { sleep: async () => {}, logger: { error() {} } };

beforeEach(() => {
  resetFakeRedisState();
  anthropicSpy.resetAnthropicSpy();
  process.env.INBOX_INLINE_RETRY_MS = "1";
  process.env.INBOX_RECOVERY_MIN_AGE_MS = "0";
});
after(() => { delete process.env.INBOX_INLINE_RETRY_MS; delete process.env.INBOX_RECOVERY_MIN_AGE_MS; });

async function exhaust(id, phone = PHONE, text = "mensagem fictícia importante") {
  let last = await receiveInboundDurably(rawClient, msg(id, text, phone), async () => { throw new DeferredProcessingError(new Error("lock")); }, { ...noSleep, retryDelaysMs: [] });
  for (let i = 1; i < INBOX_MAX_ATTEMPTS; i++) {
    const [rec] = await listRecoverableInbound(rawClient, { olderThanMs: 0 });
    last = await resumeInbound(rawClient, rec, async () => { throw new DeferredProcessingError(new Error("lock")); }, noSleep);
  }
  return last;
}

describe("A1 — persistência inicial e conclusão ATÔMICAS", () => {
  test("o registro é UMA operação: payload, pendentes e índices por telefone aparecem juntos", async () => {
    let evals = 0;
    const c = new FakeRedis();
    const orig = c.eval.bind(c);
    c.eval = (...a) => { evals += 1; return orig(...a); };
    assert.equal((await recordInbound(c, msg("w.atom"))).status, "new");
    assert.equal(evals, 1, "uma única chamada atômica ao Redis");
    assert.ok(await rawClient.get(inboxMsgKey("w.atom")));
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), ["w.atom"]);
    assert.deepEqual(await rawClient.smembers(inboxPhoneKey(PHONE)), ["w.atom"]);
    assert.deepEqual(await rawClient.smembers(INBOX_PHONES_SET), [PHONE]);
  });
  test("a conclusão também é atômica e limpa os índices (telefone sai do alerta quando não resta nada)", async () => {
    await receiveInboundDurably(rawClient, msg("w.ok"), async () => {}, noSleep);
    assert.equal(await rawClient.get(inboxMsgKey("w.ok")), null);
    assert.ok(await rawClient.get(inboxDoneKey("w.ok")));
    assert.deepEqual(await rawClient.smembers(inboxPhoneKey(PHONE)), []);
    assert.deepEqual(await rawClient.smembers(INBOX_PHONES_SET), []);
  });
  test("duplicata concorrente com a conclusão: nunca recria pendência de mensagem concluída", async () => {
    await receiveInboundDurably(rawClient, msg("w.dup"), async () => {}, noSleep);
    const r = await Promise.all(Array.from({ length: 10 }, () => recordInbound(new FakeRedis(), msg("w.dup"))));
    assert.ok(r.every((x) => x.status === "duplicate_done"));
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), []);
  });
});

describe("A1 — mensagens que esgotam as tentativas ficam recuperáveis e VISÍVEIS", () => {
  test(`após ${INBOX_MAX_ATTEMPTS} tentativas: arquivada, vinculada ao telefone, com o conteúdo, e gera alerta`, async () => {
    const last = await exhaust("w.dead");
    assert.equal(last.dead, true);
    assert.ok(await rawClient.get(inboxMsgKey("w.dead")), "payload preservado");
    assert.ok((await rawClient.smembers(INBOX_DEAD_SET)).includes("w.dead"));
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), [], "a retomada automática para");
    assert.deepEqual(await rawClient.smembers(inboxPhoneKey(PHONE)), ["w.dead"], "continua vinculada à conversa");
    const alerts = await listInboxAlerts(rawClient);
    assert.equal(alerts.length, 1);
    assert.deepEqual([alerts[0].phone, alerts[0].total, alerts[0].esgotadas], [PHONE, 1, 1]);
    const [m] = await listInboxForPhone(rawClient, PHONE);
    assert.equal(m.estado, "esgotada");
    assert.equal(m.conteudo.texto, "mensagem fictícia importante", "a equipe vê o que o cliente escreveu");
  });
  test("mensagem recente em processamento NÃO gera alerta; pendente atrasada gera", async () => {
    await recordInbound(rawClient, msg("w.new"));
    assert.deepEqual(await listInboxAlerts(rawClient), []);
    assert.equal((await listInboxAlerts(rawClient, { now: Date.now() + 5 * 60_000 })).length, 1);
  });
  test("o alerta aparece na FILA e na CONVERSA, separado de falha de template", async () => {
    await forceSetSession(PHONE, (s) => Object.assign(s, { clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: new Date().toISOString(), pipelineStatus: "novo", history: [{ role: "user", content: "oi", createdAt: new Date().toISOString() }] }));
    await exhaust("w.q");
    const q = await callQueue();
    assert.equal(q.inboxAlerts.length, 1);
    assert.equal(q.inboxAlerts[0].phone, PHONE);
    const card = q.conversations.find((c) => c.phone === PHONE);
    assert.equal(card.templateFailureActive, false, "não é falha de entrega de template");
    const conv = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone: PHONE } });
    assert.equal(conv._body.inboxPending.length, 1);
    assert.equal(conv._body.inboxPending[0].conteudo.texto, "mensagem fictícia importante");
    assert.equal(conv._body.templateFailureActive, false);
  });
  test("retenção: pendente 7 dias; ESGOTADA 90 dias (não some em silêncio ao passar de 7 dias)", async () => {
    await exhaust("w.ttl2");
    await recordInbound(rawClient, msg("w.ttl1", "x", "5519960000077"));
    assert.ok((await rawClient.ttl(inboxMsgKey("w.ttl1"))) <= 7 * 24 * 3600);
    const ttl = await rawClient.ttl(inboxMsgKey("w.ttl2"));
    assert.ok(ttl > 80 * 24 * 3600 && ttl <= 90 * 24 * 3600, `ttl ${ttl}`);
    const alerts = await listInboxAlerts(rawClient, { now: Date.now() + 30 * 24 * 3600e3 });
    assert.equal(alerts.filter((a) => a.esgotadas).length, 1, "ainda alerta depois de 30 dias");
  });
  test("telefone SEM sessão (primeira mensagem perdida): o alerta leva o conteúdo, sem depender de abrir uma conversa", async () => {
    await exhaust("w.nosession", "5519960000099", "Preciso de caixas organizadoras, 50 unidades");
    const [a] = await listInboxAlerts(rawClient);
    assert.equal(a.semSessao, true);
    assert.deepEqual(a.amostra, ["Preciso de caixas organizadoras, 50 unidades"]);
  });
  test("API /api/inbox exige login; GET lista; POST retry reabre e INCORPORA a mensagem ao atendimento", async () => {
    assert.equal((await invoke(inboxHandler, { method: "GET", headers: {}, query: {} }))._status, 401);
    await forceSetSession(PHONE, (s) => Object.assign(s, { clientType: "pj", status: "ativo", handoffDone: true, history: [] }));
    await exhaust("w.api", PHONE, "preciso de 50 unidades");
    const list = await invoke(inboxHandler, { method: "GET", headers: await newAuthHeaders(), query: {} });
    assert.equal(list._body.alertas.length, 1);
    const detail = await invoke(inboxHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone: PHONE } });
    assert.equal(detail._body.mensagens[0].id, "w.api");
    const retry = await invoke(inboxHandler, { method: "POST", headers: await newAuthHeaders(), body: { action: "retry", id: "w.api" } });
    assert.equal(retry._body.ok, true);
    assert.equal(retry._body.resultado, "processed");
    const s = await getSession(PHONE);
    assert.ok(s.history.some((m) => m.role === "user" && m.metaMessageId === "w.api" && m.content === "preciso de 50 unidades"), "mensagem incorporada");
    assert.deepEqual(await listInboxAlerts(rawClient), [], "alerta some");
    assert.equal((await invoke(inboxHandler, { method: "POST", headers: await newAuthHeaders(), body: { action: "retry", id: "inexistente" } }))._status, 404);
  });
  test("reopenDeadInbound zera as tentativas e devolve à retomada automática", async () => {
    await exhaust("w.re");
    const r = await reopenDeadInbound(rawClient, "w.re");
    assert.equal(r.ok, true);
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), ["w.re"]);
    assert.equal((await rawClient.smembers(INBOX_DEAD_SET)).includes("w.re"), false);
  });
});

describe("A1 — idempotência dos efeitos colaterais (nenhuma resposta duplicada)", () => {
  test("queda entre o ENVIO da resposta à Meta e a gravação da conclusão: a nova tentativa e a reentrega não respondem de novo", async () => {
    const phone = "5519960000002";
    // Fluxo em que a resposta sai DENTRO do processamento: conversa já encaminhada, V2 desligado (legado) ⇒ texto fixo.
    await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: new Date(Date.now() - 3600e3).toISOString(), postHandoffReplySent: false, pipelineStatus: "novo", history: [{ role: "user", content: "pedido", createdAt: new Date(Date.now() - 3700e3).toISOString() }] }));
    // A gravação da conclusão falha uma vez (queda DEPOIS do envio).
    const origEval = FakeRedis.prototype.eval;
    let failed = false;
    FakeRedis.prototype.eval = async function (script, ...rest) {
      if (!failed && String(script).includes("inbox:complete-v1")) { failed = true; throw new Error("queda após o envio"); }
      return origEval.call(this, script, ...rest);
    };
    let first;
    try { first = await postWebhook(textWebhookBody(phone, "alô, tem alguém aí?", { msgId: "w.send1" })); } finally { FakeRedis.prototype.eval = origEval; }
    assert.equal(failed, true);
    assert.equal(bodies(first.calls).length, 1, "a resposta saiu uma vez");
    assert.ok(await rawClient.get(inboxMsgKey("w.send1")), "conclusão não gravada: registro segue pendente");
    // Nova tentativa pelo cron e reentrega da Meta do mesmo wamid.
    const sweep = await callBurstSweep();
    const again = await postWebhook(textWebhookBody(phone, "alô, tem alguém aí?", { msgId: "w.send1" }));
    assert.deepEqual(bodies(sweep.calls), [], "o cron não reenvia");
    assert.deepEqual(bodies(again.calls), [], "a reentrega não reenvia");
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "user" && m.metaMessageId === "w.send1").length, 1);
    assert.equal(s.history.filter((m) => m.role === "assistant").length, 1, "uma única resposta no histórico");
    assert.ok(await rawClient.get(inboxDoneKey("w.send1")), "e a conclusão acaba registrada");
  });

  test("turno V2: resposta já enviada + reentrega do mesmo wamid ⇒ nenhum novo turno do modelo nem nova resposta", async () => {
    process.env.AGENT_CONVERSATIONAL_V2 = "true";
    process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
    process.env.AGENT_BURST_PJ_QUIET_MS = "20";
    process.env.AGENT_BURST_QUIET_MS = "20";
    try {
      const phone = "5519960000003";
      await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pj", status: "ativo", history: [] }));
      const { completeTurn } = await import("./helpers/v2-fixtures.js");
      const { TURN_TOOL_NAME } = await import("../lib/agent/v2/tool.js");
      anthropicSpy.setResponder(async (p) => (p.tools ? { content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: completeTurn({ intencao: "duvida_informacao", perfil: "pj", responder: true, resposta: "Recebi, vou verificar para você." }) }], usage: { input_tokens: 900, output_tokens: 100 }, stop_reason: "tool_use" } : anthropicSpy.textResponse("{}")));
      const a = await postWebhook(textWebhookBody(phone, "preciso de 100 canetas", { msgId: "w.v2" }));
      assert.deepEqual(bodies(a.calls), ["Recebi, vou verificar para você."]);
      const before = anthropicSpy.calls.length;
      const b = await postWebhook(textWebhookBody(phone, "preciso de 100 canetas", { msgId: "w.v2" }));
      await callBurstSweep();
      assert.deepEqual(bodies(b.calls), []);
      assert.equal(anthropicSpy.calls.length, before, "sem nova chamada ao modelo");
    } finally { for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_PJ_QUIET_MS", "AGENT_BURST_QUIET_MS"]) delete process.env[k]; }
  });
});
