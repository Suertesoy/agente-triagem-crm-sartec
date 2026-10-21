// Observabilidade: eventos estruturados das transições de atendimento
// (início de ciclo, handoff solicitado/persistido, entrada na fila, reabertura,
// resolução, resposta humana). Sem texto de mensagem nem telefone em claro, e
// sem atribuir identidade que o sistema ainda não tem (senha compartilhada).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis,
  anthropicSpy,
  rawClient,
  invoke,
  newAuthHeaders,
  sendText,
  sendInteractiveButton,
  callBurstSweep,
  callResolve,
  callSend,
  getSession,
  forceSetSession,
} from "./helpers/harness.js";
import { phoneRef } from "../lib/agent/events.js";

const { default: updateStatusHandler } = await import("../api/update-status.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const decide = (input) => (params) =>
  params.tools ? anthropicSpy.toolDecision(input) : anthropicSpy.textResponse("{}");

function captureLogs() {
  const evt = [];
  const all = [];
  const orig = console.log;
  console.log = (...a) => {
    const l = a.join(" ");
    all.push(l);
    if (l.startsWith("[evt] ")) evt.push(JSON.parse(l.slice(6)));
    else orig(...a);
  };
  return { evt, all, restore: () => { console.log = orig; } };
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

describe("trilha de transições do atendimento", () => {
  test("ciclo novo → triagem visível → handoff solicitado → persistido → entrou na fila (nessa ordem, com cycleId e seq)", async () => {
    const phone = "+5512972000001";
    const secretText = "meu cartão 4111-1111-1111-1111 e o nome Fulana de Tal";
    anthropicSpy.setResponder(decide({ acao: "encaminhar", motivo: "estoque_preco", resumo: "caneta laranja", itens: ["caneta"] }));
    const logs = captureLogs();
    try {
      await sendText(phone, "Bom dia", { msgId: "ob_0" });
      await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "ob_1" });
      await sendText(phone, `Vocês têm caneta laranja? ${secretText}`, { msgId: "ob_2" });
      await sleep(70);
      await callBurstSweep();
    } finally { logs.restore(); }

    const s = await getSession(phone);
    const types = s.events.map((e) => e.type);
    assert.equal(types[0], "cycle_started");
    const iVis = types.indexOf("triage_visible");
    const iReq = types.indexOf("handoff_requested");
    const iPer = types.indexOf("handoff_persisted");
    const iQue = types.indexOf("queue_entered");
    assert.ok(iVis > 0 && iVis < iReq && iReq < iPer && iPer < iQue, types.join(" → "));
    assert.deepEqual(s.events.map((e) => e.seq), s.events.map((_, i) => i + 1), "seq sem buracos");
    assert.equal(new Set(s.events.map((e) => e.cycleId)).size, 1);
    assert.equal(s.events[0].cycleId, s.cycleId);

    // os mesmos eventos viraram linhas de log estruturadas
    const logged = logs.evt.map((e) => e.evt);
    for (const t of ["cycle_started", "triage_visible", "handoff_requested", "handoff_persisted", "queue_entered"]) {
      assert.ok(logged.includes(t), `log sem ${t}`);
    }
    assert.ok(logs.evt.every((e) => e.conv === phoneRef(phone)));

    // nada de dado pessoal nos eventos nem nos logs de evento
    const blob = JSON.stringify(s.events) + JSON.stringify(logs.evt);
    assert.ok(!blob.includes("4111"));
    assert.ok(!blob.includes("Fulana"));
    assert.ok(!blob.includes("5512972000001"));
    assert.ok(!blob.includes("caneta laranja?"));
  });

  test("handoff que falha ao gravar NÃO emite handoff_persisted nem queue_entered (só handoff_persist_failed)", async () => {
    const phone = "+5512972000002";
    await sendText(phone, "Bom dia", { msgId: "of_0" });
    await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "of_1" });
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "x" }));
    const origSet = FakeRedis.prototype.set;
    FakeRedis.prototype.set = async function (key, value, ...rest) {
      if (key === `sartec:${phone}` && String(value).includes('"handoffDone":true')) throw new Error("falha simulada");
      return origSet.call(this, key, value, ...rest);
    };
    const logs = captureLogs();
    try { await sendText(phone, "Os pincéis não vieram", { msgId: "of_2" }); }
    finally { FakeRedis.prototype.set = origSet; logs.restore(); }
    const logged = logs.evt.map((e) => e.evt);
    assert.ok(logged.includes("handoff_persist_failed"));
    assert.ok(!logged.includes("handoff_persisted"));
    assert.ok(!logged.includes("queue_entered"));
    const s = await getSession(phone);
    assert.ok(!s.events.some((e) => e.type === "handoff_persisted"));
  });

  test("retorno após resolução: cycle_started(returning) + triage_visible; reclamação gera handoff com nova entrada na fila", async () => {
    const phone = "+5512972000003";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "resolvido", handoffDone: true, resolvedAt: hoursAgo(20), cycleId: "cyc_antigo",
        history: [{ role: "user", content: "pedido antigo", createdAt: hoursAgo(30) }] });
    });
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "pedido incompleto" }));
    await sendText(phone, "Bom dia", { msgId: "or_0" });
    await sendText(phone, "o pedido veio faltando item", { msgId: "or_1" });
    const s = await getSession(phone);
    const types = s.events.map((e) => e.type);
    assert.equal(types[0], "cycle_started");
    assert.equal(s.events[0].returning, true);
    assert.equal(s.events[0].previousCycleId, "cyc_antigo");
    assert.ok(types.includes("handoff_persisted") && types.includes("queue_entered"));
    assert.notEqual(s.cycleId, "cyc_antigo");
  });
});

describe("ações do painel: ator = sessão de login compartilhada, nunca o attendantId do corpo", () => {
  test("resolve: 'resolved' na transição e 'resolve_noop' na repetição, com ator do painel", async () => {
    const phone = "+5512972000010";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "aguardando_humano", handoffDone: true, pipelineStatus: "em_atendimento",
        history: [{ role: "user", content: "oi", createdAt: hoursAgo(1) }] });
    });
    const logs = captureLogs();
    try {
      await callResolve(phone);
      await callResolve(phone);
    } finally { logs.restore(); }
    const s = await getSession(phone);
    const ev = s.events.filter((e) => e.type === "resolved" || e.type === "resolve_noop");
    assert.deepEqual(ev.map((e) => e.type), ["resolved", "resolve_noop"]);
    for (const e of ev) {
      assert.equal(e.actor.kind, "panel");
      assert.equal(e.actor.auth, "shared_session");
      assert.equal(e.actor.identified, false);
      assert.match(e.actor.sessionRef, /^[0-9a-f]{8}$/);
      assert.equal("id" in e.actor || "name" in e.actor, false, "sem identidade individual");
    }
    assert.equal(ev[0].from, "aguardando_humano");
    assert.deepEqual(logs.evt.filter((e) => e.evt.startsWith("resolve")).map((e) => e.evt), ["resolved", "resolve_noop"]);
    assert.equal(s.resolvedAt && typeof s.resolvedAt, "string");
  });

  test("update-status que reabre: evento 'reopened' com o ator do painel", async () => {
    const phone = "+5512972000011";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "resolvido", handoffDone: true, resolvedAt: hoursAgo(1), pipelineStatus: "finalizado",
        history: [{ role: "user", content: "oi", createdAt: hoursAgo(2) }] });
    });
    const res = await invoke(updateStatusHandler, {
      method: "PUT", headers: await newAuthHeaders(),
      body: { phone, pipelineStatus: "em_atendimento", clientType: "pf", attendantId: "larissa", attendantName: "Larissa" },
    });
    assert.equal(res._status, 200);
    const s = await getSession(phone);
    const ev = s.events.find((e) => e.type === "reopened");
    assert.equal(ev.reason, "panel_status_change");
    assert.equal(ev.actor.kind, "panel");
    assert.equal(JSON.stringify(s.events).includes("larissa"), false);
    assert.equal(JSON.stringify(s.events).includes("Larissa"), false);
  });

  test("resposta humana: handoff_by_human (se o bot ainda não tinha encaminhado) e human_first_reply UMA vez por ciclo", async () => {
    const phone = "+5512972000012";
    await sendText(phone, "Bom dia", { msgId: "hr_0" });
    await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "hr_1" });
    await callSend({ to: phone, message: "Oi! Posso ajudar?", attendantId: "larissa", attendantName: "Larissa" });
    await callSend({ to: phone, message: "Segue o orçamento", attendantId: "larissa", attendantName: "Larissa" });
    const s = await getSession(phone);
    assert.equal(s.events.filter((e) => e.type === "handoff_by_human").length, 1);
    assert.equal(s.events.filter((e) => e.type === "human_first_reply").length, 1);
    assert.equal(s.status, "aguardando_humano");
    assert.equal(s.events.find((e) => e.type === "human_first_reply").actor.identified, false);
    assert.equal(JSON.stringify(s.events).includes("larissa"), false, "attendantId do corpo não é prova de identidade");
  });

  test("não há atribuição retroativa: eventos de sessões antigas não ganham ator", async () => {
    const phone = "+5512972000013";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "resolvido", handoffDone: true, resolvedAt: hoursAgo(5),
        activeAttendant: { id: "ana", name: "Ana Paula" },
        history: [{ role: "user", content: "oi", createdAt: hoursAgo(9) }] });
    });
    await callResolve(phone);
    const s = await getSession(phone);
    assert.equal(s.events.filter((e) => e.actor?.id === "ana" || e.actor?.name).length, 0);
    assert.equal(s.cycleId.startsWith("cyc_"), true, "ciclo adotado na primeira interação, sem evento retroativo");
    assert.equal(s.events.some((e) => e.type === "cycle_started"), false);
  });
});
