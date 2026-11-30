// Confiabilidade do cron do burst e da fila: envio fora do lock, órfãos,
// turno vencido, concorrência (mensagem nova / humano / duas execuções),
// heartbeat, marcação de triagem incompleta e GET /api/queue somente leitura.
import { REPLY_TOPICS } from "../lib/agent/approved-replies.js";
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis,
  anthropicSpy,
  rawClient,
  sendText,
  sendInteractiveButton,
  callBurstSweep,
  callQueue,
  callSend,
  getSession,
  forceSetSession,
} from "./helpers/harness.js";
import { removeOrphanPending, scheduleBurst, getBurstRecord } from "../lib/agent-burst.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
const decide = (input) => (params) =>
  params.tools ? anthropicSpy.toolDecision(input) : anthropicSpy.textResponse("{}");

// Coleta TODAS as mensagens entregues à Meta durante um bloco (mesmo as de chamadas aninhadas).
function collectOutbound() {
  const orig = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/messages") && opts?.body) {
      const b = JSON.parse(opts.body);
      sent.push({ to: b.to, text: b.text?.body ?? null, type: b.type });
    }
    return orig(url, opts);
  };
  return { sent, restore: () => { globalThis.fetch = orig; } };
}

async function startPf(phone, tag) {
  await sendText(phone, "Bom dia", { msgId: `${tag}_hi` });
  await sendInteractiveButton(phone, { id: "client_type_pf", msgId: `${tag}_pf` });
}

async function seedBurst(phone, { dueAt, generation = 1 } = {}) {
  const now = Date.now();
  await rawClient.set(
    `sartec:burst:${phone}`,
    JSON.stringify({ phone, generation, firstMessageAt: now - 1000, lastMessageAt: now - 1000, dueAt }),
    "EX", 3600
  );
  await rawClient.sadd("sartec:burst:pending", phone);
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

describe("envio fora do lock (auto-deadlock do cron)", () => {
  test("a resposta do cron recebe o ID da Meta, sem 'Lock Timeout' nem 'Falha ao persistir ID Meta'", async () => {
    const phone = "+5512971000001";
    await startPf(phone, "dl");
    anthropicSpy.setResponder(decide({ acao: "responder", topico: "entrega", resumo: "dúvida de entrega" }));
    await sendText(phone, "Como funciona a entrega?", { msgId: "dl_1" });
    await sleep(70);

    const logs = [];
    const oWarn = console.warn, oErr = console.error;
    console.warn = (...a) => logs.push(a.join(" "));
    console.error = (...a) => logs.push(a.join(" "));
    const t0 = Date.now();
    try { await callBurstSweep(); } finally { console.warn = oWarn; console.error = oErr; }
    const elapsed = Date.now() - t0;

    const s = await getSession(phone);
    const reply = s.history.filter((m) => m.role === "assistant").pop();
    assert.equal(reply.content, REPLY_TOPICS.entrega);
    assert.ok(reply.metaMessageId, "ID Meta vinculado à resposta certa");
    assert.ok(!logs.some((l) => /Lock Timeout|Falha ao persistir ID Meta|lock indisponível/i.test(l)), logs.join("\n"));
    assert.ok(elapsed < 2500, `o sweep não deve mais esperar 3 s por resposta (levou ${elapsed} ms)`);
  });

  test("cada resposta fica associada ao SEU ID (duas conversas no mesmo sweep)", async () => {
    const a = "+5512971000002", b = "+5512971000003";
    await startPf(a, "ida"); await startPf(b, "idb");
    anthropicSpy.setResponder((p) => {
      const last = p.messages.filter((m) => m.role === "user").pop();
      const text = typeof last.content === "string" ? last.content : "";
      return anthropicSpy.toolDecision({ acao: "responder", topico: /conversa A/.test(text) ? "entrega" : "pagamento", resumo: "x" });
    });
    await sendText(a, "pergunta da conversa A", { msgId: "ida_1" });
    await sendText(b, "pergunta da conversa B", { msgId: "idb_1" });
    await sleep(70);
    const w = collectOutbound();
    try { await callBurstSweep(); } finally { w.restore(); }
    assert.equal(w.sent.length, 2);
    for (const phone of [a, b]) {
      const s = await getSession(phone);
      const reply = s.history.filter((m) => m.role === "assistant").pop();
      assert.equal(reply.content, phone === a ? REPLY_TOPICS.entrega : REPLY_TOPICS.pagamento);
      assert.ok(reply.metaMessageId);
    }
    const ia = (await getSession(a)).history.filter((m) => m.role === "assistant").pop().metaMessageId;
    const ib = (await getSession(b)).history.filter((m) => m.role === "assistant").pop().metaMessageId;
    assert.notEqual(ia, ib);
  });
});

describe("conjunto de burst pendente", () => {
  test("órfãos (registro expirado) são removidos; turnos pendentes e ainda não vencidos permanecem", async () => {
    const orphanA = "+5512971000010", orphanB = "+5512971000011", live = "+5512971000012";
    await rawClient.sadd("sartec:burst:pending", orphanA, orphanB);
    await seedBurst(live, { dueAt: Date.now() + 60_000 });

    await callBurstSweep();
    const pending = await rawClient.smembers("sartec:burst:pending");
    assert.deepEqual(pending, [live]);
    assert.ok(await getBurstRecord(rawClient, live), "turno pendente não é tocado");
    await callBurstSweep();
    assert.deepEqual(await rawClient.smembers("sartec:burst:pending"), [live]);
  });

  test("removeOrphanPending nunca remove quem tem registro (sem corrida com mensagem nova)", async () => {
    const phone = "+5512971000013";
    await scheduleBurst(rawClient, phone);
    assert.equal(await removeOrphanPending(rawClient, phone), false);
    assert.ok((await rawClient.smembers("sartec:burst:pending")).includes(phone));
  });

  test("o registro do turno agora sobrevive ao hard cap (cron parado alguns minutos não perde o cliente)", async () => {
    const phone = "+5512971000014";
    process.env.AGENT_BURST_MAX_MS = "180000";
    try {
      await scheduleBurst(rawClient, phone);
    } finally { process.env.AGENT_BURST_MAX_MS = "300"; }
    // antes: TTL = hardcap + 120 s (≈ 5 min) — o cron parado por 6 min perdia o turno em silêncio
    FakeRedis._advanceTime(6 * 60_000);
    try {
      assert.ok(await getBurstRecord(rawClient, phone), "turno ainda existe 6 min depois (agora há ~1 h de margem)");
      FakeRedis._advanceTime(2 * 3600_000);
      assert.equal(await getBurstRecord(rawClient, phone), null, "e ainda expira — não vaza para sempre");
    } finally { FakeRedis._advanceTime(-(2 * 3600_000 + 6 * 60_000)); }
  });

  test("turno vencido há mais de 30 min (cron parado): vai para a fila humana, sem responder tarde", async () => {
    const phone = "+5512971000015";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "ativo", handoffDone: false, triageVisible: true,
        history: [{ role: "user", content: "Preciso de canetas", createdAt: minutesAgo(90) }] });
    });
    await seedBurst(phone, { dueAt: Date.now() - 2 * 3600_000 });
    const w = collectOutbound();
    try { await callBurstSweep(); } finally { w.restore(); }

    assert.equal(w.sent.length, 0, "nada é enviado fora de hora");
    assert.equal(anthropicSpy.callCount, 0);
    const s = await getSession(phone);
    assert.equal(s.status, "aguardando_humano");
    assert.equal(s.handoffReason, "atraso_assistente");
    assert.equal(await getBurstRecord(rawClient, phone), null);
    assert.deepEqual(await rawClient.smembers("sartec:burst:pending"), []);
    const entry = (await callQueue()).conversations.find((c) => c.phone === phone);
    assert.equal(entry.status, "aguardando_humano");
    assert.ok(entry.tags.includes("Assistente atrasou"));
  });
});

describe("concorrência", () => {
  test("mensagem nova durante a chamada ao modelo: o resultado velho é descartado e a próxima passada responde UMA vez às duas", async () => {
    const phone = "+5512971000020";
    await startPf(phone, "cc");
    await sendText(phone, "Preciso de canetas", { msgId: "cc_1" });
    await sleep(70);

    let injected = false;
    let n = 0;
    anthropicSpy.setResponder(async (p) => {
      if (!p.tools) return anthropicSpy.textResponse("{}");
      n++;
      if (!injected) {
        injected = true;
        // Se o lock estivesse preso durante a chamada ao modelo, o webhook esperaria até estourar (3 s)
        // e o cliente receberia a mensagem de erro.
        await sendText(phone, "e também uma borracha", { msgId: "cc_2" });
      }
      return anthropicSpy.toolDecision({ acao: "responder", topico: n === 1 ? "endereco" : "pagamento", resumo: "x" });
    });

    const w = collectOutbound();
    try {
      await callBurstSweep();
      assert.equal(w.sent.length, 0, "resposta calculada com contexto velho NÃO é enviada");
      assert.equal(anthropicSpy.callCount, 1);
      await sleep(70);
      await callBurstSweep();
    } finally { w.restore(); }

    assert.equal(w.sent.length, 1);
    assert.equal(w.sent[0].text, REPLY_TOPICS.pagamento);
    assert.ok(!w.sent.some((m) => /problema técnico/.test(m.text)), "o webhook não ficou bloqueado pelo cron");
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "assistant" && m.content === REPLY_TOPICS.pagamento).length, 1);
  });

  test("atendente responde durante a chamada ao modelo: o bot não fala depois do humano", async () => {
    const phone = "+5512971000021";
    await startPf(phone, "ch");
    await sendText(phone, "Preciso de canetas", { msgId: "ch_1" });
    await sleep(70);
    anthropicSpy.setResponder(async (p) => {
      if (!p.tools) return anthropicSpy.textResponse("{}");
      await callSend({ to: phone, message: "Oi! Sou a Larissa", attendantId: "larissa", attendantName: "Larissa" });
      return anthropicSpy.toolDecision({ acao: "responder", topico: "endereco", resumo: "x" });
    });
    const w = collectOutbound();
    try { await callBurstSweep(); } finally { w.restore(); }
    assert.deepEqual(w.sent.map((m) => m.text), ["Oi! Sou a Larissa"]);
    assert.equal(await getBurstRecord(rawClient, phone), null);
    assert.equal((await getSession(phone)).history.filter((m) => m.content === REPLY_TOPICS.endereco).length, 0);
  });

  test("duas execuções do cron ao mesmo tempo: uma única resposta (sem duplicar)", async () => {
    const phone = "+5512971000022";
    await startPf(phone, "cd");
    anthropicSpy.setResponder(decide({ acao: "responder", topico: "entrega", resumo: "x" }));
    await sendText(phone, "Como funciona a entrega?", { msgId: "cd_1" });
    await sleep(70);
    const w = collectOutbound();
    try { await Promise.all([callBurstSweep(), callBurstSweep()]); } finally { w.restore(); }
    assert.equal(w.sent.length, 1);
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.content === REPLY_TOPICS.entrega).length, 1);
    assert.equal(await getBurstRecord(rawClient, phone), null);
  });

  test("gatilho determinístico durante o burst: o encaminhamento imediato vence e o cron não responde por cima", async () => {
    const phone = "+5512971000023";
    await startPf(phone, "ce");
    anthropicSpy.setResponder(decide({ acao: "responder", topico: "endereco", resumo: "x" }));
    await sendText(phone, "Preciso de canetas", { msgId: "ce_1" });   // entra no burst
    const urgent = await sendText(phone, "Quero falar com um atendente", { msgId: "ce_2" }); // imediato
    assert.equal(urgent.calls.filter((c) => String(c.url).includes("/messages")).length, 1);
    await sleep(70);
    const w = collectOutbound();
    try { await callBurstSweep(); } finally { w.restore(); }
    assert.equal(w.sent.length, 0);
    assert.equal(await getBurstRecord(rawClient, phone), null, "turno encerrado sem resposta duplicada");
  });
});

describe("GET /api/queue somente leitura + marcação de triagem incompleta pelo cron", () => {
  async function seedStaleTriage(phone, minutes = 10) {
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "ativo", handoffDone: false, triageVisible: true,
        lastActivityAt: minutesAgo(minutes),
        history: [{ role: "user", content: "Preciso de canetas", createdAt: minutesAgo(minutes) }] });
    });
  }

  test("o GET nunca grava no Redis (set/del/expire/pipeline)", async () => {
    await seedStaleTriage("+5512971000030");
    await forceSetSession("+5512971000031", (s) => {
      Object.assign(s, { clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: minutesAgo(3),
        history: [{ role: "user", content: "oi", createdAt: minutesAgo(3) }] });
    });
    const writes = [];
    const origs = {};
    for (const m of ["set", "del", "expire", "pexpire", "incr", "sadd", "srem", "lpush", "zadd"]) {
      origs[m] = FakeRedis.prototype[m];
      if (origs[m]) FakeRedis.prototype[m] = async function (...a) { if (String(a[0]).startsWith("sartec:")) writes.push(m + " " + a[0]); return origs[m].apply(this, a); };
    }
    let body;
    try { body = await callQueue(); } finally { for (const m in origs) if (origs[m]) FakeRedis.prototype[m] = origs[m]; }
    assert.deepEqual(writes, [], `GET /api/queue gravou: ${writes.join(",")}`);

    const stale = body.conversations.find((c) => c.phone === "+5512971000030");
    assert.equal(stale.status, "triagem_incompleta", "estado derivado para exibição (> 5 min parada)");
    const raw = JSON.parse(await rawClient.get("sartec:+5512971000030"));
    assert.equal(raw.status, "ativo", "e NÃO persistido pelo GET");
  });

  test("triagem recente aparece como 'em_triagem'; sem pedido do cliente (só botões) não polui o Kanban", async () => {
    await forceSetSession("+5512971000032", (s) => {
      Object.assign(s, { clientType: "pf", status: "ativo", handoffDone: false, triageVisible: true, lastActivityAt: minutesAgo(1),
        history: [{ role: "user", content: "Preciso de canetas", createdAt: minutesAgo(1) }] });
    });
    await forceSetSession("+5512971000033", (s) => {
      Object.assign(s, { status: "ativo", handoffDone: false, pfPjPromptSent: true, lastActivityAt: minutesAgo(1),
        history: [{ role: "user", content: "Oi", createdAt: minutesAgo(1) }] });
    });
    const convs = (await callQueue()).conversations;
    assert.equal(convs.find((c) => c.phone === "+5512971000032").status, "em_triagem");
    assert.equal(convs.find((c) => c.phone === "+5512971000033"), undefined);
  });

  test("o cron persiste 'triagem_incompleta' por baixo do lock, com evento, uma vez por janela", async () => {
    const phone = "+5512971000034";
    await seedStaleTriage(phone);
    await callBurstSweep();
    const s = await getSession(phone);
    assert.equal(s.status, "triagem_incompleta");
    assert.ok(s.events.some((e) => e.type === "triage_incomplete"));

    // 2ª passada dentro da janela de 4 min não varre de novo
    const other = "+5512971000035";
    await seedStaleTriage(other);
    await callBurstSweep();
    assert.equal((await getSession(other)).status, "ativo");
    // ...mas o painel já a vê como incompleta (derivado)
    assert.equal((await callQueue()).conversations.find((c) => c.phone === other).status, "triagem_incompleta");
  });

  test("conversa que o cliente retomou volta a 'ativo'", async () => {
    const phone = "+5512971000036";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "triagem_incompleta", handoffDone: false, triageVisible: true,
        lastActivityAt: minutesAgo(20), history: [{ role: "user", content: "Preciso de canetas", createdAt: minutesAgo(20) }] });
    });
    await sendText(phone, "e também lápis de cor", { msgId: "rs_1" });
    const s = await getSession(phone);
    assert.equal(s.status, "ativo");
    assert.ok(s.events.some((e) => e.type === "triage_resumed"));
  });
});

describe("heartbeat do cron (alarme de cron parado)", () => {
  test("o sweep grava o batimento e o painel recebe sweepHealth.stale=false", async () => {
    await callBurstSweep();
    const beat = JSON.parse(await rawClient.get("crm-health:lastSweep"));
    assert.ok(Date.now() - beat.at < 2000);
    const q = await callQueue();
    assert.equal(q.sweepHealth.stale, false);
    assert.ok(q.sweepHealth.ageSeconds <= 2);
  });

  test("sem batimento (ou antigo) → stale=true", async () => {
    let q = await callQueue();
    assert.equal(q.sweepHealth.stale, true);
    assert.equal(q.sweepHealth.ageSeconds, null);
    await rawClient.set("crm-health:lastSweep", JSON.stringify({ at: Date.now() - 600_000 }), "EX", 3600);
    q = await callQueue();
    assert.equal(q.sweepHealth.stale, true);
    assert.ok(q.sweepHealth.ageSeconds >= 599);
  });

  test("o cron do vercel.json tem tempo máximo suficiente para várias passadas", async () => {
    const fs = await import("node:fs");
    const { REPO } = await import("./helpers/harness.js");
    const v = JSON.parse(fs.readFileSync(`${REPO}/vercel.json`, "utf8"));
    assert.ok(v.functions["api/agent-burst-sweep.js"].maxDuration >= 60);
    assert.ok(v.functions["api/webhook.js"].maxDuration >= 60);
    assert.deepEqual(v.crons, [{ path: "/api/agent-burst-sweep", schedule: "* * * * *" }]);
  });
});
