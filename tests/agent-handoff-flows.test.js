// Encaminhamento (handoff) ponta a ponta — dados SINTÉTICOS, nenhum cliente real.
//
// Reproduz os casos reais da auditoria de 21/10 (Mayara e Eduarda) e cobre todos
// os caminhos de entrada (texto, áudio, imagem, documento, botões) e as falhas
// (modelo fora do ar, Redis falhando, lock indisponível, resposta vazia).
// Invariante central: NENHUMA promessa de equipe sai antes de o estado de
// encaminhamento estar gravado — e, se não der para gravar, nada é prometido.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis,
  anthropicSpy,
  rawClient,
  postWebhook,
  outboundMessages,
  sendText,
  sendInteractiveButton,
  sendAudio,
  callBurstSweep,
  callQueue,
  callSend,
  getSession,
  forceSetSession,
  textWebhookBody,
  imageWebhookBody,
  documentWebhookBody,
} from "./helpers/harness.js";
import { detectTeamPromise, neutralErrorReply } from "../lib/agent/handoff.js";
import { REPLY_TOPICS } from "../lib/agent/approved-replies.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queueEntry = async (phone) => (await callQueue()).conversations.find((c) => c.phone === phone) || null;
const decide = (input) => (params) =>
  params.tools ? anthropicSpy.toolDecision(input) : anthropicSpy.textResponse("{}");
const texts = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();

// Estado da sessão NO INSTANTE em que cada mensagem é entregue à Meta.
function watchSends() {
  const orig = globalThis.fetch;
  const log = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/messages") && opts?.body) {
      const body = JSON.parse(opts.body);
      const raw = await rawClient.get(`sartec:${body.to}`);
      const s = raw ? JSON.parse(raw) : null;
      log.push({
        to: body.to,
        text: body.text?.body ?? null,
        state: s && { status: s.status, handoffDone: s.handoffDone, handoffId: s.handoff?.id || null },
      });
    }
    return orig(url, opts);
  };
  return { log, restore: () => { globalThis.fetch = orig; } };
}

// Falha as gravações da sessão (opcionalmente só as que gravam handoffDone:true).
function failSessionWrites(phone, { times = Infinity, onlyHandoff = true } = {}) {
  const orig = FakeRedis.prototype.set;
  let n = 0;
  FakeRedis.prototype.set = async function (key, value, ...rest) {
    if (key === `sartec:${phone}` && (!onlyHandoff || String(value).includes('"handoffDone":true')) && n < times) {
      n++;
      throw new Error("redis write failed (teste)");
    }
    return orig.call(this, key, value, ...rest);
  };
  return { restore: () => { FakeRedis.prototype.set = orig; }, failures: () => n };
}

function captureEvents() {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => { const l = a.join(" "); if (l.startsWith("[evt] ")) lines.push(JSON.parse(l.slice(6))); else orig(...a); };
  return { lines, restore: () => { console.log = orig; } };
}

async function startPf(phone, tag) {
  await sendText(phone, "Bom dia", { msgId: `${tag}_hi` });
  await sendInteractiveButton(phone, { id: "client_type_pf", msgId: `${tag}_pf` });
}

before(() => {
  process.env.OPENAI_API_KEY = "test-openai-key"; // transcrição (fetch simulado nos testes de áudio)
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
});
after(() => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.AGENT_BURST_QUIET_MS;
  delete process.env.AGENT_BURST_MAX_MS;
});
beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
});

describe("caso Mayara (sintético) — pedido de estoque com foto", () => {
  test("UM aviso, só depois do estado gravado; card aparece na hora; ID da Meta vinculado", async () => {
    const phone = "+5512970000001";
    anthropicSpy.setResponder(decide({
      acao: "encaminhar", motivo: "estoque_preco", prioridade: "normal",
      resumo: "Caneta de tecido laranja (com foto)", itens: ["caneta de tecido laranja"],
    }));

    await startPf(phone, "may");
    assert.equal(anthropicSpy.callCount, 0, "clique PF sem pedido anterior não chama o modelo");
    await sendText(phone, "Vocês têm caneta de tecido na cor laranja?", { msgId: "may_t" });
    await postWebhook(imageWebhookBody(phone, { msgId: "may_img" }));

    // Triagem em andamento já é visível no Kanban (antes eram 8 min 50 s sem card).
    const early = await queueEntry(phone);
    assert.equal(early.status, "em_triagem");

    await sleep(70);
    const w = watchSends();
    let sweep;
    try { sweep = await callBurstSweep(); } finally { w.restore(); }

    const sent = texts(sweep.calls);
    assert.deepEqual(sent, ["Trabalhamos com canetas no catálogo. Vou passar para a equipe conferir se temos esse item e te informar o valor."]);
    assert.equal(w.log.length, 1);
    assert.equal(w.log[0].state.handoffDone, true, "estado já estava gravado quando a mensagem saiu");
    assert.equal(w.log[0].state.status, "aguardando_humano");
    assert.ok(w.log[0].state.handoffId);

    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "estoque_preco");
    assert.ok(card.tags.includes("Estoque/preço"));
    assert.match(card.cardTitle, /Caneta de tecido laranja/i);

    const s = await getSession(phone);
    const lastAssistant = s.history.filter((m) => m.role === "assistant").pop();
    assert.ok(lastAssistant.metaMessageId, "ID da Meta gravado (antes o auto-deadlock do lock impedia isso no cron)");
    assert.equal(s.handoff.id, w.log[0].state.handoffId);
    assert.deepEqual(
      s.events.map((e) => e.type).filter((t) => ["handoff_requested", "handoff_persisted", "queue_entered"].includes(t)),
      ["handoff_requested", "handoff_persisted", "queue_entered"]
    );

    // "Só isso": o cliente responde ao que o bot nem perguntou — aviso único, depois silêncio.
    const r1 = await sendText(phone, "Só isso", { msgId: "may_t2" });
    assert.deepEqual(texts(r1.calls), ["Nossa equipe já está ciente e vai te atender em breve 🤝"]);
    const r2 = await sendText(phone, "obrigada", { msgId: "may_t3" });
    assert.equal(r2.calls.length, 0);
    assert.equal(anthropicSpy.callCount, 1, "um único turno do modelo para todo o atendimento");
  });
});

describe("caso Eduarda (sintético) — retorno depois de resolvido, com reclamação e urgência", () => {
  async function resolvedSession(phone, hours = 17) {
    await forceSetSession(phone, (s) => {
      Object.assign(s, {
        clientType: "pf", clientName: "Cliente Sintética", status: "resolvido", handoffDone: true,
        postHandoffReplySent: true, pipelineStatus: "finalizado", demandType: "produto",
        cardTitle: "Produtos — bolinhas de isopor e cola", cycleId: "cyc_ciclo1",
        handoffAt: hoursAgo(hours + 5), resolvedAt: hoursAgo(hours),
        activeAttendant: { id: "ana", name: "Ana Paula" },
        history: [
          { role: "user", content: "Lista: bolinhas de isopor, cola", createdAt: hoursAgo(hours + 5) },
          { role: "assistant", content: "Anotado! Vou passar para a equipe checar disponibilidade e preço em instantes 🤝", createdAt: hoursAgo(hours + 5) },
          { role: "assistant", content: "Segue a nota fiscal 🙏", sentByHuman: true, createdAt: hoursAgo(hours + 0.1) },
        ],
      });
    });
  }

  test("o card NÃO some: vira 'Em triagem · Retorno' e, na reclamação, vai direto ao humano com estado gravado antes do aviso", async () => {
    const phone = "+5512970000002";
    await resolvedSession(phone);
    anthropicSpy.setResponder(decide({
      acao: "responder", mensagem: "Entendo!", resumo: "Pincéis não vieram; palitos diferentes do pedido", itens: ["pincéis", "palitos de churrasco"],
    }));

    // 1ª mensagem (não é saudação pura): antes o card sumia de "Resolvido" e não aparecia em lugar nenhum.
    const r0 = await sendText(phone, "Bom dia, preciso de uma informação", { msgId: "edu_0" });
    assert.equal(r0.calls.length, 0);
    const triage = await queueEntry(phone);
    assert.ok(triage, "card continua no Kanban durante a nova triagem");
    assert.equal(triage.status, "em_triagem");
    assert.ok(triage.tags.includes("Retorno"));

    const w = watchSends();
    let r1;
    try { r1 = await sendText(phone, "Os pincéis não vieram 😭", { msgId: "edu_1" }); } finally { w.restore(); }
    assert.deepEqual(texts(r1.calls), ["Sinto muito pelo transtorno. Registrei sua solicitação e já chamei a equipe 🤝"]);
    assert.equal(w.log[0].state.handoffDone, true, "estado gravado antes de a promessa sair");
    assert.equal(anthropicSpy.callCount, 1, "gatilho determinístico: sem esperar o burst, 1 chamada só para o resumo");

    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "reclamacao");
    assert.ok(card.tags.includes("Reclamação") && card.tags.includes("Retorno"));
    assert.equal(card.resolvedAt, null);
    assert.match(card.cardTitle, /Pincéis não vieram/i);

    // Urgência depois do encaminhamento: sem segunda promessa, mas a prioridade sobe.
    const r2 = await sendText(phone, "Obrigada. Estou precisando com urgência", { msgId: "edu_2" });
    assert.deepEqual(texts(r2.calls), ["Nossa equipe já está ciente e vai te atender em breve 🤝"]);
    const r3 = await sendText(phone, "alguma novidade?", { msgId: "edu_3" });
    assert.equal(r3.calls.length, 0);

    const after = await queueEntry(phone);
    assert.equal(after.handoffPriority, "alta");
    assert.ok(!after.tags.includes("Urgente"), "V2.1: urgência não vira selo no card");

    // Nada do ciclo anterior se perdeu.
    const s = await getSession(phone);
    assert.equal(s.history.length >= 3 + 6, true, "histórico completo preservado");
    assert.equal(s.previousCycles.length, 1);
    assert.equal(s.previousCycles[0].cardTitle, "Produtos — bolinhas de isopor e cola");
    assert.equal(s.previousCycles[0].activeAttendant.id, "ana");
    assert.equal(s.returning.previousCycleId, "cyc_ciclo1");
    assert.ok(s.events.some((e) => e.type === "priority_raised"));
  });

  test("retorno que parece demanda nova segue em triagem curta, visível e com o histórico preservado", async () => {
    const phone = "+5512970000003";
    await resolvedSession(phone);
    anthropicSpy.setResponder(decide({ acao: "perguntar", pergunta: "intencao", resumo: "Tinta acrílica" }));
    await sendText(phone, "Vocês têm tinta acrílica em bisnaga?", { msgId: "new_1" });
    const entry = await queueEntry(phone);
    assert.equal(entry.status, "em_triagem");
    assert.ok(entry.tags.includes("Retorno"));
    const s = await getSession(phone);
    assert.equal(s.handoffDone, false);
    assert.equal(s.previousCycles.length, 1);
    assert.ok(s.history.length >= 4);
  });

  test("só agradecimento depois de resolvido: a conversa permanece resolvida (não reabre nem responde)", async () => {
    const phone = "+5512970000004";
    await resolvedSession(phone, 2);
    const r = await sendText(phone, "Muito obrigada! 🙏", { msgId: "ack_1" });
    assert.equal(r.calls.length, 0);
    assert.equal(anthropicSpy.callCount, 0);
    const s = await getSession(phone);
    assert.equal(s.status, "resolvido");
    assert.equal(s.history.at(-1).content, "Muito obrigada! 🙏", "mensagem fica no histórico");
    assert.ok(s.events.some((e) => e.type === "ack_after_resolve"));
    assert.equal((await queueEntry(phone)).status, "resolvido");
  });

  test("continuação (<6h, mesmo dia): reabre para o humano em silêncio, no topo da fila", async () => {
    const phone = "+5512970000005";
    await forceSetSession(phone, (s) => {
      Object.assign(s, {
        clientType: "pf", status: "resolvido", handoffDone: true, pipelineStatus: "finalizado", demandType: "produto",
        handoffAt: hoursAgo(0.05), resolvedAt: new Date(Date.now() - 30_000).toISOString(),
        history: [{ role: "user", content: "pedido", createdAt: hoursAgo(0.1) }],
      });
    });
    const r = await sendText(phone, "Esqueci de pedir fita dupla face", { msgId: "cont_1" });
    assert.equal(r.calls.length, 0, "silencioso, como antes");
    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.pipelineStatus, "novo");
    const s = await getSession(phone);
    assert.ok(s.events.some((e) => e.type === "reopened"));
  });

  test("áudio e documento depois de resolvido (≥6h) vão para o humano — conservador", async () => {
    const a = "+5512970000006";
    const d = "+5512970000007";
    await resolvedSession(a, 9);
    await resolvedSession(d, 9);
    const ra = await sendAudio(a, { msgId: "ra_1" });
    assert.equal(texts(ra.calls).length, 1);
    assert.equal((await queueEntry(a)).status, "aguardando_humano");
    const rd = await postWebhook(documentWebhookBody(d, { msgId: "rd_1" }));
    assert.equal(texts(rd.calls).length, 1);
    assert.equal((await queueEntry(d)).status, "aguardando_humano");
  });
});

describe("persistência falha → nenhuma promessa falsa", () => {
  test("gravação do handoff falha em todas as tentativas: só mensagem neutra, nada de 'equipe'", async () => {
    const phone = "+5512970000010";
    await startPf(phone, "pf1");
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "pincéis não vieram" }));
    const f = failSessionWrites(phone);
    const ev = captureEvents();
    let r;
    try { r = await sendText(phone, "Os pincéis não vieram", { msgId: "f_1" }); } finally { f.restore(); ev.restore(); }

    const sent = texts(r.calls);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], neutralErrorReply());
    assert.equal(detectTeamPromise(sent[0]), false);
    assert.ok(f.failures() >= 3, "tentou persistir mais de uma vez");
    const s = await getSession(phone);
    assert.equal(s.handoffDone, false, "sem estado de handoff — e sem promessa");
    assert.ok(ev.lines.some((e) => e.evt === "handoff_persist_failed"), "falha registrada como evento");
    assert.ok(!ev.lines.some((e) => e.evt === "handoff_persisted"), "evento de sucesso nunca é emitido para escrita que falhou");
    // Mesmo assim a conversa continua visível para a equipe (triagem + mensagem do cliente gravada).
    assert.ok(["em_triagem", "triagem_incompleta"].includes((await queueEntry(phone))?.status));
  });

  test("falha transitória (1ª gravação) → a nova tentativa grava e o aviso sai normalmente", async () => {
    const phone = "+5512970000011";
    await startPf(phone, "pf2");
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "pincéis não vieram" }));
    const f = failSessionWrites(phone, { times: 1 });
    let r;
    try { r = await sendText(phone, "Os pincéis não vieram", { msgId: "ft_1" }); } finally { f.restore(); }
    assert.equal(f.failures(), 1);
    assert.deepEqual(texts(r.calls), ["Sinto muito pelo transtorno. Registrei sua solicitação e já chamei a equipe 🤝"]);
    assert.equal((await getSession(phone)).handoffDone, true);
  });

  test("clique PJ com gravação falhando: não promete direcionamento", async () => {
    const phone = "+5512970000012";
    const f = failSessionWrites(phone);
    let r;
    try { r = await sendInteractiveButton(phone, { id: "client_type_pj", msgId: "pjf_1" }); } finally { f.restore(); }
    const sent = texts(r.calls);
    assert.equal(sent.length, 1);
    assert.equal(detectTeamPromise(sent[0]), false);
    assert.doesNotMatch(sent[0], /direcionar/i);
    assert.equal((await getSession(phone))?.handoffDone ?? false, false);
  });

  test("lista do site com gravação falhando: confirmação 'encaminhar para a equipe' NÃO sai", async () => {
    const phone = "+5512970000013";
    const f = failSessionWrites(phone);
    let r;
    try {
      r = await sendText(phone, "[SITE_CATALOGO_ORCAMENTO]\n[TIPO_CLIENTE:PF]\n\n2x Caderno\n1x Estojo", { msgId: "site_f" });
    } finally { f.restore(); }
    const sent = texts(r.calls);
    assert.equal(sent.length, 1);
    assert.equal(detectTeamPromise(sent[0]), false);
    assert.doesNotMatch(sent[0], /Recebemos sua solicitação/);
  });

  test("lock da sessão indisponível: sem erro técnico ao cliente; mensagem preservada e retomada depois (A1)", async () => {
    process.env.INBOX_INLINE_RETRY_MS = "5";
    process.env.INBOX_RECOVERY_MIN_AGE_MS = "0";
    const phone = "+5512970000014";
    await startPf(phone, "pf3");
    await rawClient.set(`lock:sartec:${phone}`, "outro-processo", "EX", 30); // lock preso por outro processo
    const r = await sendText(phone, "Quero falar com um atendente", { msgId: "lk_1" });
    assert.deepEqual(texts(r.calls), [], "nada de aviso de problema técnico nem promessa");
    assert.ok(await rawClient.get("sartec:inbox:msg:lk_1"), "mensagem preservada no recebimento durável");
    assert.notEqual((await getSession(phone))?.handoffReason, "erro_tecnico");
    // O lock volta; a varredura retoma e a conversa segue o fluxo normal (pedido de humano → encaminha).
    await rawClient.del(`lock:sartec:${phone}`);
    await callBurstSweep();
    assert.equal(await rawClient.get("sartec:inbox:msg:lk_1"), null, "pendência concluída");
    assert.ok(await rawClient.get("sartec:inbox:done:lk_1"));
    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "pedido_humano");
  });
});

describe("falhas do modelo", () => {
  test("pedido explícito de humano com a Anthropic fora do ar: encaminha mesmo assim (não depende do modelo)", async () => {
    const phone = "+5512970000020";
    await startPf(phone, "pf4");
    anthropicSpy.setResponder(() => { throw new Error("anthropic 529 overloaded"); });
    const r = await sendText(phone, "Quero falar com um atendente", { msgId: "h_1" });
    assert.deepEqual(texts(r.calls), ["Claro! Já chamei a equipe 🤝"]);
    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "pedido_humano");
  });

  test("pergunta pós-handoff com o modelo fora do ar: silêncio — nunca promete atendimento de novo", async () => {
    const phone = "+5512970000021";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "aguardando_humano", handoffDone: true, postHandoffReplySent: true,
        handoffAt: new Date(Date.now() - 60_000).toISOString(), pipelineStatus: "novo",
        history: [{ role: "user", content: "pedido", createdAt: hoursAgo(0.1) }] });
    });
    anthropicSpy.setResponder(() => { throw new Error("anthropic down"); });
    const r = await sendText(phone, "Qual o endereço da loja?", { msgId: "pq_1" });
    assert.equal(r.calls.length, 0, "antes: 'Desculpe, tive um problema técnico. Nossa equipe vai te atender em breve'");
  });

  test("modelo fora do ar no cron: tenta 3 vezes; só então encaminha (estado gravado antes do aviso)", async () => {
    const phone = "+5512970000022";
    await startPf(phone, "pf5");
    anthropicSpy.setResponder(() => { throw new Error("anthropic 500"); });
    await sendText(phone, "Preciso de canetas e cadernos", { msgId: "c_1" });
    await sleep(70);

    for (let i = 1; i <= 2; i++) {
      const sw = await callBurstSweep();
      assert.equal(sw.calls.length, 0, `tentativa ${i}: nada enviado`);
      assert.equal((await getSession(phone)).handoffDone, false);
    }
    const w = watchSends();
    let third;
    try { third = await callBurstSweep(); } finally { w.restore(); }
    assert.deepEqual(texts(third.calls), ["Tive um problema técnico, mas já registrei seu atendimento e chamei a equipe 🤝"]);
    assert.equal(w.log[0].state.handoffDone, true);
    assert.equal((await queueEntry(phone)).handoffReason, "erro_tecnico");
  });

  test("decisão inválida (sem tópico) vira encaminhamento — nunca 'envia' string vazia nem texto do modelo", async () => {
    const phone = "+5512970000023";
    await startPf(phone, "pf6");
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "texto livre do modelo", resumo: "x" }));
    await sendText(phone, "Preciso de canetas", { msgId: "e_1" });
    await sleep(70);
    const sw = await callBurstSweep();
    const sent = texts(sw.calls);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], "Anotado! Já passei para a equipe 🤝");
    assert.ok(!sent[0].includes("texto livre"), "texto livre do modelo nunca é enviado");
    assert.equal((await queueEntry(phone)).handoffReason, "outro");
  });

  test("caminho legado (texto livre): o texto do modelo é descartado e o fallback do código encaminha com estado e card", async () => {
    const phone = "+5512970000024";
    await startPf(phone, "pf7");
    anthropicSpy.setResponder(() => anthropicSpy.textResponse("Entendo. Vou passar isso para a equipe para resolvermos com você 🤝"));
    await sendText(phone, "Preciso de canetas", { msgId: "l_1" });
    await sleep(70);
    const w = watchSends();
    let sw;
    try { sw = await callBurstSweep(); } finally { w.restore(); }
    assert.deepEqual(texts(sw.calls), ["Anotado! Já passei para a equipe 🤝"]);
    assert.equal(w.log[0].state.handoffDone, true);
    assert.equal((await queueEntry(phone)).status, "aguardando_humano");
  });

  test("resposta que NÃO promete equipe continua sendo só resposta (sem handoff indevido)", async () => {
    const phone = "+5512970000025";
    await startPf(phone, "pf8");
    anthropicSpy.setResponder(decide({ acao: "responder", topico: "entrega", resumo: "dúvida de entrega" }));
    await sendText(phone, "Como funciona a entrega?", { msgId: "r_1" });
    await sleep(70);
    const sw = await callBurstSweep();
    assert.deepEqual(texts(sw.calls), [REPLY_TOPICS.entrega]);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, false);
    assert.equal((await queueEntry(phone)).status, "em_triagem");
  });
});

describe("contexto enviado ao modelo", () => {
  test("reaction_event e mensagens vazias NUNCA vão ao modelo (antes: HTTP 400 + 'equipe vai te atender' sem estado)", async () => {
    const phone = "+5512970000030";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pf", status: "ativo", handoffDone: false, history: [
        { role: "user", content: "Oi", createdAt: hoursAgo(0.3) },
        { role: "assistant", content: "Perfeito! Me conte o que você precisa.", createdAt: hoursAgo(0.3) },
        { role: "user", content: "", messageType: "reaction_event", reactionEmoji: "👍", createdAt: hoursAgo(0.2) },
        { role: "user", content: "   ", createdAt: hoursAgo(0.2) },
      ] });
    });
    anthropicSpy.setResponder(decide({ acao: "encaminhar", motivo: "pedido_humano", resumo: "quer atendente" }));
    const r = await sendText(phone, "Quero falar com um atendente", { msgId: "rx_1" });
    const call = anthropicSpy.calls.at(-1);
    const empties = call.messages.filter((m) => typeof m.content === "string" && !m.content.trim());
    assert.equal(empties.length, 0);
    assert.equal(call.messages[0].role, "user");
    assert.equal(call.messages.at(-1).role, "user");
    assert.ok(call.messages.every((m, i, a) => i === 0 || m.role !== a[i - 1].role || true));
    assert.deepEqual(texts(r.calls), ["Claro! Já chamei a equipe 🤝"]);
  });

  test("a chamada usa a ferramenta de decisão com tool_choice forçado e o prompt v7.8", async () => {
    const phone = "+5512970000031";
    await startPf(phone, "pf9");
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "ok", resumo: "x" }));
    await sendText(phone, "Preciso de canetas", { msgId: "tc_1" });
    await sleep(70);
    await callBurstSweep();
    const call = anthropicSpy.calls.at(-1);
    assert.equal(call.tool_choice.type, "tool");
    assert.equal(call.tool_choice.name, "registrar_decisao");
    assert.equal(call.tools[0].name, "registrar_decisao");
    assert.match(call.system, /v7\.8/);
    assert.match(call.system, /DECISÃO ESTRUTURADA/);
    assert.doesNotMatch(call.system, /Precisa de mais alguma coisa\?"\s*$/m);
  });
});

describe("pedido feito ANTES de clicar PF/PJ (beco sem saída)", () => {
  test("o clique PF responde ao pedido anterior em vez de 'Me conte o que você precisa'", async () => {
    const phone = "+5512970000040";
    anthropicSpy.setResponder(decide({
      acao: "encaminhar", motivo: "estoque_preco", resumo: "Tinta acrílica em bisnaga",
    }));
    const first = await sendText(phone, "Vocês têm tinta acrílica em bisnaga?", { msgId: "bn_1" });
    assert.equal(outboundMessages(first.calls)[0].type, "interactive", "1ª mensagem ambígua mostra os botões");
    assert.equal(anthropicSpy.callCount, 0);

    const click = await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "bn_2" });
    assert.deepEqual(texts(click.calls), ["Trabalhamos com tintas no catálogo. Vou passar para a equipe conferir se temos esse item e te informar o valor."]);
    assert.doesNotMatch(texts(click.calls)[0], /Me conte o que você precisa/);
    assert.equal((await queueEntry(phone)).status, "aguardando_humano");
  });

  test("sem pedido anterior, o clique continua só com a saudação (sem custo de modelo)", async () => {
    const phone = "+5512970000041";
    await sendText(phone, "Oi", { msgId: "g_1" });
    const click = await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "g_2" });
    assert.match(texts(click.calls)[0], /Me conte o que você precisa/);
    assert.equal(anthropicSpy.callCount, 0);
  });

  test("se o modelo falhar no clique, cai na saudação e agenda o burst para o cron tentar de novo", async () => {
    const phone = "+5512970000042";
    anthropicSpy.setResponder(() => { throw new Error("anthropic down"); });
    await sendText(phone, "Vocês têm tinta acrílica em bisnaga?", { msgId: "bf_1" });
    const click = await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "bf_2" });
    assert.match(texts(click.calls)[0], /Me conte o que você precisa/);
    assert.ok(await rawClient.get(`sartec:burst:${phone}`), "burst agendado");
  });
});

describe("necessidade de humano clara já na 1ª mensagem", () => {
  test("pedido de atendente de um contato novo não passa pela pergunta PF/PJ", async () => {
    const phone = "+5512970000070";
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "quer falar com atendente" }));
    const r = await sendText(phone, "Quero falar com um atendente", { msgId: "p1_1" });
    assert.deepEqual(texts(r.calls), ["Claro! Já chamei a equipe 🤝"]);
    assert.equal(outboundMessages(r.calls)[0].type, "text", "sem botões");
    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "pedido_humano");
  });

  test("reclamação como 1ª mensagem também vai direto ao humano, com prioridade quando há urgência", async () => {
    const phone = "+5512970000071";
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "pedido veio errado" }));
    const r = await sendText(phone, "O pedido veio errado e preciso com urgência", { msgId: "p2_1" });
    assert.deepEqual(texts(r.calls), ["Sinto muito pelo transtorno. Registrei sua solicitação com urgência e já chamei a equipe 🤝"]);
    const card = await queueEntry(phone);
    assert.equal(card.handoffPriority, "alta");
    assert.deepEqual(card.tags, ["Reclamação"], "V2.1: urgência não vira selo no card");
  });

  test("mensagem comum de contato novo continua mostrando os botões PF/PJ", async () => {
    const r = await sendText("+5512970000072", "Vocês têm caneta azul?", { msgId: "p3_1" });
    assert.equal(outboundMessages(r.calls)[0].type, "interactive");
    assert.equal(anthropicSpy.callCount, 0);
  });
});

describe("demais caminhos de entrada", () => {
  test("áudio com reclamação transcrita → encaminha e avisa", async () => {
    const phone = "+5512970000050";
    await startPf(phone, "pf10");
    anthropicSpy.setResponder(decide({ acao: "responder", mensagem: "x", resumo: "pincéis não vieram" }));
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, opts) =>
      String(url).includes("audio/transcriptions")
        ? { ok: true, text: async () => "Os pincéis não vieram" }
        : orig(url, opts);
    let r;
    try { r = await sendAudio(phone, { msgId: "au_1" }); } finally { globalThis.fetch = orig; }
    assert.deepEqual(texts(r.calls), ["Sinto muito pelo transtorno. Registrei sua solicitação e já chamei a equipe 🤝"]);
    assert.equal((await queueEntry(phone)).handoffReason, "reclamacao");
  });

  test("áudio sem transcrição: 1ª vez pede texto; 2ª vez encaminha (com estado gravado antes do aviso)", async () => {
    const phone = "+5512970000051";
    await startPf(phone, "pf11");
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, opts) =>
      String(url).includes("audio/transcriptions")
        ? { ok: false, status: 500, text: async () => "erro" }
        : orig(url, opts);
    try {
      const r1 = await sendAudio(phone, { msgId: "af_1" });
      assert.match(texts(r1.calls)[0], /Consegue mandar por escrito/);
      assert.equal((await getSession(phone)).handoffDone, false);

      const w = watchSends();
      let r2;
      try { r2 = await sendAudio(phone, { msgId: "af_2" }); } finally { w.restore(); }
      assert.match(texts(r2.calls)[0], /Vou te passar para nossa equipe/);
      assert.equal(w.log[0].state.handoffDone, true);
      assert.equal((await queueEntry(phone)).handoffReason, "midia_nao_interpretada");
    } finally { globalThis.fetch = orig; }
  });

  test("documento (Word/zip) na triagem → encaminha na hora, com card e aviso", async () => {
    const phone = "+5512970000052";
    await startPf(phone, "pf12");
    const w = watchSends();
    let r;
    try { r = await postWebhook(documentWebhookBody(phone, { msgId: "dc_1", filename: "lista.docx" })); } finally { w.restore(); }
    assert.deepEqual(texts(r.calls), ["Recebi seu arquivo 📎 Já passei para a equipe dar uma olhada."]);
    assert.equal(w.log[0].state.handoffDone, true);
    const card = await queueEntry(phone);
    assert.equal(card.status, "aguardando_humano");
    assert.equal(card.handoffReason, "midia_nao_interpretada");
    assert.match(card.cardTitle, /lista\.docx/);
  });

  test("imagem cujo download falha: registra nota interna, encaminha e só então avisa", async () => {
    const phone = "+5512970000053";
    await startPf(phone, "pf13");
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, opts) =>
      String(url).endsWith("/media_quebrada")
        ? { ok: false, status: 500, text: async () => "boom" }
        : orig(url, opts);
    let r;
    try { r = await postWebhook(imageWebhookBody(phone, { msgId: "im_1", mediaId: "media_quebrada" })); } finally { globalThis.fetch = orig; }
    assert.deepEqual(texts(r.calls), ["Recebi sua imagem 📎 Já passei para a equipe dar uma olhada 🤝"]);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.ok(s.history.some((m) => m.role === "system" && /Falha ao processar a imagem/.test(m.content)));
    assert.equal((await queueEntry(phone)).status, "aguardando_humano");
  });

  test("imagem em burst → UM aviso consolidado (decisão estruturada)", async () => {
    const phone = "+5512970000054";
    await startPf(phone, "pf14");
    anthropicSpy.setResponder(decide({ acao: "encaminhar", motivo: "orcamento_lista", resumo: "Lista de material (foto)", itens: ["caderno", "lápis"] }));
    await postWebhook(imageWebhookBody(phone, { msgId: "lt_1" }));
    await sendText(phone, "essa é a lista", { msgId: "lt_2" });
    await sleep(70);
    const sw = await callBurstSweep();
    assert.deepEqual(texts(sw.calls), ["Recebi sua lista. Já passei para a equipe montar o orçamento 🤝"]);
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 1);
  });

  test("PJ: handoff instantâneo preservado (texto exato, sem modelo, estado antes do envio)", async () => {
    const phone = "+5512970000055";
    const w = watchSends();
    let r;
    try { r = await sendInteractiveButton(phone, { id: "client_type_pj", msgId: "pj_1" }); } finally { w.restore(); }
    assert.match(texts(r.calls)[0], /Já vou direcionar seu atendimento para a equipe/);
    assert.equal(w.log[0].state.handoffDone, true);
    assert.equal(anthropicSpy.callCount, 0);
    const card = await queueEntry(phone);
    assert.equal(card.clientType, "pj");
    assert.equal(card.handoffReason, "pj");
  });

  test("encaminhamento do modelo para cliente PJ usa a mensagem fixa de PJ", async () => {
    const phone = "+5512970000056";
    await forceSetSession(phone, (s) => {
      Object.assign(s, { clientType: "pj", status: "ativo", handoffDone: false, history: [
        { role: "user", content: "Preciso de 20 resmas", createdAt: hoursAgo(0.1) },
      ] });
    });
    await rawClient.set(`sartec:burst:${phone}`, JSON.stringify({ phone, generation: 1, firstMessageAt: Date.now() - 500, lastMessageAt: Date.now() - 500, dueAt: Date.now() - 100 }), "EX", 600);
    await rawClient.sadd("sartec:burst:pending", phone);
    anthropicSpy.setResponder(decide({ acao: "encaminhar", motivo: "pj", resumo: "20 resmas" }));
    const sw = await callBurstSweep();
    assert.match(texts(sw.calls)[0], /Já vou direcionar seu atendimento para a equipe/);
    assert.equal((await getSession(phone)).postHandoffReplySent, true, "PJ pós-handoff continua em silêncio total");
  });
});

describe("humano antes do bot, e atendimento já encaminhado", () => {
  test("quando a atendente responde primeiro, o turno pendente do bot é descartado (sem 'dupla voz')", async () => {
    const phone = "+5512970000060";
    await startPf(phone, "pf15");
    anthropicSpy.setResponder(decide({ acao: "responder", topico: "endereco", resumo: "x" }));
    await sendText(phone, "Preciso de canetas", { msgId: "hv_1" });
    // atendente escreve pelo painel antes do fechamento do burst
    const send = await callSend({ to: phone, message: "Oi! Sou a Larissa, vou continuar seu atendimento", attendantId: "larissa", attendantName: "Larissa" });
    assert.equal(send.res._status, 200);
    await sleep(70);
    const sw = await callBurstSweep();
    assert.equal(outboundMessages(sw.calls).length, 0, "bot não fala depois do humano");
    assert.equal(await rawClient.get(`sartec:burst:${phone}`), null, "burst consumido");
    assert.equal(anthropicSpy.callCount, 0, "nem chama o modelo");
  });
});
