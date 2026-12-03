// A1 — recebimento durável, deduplicação atômica e retomada. Dados 100% sintéticos.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis, anthropicSpy, rawClient, postWebhook, sendText, callBurstSweep, getSession,
  forceSetSession, textWebhookBody, outboundMessages,
} from "./helpers/harness.js";
import { resetFakeRedisState } from "./helpers/fake-ioredis.js";
import {
  recordInbound, receiveInboundDurably, resumeInbound, listRecoverableInbound, acquireInboundLease,
  releaseInboundLease, completeInbound, failInbound, DeferredProcessingError,
  inboxMsgKey, inboxDoneKey, INBOX_PENDING_SET, INBOX_DEAD_SET,
} from "../lib/inbox.js";

const msg = (id, text = "oi") => ({ id, from: "5512900000001", name: "Cliente Teste", message: { id, from: "5512900000001", type: "text", text: { body: text } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noSleep = { sleep: async () => {}, logger: { error() {} } };

beforeEach(() => {
  resetFakeRedisState();
  process.env.INBOX_INLINE_RETRY_MS = "1";
  process.env.INBOX_RECOVERY_MIN_AGE_MS = "0";
  anthropicSpy.resetAnthropicSpy();
});

describe("A1 — registro e deduplicação atômica", () => {
  test("20 entregas simultâneas do mesmo wamid (instâncias distintas): exatamente uma é 'new'", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => recordInbound(new FakeRedis(), msg("wamid.A"))));
    assert.equal(results.filter((r) => r.status === "new").length, 1);
    assert.equal(results.filter((r) => r.status === "existing_pending").length, 19);
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), ["wamid.A"]);
  });

  test("processamento concorrente: só uma instância processa; as demais não processam em duplicidade", async () => {
    let runs = 0;
    const work = async () => { runs++; await sleep(30); };
    const res = await Promise.all(Array.from({ length: 8 }, () => receiveInboundDurably(new FakeRedis(), msg("wamid.B"), work, noSleep)));
    assert.equal(runs, 1);
    assert.equal(res.filter((r) => r.status === "processed").length, 1);
    assert.ok(res.every((r) => ["processed", "in_progress", "duplicate"].includes(r.status)));
    assert.ok(await rawClient.get(inboxDoneKey("wamid.B")));
    assert.equal(await rawClient.get(inboxMsgKey("wamid.B")), null, "payload removido só após a conclusão");
  });

  test("reentrega depois da conclusão: descartada como duplicada (sem reprocessar)", async () => {
    let runs = 0;
    await receiveInboundDurably(rawClient, msg("wamid.C"), async () => { runs++; }, noSleep);
    const again = await receiveInboundDurably(rawClient, msg("wamid.C"), async () => { runs++; }, noSleep);
    assert.equal(again.status, "duplicate");
    assert.equal(runs, 1);
  });

  test("corrida: conclusão entre a checagem e o SET não recria um registro pendente", async () => {
    await receiveInboundDurably(rawClient, msg("wamid.D"), async () => {}, noSleep); // concluída (done existe, payload apagado)
    const r = await recordInbound(rawClient, msg("wamid.D"));
    assert.equal(r.status, "duplicate_done");
    assert.equal(await rawClient.get(inboxMsgKey("wamid.D")), null);
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), []);
  });
});

describe("A1 — interrupção, expiração de posse e retomada", () => {
  test("falha inesperada: a mensagem NÃO é descartada; fica pendente e é retomada", async () => {
    const r1 = await receiveInboundDurably(rawClient, msg("wamid.E"), async () => { throw new Error("queda no meio"); }, noSleep);
    assert.equal(r1.status, "failed");
    assert.ok(await rawClient.get(inboxMsgKey("wamid.E")), "payload preservado");
    // Reentrega da Meta antes da conclusão: NÃO é duplicada — retoma.
    let runs = 0;
    const r2 = await receiveInboundDurably(rawClient, msg("wamid.E"), async () => { runs++; }, noSleep);
    assert.equal(r2.status, "processed");
    assert.equal(runs, 1);
  });

  test("processamento interrompido (posse nunca liberada) é retomado quando a posse expira", async () => {
    await recordInbound(rawClient, msg("wamid.F"));
    const token = await acquireInboundLease(rawClient, "wamid.F", 1); // instância que "morreu" segurando a posse
    assert.ok(token);
    const busy = await receiveInboundDurably(rawClient, msg("wamid.F"), async () => assert.fail("não deve processar com posse ativa"), noSleep);
    assert.equal(busy.status, "in_progress");
    await sleep(1100); // a posse expira
    let runs = 0;
    const [rec] = await listRecoverableInbound(rawClient, { olderThanMs: 0 });
    assert.equal(rec.id, "wamid.F");
    const r = await resumeInbound(rawClient, rec, async () => { runs++; }, noSleep);
    assert.equal(r.status, "processed");
    assert.equal(runs, 1);
  });

  test("liberar a posse de outro dono não tem efeito (sem liberação indevida)", async () => {
    await recordInbound(rawClient, msg("wamid.G"));
    const t1 = await acquireInboundLease(rawClient, "wamid.G", 30);
    assert.equal(await releaseInboundLease(rawClient, "wamid.G", "token-de-outro"), 0);
    assert.equal(await acquireInboundLease(rawClient, "wamid.G", 30), null, "posse segue com o dono");
    await releaseInboundLease(rawClient, "wamid.G", t1);
  });

  test("lock indisponível (DeferredProcessingError): adia sem perder; esgota as tentativas e arquiva sem apagar", async () => {
    const work = async () => { throw new DeferredProcessingError(new Error("lock")); };
    let last;
    for (let i = 0; i < 6; i++) {
      const [rec] = i === 0 ? [msg("wamid.H")] : await listRecoverableInbound(rawClient, { olderThanMs: 0 });
      last = i === 0 ? await receiveInboundDurably(rawClient, msg("wamid.H"), work, { ...noSleep, retryDelaysMs: [] }) : await resumeInbound(rawClient, rec, work, noSleep);
    }
    assert.equal(last.dead, true);
    assert.ok(await rawClient.get(inboxMsgKey("wamid.H")), "payload preservado para recuperação manual");
    assert.ok((await rawClient.smembers(INBOX_DEAD_SET)).includes("wamid.H"));
    assert.deepEqual(await rawClient.smembers(INBOX_PENDING_SET), []);
  });

  test("a varredura ignora registros recentes (não disputa com o processamento em curso)", async () => {
    await recordInbound(rawClient, msg("wamid.I"));
    assert.equal((await listRecoverableInbound(rawClient, { olderThanMs: 60_000 })).length, 0);
    assert.equal((await listRecoverableInbound(rawClient, { olderThanMs: 0 })).length, 1);
  });

  test("falha do Redis ao gravar o recebimento: lança (o webhook não pode confirmar à Meta)", async () => {
    const broken = new FakeRedis();
    broken.set = async () => { throw new Error("redis fora"); };
    await assert.rejects(() => receiveInboundDurably(broken, msg("wamid.J"), async () => {}, noSleep), /redis fora/);
  });
});

describe("A1 — webhook ponta a ponta", () => {
  test("recebimento não gravado → 500 (Meta reentrega) e nenhuma resposta ao cliente", async () => {
    const orig = FakeRedis.prototype.set;
    FakeRedis.prototype.set = async function (key, ...rest) {
      if (String(key).startsWith("sartec:inbox:msg:")) throw new Error("redis fora");
      return orig.call(this, key, ...rest);
    };
    let r;
    try { r = await postWebhook(textWebhookBody("+5512900000010", "Boa tarde", { msgId: "wamid.W1" })); }
    finally { FakeRedis.prototype.set = orig; }
    assert.equal(r.res._status, 500);
    assert.equal(outboundMessages(r.calls).length, 0);
  });

  test("reentrega do mesmo wamid de texto: uma única mensagem no histórico e uma única resposta", async () => {
    const phone = "+5512900000011";
    const body = () => textWebhookBody(phone, "Boa tarde", { msgId: "wamid.W2" });
    const a = await postWebhook(body());
    const b = await postWebhook(body());
    assert.equal(a.res._status, 200);
    assert.equal(b.res._status, 200);
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "user" && m.metaMessageId === "wamid.W2").length, 1);
    assert.equal(outboundMessages(b.calls).length, 0, "a reentrega não gera nova resposta");
  });

  test("pendente com a mensagem já gravada na sessão (queda após persistir): a retomada não duplica", async () => {
    const phone = "+5512900000012";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "ativo", history: [{ role: "user", content: "Preciso de caderno", metaMessageId: "wamid.W3", createdAt: new Date().toISOString() }] });
    });
    await recordInbound(rawClient, { id: "wamid.W3", from: phone, name: "Cliente Teste", message: { id: "wamid.W3", from: phone, type: "text", text: { body: "Preciso de caderno" } } });
    await callBurstSweep();
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "user" && m.metaMessageId === "wamid.W3").length, 1);
    assert.ok(await rawClient.get(inboxDoneKey("wamid.W3")), "concluída pela retomada");
  });

  test("4 textos simultâneos (instâncias distintas): nenhum se perde no histórico", async () => {
    const phone = "+5512900000013";
    await forceSetSession(phone, (s) => { Object.assign(s, { clientType: "pj", status: "ativo", handoffDone: true, history: [] }); });
    const texts = ["voces teriam dessas caixas?", "Comprimento: 34 cm", "Capacidade de 15 litros", "Precisamos de 50 uni"];
    await Promise.all(texts.map((t, i) => postWebhook(textWebhookBody(phone, t, { msgId: `wamid.W4_${i}` }))));
    await callBurstSweep(); // retoma qualquer adiamento
    const s = await getSession(phone);
    const stored = s.history.filter((m) => m.role === "user").map((m) => m.content);
    for (const t of texts) assert.ok(stored.includes(t), `perdida: ${t}`);
  });
});
