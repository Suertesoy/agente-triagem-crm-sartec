// Retorno de cliente conhecido com saudação pura — dados SINTÉTICOS, nenhum cliente real,
// nenhuma mensagem enviada (Meta/Anthropic/Redis são fakes do harness).
//
// Cobre: retorno recente, limite de 30 dias, setor anterior desconhecido/indisponível,
// assunto novo, conversa já assumida, agradecimento após resolução, mensagens em sequência,
// retomada por template, e a ordem "registro no CRM antes do aviso" (inclusive com falha de gravação).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis,
  anthropicSpy,
  rawClient,
  outboundMessages,
  sendText,
  sendButton,
  callQueue,
  getSession,
  forceSetSession,
  setPjLunchMode,
} from "./helpers/harness.js";
import { isGreetingOnly, lastRealContact, assessReturningGreeting, hadPriorAttendance, previousSector, sectorAvailable } from "../lib/agent/returning-client.js";
import { RETURNING_GREETING_REPLY } from "../lib/agent/approved-replies.js";
import { neutralErrorReply } from "../lib/agent/handoff.js";

const DAY = 24 * 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const daysAgo = (d) => ago(d * DAY);
const hoursAgo = (h) => ago(h * 3600e3);
const texts = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const queueEntry = async (phone) => (await callQueue()).conversations.find((c) => c.phone === phone) || null;

// Cliente conhecido, atendimento resolvido há `resolvedDaysAgo` dias.
async function knownResolvedClient(phone, { type = "pf", resolvedDaysAgo = 3, lastClientDaysAgo = resolvedDaysAgo + 0.2 } = {}) {
  await forceSetSession(phone, (s) => {
    Object.assign(s, {
      clientType: type, clientName: "Cliente Sintético", status: "resolvido", handoffDone: true,
      postHandoffReplySent: true, pipelineStatus: "finalizado", demandType: "produto", cycleId: "cyc_prev",
      handoffAt: daysAgo(resolvedDaysAgo + 0.3), resolvedAt: daysAgo(resolvedDaysAgo),
      history: [
        { role: "user", content: "Preciso de cadernos e canetas", createdAt: daysAgo(lastClientDaysAgo) },
        { role: "assistant", content: "Vou passar para a equipe conferir se temos esse item e te informar o valor.", createdAt: daysAgo(lastClientDaysAgo) },
        { role: "assistant", content: "Segue o orçamento 🙏", sentByHuman: true, createdAt: daysAgo(resolvedDaysAgo + 0.1) },
      ],
    });
  });
}

function watchSends() {
  const orig = globalThis.fetch;
  const log = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/messages") && opts?.body) {
      const body = JSON.parse(opts.body);
      const raw = await rawClient.get(`sartec:${body.to}`);
      const s = raw ? JSON.parse(raw) : null;
      log.push({ text: body.text?.body ?? null, state: s && { status: s.status, handoffDone: s.handoffDone, reason: s.handoff?.reason || null } });
    }
    return orig(url, opts);
  };
  return { log, restore: () => { globalThis.fetch = orig; } };
}

function failSessionWrites(phone) {
  const orig = FakeRedis.prototype.set;
  let n = 0;
  FakeRedis.prototype.set = async function (key, value, ...rest) {
    if (key === `sartec:${phone}` && String(value).includes('"handoffDone":true')) { n++; throw new Error("redis write failed (teste)"); }
    return orig.call(this, key, value, ...rest);
  };
  return { restore: () => { FakeRedis.prototype.set = orig; }, failures: () => n };
}

before(() => {
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
});
after(() => {
  delete process.env.AGENT_BURST_QUIET_MS;
  delete process.env.AGENT_BURST_MAX_MS;
});
beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("saudação pura (isGreetingOnly)", () => {
  test("cumprimentos simples", () => {
    for (const t of ["oi", "Oi!", "olá", "Bom dia", "boa tarde!!", "boa noite, tudo bem?", "Oii tudo bem", "opa", "e aí", "Olá, bom dia"]) {
      assert.equal(isGreetingOnly(t), true, t);
    }
  });
  test("saudação + pedido, pergunta, agradecimento e emoji NÃO são saudação pura", () => {
    for (const t of ["oi, tem caneta?", "bom dia, preciso de uma resma", "obrigada", "ok", "👍", "", "   ", "quero um atendente", "oi quero falar sobre meu pedido"]) {
      assert.equal(isGreetingOnly(t), false, t);
    }
    assert.equal(isGreetingOnly(null), false);
    assert.equal(isGreetingOnly(undefined), false);
  });
});

describe("contato recente (lastRealContact) — só histórico ANTERIOR à mensagem atual", () => {
  const now = new Date("2026-11-24T15:00:00Z");
  const at = (iso) => ({ role: "user", content: "oi", createdAt: iso });

  test("limite de 30 dias: 30d exatos entram; 30d + 1 min não", () => {
    const edge = new Date(now.getTime() - 30 * DAY).toISOString();
    const beyond = new Date(now.getTime() - 30 * DAY - 60_000).toISOString();
    assert.equal(lastRealContact([at(edge)], now).recent, true);
    assert.equal(lastRealContact([at(beyond)], now).recent, false);
    assert.equal(lastRealContact([at(new Date(now.getTime() - 29 * DAY).toISOString())], now).recent, true);
  });
  test("mensagens automáticas da loja (bot, template, aviso) não tornam o contato recente", () => {
    const history = [
      at(new Date(now.getTime() - 45 * DAY).toISOString()),
      { role: "assistant", content: "Aviso automático", createdAt: new Date(now.getTime() - 2 * DAY).toISOString() },
      { role: "assistant", content: "template", messageType: "template", sentByTemplate: true, sentByHuman: false, createdAt: new Date(now.getTime() - 1 * DAY).toISOString() },
    ];
    assert.equal(lastRealContact(history, now).recent, false);
  });
  test("resposta de atendente humano conta; reação e a própria mensagem atual não", () => {
    const human = { role: "assistant", content: "Oi!", sentByHuman: true, createdAt: new Date(now.getTime() - 5 * DAY).toISOString() };
    assert.equal(lastRealContact([human], now).recent, true);
    const reaction = { role: "user", content: "", messageType: "reaction_event", createdAt: new Date(now.getTime() - DAY).toISOString() };
    assert.equal(lastRealContact([reaction], now).recent, false);
    assert.equal(lastRealContact([at(now.toISOString())], now).recent, false, "mensagem do mesmo instante é a atual");
    assert.equal(lastRealContact([], now).recent, false);
    assert.equal(lastRealContact(undefined, now).recent, false);
  });
});

describe("assessReturningGreeting (decisão pura)", () => {
  const now = new Date("2026-11-24T15:00:00Z");
  const base = () => ({
    status: "resolvido", clientType: "pf", handoffAt: "2026-11-20T10:00:00Z", resolvedAt: "2026-11-20T12:00:00Z",
    history: [{ role: "user", content: "Preciso de canetas", createdAt: "2026-11-20T09:00:00Z" }],
  });
  const run = (over = {}, extra = {}) => assessReturningGreeting({ text: "oi", session: { ...base(), ...over }, now, resolvedMode: "new_cycle", ...extra });

  test("caso base: elegível com o setor da sessão", () => {
    const v = run();
    assert.equal(v.eligible, true);
    assert.equal(v.sector, "pf");
  });
  test("setor anterior desconhecido não é elegível; setor do contato serve de reserva", () => {
    assert.deepEqual([run({ clientType: undefined }).eligible, run({ clientType: undefined }).reason], [false, "sector_unknown"]);
    assert.equal(run({ clientType: undefined }, { contactClientType: "pj" }).sector, "pj");
    assert.equal(previousSector({ clientType: "x" }, "y"), null);
  });
  test("PJ no almoço está indisponível; PF nunca tem pausa", () => {
    assert.equal(run({ clientType: "pj" }, { pjLunchEnabled: true }).reason, "sector_unavailable");
    assert.equal(run({ clientType: "pj" }, { pjLunchEnabled: false }).eligible, true);
    assert.equal(run({ clientType: "pf" }, { pjLunchEnabled: true }).eligible, true);
    assert.equal(sectorAvailable(null), false);
  });
  test("humano já atendendo (handoffDone), fora dos 30 dias e mensagem com pedido não são elegíveis", () => {
    assert.equal(run({ handoffDone: true }).reason, "already_with_human");
    assert.equal(run({ history: [{ role: "user", content: "x", createdAt: "2026-10-01T09:00:00Z" }] }).reason, "outside_30_days");
    assert.equal(assessReturningGreeting({ text: "oi, tem caneta?", session: base(), now, resolvedMode: "new_cycle" }).reason, "not_greeting_only");
  });
  test("nunca atendida pela equipe: não diz 'equipe que já te atendeu'", () => {
    const s = { clientType: "pf", status: "ativo", history: [{ role: "user", content: "oi", createdAt: "2026-11-10T09:00:00Z" }] };
    assert.equal(hadPriorAttendance(s), false);
    assert.equal(assessReturningGreeting({ text: "oi", session: s, now }).reason, "never_attended");
  });
  test("triagem em andamento (atividade < 6h) não é retorno, a menos que seja novo ciclo", () => {
    const s = { ...base(), status: "ativo", history: [
      { role: "user", content: "oi", createdAt: "2026-11-24T13:00:00Z" },
      { role: "assistant", content: "Perfeito! Me conte o que você precisa.", createdAt: "2026-11-24T13:00:05Z" },
    ], handoffAt: "2026-11-20T10:00:00Z" };
    assert.equal(assessReturningGreeting({ text: "oi", session: s, now }).reason, "conversation_in_progress");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("retorno recente — fluxo completo no webhook", () => {
  test("PF conhecido (resolvido há 3 dias) manda 'oi': UMA frase, depois do registro no CRM; sem chamar o modelo", async () => {
    const phone = "+5512980000001";
    await knownResolvedClient(phone, { type: "pf" });
    const w = watchSends();
    let r;
    try { r = await sendText(phone, "Oi", { msgId: "rc_1" }); } finally { w.restore(); }

    assert.deepEqual(texts(r.calls), [RETURNING_GREETING_REPLY]);
    assert.equal(RETURNING_GREETING_REPLY, "Oi! Vou passar você para a equipe que já te atendeu.");
    assert.equal(w.log.length, 1);
    assert.equal(w.log[0].state.handoffDone, true, "encaminhamento JÁ gravado quando a mensagem saiu");
    assert.equal(w.log[0].state.status, "aguardando_humano");
    assert.equal(w.log[0].state.reason, "retorno");
    assert.equal(anthropicSpy.callCount, 0);

    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "retorno");
    const s = await getSession(phone);
    assert.equal(s.handoff.trigger, "returning_greeting");
    assert.equal(s.previousCycles.length, 1, "o ciclo anterior (30 dias) fica preservado");
    assert.ok(s.history.some((m) => m.role === "user" && m.content === "Oi"));
  });

  test("PJ conhecido: sem apresentação repetida, instruções de envio nem pedido de CNPJ", async () => {
    const phone = "+5512980000002";
    await knownResolvedClient(phone, { type: "pj" });
    const r = await sendText(phone, "Bom dia", { msgId: "rc_pj" });
    const sent = texts(r.calls);
    assert.deepEqual(sent, [RETURNING_GREETING_REPLY]);
    assert.doesNotMatch(sent[0], /CNPJ|or[çc]amento|arquivo|foto|[áa]udio|assistente virtual|Perfeito/i);
    assert.equal((await getSession(phone)).clientType, "pj");
  });

  test("limite de 30 dias: 29 dias = retorno; 31 dias = fluxo normal (botões PF/PJ, sem atalho)", async () => {
    const inside = "+5512980000003", outside = "+5512980000004";
    await knownResolvedClient(inside, { type: "pf", resolvedDaysAgo: 29 });
    await knownResolvedClient(outside, { type: "pf", resolvedDaysAgo: 31 });

    const a = await sendText(inside, "oi", { msgId: "lim_a" });
    assert.deepEqual(texts(a.calls), [RETURNING_GREETING_REPLY]);

    // 31 dias: o tipo já vem da sessão (PF), então não há botões — mas também NÃO há atalho de retorno.
    const b = await sendText(outside, "oi", { msgId: "lim_b" });
    assert.ok(!texts(b.calls).includes(RETURNING_GREETING_REPLY));
    assert.equal((await getSession(outside)).handoffDone, false, "sem encaminhamento automático fora da janela");
  });

  test("setor anterior desconhecido: pergunta curta (botões PF/PJ), sem atalho", async () => {
    const phone = "+5512980000005";
    await knownResolvedClient(phone, { type: null });
    const r = await sendText(phone, "oi", { msgId: "sd_1" });
    const msgs = outboundMessages(r.calls);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].type, "interactive", "mantém a pergunta PF/PJ");
    assert.ok(!texts(r.calls).includes(RETURNING_GREETING_REPLY));
    assert.equal((await getSession(phone)).handoffDone, false);
  });

  test("PJ no horário de almoço (setor indisponível): sem o atalho de retorno", async () => {
    const phone = "+5512980000006";
    await knownResolvedClient(phone, { type: "pj" });
    await setPjLunchMode(true);
    const r = await sendText(phone, "oi", { msgId: "lun_1" });
    assert.ok(!texts(r.calls).includes(RETURNING_GREETING_REPLY));
  });

  test("assunto novo na mesma mensagem tem prioridade sobre o setor anterior (nada de atalho)", async () => {
    const phone = "+5512980000007";
    await knownResolvedClient(phone, { type: "pf" });
    const r = await sendText(phone, "Bom dia, quero orçamento de 10 resmas A4 para a minha empresa", { msgId: "as_1" });
    assert.ok(!texts(r.calls).includes(RETURNING_GREETING_REPLY), "não é saudação pura");
    const s = await getSession(phone);
    assert.notEqual(s.handoff?.trigger, "returning_greeting");
    assert.equal(s.handoffDone, false, "segue a triagem do assunto atual (turno agregado), não o setor anterior");
    assert.ok((await rawClient.smembers("sartec:burst:pending")).includes(phone), "pedido aguarda o fechamento do turno");
  });

  test("conversa já assumida por humano: silêncio total (nenhum aviso)", async () => {
    const phone = "+5512980000008";
    await forceSetSession(phone, (s) => {
      Object.assign(s, {
        clientType: "pf", status: "aguardando_humano", handoffDone: true, postHandoffReplySent: true,
        handoffAt: hoursAgo(30), activeAttendant: { id: "ana", name: "Ana Paula" },
        history: [
          { role: "user", content: "Preciso de canetas", createdAt: hoursAgo(31) },
          { role: "assistant", content: "Já chamei a equipe", createdAt: hoursAgo(31) },
          { role: "assistant", content: "Oi! Sou a Ana", sentByHuman: true, createdAt: hoursAgo(29) },
        ],
      });
    });
    const r = await sendText(phone, "oi", { msgId: "as_h" });
    assert.equal(r.calls.length, 0);
    assert.equal(anthropicSpy.callCount, 0);
  });

  test("agradecimento depois da resolução continua sem reabrir e sem resposta", async () => {
    const phone = "+5512980000009";
    await knownResolvedClient(phone, { type: "pf" });
    const r = await sendText(phone, "Obrigada!", { msgId: "ack_1" });
    assert.equal(r.calls.length, 0);
    const s = await getSession(phone);
    assert.equal(s.status, "resolvido");
    assert.equal(s.handoffDone, true);
    assert.equal(s.handoff?.trigger, undefined, "não houve novo encaminhamento");
  });

  test("retomada por template: a resposta continua o atendimento humano, sem atalho e sem texto automático", async () => {
    const phone = "+5512980000010";
    await knownResolvedClient(phone, { type: "pf" });
    await forceSetSession(phone, (s) => {
      s.templateWaitingReply = true; s.lastTemplateType = "attendance_resume"; s.templateSentAt = hoursAgo(1);
    });
    const r = await sendText(phone, "oi", { msgId: "tpl_1" });
    assert.equal(r.calls.length, 0);
    const s = await getSession(phone);
    assert.equal(s.status, "aguardando_humano");
    assert.equal(s.templateWaitingReply, false);
    assert.notEqual(s.handoff?.trigger, "returning_greeting");
  });

  test("mensagens em sequência: 'oi' e depois o pedido → UM único aviso, o pedido vira contexto do card", async () => {
    const phone = "+5512980000011";
    await knownResolvedClient(phone, { type: "pf" });
    const first = await sendText(phone, "oi", { msgId: "seq_1" });
    assert.deepEqual(texts(first.calls), [RETURNING_GREETING_REPLY]);
    const second = await sendText(phone, "Os pincéis que comprei não vieram completos", { msgId: "seq_2" });
    assert.equal(second.calls.length, 0, "nada de segundo aviso");
    const third = await sendText(phone, "e também preciso de cola", { msgId: "seq_3" });
    assert.equal(third.calls.length, 0);

    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "user").length >= 4, true, "tudo fica no histórico para a equipe");
    assert.equal(anthropicSpy.callCount, 0);
    // O pedido da mensagem seguinte manda no motivo do card (reclamação), sem novo aviso.
    const card = await queueEntry(phone);
    assert.equal(card.handoffReason, "reclamacao");
  });

  test("dois 'oi' seguidos: um único aviso", async () => {
    const phone = "+5512980000012";
    await knownResolvedClient(phone, { type: "pj" });
    const a = await sendText(phone, "oi", { msgId: "dd_1" });
    const b = await sendText(phone, "bom dia", { msgId: "dd_2" });
    assert.equal(texts(a.calls).length, 1);
    assert.equal(b.calls.length, 0);
  });

  test("mensagens automáticas da loja não tornam o contato recente (só aviso de bot há 2 dias)", async () => {
    const phone = "+5512980000013";
    await forceSetSession(phone, (s) => {
      Object.assign(s, {
        clientType: "pf", status: "resolvido", handoffDone: true, handoffAt: daysAgo(46), resolvedAt: daysAgo(45),
        history: [
          { role: "user", content: "Preciso de canetas", createdAt: daysAgo(46) },
          { role: "assistant", content: "Segue o orçamento", sentByHuman: true, createdAt: daysAgo(45) },
          { role: "assistant", content: "Retomada", messageType: "template", sentByHuman: false, createdAt: daysAgo(2) },
        ],
      });
    });
    const r = await sendText(phone, "oi", { msgId: "auto_1" });
    assert.ok(!texts(r.calls).includes(RETURNING_GREETING_REPLY));
  });
});

describe("registro no CRM antes do aviso — e nenhuma confirmação falsa", () => {
  test("gravação do encaminhamento falha: o cliente NÃO recebe 'vou passar você para a equipe'", async () => {
    const phone = "+5512980000014";
    await knownResolvedClient(phone, { type: "pf" });
    const f = failSessionWrites(phone);
    let r;
    try { r = await sendText(phone, "oi", { msgId: "pf_1" }); } finally { f.restore(); }

    const sent = texts(r.calls);
    assert.ok(f.failures() >= 3, "tentou gravar mais de uma vez");
    assert.ok(!sent.includes(RETURNING_GREETING_REPLY), "confirmação falsa não sai");
    assert.deepEqual(sent, [neutralErrorReply()]);
    const s = await getSession(phone);
    assert.equal(s.handoff?.trigger === "returning_greeting", false);
  });

  test("tentativa seguinte (gravação voltou): o card é criado e o aviso sai só depois", async () => {
    const phone = "+5512980000015";
    await knownResolvedClient(phone, { type: "pf" });
    const w = watchSends();
    let r;
    try { r = await sendText(phone, "oi", { msgId: "ok_1" }); } finally { w.restore(); }
    assert.equal(w.log.length, 1);
    assert.equal(w.log[0].state.handoffDone, true);
    assert.deepEqual(texts(r.calls), [RETURNING_GREETING_REPLY]);
  });
});

describe("botão de template (Quick Reply) de cliente conhecido não aciona o atalho", () => {
  test("clique 'Continuar' sem retomada pendente segue o fluxo normal", async () => {
    const phone = "+5512980000016";
    await knownResolvedClient(phone, { type: "pf" });
    const r = await sendButton(phone, { msgId: "btn_1", buttonText: "Continuar" });
    assert.ok(!texts(r.calls).includes(RETURNING_GREETING_REPLY));
  });
});
