// V2.1.2 — refinamentos operacionais (volta às aulas). Dados SINTÉTICOS.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { STATIC_SYSTEM_PROMPT, PROMPT_VERSION } from "../lib/agent/v2/prompt.js";

describe("abertura da conversa (prompt V2)", () => {
  test("versão do prompt registrada", () => {
    assert.equal(PROMPT_VERSION, "v2.1.2");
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
    if (!params.tools) return anthropicSpy.textResponse("{}");
    seen.push(params);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return { content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: next }], usage: { input_tokens: 10, output_tokens: 10 }, stop_reason: "tool_use" };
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
