// Alerta de falha de template: status HISTÓRICO de entrega × pendência operacional ATIVA.
//
// Caso real (02/12/2026): um retomar_atendimento_v1 recusado pela Meta em 28/09 (código 131042) deixava o card
// vermelho para sempre, mesmo com a conversa funcionando. Dados SINTÉTICOS; Redis/Meta/Anthropic são fakes.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  rawClient, getSession, forceSetSession, callQueue, callConversations, callMetrics, callSendTemplate,
  callResolve, postWebhook, sendText, invoke, newAuthHeaders, REPO,
} from "./helpers/harness.js";
import {
  DELIVERY_RANK, applyStatusToMessage, applyTemplateSessionStatus, deriveTemplateFailure,
  isCurrentTemplate, isTemplateMessage, resolveTemplateType,
} from "../lib/template-delivery.js";

const { default: conversationHandler } = await import(pathToFileURL(path.join(REPO, "api", "conversation.js")).href);

const MIN = 60 * 1000;
const iso = (minAgo) => new Date(Date.now() - minAgo * MIN).toISOString();
const sec = (minAgo) => Math.floor((Date.now() - minAgo * MIN) / 1000);
const META_ERR = [{ code: 131042, title: "Business eligibility payment issue", message: "payment issue", error_data: { details: "Business eligibility payment issue" } }];

function statusBody(phone, msgId, status, tsSec, errors) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "waba", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: "1234567890" },
      statuses: [{ id: msgId, status, timestamp: String(tsSec), recipient_id: phone, ...(errors ? { errors } : {}) }],
    } }] }],
  };
}
const status = (phone, id, st, minAgo, errors) => postWebhook(statusBody(phone, id, st, sec(minAgo), errors));

const tplMsg = (id, type, minAgo, st = "accepted", name = "retomar_atendimento_v1") => ({
  role: "system", content: "Template enviado", messageType: "template", templateType: type, templateName: name,
  sentByTemplate: true, metaMessageId: id, createdAt: iso(minAgo), deliveryStatus: st, deliveryStatusAt: iso(minAgo),
});
const humanMsg = (id, minAgo, st) => ({
  role: "assistant", content: "msg", sentByHuman: true, metaMessageId: id, createdAt: iso(minAgo),
  ...(st ? { deliveryStatus: st, deliveryStatusAt: iso(minAgo) } : {}),
});
const userMsg = (minAgo) => ({ role: "user", content: "oi", createdAt: iso(minAgo) });

// Sessão aberta com o último template já marcado como falho há `failedMinAgo` minutos.
function failedSession(over = {}, { type = "attendance_resume", failedMinAgo = 600, id = "wamid_t1" } = {}) {
  return {
    clientName: "Cliente Teste", clientType: "pf", status: "aguardando_humano", pipelineStatus: "confirmado",
    handoffDone: true, priorityManual: "media", lastActivityAt: iso(1),
    lastUserMessageAt: iso(failedMinAgo + 60), windowExpiresAt: iso(failedMinAgo - 1380),
    lastTemplateType: type, lastTemplateName: "retomar_atendimento_v1", lastTemplateMessageId: id,
    lastTemplateDeliveryStatus: "failed", lastTemplateStatusAt: iso(failedMinAgo),
    lastTemplateError: { code: 131042, title: "Business eligibility payment issue", message: null, details: null },
    history: [
      { ...tplMsg(id, type, failedMinAgo, "failed"), deliveryError: "Business eligibility payment issue" },
      { role: "system", messageType: "template_status", templateStatus: "failed", relatedMessageId: id, templateType: type, content: "Falha", createdAt: iso(failedMinAgo) },
    ],
    ...over,
  };
}

const q = async (phone) => (await callQueue()).conversations.find((c) => c.phone === phone);

// Isola cada teste: apaga as chaves sartec:* do Redis fake.
beforeEach(async () => {
  const [, keys] = await rawClient.scan("0", "MATCH", "sartec:*", "COUNT", 1000);
  if (keys.length) await rawClient.del(...keys);
});

// ─────────────────────────────────────────────────────────────────────────────
describe("deriveTemplateFailure — pendência operacional derivada (função pura)", () => {
  test("sem falha: nada é histórico nem ativo", () => {
    for (const s of [null, {}, { lastTemplateDeliveryStatus: "read" }, { lastTemplateDeliveryStatus: "accepted" }]) {
      const d = deriveTemplateFailure(s);
      assert.equal(d.templateFailureActive, false);
      assert.equal(d.templateFailureHistorical, false);
    }
  });

  test("retomada falhou e nada aconteceu depois: pendência ATIVA (não mascara falha real)", () => {
    const d = deriveTemplateFailure(failedSession());
    assert.deepEqual([d.templateFailureHistorical, d.templateFailureActive, d.templateFailureResolvedBy], [true, true, null]);
  });

  test("retomada falhou e o cliente respondeu depois: superada por client_replied, histórico preservado", () => {
    const s = failedSession({ lastUserMessageAt: iso(10) });
    const d = deriveTemplateFailure(s);
    assert.deepEqual([d.templateFailureHistorical, d.templateFailureActive, d.templateFailureResolvedBy], [true, false, "client_replied"]);
    assert.ok(d.templateFailureResolvedAt);
    assert.equal(s.lastTemplateDeliveryStatus, "failed", "a função não altera a sessão");
  });

  test("retomada falhou e mensagem da equipe foi ENTREGUE/LIDA depois: superada por message_delivered", () => {
    for (const st of ["delivered", "read"]) {
      const s = failedSession();
      s.history.push(humanMsg("wamid_h1", 300, st));
      const d = deriveTemplateFailure(s);
      assert.deepEqual([d.templateFailureActive, d.templateFailureResolvedBy], [false, "message_delivered"], st);
    }
  });

  test("mensagem posterior apenas enviada/aceita/falha NÃO prova recuperação", () => {
    for (const st of ["sent", "accepted", "failed", undefined]) {
      const s = failedSession();
      s.history.push(humanMsg("wamid_h1", 300, st));
      assert.equal(deriveTemplateFailure(s).templateFailureActive, true, String(st));
    }
  });

  test("eventos ANTERIORES à falha não a superam (mensagem do cliente e entrega antes)", () => {
    const s = failedSession({ lastUserMessageAt: iso(900) });
    s.history.unshift(userMsg(900), humanMsg("wamid_old", 800, "read"));
    assert.equal(deriveTemplateFailure(s).templateFailureActive, true);
  });

  test("template de CONTEÚDO (orçamento/prospecção): resposta do cliente ou entrega de outra mensagem não substitui o conteúdo", () => {
    for (const type of ["budget_update", "pj_prospecting"]) {
      const s = failedSession({ lastUserMessageAt: iso(10) }, { type });
      s.history.push(humanMsg("wamid_h1", 300, "read"));
      const d = deriveTemplateFailure(s);
      assert.equal(d.templateFailureActive, true, type);
      assert.equal(d.templateFailureHistorical, true);
    }
  });

  test("sessão legada: lastTemplateType zerado pelo novo ciclo — tipo vem da mensagem de origem (forma do caso Adriana)", () => {
    const s = failedSession({ lastTemplateType: null, lastUserMessageAt: iso(10) });
    assert.equal(resolveTemplateType(s, s.history[0]), "attendance_resume");
    assert.equal(deriveTemplateFailure(s).templateFailureResolvedBy, "client_replied");
  });

  test("sessão legada: sem tipo em lugar nenhum, o nome do template (retomar_atendimento*) identifica a retomada", () => {
    const s = failedSession({ lastTemplateType: null, lastUserMessageAt: iso(10) });
    delete s.history[0].templateType;
    assert.equal(deriveTemplateFailure(s).templateFailureActive, false);
  });

  test("sessão legada: tipo irreconhecível ou nome desconhecido — sem prova, a falha segue ativa", () => {
    const s = failedSession({ lastTemplateType: null, lastTemplateName: "outro_template", lastUserMessageAt: iso(10) });
    s.history = [];
    assert.equal(deriveTemplateFailure(s).templateFailureActive, true);
  });

  test("sessão legada sem lastTemplateStatusAt: usa a data da mensagem de origem; sem nenhuma data, segue ativa", () => {
    const s = failedSession({ lastUserMessageAt: iso(10) });
    delete s.lastTemplateStatusAt;
    assert.equal(deriveTemplateFailure(s).templateFailureActive, false);
    const bare = failedSession({ lastUserMessageAt: iso(10) });
    delete bare.lastTemplateStatusAt;
    bare.history = [];
    assert.equal(deriveTemplateFailure(bare).templateFailureActive, true);
  });

  test("histórico aparado: a resposta do cliente é lida de lastUserMessageAt; entrega sem deliveryStatusAt usa createdAt", () => {
    const a = failedSession({ lastUserMessageAt: iso(5), history: [] });
    assert.equal(deriveTemplateFailure(a).templateFailureResolvedBy, "client_replied");
    const b = failedSession();
    b.history.push({ ...humanMsg("wamid_h1", 300), deliveryStatus: "delivered" });
    assert.equal(deriveTemplateFailure(b).templateFailureResolvedBy, "message_delivered");
  });

  test("notas internas, eventos de status e a própria mensagem que falhou não contam como recuperação", () => {
    const s = failedSession();
    s.history.push(
      { role: "system", messageType: "internal_note", content: "n", createdAt: iso(100), deliveryStatus: "delivered" },
      { role: "system", messageType: "template_status", templateStatus: "failed", relatedMessageId: "wamid_t1", createdAt: iso(100) },
    );
    assert.equal(deriveTemplateFailure(s).templateFailureActive, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("transições de status — regras explícitas (função pura)", () => {
  test("mensagem: não rebaixa, é idempotente, failed nunca sobrescreve delivered/read", () => {
    const m = { deliveryStatus: "read" };
    assert.equal(applyStatusToMessage(m, "delivered", "t", null), false);
    assert.equal(applyStatusToMessage(m, "failed", "t", META_ERR), false);
    assert.equal(m.deliveryStatus, "read");
    const d = { deliveryStatus: "delivered" };
    assert.equal(applyStatusToMessage(d, "delivered", "t", null), false, "duplicado");
    assert.equal(applyStatusToMessage(d, "failed", "t", META_ERR), false);
    assert.equal(d.deliveryStatus, "delivered");
  });

  test("mensagem: failed é terminal para sent/accepted atrasados; delivered/read depois de failed revertem (prova de entrega)", () => {
    const m = { deliveryStatus: "sent" };
    assert.equal(applyStatusToMessage(m, "failed", "t1", META_ERR), true);
    assert.equal(m.deliveryError, "Business eligibility payment issue");
    assert.equal(applyStatusToMessage(m, "failed", "t1", META_ERR), false, "failed duplicado");
    assert.equal(applyStatusToMessage(m, "sent", "t0", null), false, "sent atrasado");
    assert.equal(applyStatusToMessage(m, "accepted", "t0", null), false);
    assert.equal(m.deliveryStatus, "failed");
    assert.equal(applyStatusToMessage(m, "delivered", "t2", null), true);
    assert.deepEqual([m.deliveryStatus, m.deliveryError], ["delivered", null]);
  });

  test("status desconhecido é ignorado", () => {
    assert.equal(applyStatusToMessage({ deliveryStatus: "sent" }, "deleted", "t", null), false);
  });

  test("sessão: evento de template ANTIGO não sobrescreve o template mais recente", () => {
    const s = { lastTemplateMessageId: "new", lastTemplateDeliveryStatus: "delivered", lastTemplateStatusAt: "T", lastTemplateError: null, history: [tplMsg("old", "attendance_resume", 900), tplMsg("new", "attendance_resume", 10)] };
    assert.equal(applyTemplateSessionStatus(s, s.history[0], "old", "failed", "T0", META_ERR), false);
    assert.deepEqual([s.lastTemplateDeliveryStatus, s.lastTemplateStatusAt, s.lastTemplateError], ["delivered", "T", null]);
  });

  test("sessão: failed do template atual libera a espera; depois de delivered/read não regride", () => {
    const s = { lastTemplateMessageId: "t", lastTemplateDeliveryStatus: "sent", templateWaitingReply: true, templateSentAt: "x", history: [tplMsg("t", "attendance_resume", 5)] };
    assert.equal(applyTemplateSessionStatus(s, s.history[0], "t", "failed", "T1", META_ERR), true);
    assert.deepEqual([s.lastTemplateDeliveryStatus, s.templateWaitingReply, s.templateSentAt, s.lastTemplateError.code], ["failed", false, null, 131042]);
    assert.equal(applyTemplateSessionStatus(s, s.history[0], "t", "failed", "T2", META_ERR), false, "duplicado");
    const ok = { lastTemplateMessageId: "t", lastTemplateDeliveryStatus: "read", history: [tplMsg("t", "attendance_resume", 5)] };
    assert.equal(applyTemplateSessionStatus(ok, ok.history[0], "t", "failed", "T3", META_ERR), false);
    assert.equal(ok.lastTemplateDeliveryStatus, "read");
  });

  test("sessão: sem histórico (msg=null) só vale se for o lastTemplateMessageId", () => {
    const s = { lastTemplateMessageId: "t", lastTemplateDeliveryStatus: "accepted", history: [] };
    assert.equal(applyTemplateSessionStatus(s, null, "other", "failed", "T", META_ERR), false);
    assert.equal(applyTemplateSessionStatus(s, null, "t", "failed", "T", META_ERR), true);
  });

  test("sessão legada sem lastTemplateMessageId: só o template mais recente do histórico é o atual", () => {
    const s = { lastTemplateDeliveryStatus: "accepted", history: [tplMsg("old", "attendance_resume", 900), tplMsg("new", "attendance_resume", 10)] };
    assert.equal(isCurrentTemplate(s, "new"), true);
    assert.equal(isCurrentTemplate(s, "old"), false);
    assert.equal(applyTemplateSessionStatus(s, s.history[0], "old", "failed", "T", META_ERR), false);
  });

  test("mensagem que NÃO é template (ex.: botões interativos do agente, avaliação do pós-venda) não toca o estado de template", () => {
    const s = { lastTemplateMessageId: "b", lastTemplateDeliveryStatus: "delivered", history: [] };
    for (const msg of [{ messageType: "interactive_buttons", metaMessageId: "b" }, { messageType: "template", sentByTemplate: true, postSaleReview: true, metaMessageId: "b" }]) {
      assert.equal(isTemplateMessage(msg), false);
      assert.equal(applyTemplateSessionStatus(s, msg, "b", "failed", "T", META_ERR), false);
    }
    assert.equal(s.lastTemplateDeliveryStatus, "delivered");
  });

  test("ranking exposto é o mesmo usado pelo webhook (pendentes)", () => {
    assert.deepEqual(DELIVERY_RANK, { accepted: 0, sent: 1, delivered: 2, read: 3 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("webhook de status → APIs (Kanban, Conversas, chat, métricas)", () => {
  test("caso Adriana: falha antiga + atendimento reaberto pelo cliente — card volta ao normal, falha continua registrada", async () => {
    const phone = "5512990000001";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({ lastUserMessageAt: iso(5), windowExpiresAt: iso(-1435) }, { failedMinAgo: 90000 })));
    const c = await q(phone);
    assert.equal(c.templateFailureActive, false);
    assert.equal(c.templateFailureHistorical, true);
    assert.equal(c.templateFailureResolvedBy, "client_replied");
    // histórico preservado nas APIs
    assert.equal(c.lastTemplateDeliveryStatus, "failed");
    assert.equal(c.lastTemplateError.code, 131042);
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.deliveryStatus === "failed").length, 1);
    assert.equal(s.history.filter((m) => m.messageType === "template_status").length, 1);
  });

  test("falha nova (webhook) → pendência ativa; cliente escreve → superada; estágio, prioridade manual e histórico intactos", async () => {
    const phone = "5512990000002";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientName: "Cliente Teste", clientType: "pf", status: "aguardando_humano", pipelineStatus: "confirmado", priorityManual: "alta",
      handoffDone: true, lastActivityAt: iso(1), lastUserMessageAt: iso(3000), windowExpiresAt: iso(1500),
      lastTemplateType: "attendance_resume", lastTemplateName: "retomar_atendimento_v1", lastTemplateMessageId: "wamid_t1",
      lastTemplateDeliveryStatus: "accepted", lastTemplateStatusAt: iso(20), templateWaitingReply: true, templateSentAt: iso(20),
      history: [tplMsg("wamid_t1", "attendance_resume", 20)],
    }));
    await status(phone, "wamid_t1", "failed", 19, META_ERR);
    let c = await q(phone);
    assert.deepEqual([c.templateFailureActive, c.lastTemplateDeliveryStatus, c.lastTemplateError.code], [true, "failed", 131042]);

    await sendText(phone, "voltei, tudo bem?");
    c = await q(phone);
    assert.deepEqual([c.templateFailureActive, c.templateFailureHistorical, c.templateFailureResolvedBy], [false, true, "client_replied"]);
    assert.equal(c.lastTemplateDeliveryStatus, "failed", "o status histórico não é reescrito");
    const s = await getSession(phone);
    assert.equal(s.pipelineStatus, "confirmado");
    assert.equal(s.priorityManual, "alta");
    assert.equal(s.history.filter((m) => m.messageType === "template_status").length, 1);
    assert.equal(s.history.find((m) => m.metaMessageId === "wamid_t1").deliveryStatus, "failed");
  });

  test("webhook duplicado de failed: um único evento no histórico e estado idêntico", async () => {
    const phone = "5512990000003";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({ lastTemplateDeliveryStatus: "accepted", lastTemplateError: null, history: [tplMsg("wamid_t1", "attendance_resume", 20)] }, { failedMinAgo: 20 })));
    await status(phone, "wamid_t1", "failed", 19, META_ERR);
    const first = await getSession(phone);
    await status(phone, "wamid_t1", "failed", 19, META_ERR);
    await status(phone, "wamid_t1", "failed", 18, META_ERR);
    const again = await getSession(phone);
    assert.equal(again.history.filter((m) => m.messageType === "template_status").length, 1);
    assert.equal(again.lastTemplateStatusAt, first.lastTemplateStatusAt);
    assert.equal(again.history.length, first.history.length);
  });

  test("failed fora de ordem DEPOIS de delivered/read do mesmo template: não regride", async () => {
    const phone = "5512990000004";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientName: "C", clientType: "pf", status: "aguardando_humano", pipelineStatus: "novo", lastActivityAt: iso(1),
      lastTemplateType: "attendance_resume", lastTemplateName: "retomar_atendimento_v1", lastTemplateMessageId: "wamid_t1",
      lastTemplateDeliveryStatus: "accepted", lastTemplateStatusAt: iso(30), history: [tplMsg("wamid_t1", "attendance_resume", 30)],
    }));
    await status(phone, "wamid_t1", "delivered", 29);
    await status(phone, "wamid_t1", "read", 28);
    await status(phone, "wamid_t1", "failed", 27, META_ERR);
    await status(phone, "wamid_t1", "delivered", 26);
    const s = await getSession(phone);
    assert.equal(s.lastTemplateDeliveryStatus, "read");
    assert.equal(s.history[0].deliveryStatus, "read");
    assert.equal(s.history.filter((m) => m.messageType === "template_status").length, 0);
    assert.equal((await q(phone)).templateFailureActive, false);
  });

  test("múltiplos templates: falha tardia do ANTIGO não derruba o novo; o antigo fica registrado como falho", async () => {
    const phone = "5512990000005";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientName: "C", clientType: "pf", status: "aguardando_humano", pipelineStatus: "novo", lastActivityAt: iso(1),
      lastTemplateType: "attendance_resume", lastTemplateName: "retomar_atendimento_v1", lastTemplateMessageId: "wamid_new",
      lastTemplateDeliveryStatus: "delivered", lastTemplateStatusAt: iso(9), lastTemplateError: null,
      history: [tplMsg("wamid_old", "attendance_resume", 600), tplMsg("wamid_new", "attendance_resume", 10, "delivered")],
    }));
    await status(phone, "wamid_old", "failed", 5, META_ERR);
    const s = await getSession(phone);
    assert.deepEqual([s.lastTemplateDeliveryStatus, s.lastTemplateMessageId, s.lastTemplateError], ["delivered", "wamid_new", null]);
    assert.equal(s.history.find((m) => m.metaMessageId === "wamid_old").deliveryStatus, "failed", "falha antiga preservada na mensagem");
    assert.equal(s.history.filter((m) => m.messageType === "template_status" && m.relatedMessageId === "wamid_old").length, 1);
    const c = await q(phone);
    assert.equal(c.templateFailureHistorical, false);
    assert.equal(c.templateFailureActive, false);
  });

  test("múltiplos templates: resposta do cliente supera a 1ª falha, mas uma 2ª falha (posterior) volta a ser pendência", async () => {
    const phone = "5512990000006";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({ lastUserMessageAt: iso(400) }, { failedMinAgo: 600, id: "wamid_t1" })));
    assert.equal((await q(phone)).templateFailureActive, false, "1ª falha superada pela resposta");
    await forceSetSession(phone, (s) => {
      s.lastTemplateMessageId = "wamid_t2"; s.lastTemplateDeliveryStatus = "accepted"; s.lastTemplateError = null; s.lastTemplateStatusAt = iso(15);
      s.history.push(tplMsg("wamid_t2", "attendance_resume", 15));
    });
    await status(phone, "wamid_t2", "failed", 14, META_ERR);
    const c = await q(phone);
    assert.deepEqual([c.templateFailureActive, c.templateFailureResolvedBy], [true, null]);
  });

  test("mensagem humana posterior entregue (webhook) supera a falha da retomada", async () => {
    const phone = "5512990000007";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({}, { failedMinAgo: 60 })));
    assert.equal((await q(phone)).templateFailureActive, true);
    await forceSetSession(phone, (s) => s.history.push(humanMsg("wamid_h1", 30, "sent")));
    assert.equal((await q(phone)).templateFailureActive, true, "apenas enviada não basta");
    await status(phone, "wamid_h1", "delivered", 29);
    const c = await q(phone);
    assert.deepEqual([c.templateFailureActive, c.templateFailureResolvedBy], [false, "message_delivered"]);
    assert.equal(c.lastTemplateDeliveryStatus, "failed");
  });

  test("falha de mensagem NORMAL (não-template) não gera alerta de template", async () => {
    const phone = "5512990000008";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientName: "C", clientType: "pf", status: "aguardando_humano", pipelineStatus: "novo", lastActivityAt: iso(1),
      history: [humanMsg("wamid_h1", 10, "sent")],
    }));
    await status(phone, "wamid_h1", "failed", 9, META_ERR);
    const c = await q(phone);
    assert.equal(c.templateFailureHistorical, false);
    assert.equal(c.templateFailureActive, false);
  });

  test("reabertura: conversa resolvida com falha antiga e novo contato do cliente — alerta inativo", async () => {
    const phone = "5512990000009";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({ status: "resolvido", resolvedAt: iso(500), lastUserMessageAt: iso(2000), windowExpiresAt: iso(560) }, { failedMinAgo: 3000 })));
    await sendText(phone, "bom dia, preciso de outra coisa");
    const c = await q(phone);
    assert.ok(c, "card reaparece na fila");
    assert.equal(c.status === "resolvido", false);
    assert.equal(c.templateFailureActive, false);
    assert.equal(c.templateFailureHistorical, true);
  });

  test("sessão legada com metadados incompletos não quebra as APIs", async () => {
    const phone = "5512990000010";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientName: "Legado", clientType: "pf", status: "aguardando_humano", pipelineStatus: "novo", lastActivityAt: iso(1),
      lastTemplateDeliveryStatus: "failed", lastTemplateError: "erro antigo em texto", history: [userMsg(500)],
    }));
    const c = await q(phone);
    assert.deepEqual([c.templateFailureHistorical, c.templateFailureActive], [true, true], "sem datas nem tipo: sem prova, segue ativa");
    const list = await callConversations();
    assert.ok(JSON.stringify(list).includes(phone));
  });

  test("aba Conversas e chat (/api/conversation) expõem o mesmo estado derivado", async () => {
    const phone = "5512990000011";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({ lastUserMessageAt: iso(5) })));
    const conv = (await callConversations()).conversations.find((c) => c.phone === phone);
    assert.deepEqual([conv.templateFailureActive, conv.templateFailureResolvedBy, conv.lastTemplateDeliveryStatus], [false, "client_replied", "failed"]);
    const res = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } });
    assert.deepEqual([res._body.templateFailureActive, res._body.templateFailureHistorical, res._body.lastTemplateDeliveryStatus], [false, true, "failed"]);
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({}, { failedMinAgo: 10 })));
    const res2 = await invoke(conversationHandler, { method: "GET", headers: await newAuthHeaders(), query: { phone } });
    assert.equal(res2._body.templateFailureActive, true);
  });

  test("métricas: o alerta 'Template falhou' conta só pendência ativa em atendimento aberto; o histórico segue em failedTemplatesCount", async () => {
    await forceSetSession("5512990000012", (s) => Object.assign(s, failedSession({ lastUserMessageAt: iso(5) })));                       // superada
    await forceSetSession("5512990000013", (s) => Object.assign(s, failedSession({}, { failedMinAgo: 30 })));                            // ativa
    await forceSetSession("5512990000014", (s) => Object.assign(s, failedSession({ status: "resolvido", resolvedAt: iso(20) })));        // resolvida
    const m = await callMetrics();
    assert.equal(m.alerts.failedTemplate, 1);
    assert.equal(m.summary.failedTemplatesCount, 3, "histórico: as 3 falhas seguem contadas");
  });

  test("resolver o atendimento esconde o alerta sem apagar o registro", async () => {
    const phone = "5512990000015";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({}, { failedMinAgo: 30 })));
    await callResolve(phone);
    const s = await getSession(phone);
    assert.equal(s.lastTemplateDeliveryStatus, "failed");
    assert.equal(s.history.filter((m) => m.deliveryStatus === "failed").length, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("send-template — corrida: a Meta responde antes da gravação", () => {
  test("failed que chegou ANTES de markTemplateSent é aplicado à sessão (a falha não se perde)", async () => {
    const phone = "5512990000020";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientName: "C", clientType: "pf", status: "aguardando_humano", pipelineStatus: "novo", lastActivityAt: iso(1), history: [],
      lastUserMessageAt: iso(3000), windowExpiresAt: iso(1500),
    }));
    // o fake da Meta devolve "wamid_out_<n>"; com 1 chamada de fetch o id é wamid_out_1
    await rawClient.set("sartec:pending_status:wamid_out_1", JSON.stringify({
      status: "failed", deliveryStatusAt: iso(0), deliveryError: "Business eligibility payment issue",
      error: { code: 131042, title: "Business eligibility payment issue", message: null, details: null },
    }), "EX", 300);
    const { res } = await callSendTemplate({ to: phone, templateType: "attendance_resume", variables: ["Maria"] });
    assert.equal(res._body.success, true);
    const s = await getSession(phone);
    assert.equal(s.lastTemplateMessageId, "wamid_out_1");
    assert.equal(s.lastTemplateDeliveryStatus, "failed");
    assert.equal(s.lastTemplateError.code, 131042);
    assert.equal(s.templateWaitingReply, false);
    assert.equal(s.history.filter((m) => m.messageType === "template_status").length, 1);
    assert.equal(await rawClient.get("sartec:pending_status:wamid_out_1"), null, "pendente consumido");
  });

  test("novo envio bem-sucedido troca o status para 'accepted' e a pendência antiga deixa de ser ativa", async () => {
    const phone = "5512990000021";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({}, { failedMinAgo: 60 })));
    assert.equal((await q(phone)).templateFailureActive, true);
    await callSendTemplate({ to: phone, templateType: "attendance_resume", variables: ["Maria"] });
    const c = await q(phone);
    assert.deepEqual([c.lastTemplateDeliveryStatus, c.templateFailureActive, c.templateFailureHistorical], ["accepted", false, false]);
    const s = await getSession(phone);
    assert.equal(s.history.find((m) => m.metaMessageId === "wamid_t1").deliveryStatus, "failed", "o template antigo continua registrado como falho");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("painel (Kanban PF/PJ, Conversas, chat, PWA) — uso do campo derivado", () => {
  const html = fs.readFileSync(path.join(REPO, "painel", "index.html"), "utf8");

  test("o card e a barra do chat usam isTemplateFailureActive (com fallback para respostas antigas da API)", () => {
    assert.match(html, /const isTemplateFailed = !isResolved && isTemplateFailureActive\(c\);/);
    assert.match(html, /\} else if \(isTemplateFailureActive\(data\)\) \{/);
    assert.match(html, /function isTemplateFailureActive\(c\) \{\s*if \(typeof c\.templateFailureActive === "boolean"\) return c\.templateFailureActive;\s*return c\.lastTemplateDeliveryStatus === "failed";/);
    assert.doesNotMatch(html, /const isTemplateFailed = !isResolved && c\.lastTemplateDeliveryStatus === "failed"/);
  });

  test("reenviar o template limpa o alerta otimisticamente (card e barra de janela)", () => {
    assert.match(html, /conv\.templateFailureActive\s*= false;/);
    assert.match(html, /templateFailureActive:\s*false,/);
  });

  test("a classe vermelha, o selo e o botão só dependem de isTemplateFailed (cor do estágio volta quando é falso)", () => {
    assert.match(html, /if \(isTemplateFailed\) cls \+= " template-failed";/);
    assert.match(html, /isTemplateFailed \? "Abrir · falha no envio →"/);
  });

  test("o PWA recebe o painel pela rede primeiro (o service worker não congela uma versão antiga do alerta)", () => {
    const sw = fs.readFileSync(path.join(REPO, "painel", "sw.js"), "utf8");
    assert.match(sw, /network-first/i);
  });

  test("o script principal continua sintaticamente válido", () => {
    const marker = html.indexOf("// ║  AUTENTICAÇÃO");
    const start = html.lastIndexOf("<script>", marker) + "<script>".length;
    const end = html.lastIndexOf("</script>");
    assert.doesNotThrow(() => new Function(html.slice(start, end)));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("compatibilidade com dual-write / Gate G", () => {
  test("o campo derivado NÃO é gravado na sessão (nada novo para o mapper tratar)", async () => {
    const phone = "5512990000030";
    await forceSetSession(phone, (s) => Object.assign(s, failedSession({ lastUserMessageAt: iso(5) })));
    await q(phone);
    await status(phone, "wamid_t1", "read", 1);
    const s = await getSession(phone);
    for (const k of Object.keys(s)) assert.doesNotMatch(k, /^templateFailure/);
  });

  test("a lib compartilhada não faz I/O nem importa Redis/Supabase", () => {
    const src = fs.readFileSync(path.join(REPO, "lib", "template-delivery.js"), "utf8");
    assert.doesNotMatch(src, /^\s*import\b/m);
  });
});
