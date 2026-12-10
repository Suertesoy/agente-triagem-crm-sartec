// V2.1.2 — refinamentos operacionais (volta às aulas). Dados SINTÉTICOS.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { STATIC_SYSTEM_PROMPT, PROMPT_VERSION } from "../lib/agent/v2/prompt.js";

describe("abertura da conversa (prompt V2)", () => {
  test("versão do prompt registrada", () => {
    assert.equal(PROMPT_VERSION, "v2.1.3");
  });

  test("abertura curta, sem enumerar possibilidades, sem repetir a pergunta quando o pedido já veio", () => {
    const p = STATIC_SYSTEM_PROMPT;
    assert.match(p, /Abertura da conversa/);
    assert.match(p, /pergunta curta e natural/);
    assert.match(p, /não liste o que a pessoa pode mandar/);
    assert.match(p, /não pergunte de novo como pode ajudar/);
    assert.match(p, /Cliente recorrente segue a mesma regra/);
  });

  test("o prompt continua estático (sem data/hora), para o cache das instruções", () => {
    assert.doesNotMatch(STATIC_SYSTEM_PROMPT, /\b20\d\d-\d\d-\d\d\b/);
  });
});

// ── Painel: cards sem resumo e rodapé responsivo pela largura do card ─────────
import { readFileSync } from "node:fs";
const PANEL = readFileSync(new URL("../painel/index.html", import.meta.url), "utf8");
const buildCardSrc = PANEL.slice(PANEL.indexOf("function buildCard("), PANEL.indexOf("function ", PANEL.indexOf("function buildCard(") + 20));

describe("cards do Kanban", () => {
  test("sem resumo textual, sem botão de expansão e sem corpo expandido no card", () => {
    assert.doesNotMatch(buildCardSrc, /card-zone-mid|card-summary-toggle|toggleCardSummary|buildExpandBody|card-summary-expanded/);
    assert.doesNotMatch(PANEL, /_summaryExpanded|\.card-summary-toggle/);
  });

  test("preserva nome, selos/tags, categoria, PF/PJ, janela e Finalizar", () => {
    for (const piece of ["card-name", "card-badges", "badge-tag", "badge-em-triagem", "demand-select", "pf-pj-toggle", "card-footer-timer", "btn-resolve-inline", "CARD_COLOR_CLASS"]) {
      assert.ok(buildCardSrc.includes(piece), `card mantém ${piece}`);
    }
  });

  test("briefing da conversa continua no painel", () => {
    assert.match(PANEL, /function buildBriefingHTML\(/);
    assert.match(PANEL, /function maybeShowBriefingPopup\(/);
  });

  test("rodapé usa container query (largura do card): Finalizar desce centralizado", () => {
    assert.match(PANEL, /\.card-zone-footer \{ container-type: inline-size; container-name: card-footer; \}/);
    const cq = PANEL.slice(PANEL.indexOf("@container card-footer"));
    assert.match(cq.slice(0, 700), /btn-resolve-inline \{[^}]*grid-row: 2;[^}]*justify-self: center;/);
  });
});

// ── Almoço PJ: aviso operacional pelo painel atual, sem IA ────────────────────
import { beforeEach, after } from "node:test";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, sendText, sendAudio, sendInteractiveButton,
  callBurstSweep, getSession, forceSetSession, EXPECTED_LUNCH_REPLY,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME } from "../lib/agent/v2/tool.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sentBodies = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const turn = (over = {}) => ({
  intencao: "outro", perfil: "desconhecido", categoria: "cliente",
  sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
  acao: "nenhuma", motivo: "nenhum", prioridade: "normal", responder: true, resposta: "",
  fatos_usados: [], resumo_interno: "resumo de teste", itens: [], ...over,
});
const agentCalls = () => anthropicSpy.calls;
function script(...turns) {
  const queue = [...turns];
  const seen = [];
  anthropicSpy.setResponder(async (params) => {
    if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
    seen.push(params);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return { content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: completeTurn(next) }], usage: { input_tokens: 10, output_tokens: 10 }, stop_reason: "tool_use" };
  });
  return seen;
}
let lunchSeq = 0;
async function setLunch(enabled) {
  lunchSeq++;
  await rawClient.set("sartec:settings:pjLunchMode", JSON.stringify({ enabled, updatedAt: new Date(Date.now() + lunchSeq).toISOString() }));
}
// PF de lista escolar transferida pelo toggle para o painel PJ (clientType = "pj").
async function seedPjPanel(phone, { stage = "em_cotacao", human = false, handoff = true, extra = {} } = {}) {
  await forceSetSession(phone, (s) => Object.assign(s, {
    clientType: "pj", demandType: "lista", pipelineStatus: stage, cardColor: "amarelo",
    ...(handoff ? { handoffDone: true, status: "aguardando_humano", handoffAt: ago(30), handoffReason: "orcamento_lista",
      handoff: { reason: "orcamento_lista", priority: "normal", requestedAt: ago(30) } } : {}),
    ...(human ? { humanOwnership: { assumedAt: ago(10), attendantName: "Atendente Fictícia", cycleId: s.cycleId || null } } : {}),
    briefing: { pedidoAtual: "lista escolar 3º ano", informacoes: ["filha no 3º ano"], pendencias: [], itens: [] },
    currentCycleStartedAt: ago(40), history: [{ role: "user", content: "quero orçar a lista escolar", createdAt: ago(31) }],
    ...extra,
  }));
}

beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  process.env.AGENT_CONVERSATIONAL_V2 = "true";
  process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
});
after(() => {
  for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_MAX_MS"]) delete process.env[k];
});

describe("Almoço PJ", () => {
  test("texto oficial: telefone do balcão, sem mencionar empresas/PJ", () => {
    assert.match(EXPECTED_LUNCH_REPLY, /\(12\) 3934-1666/);
    assert.match(EXPECTED_LUNCH_REPLY, /papelaria continua funcionando normalmente/);
    assert.doesNotMatch(EXPECTED_LUNCH_REPLY, /empresa|jur[ií]dica|\bPJ\b|setor/i);
  });

  test("PF transferida ao painel PJ, sob posse humana: um aviso, sem IA, sem mudar posse/perfil/etapa/cor; mensagem preservada", async () => {
    const phone = "+5512930000001";
    await seedPjPanel(phone, { stage: "proposta_enviada", human: true });
    await setLunch(true);
    const before = await getSession(phone);
    const { calls } = await sendText(phone, "oi, conseguiu ver a lista?", { msgId: "l1" });
    assert.deepEqual(sentBodies(calls), [EXPECTED_LUNCH_REPLY]);
    assert.equal(agentCalls().length, 0, "nenhuma chamada à Anthropic");
    const s = await getSession(phone);
    assert.deepEqual(
      [s.clientType, s.pipelineStatus, s.cardColor, s.demandType, s.handoffDone, s.status, JSON.stringify(s.humanOwnership), JSON.stringify(s.briefing)],
      [before.clientType, before.pipelineStatus, before.cardColor, before.demandType, before.handoffDone, before.status, JSON.stringify(before.humanOwnership), JSON.stringify(before.briefing)],
    );
    assert.ok(s.history.some((m) => m.role === "user" && m.content === "oi, conseguiu ver a lista?"));
    assert.equal(s.history.filter((m) => m.pjLunchAutoReply).length, 1);
  });

  for (const stage of ["novo", "em_cotacao", "proposta_enviada", "confirmado", "entregue"]) {
    test(`etapa PJ "${stage}" (aguardando equipe): aviso, sem IA`, async () => {
      const phone = `+55129300001${stage.length}${stage.charCodeAt(0)}`;
      await seedPjPanel(phone, { stage });
      await setLunch(true);
      const { calls } = await sendText(phone, "alguma novidade?", { msgId: `st-${stage}` });
      assert.deepEqual(sentBodies(calls), [EXPECTED_LUNCH_REPLY]);
      assert.equal(agentCalls().length, 0);
    });
  }

  test("várias mensagens no mesmo almoço: um aviso só; a conversa fica em silêncio e sem IA", async () => {
    const phone = "+5512930000002";
    await seedPjPanel(phone);
    await setLunch(true);
    await sendText(phone, "oi", { msgId: "m1" });
    const c2 = await sendText(phone, "tem novidade?", { msgId: "m2" });
    const c3 = await sendAudio(phone, { msgId: "m3", mediaId: "media_m3" });
    assert.deepEqual(sentBodies(c2.calls), []);
    assert.deepEqual(sentBodies(c3.calls), []);
    assert.equal(agentCalls().length, 0);
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.pjLunchAutoReply).length, 1);
    assert.equal(s.history.filter((m) => m.role === "user").length, 4, "todas as mensagens gravadas");
  });

  test("mensagens simultâneas: o lock da sessão garante um único aviso", async () => {
    const phone = "+5512930000003";
    await seedPjPanel(phone);
    await setLunch(true);
    // As chamadas concorrentes compartilham o registro de fetch do harness: usa o retrato final.
    const results = await Promise.all([1, 2, 3, 4].map((i) => sendText(phone, `msg ${i}`, { msgId: `c${i}` })));
    const notices = sentBodies(results.at(-1).calls).filter((t) => t === EXPECTED_LUNCH_REPLY);
    assert.ok(notices.length <= 1);
    assert.equal((await getSession(phone)).history.filter((m) => m.role === "user").length, 5, "as 4 mensagens gravadas");
    assert.equal((await getSession(phone)).history.filter((m) => m.pjLunchAutoReply).length, 1);
  });

  test("novo período de almoço permite novo aviso; sem almoço não há aviso", async () => {
    const phone = "+5512930000004";
    await seedPjPanel(phone, { human: true });
    await setLunch(true);
    assert.deepEqual(sentBodies((await sendText(phone, "a", { msgId: "p1" })).calls), [EXPECTED_LUNCH_REPLY]);
    await setLunch(false);
    assert.deepEqual(sentBodies((await sendText(phone, "b", { msgId: "p2" })).calls), [], "almoço desligado + posse humana: silêncio");
    await setLunch(true);
    assert.deepEqual(sentBodies((await sendText(phone, "c", { msgId: "p3" })).calls), [EXPECTED_LUNCH_REPLY]);
  });

  test("painel PF não recebe aviso (mesmo com almoço ativo)", async () => {
    const phone = "+5512930000005";
    await seedPjPanel(phone, { human: true, extra: { clientType: "pf" } });
    await setLunch(true);
    const { calls } = await sendText(phone, "oi", { msgId: "pf1" });
    assert.deepEqual(sentBodies(calls), []);
    assert.ok(!(await getSession(phone)).history.some((m) => m.pjLunchAutoReply));
  });

  test("ativar o almoço não dispara envios em massa", async () => {
    await seedPjPanel("+5512930000006");
    await seedPjPanel("+5512930000007");
    await setLunch(true);
    const sw = await callBurstSweep();
    assert.deepEqual(sentBodies(sw.calls), []);
  });

  test("botão Pessoa jurídica durante o almoço: encaminha e envia só o aviso fixo, sem IA", async () => {
    const phone = "+5512930000008";
    script(turn({ resposta: "não deveria sair" }));
    await setLunch(true);
    await sendText(phone, "Bom dia", { msgId: "b0" });
    const { calls } = await sendInteractiveButton(phone, { id: "client_type_pj", msgId: "b1" });
    assert.deepEqual(sentBodies(calls), [EXPECTED_LUNCH_REPLY]);
    assert.equal(agentCalls().length, 0);
    const s = await getSession(phone);
    assert.deepEqual([s.clientType, s.handoffDone, s.handoffReason], ["pj", true, "pj"]);
  });
});

// ── Agrupamento de mensagens fragmentadas (burst) ─────────────────────────────
import { postWebhook, imageWebhookBody, documentWebhookBody } from "./helpers/harness.js";
import { getBurstConfig, scheduleBurst, extendBurstForIncomingMedia, getBurstRecord } from "../lib/agent-burst.js";
// Import dinâmico: o webhook precisa ser carregado depois dos mocks registrados pelo harness.
const { loadPendingTurnMediaV2 } = await import(new URL("../api/webhook.js", import.meta.url).href);

// Mídia simulada: o tipo vem do prefixo do mediaId; a transcrição do áudio é fixa.
const harnessFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const r = await harnessFetch(url, opts); // mantém o registro de chamadas do harness
  const u = String(url);
  if (u.includes("graph.facebook.com/v19.0/")) {
    const id = u.split("/").pop();
    const mime = id.startsWith("pdf_") ? "application/pdf" : id.startsWith("img_") ? "image/jpeg" : "audio/ogg";
    return { ok: true, json: async () => ({ url: "https://fake-media.local/download", mime_type: mime }) };
  }
  if (u.includes("api.openai.com")) return { ok: true, text: async () => "é a lista do terceiro ano" };
  return r;
};
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "sk-test-fake";

const lastUserBlock = (params) => params.messages[0].content.at(-1).text;
const mediaBlocks = (params) => params.messages[0].content.filter((b) => b.type === "image" || b.type === "document").map((b) => b.type);
const sendPdf = (phone, msgId) => postWebhook(documentWebhookBody(phone, { msgId, mediaId: `pdf_${msgId}`, filename: "lista.pdf", mimeType: "application/pdf" }));
const sendImg = (phone, msgId) => postWebhook(imageWebhookBody(phone, { msgId, mediaId: `img_${msgId}` }));

describe("agrupamento (burst)", () => {
  test("intervalos: 15s de silêncio desde a última mensagem, teto de 90s", () => {
    delete process.env.AGENT_BURST_QUIET_MS; delete process.env.AGENT_BURST_MAX_MS;
    assert.deepEqual(getBurstConfig(), { quietMs: 15000, maxMs: 90000 });
    process.env.AGENT_BURST_QUIET_MS = "30"; process.env.AGENT_BURST_MAX_MS = "300";
  });

  test("teto: mensagens contínuas não adiam além do limite máximo", async () => {
    const t0 = 1_000_000;
    let rec;
    for (let i = 0; i < 30; i++) rec = await scheduleBurst(rawClient, "+5512940000099", t0 + i * 20);
    assert.equal(rec.dueAt, t0 + 300);
  });

  test("saudação + pedido + lista escolar + PDF: nada responde aos fragmentos; uma única chamada com tudo, em ordem, e o PDF anexado", async () => {
    const phone = "+5512940000001";
    const seen = script(turn({ intencao: "orcamento_lista", acao: "encaminhar_humano", motivo: "orcamento_lista", resposta: "Recebi a lista, já passei para a equipe montar o orçamento." }));
    const hi = await sendText(phone, "Olá, tudo bem?", { msgId: "f1" });
    assert.equal(outboundMessages(hi.calls)[0]?.type, "interactive", "botões PF/PJ preservados");
    for (const [i, t] of ["Queria fazer um orçamento.", "É da lista escolar da minha filha."].entries()) {
      assert.deepEqual(sentBodies((await sendText(phone, t, { msgId: `f${i + 2}` })).calls), []);
    }
    assert.deepEqual(sentBodies((await sendPdf(phone, "f4")).calls), []);
    assert.equal(seen.length, 0, "nenhuma chamada ao Haiku antes da pausa");
    await sleep(70);
    const sw = await callBurstSweep();
    assert.equal(sentBodies(sw.calls).length, 1);
    assert.equal(seen.length, 1, "uma chamada para o turno inteiro");
    const txt = lastUserBlock(seen[0]);
    const a = txt.indexOf("Queria fazer um orçamento"), b = txt.indexOf("lista escolar da minha filha"), c = txt.indexOf("lista.pdf");
    assert.ok(a > -1 && b > a && c > b, "ordem e autoria preservadas");
    assert.deepEqual(mediaBlocks(seen[0]), ["document"], "o PDF vai junto para a IA ler");
    assert.equal((await getSession(phone)).handoffDone, true);
    assert.deepEqual(sentBodies((await callBurstSweep()).calls), [], "sem resposta duplicada");
    assert.equal(seen.length, 1, "sem processamento duplicado");
  });

  test("seleção PF: sem resposta imediata; o cliente explica e a resposta sai depois da pausa, com o contexto todo", async () => {
    const phone = "+5512940000002";
    const seen = script(turn({ perfil: "pf", resposta: "Pode mandar a lista que eu organizo para a equipe." }));
    await sendText(phone, "Boa tarde", { msgId: "s1" });
    const click = await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "s2" });
    assert.deepEqual(sentBodies(click.calls), [], "o clique não dispara resposta");
    await sendText(phone, "preciso orçar a lista do meu filho", { msgId: "s3" });
    await sendImg(phone, "s4");
    assert.equal(seen.length, 0);
    await sleep(70);
    const sw = await callBurstSweep();
    assert.equal(sentBodies(sw.calls).length, 1);
    assert.equal(seen.length, 1);
    assert.match(lastUserBlock(seen[0]), /Pessoa física[\s\S]*preciso orçar a lista/);
    assert.deepEqual(mediaBlocks(seen[0]), ["image"], "texto seguido de imagem: a imagem vai junto");
    assert.equal((await getSession(phone)).clientType, "pf");
  });

  test("seleção PF sem pedido: depois da pausa, uma única resposta (a IA faz a pergunta curta)", async () => {
    const phone = "+5512940000003";
    const seen = script(turn({ perfil: "pf", resposta: "Oi! Como posso ajudar?" }));
    await sendText(phone, "oi", { msgId: "q1" });
    await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "q2" });
    await sleep(70);
    assert.deepEqual(sentBodies((await callBurstSweep()).calls), ["Oi! Como posso ajudar?"]);
    assert.equal(seen.length, 1);
  });

  test("texto seguido de áudio: a transcrição entra no mesmo turno", async () => {
    const phone = "+5512940000004";
    const seen = script(turn({ resposta: "Certo, vou organizar." }));
    await sendText(phone, "queria um orçamento de material", { msgId: "a1" });
    await sendAudio(phone, { msgId: "a2", mediaId: "aud_a2" });
    await sleep(70);
    await callBurstSweep();
    assert.equal(seen.length, 1);
    assert.match(lastUserBlock(seen[0]), /queria um orçamento de material[\s\S]*é a lista do terceiro ano/);
  });

  test("mídia chegando: o turno pendente é adiado (nova geração); sem turno, nada é criado", async () => {
    assert.equal(await extendBurstForIncomingMedia(rawClient, "+5512940000098", 1000), null);
    assert.equal(await getBurstRecord(rawClient, "+5512940000098"), null);
    const rec = await scheduleBurst(rawClient, "+5512940000097", 1000);
    const ext = await extendBurstForIncomingMedia(rawClient, "+5512940000097", 1020);
    assert.equal(ext.generation, rec.generation + 1);
    assert.equal(ext.dueAt, 1050);
    assert.ok(ext.mediaInFlightAt);
  });

  test("falha ao recuperar a mídia do turno: mediaReadable=false (encaminha, não responde como completo)", async () => {
    const session = { history: [{ role: "user", content: "", mediaType: "document", mediaStorageKey: "chave-invalida", createdAt: new Date().toISOString() }] };
    const r = await loadPendingTurnMediaV2(session);
    assert.deepEqual([r.mediaPayload, r.mediaReadable, r.mediaRefs.length], [null, false, 1]);
    const none = await loadPendingTurnMediaV2({ history: [{ role: "user", content: "oi" }] });
    assert.deepEqual([none.mediaPayload, none.mediaReadable], [null, null]);
  });

  test("mensagem nova durante a geração: a resposta velha é descartada e o turno seguinte responde a tudo, uma vez", async () => {
    const phone = "+5512940000005";
    let injected = false;
    const seen = [];
    anthropicSpy.setResponder(async (params) => {
      if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
      seen.push(params);
      if (!injected) { injected = true; await sendText(phone, "ah, e também uma mochila", { msgId: "g2" }); }
      return { content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: completeTurn(turn({ resposta: `resposta ${seen.length}` })) }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "tool_use" };
    });
    await sendText(phone, "quero um caderno universitário", { msgId: "g1" });
    await sleep(70);
    assert.deepEqual(sentBodies((await callBurstSweep()).calls), [], "resultado obsoleto descartado");
    await sleep(70);
    assert.deepEqual(sentBodies((await callBurstSweep()).calls), ["resposta 2"]);
    assert.match(lastUserBlock(seen[1]), /caderno universitário[\s\S]*mochila/);
  });

  test("pedido explícito de humano com turno pendente: encaminha na hora e o sweep não responde de novo", async () => {
    const phone = "+5512940000006";
    const seen = script(turn({ intencao: "pedido_humano", acao: "encaminhar_humano", motivo: "pedido_humano", resposta: "Vou passar você para a equipe continuar por aqui." }));
    await sendText(phone, "quero um orçamento de cadernos", { msgId: "h1" });
    const now = await sendText(phone, "quero falar com um atendente", { msgId: "h2" });
    assert.equal(sentBodies(now.calls).length, 1, "encaminhamento imediato, uma resposta");
    await sleep(70);
    assert.deepEqual(sentBodies((await callBurstSweep()).calls), []);
    assert.equal(seen.length, 1);
    assert.equal((await getSession(phone)).handoffDone, true);
  });

  test("aguardando a equipe: fragmentos viram uma chamada; se um atendente assume antes da pausa, nada sai", async () => {
    const phone = "+5512940000007";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", handoffDone: true, status: "aguardando_humano", handoffAt: ago(30), handoffReason: "estoque_preco",
      handoff: { reason: "estoque_preco", priority: "normal", requestedAt: ago(30) }, currentCycleStartedAt: ago(40),
      history: [{ role: "user", content: "tem caderno A3?", createdAt: ago(31) }],
    }));
    const seen = script(turn({ intencao: "complemento_informacao", responder: false }));
    await sendText(phone, "capa preta", { msgId: "w1" });
    await sendText(phone, "e 2 unidades", { msgId: "w2" });
    assert.equal(seen.length, 0);
    await sleep(70);
    await callBurstSweep();
    assert.equal(seen.length, 1, "uma chamada para os dois fragmentos");

    await sendText(phone, "e uma régua", { msgId: "w3" });
    const raw = JSON.parse(await rawClient.get(`sartec:${phone}`));
    raw.activeAttendant = { id: "x", name: "Atendente Fictícia" };
    raw.activeAttendantAt = new Date().toISOString();
    await rawClient.set(`sartec:${phone}`, JSON.stringify(raw));
    await sleep(70);
    assert.deepEqual(sentBodies((await callBurstSweep()).calls), []);
    assert.equal(seen.length, 1, "posse humana: sem chamada ao modelo");
  });
});

// ── Integração com o site (catálogo e triagem escolar) ────────────────────────
import { SCHOOL_LIST_MSG, PF_CATALOG_MSG, EXPECTED_CATALOG_REPLY } from "./helpers/harness.js";
describe("solicitações do site", () => {
  test("catálogo continua com o encaminhamento direto (sem burst, sem IA)", async () => {
    const phone = "+5512950000001";
    const { calls } = await sendText(phone, PF_CATALOG_MSG(), { msgId: "site1" });
    assert.deepEqual(sentBodies(calls), [EXPECTED_CATALOG_REPLY]);
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 0);
  });

  test("lista escolar do site sem personalização individual continua reconhecida", async () => {
    const phone = "+5512950000002";
    assert.doesNotMatch(SCHOOL_LIST_MSG, /personaliza/i);
    const { calls } = await sendText(phone, SCHOOL_LIST_MSG, { msgId: "site2" });
    assert.equal(sentBodies(calls).length, 1);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
  });
});

// ── Perfil comercial (clientType) × painel operacional (panelType) ────────────
import { invoke, newAuthHeaders, callQueue, getContact, callResolve } from "./helpers/harness.js";
import { panelOf } from "../lib/panel.js";
const { default: updateCardHandler } = await import(new URL("../api/update-card.js", import.meta.url).href);
const { default: updateStatusHandler } = await import(new URL("../api/update-status.js", import.meta.url).href);
const putCard = async (body) => invoke(updateCardHandler, { method: "PUT", headers: await newAuthHeaders(), body });
const putStatus = async (body) => invoke(updateStatusHandler, { method: "PUT", headers: await newAuthHeaders(), body });
const queueCard = async (phone) => {
  const q = await callQueue();
  const list = q?.conversations || [];
  return list.find((c) => c.phone === phone);
};

describe("perfil comercial × painel operacional", () => {
  test("panelOf: painel explícito; senão o clientType antigo; senão o fallback de cotacao_pj", () => {
    assert.equal(panelOf({ clientType: "pf", panelType: "pj" }), "pj");
    assert.equal(panelOf({ clientType: "pj" }), "pj", "conversa antiga sem panelType");
    assert.equal(panelOf({ demandType: "cotacao_pj" }), "pj");
    assert.equal(panelOf({}), "pf");
  });

  test("toggle PF→PJ: muda só o painel; perfil da sessão e do cadastro continuam PF; volta para PF", async () => {
    const phone = "+5512960000001";
    await sendInteractiveButton(phone, { id: "client_type_pf", msgId: "tp1" });
    assert.equal((await getContact(phone))?.clientType ?? "pf", "pf");
    const r = await putCard({ phone, clientType: "pj", pipelineStatus: "novo" }); // mesmo payload do toggle atual
    assert.equal(r._status, 200);
    let s = await getSession(phone);
    assert.deepEqual([s.clientType, s.panelType, panelOf(s)], ["pf", "pj", "pj"]);
    assert.notEqual((await getContact(phone))?.clientType, "pj", "cadastro comercial intacto");
    assert.deepEqual([r._body.clientType, r._body.profileType], ["pj", "pf"]);
    await putCard({ phone, clientType: "pf", pipelineStatus: "novo" });
    s = await getSession(phone);
    assert.deepEqual([s.clientType, panelOf(s)], ["pf", "pf"]);
  });

  test("arrastar entre abas (update-status) também grava só o painel", async () => {
    const phone = "+5512960000002";
    await forceSetSession(phone, (x) => Object.assign(x, { clientType: "pf", handoffDone: true, status: "aguardando_humano", pipelineStatus: "novo", history: [] }));
    const r = await putStatus({ phone, pipelineStatus: "em_cotacao", clientType: "pj" });
    assert.equal(r._status, 200);
    const s = await getSession(phone);
    assert.deepEqual([s.clientType, s.panelType, s.pipelineStatus], ["pf", "pj", "em_cotacao"]);
  });

  test("Kanban distribui pelo painel; conversa antiga sem panelType continua no mesmo painel", async () => {
    await forceSetSession("+5512960000003", (x) => Object.assign(x, { clientType: "pf", panelType: "pj", handoffDone: true, status: "aguardando_humano", history: [{ role: "user", content: "lista", createdAt: ago(1) }] }));
    await forceSetSession("+5512960000004", (x) => Object.assign(x, { clientType: "pj", handoffDone: true, status: "aguardando_humano", history: [{ role: "user", content: "cotação", createdAt: ago(1) }] }));
    const a = await queueCard("+5512960000003");
    const b = await queueCard("+5512960000004");
    assert.deepEqual([a.clientType, a.profileType], ["pj", "pf"]);
    assert.deepEqual([b.clientType, b.profileType], ["pj", "pj"]);
  });

  test("Almoço PJ segue só o painel: PF no painel PJ recebe; PJ no painel PF não recebe", async () => {
    await setLunch(true);
    const pfInPj = "+5512960000005", pjInPf = "+5512960000006";
    await seedPjPanel(pfInPj, { human: true, extra: { clientType: "pf", panelType: "pj" } });
    await seedPjPanel(pjInPf, { human: true, extra: { clientType: "pj", panelType: "pf" } });
    assert.deepEqual(sentBodies((await sendText(pfInPj, "oi", { msgId: "lp1" })).calls), [EXPECTED_LUNCH_REPLY]);
    assert.deepEqual(sentBodies((await sendText(pjInPf, "oi", { msgId: "lp2" })).calls), []);
    assert.equal((await getSession(pfInPj)).clientType, "pf", "aviso não altera o perfil");
  });

  test("lista escolar do site: painel PJ, perfil não inferido; o agente vê o perfil comercial real", async () => {
    const phone = "+5512960000007";
    await sendText(phone, SCHOOL_LIST_MSG, { msgId: "sl1" });
    const s = await getSession(phone);
    assert.deepEqual([s.panelType, s.clientType, panelOf(s)], ["pj", undefined, "pj"]);
    assert.notEqual((await getContact(phone))?.clientType, "pj");
  });

  test("atendimento futuro: novo ciclo volta ao painel do perfil comercial", async () => {
    const phone = "+5512960000008";
    await forceSetSession(phone, (x) => Object.assign(x, {
      clientType: "pf", panelType: "pj", status: "resolvido", resolvedAt: ago(60 * 30), handoffDone: true,
      pipelineStatus: "resolvido", history: [{ role: "user", content: "lista", createdAt: ago(60 * 31) }],
    }));
    script(turn({ resposta: "Oi! Como posso ajudar?" }));
    await sendText(phone, "bom dia, preciso de um orçamento novo", { msgId: "fc1" });
    const s = await getSession(phone);
    assert.equal(s.panelType, undefined);
    assert.deepEqual([s.clientType, panelOf(s)], ["pf", "pf"]);
  });
});

// ── Vários arquivos no mesmo turno ────────────────────────────────────────────
import { buildBriefingView } from "../lib/agent/briefing.js";
describe("vários arquivos no mesmo turno", () => {
  test("3 imagens + texto: uma chamada, as 3 anexadas na ordem; o contexto diz quantas chegaram", async () => {
    const phone = "+5512970000001";
    const seen = script(turn({ intencao: "orcamento_lista", acao: "encaminhar_humano", motivo: "orcamento_lista", resposta: "Recebi as listas, vou passar para a equipe montar o orçamento." }));
    await sendText(phone, "são as listas dos meus dois filhos", { msgId: "mi0" });
    for (const id of ["mi1", "mi2", "mi3"]) await sendImg(phone, id);
    await sleep(70);
    await callBurstSweep();
    assert.equal(seen.length, 1);
    assert.deepEqual(mediaBlocks(seen[0]), ["image", "image", "image"]);
    assert.match(lastUserBlock(seen[0]), /Arquivos deste turno: 3, todos anexados abaixo na ordem/);
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.mediaType === "image").length, 3, "os 3 anexos preservados no histórico");
    assert.match(buildBriefingView(s).informacoes[0], /^Arquivos recebidos: 3 imagens — conferir no histórico\.$/);
  });

  test("2 PDFs: os dois vão na mesma chamada", async () => {
    const phone = "+5512970000002";
    const seen = script(turn({ resposta: "Recebi os dois arquivos." }));
    await sendText(phone, "lista do 1º e do 3º ano", { msgId: "mp0" });
    await sendPdf(phone, "mp1");
    await sendPdf(phone, "mp2");
    await sleep(70);
    await callBurstSweep();
    assert.equal(seen.length, 1);
    assert.deepEqual(mediaBlocks(seen[0]), ["document", "document"]);
  });

  test("arquivos demais (>5): a decisão lê as 5 primeiras, nenhum arquivo se perde na conversa e o briefing aponta o que não foi lido", async () => {
    const phone = "+5512970000003";
    const seen = script(turn({ intencao: "orcamento_lista", acao: "encaminhar_humano", motivo: "orcamento_lista", resposta: "Recebi seus arquivos, vou passar para a equipe conferir." }));
    await sendText(phone, "segue a lista em várias fotos", { msgId: "mx0" });
    for (let i = 1; i <= 6; i++) await sendImg(phone, `mx${i}`);
    await sleep(70);
    const sw = await callBurstSweep();
    assert.equal(sentBodies(sw.calls).length, 1);
    assert.equal(seen.length, 1, "uma chamada só, sem uma por arquivo");
    assert.deepEqual(mediaBlocks(seen[0]), ["image", "image", "image", "image", "image"], "primeiras 5 na ordem de chegada");
    assert.match(lastUserBlock(seen[0]), /Arquivos deste turno: 6; anexados abaixo: 5/);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.equal(s.history.filter((m) => m.mediaType === "image").length, 6);
    assert.match(buildBriefingView(s).informacoes[0], /6 imagens — conferir no histórico; 1 não foi lido pelo assistente|6 imagens — conferir no histórico; 1 não foram lidos pelo assistente/);
  });
});

// ── Lista escolar do site: formato atual × antigo (webhook e painel) ──────────
const SITE_LIST_NOW = [
  "Olá, Sartec! Sou Maria Teste.", "", "Organizei minha lista escolar pelo site da Sartec:", "", "[SITE_LISTA_ESCOLAR]", "",
  "*WhatsApp:* (12) 99999-8888", "",
  "*Lista 1 · Aluno Ficticio*", "Escola: Centro Educacional Azim", "Ano/Série: Infantil I", "Segmento: Educação Infantil",
  "Ano letivo: 2026", "Preferência de cor: azul", "Observações: sem personagens", "Critério para o orçamento: Mais econômico", "",
  "• 4x Caderno universitário 96 folhas (Capa dura)", "   Sugestão da escola: Tilibra",
  "• 7x Lápis grafite nº 2", "   Sugestão da escola: Faber-Castell", "   Quantidade ajustada no site. Leitura inicial: 6.",
  "• 2x Borracha branca (Sem capa)", "• 1x Apontador com depósito", "",
  "*Lista 2 · Irma Ficticia*", "Escola: Centro Educacional Azim", "Ano/Série: 2º ano", "Critério para o orçamento: Mais econômico", "",
  "• 3x Cola bastão 40 g", "",
  "Podem montar o orçamento com opções econômicas disponíveis, respeitando as especificações da escola, e me enviar pelo WhatsApp? Se eu precisar de algo específico, combino por aqui.",
].join("\n");

// Funções do parser do painel, extraídas do HTML real (sem duplicar a lógica no teste).
function panelFn(name) {
  const i = PANEL.indexOf(`function ${name}(`);
  return PANEL.slice(i, PANEL.indexOf("\n}\n", i) + 2);
}
const parseSiteSchoolList = new Function(
  ["_sslCity", "_sslField", "_sslParseItems", "_sslSplitItemObs", "_sslParseLooseItems", "parseSiteSchoolList"].map(panelFn).join("\n") + "\nreturn parseSiteSchoolList;",
)();

describe("lista escolar do site", () => {
  test("webhook (parser ativo do [SITE_LISTA_ESCOLAR]): formato atual com duas listas, cor opcional, critério, sugestões e quantidade ajustada", async () => {
    const phone = "+5512980000001";
    await sendText(phone, SITE_LIST_NOW, { msgId: "sn1" });
    const s = await getSession(phone);
    const sl = s.schoolList;
    assert.deepEqual([sl.studentName, sl.school, sl.grade], ["Aluno Ficticio", "Centro Educacional Azim", "Infantil I"]);
    assert.deepEqual(sl.items, [
      "4x Caderno universitário 96 folhas (Capa dura) — sugestão da escola: Tilibra",
      "7x Lápis grafite nº 2 — sugestão da escola: Faber-Castell; quantidade ajustada no site (leitura inicial: 6)",
      "2x Borracha branca (Sem capa)",
      "1x Apontador com depósito",
      "3x Cola bastão 40 g",
    ]);
    assert.match(sl.notes, /Preferência: azul/);
    assert.match(sl.notes, /Obs: sem personagens/);
    assert.match(sl.notes, /Critério: Mais econômico/);
    assert.match(sl.notes, /Educação Infantil, ano letivo 2026/);
    assert.match(sl.notes, /Irma Ficticia \(Centro Educacional Azim, 2º ano\)/);
    assert.deepEqual([s.panelType, s.demandType, s.handoffDone], ["pj", "lista", true]);
    assert.equal(anthropicSpy.calls.length, 0, "sem IA");
  });

  test("webhook: formato antigo continua (título de itens e rótulos antigos)", async () => {
    const phone = "+5512980000002";
    await sendText(phone, SCHOOL_LIST_MSG + "\n*Preferência de cor quando a lista não indicar:* verde\n*Critério para orçamento:* Mais econômico", { msgId: "so1" });
    const sl = (await getSession(phone)).schoolList;
    assert.deepEqual(sl.items.slice(0, 2), ["2x Caderno", "1x Estojo"]);
    assert.match(sl.notes, /Preferência: verde/);
    assert.match(sl.notes, /Critério: Mais econômico/);
  });

  test("painel: duas listas, segunda sem cor; sugestão da escola e quantidade ajustada nas observações do item", () => {
    const r = parseSiteSchoolList(SITE_LIST_NOW);
    assert.equal(r.lists.length, 2);
    const [a, b] = r.lists;
    assert.deepEqual([a.alunoNome, a.escola, a.anoSerie, a.segmento, a.anoLetivo, a.prefCor, a.obsCorModelo, a.prefOrcamento],
      ["Aluno Ficticio", "Centro Educacional Azim", "Infantil I", "Educação Infantil", "2026", "azul", "sem personagens", "Mais econômico"]);
    assert.deepEqual(a.items.map((i) => [i.qty, i.name, i.obs]), [
      ["4", "Caderno universitário 96 folhas", ["Capa dura", "sugestão da escola: Tilibra"]],
      ["7", "Lápis grafite nº 2", ["sugestão da escola: Faber-Castell", "quantidade ajustada no site (leitura inicial: 6)"]],
      ["2", "Borracha branca", ["Sem capa"]],
      ["1", "Apontador com depósito", []],
    ]);
    assert.equal(b.prefCor, "", "preferência de cor é opcional");
    assert.deepEqual(b.items.map((i) => i.name), ["Cola bastão 40 g"]);
  });

  test("painel: formato antigo continua", () => {
    const r = parseSiteSchoolList(SCHOOL_LIST_MSG);
    assert.deepEqual(r.lists[0].items.map((i) => [i.qty, i.name]), [["2", "Caderno"], ["1", "Estojo"]]);
  });
});
