// A2 — IA fora do lock, debounce de PJ, mídia pendente e revalidação antes de aplicar. Dados 100% sintéticos.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, postWebhook, sendText, callBurstSweep, getSession,
  forceSetSession, textWebhookBody, imageWebhookBody, getFetchCalls, resetFetchCalls,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME } from "../lib/agent/v2/tool.js";
import { recordInbound, completeInbound, acquireInboundLease } from "../lib/inbox.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bodies = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const REPLY = "Recebi as informações, vou verificar para você.";
const apiTurn = (over = {}) => ({
  content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: completeTurn({ intencao: "duvida_informacao", perfil: "pj", responder: true, resposta: REPLY, resumo_interno: "pedido fictício", ...over }) }],
  usage: { input_tokens: 900, output_tokens: 150, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 }, stop_reason: "tool_use",
});
const lockHeld = async (phone) => Boolean(await rawClient.get(`lock:sartec:${phone}`));
const seedPj = (phone, extra = {}) => forceSetSession(phone, (s) => Object.assign(s, { clientType: "pj", status: "ativo", history: [], ...extra }));

beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  process.env.AGENT_CONVERSATIONAL_V2 = "true";
  process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
  process.env.AGENT_BURST_PJ_QUIET_MS = "60";
  process.env.AGENT_BURST_PJ_MAX_MS = "400";
  process.env.INBOX_INLINE_RETRY_MS = "5";
  process.env.INBOX_RECOVERY_MIN_AGE_MS = "0";
  process.env.MEDIA_DOWNLOAD_RETRY_MS = "5";
});
after(() => {
  for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_MAX_MS", "AGENT_BURST_PJ_QUIET_MS", "AGENT_BURST_PJ_MAX_MS",
    "INBOX_INLINE_RETRY_MS", "INBOX_RECOVERY_MIN_AGE_MS", "MEDIA_DOWNLOAD_RETRY_MS", "AGENT_BURST_INLINE_MAX_MS"]) delete process.env[k];
});

describe("A2 — nenhuma chamada de IA sob o lock", () => {
  test("toda chamada à Anthropic (decisão, revisão e extração de lista) acontece com o lock LIVRE", async () => {
    const phone = "5519940000001";
    await seedPj(phone);
    const lockStates = [];
    anthropicSpy.setResponder(async (params) => {
      lockStates.push(await lockHeld(phone));
      return params.tools ? apiTurn() : anthropicSpy.textResponse("{}");
    });
    await sendText(phone, "Boa tarde, preciso orçar a lista escolar de 3 crianças, caderno e lápis", { msgId: "a2_l1" });
    assert.ok(lockStates.length >= 1);
    assert.deepEqual(lockStates.filter(Boolean), [], "nenhuma chamada ao modelo com o lock da sessão preso");
  });

  test("durante a geração outra mensagem consegue gravar no histórico (o lock não fica preso)", async () => {
    const phone = "5519940000002";
    await seedPj(phone);
    let second;
    anthropicSpy.setResponder(async (params) => {
      if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
      // Com o modelo "pensando", chega outra mensagem — antes ela esperava o lock e estourava.
      second = second || postWebhook(textWebhookBody(phone, "Precisamos de 50 uni", { msgId: "a2_m2" }));
      await sleep(80);
      return apiTurn();
    });
    const first = sendText(phone, "voces teriam dessas caixas?", { msgId: "a2_m1" });
    await Promise.all([first, second]);
    await sleep(20);
    const s = await getSession(phone);
    const users = s.history.filter((m) => m.role === "user").map((m) => m.content);
    assert.ok(users.includes("voces teriam dessas caixas?") && users.includes("Precisamos de 50 uni"));
    assert.notEqual(s.handoffReason, "erro_tecnico");
  });
});

describe("A2 — caso Isabelle: 4 textos simultâneos de um PJ", () => {
  test("nenhuma mensagem perdida, nenhum erro técnico, UM turno e UMA resposta", async () => {
    const phone = "5519940000003";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => { await sleep(40); return params.tools ? apiTurn() : anthropicSpy.textResponse("{}"); });
    const texts = ["voces teriam dessas caixas?", "Comprimento: 34 cm. Altura: 18 cm. Largura: 26 cm.", "Capacidade de armazenamento de 15 litros ou 7 kg", "Precisamos de 50 uni"];
    resetFetchCalls();
    await Promise.all(texts.map((t, i) => postWebhook(textWebhookBody(phone, t, { msgId: `a2_i${i}` }))));
    const sent = bodies(getFetchCalls());
    const s = await getSession(phone);
    const stored = s.history.filter((m) => m.role === "user").map((m) => m.content);
    for (const t of texts) assert.ok(stored.includes(t), `perdida: ${t}`);
    assert.notEqual(s.handoffReason, "erro_tecnico");
    assert.equal(sent.some((b) => /problema técnico|instabilidade|erro/i.test(b || "")), false, "nenhum aviso de erro técnico");
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 1, "um único turno do modelo para os 4 fragmentos");
    assert.deepEqual(sent, [REPLY], "uma única resposta, com o conjunto completo");
    const sentContext = JSON.stringify(anthropicSpy.calls.find((c) => c.tools).messages);
    for (const t of ["Comprimento: 34 cm", "15 litros", "50 uni"]) assert.ok(sentContext.includes(t), `o modelo não viu: ${t}`);
  });
});

describe("A2 — latência real do debounce de PJ (sem esperar o cron)", () => {
  test("padrão de produção (~3 s): a resposta sai ~3 s depois da mensagem, dentro da própria invocação", async () => {
    delete process.env.AGENT_BURST_PJ_QUIET_MS;
    delete process.env.AGENT_BURST_PJ_MAX_MS;
    process.env.AGENT_BURST_QUIET_MS = "15000"; // padrão de produção (o PJ usa min(pausa PF, 3 s))
    process.env.AGENT_BURST_MAX_MS = "90000";
    const phone = "5519940000004";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => (params.tools ? apiTurn() : anthropicSpy.textResponse("{}")));
    const t0 = Date.now();
    const r = await sendText(phone, "Preciso de 100 canetas para a empresa", { msgId: "a2_lat" });
    const elapsed = Date.now() - t0;
    console.log(`[latência PJ] debounce padrão: resposta enviada ${elapsed} ms após a mensagem (sem sweep)`);
    assert.deepEqual(bodies(r.calls), [REPLY]);
    assert.ok(elapsed >= 2900, `não pode responder antes do debounce (${elapsed} ms)`);
    assert.ok(elapsed < 6000, `não pode esperar o próximo cron (${elapsed} ms)`);
  });

  test("gatilho imediato (pedido de humano): responde na hora, sem debounce", async () => {
    const phone = "5519940000005";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => (params.tools ? apiTurn({ intencao: "pedido_humano", acao: "encaminhar_humano", motivo: "pedido_humano", resposta: "Poxa, sinto muito. Já deixei seu atendimento com a equipe para resolver isso." }) : anthropicSpy.textResponse("{}")));
    const t0 = Date.now();
    const r = await sendText(phone, "quero falar com um atendente", { msgId: "a2_imm" });
    assert.deepEqual(bodies(r.calls), ["Poxa, sinto muito. Já deixei seu atendimento com a equipe para resolver isso."]);
    assert.ok(Date.now() - t0 < 1500);
  });

  test("PF mantém o comportamento anterior: a resposta fica para a pausa/cron", async () => {
    const phone = "5519940000006";
    await forceSetSession(phone, (s) => Object.assign(s, { clientType: "pf", status: "ativo", history: [] }));
    anthropicSpy.setResponder(async (params) => (params.tools ? apiTurn({ perfil: "pf" }) : anthropicSpy.textResponse("{}")));
    const r = await sendText(phone, "preciso orçar a lista do meu filho", { msgId: "a2_pf" });
    assert.deepEqual(bodies(r.calls), [], "sem resposta imediata para PF");
    await sleep(50);
    assert.deepEqual(bodies((await callBurstSweep()).calls), [REPLY]);
  });
});

describe("A2 — mídia pendente e revalidação", () => {
  test("mídia ainda em processamento: o agente NÃO fecha o turno (nem conclui 'nenhuma imagem')", async () => {
    process.env.AGENT_BURST_INLINE_MAX_MS = "500";
    const phone = "5519940000007";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => (params.tools ? apiTurn() : anthropicSpy.textResponse("{}")));
    // A foto já foi RECEBIDA (registro durável) e ainda está sendo baixada/enviada ao R2.
    await recordInbound(rawClient, { id: "wamid.IMG1", from: phone, name: "Cliente Teste", message: { id: "wamid.IMG1", from: phone, type: "image", image: { id: "media_x" } } });
    const lease = await acquireInboundLease(rawClient, "wamid.IMG1");
    const r = await sendText(phone, "voces teriam dessas caixas?", { msgId: "a2_p1" });
    assert.deepEqual(bodies(r.calls), []);
    assert.equal(anthropicSpy.calls.filter((c) => c.tools).length, 0, "nenhuma chamada ao modelo com mídia pendente");
    // A mídia termina de chegar (entra no histórico); a retomada fecha o turno com tudo.
    await forceSetSession(phone, (s) => s.history.push({ role: "user", content: "", mediaType: "image", mediaMimeType: "image/jpeg", mediaData: Buffer.from([1, 2, 3]).toString("base64"), metaMessageId: "wamid.IMG1", createdAt: new Date().toISOString() }));
    await completeInbound(rawClient, "wamid.IMG1", lease, phone);
    await sleep(80);
    const sw = await callBurstSweep();
    assert.equal(bodies(sw.calls).length, 1);
    const ctx = JSON.stringify(anthropicSpy.calls.find((c) => c.tools).messages);
    assert.match(ctx, /"type":"image"/, "a imagem foi junto na mesma chamada");
  });

  test("mensagem que chega durante a geração: o resultado é descartado, sem resposta, handoff nem mudança comercial", async () => {
    const phone = "5519940000008";
    await seedPj(phone);
    let injected = false;
    anthropicSpy.setResponder(async (params) => {
      if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
      if (!injected) { injected = true; await recordInbound(rawClient, { id: "wamid.LATE", from: phone, name: "C", message: { id: "wamid.LATE", from: phone, type: "image", image: { id: "m" } } }); }
      return apiTurn({ acao: "encaminhar_humano", motivo: "orcamento_lista", intencao: "orcamento_lista" });
    });
    const before = await getSession(phone);
    const r = await sendText(phone, "preciso de orçamento", { msgId: "a2_s1" });
    assert.deepEqual(bodies(r.calls), []);
    const s = await getSession(phone);
    assert.equal(s.handoffDone ?? false, false, "decisão obsoleta não encaminha");
    assert.equal(s.pipelineStatus ?? null, before.pipelineStatus ?? null);
    assert.equal(s.history.filter((m) => m.role === "assistant").length, 0);
  });

  test("atendente assume durante a geração: nada sai e a sessão não recebe a decisão", async () => {
    const phone = "5519940000009";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => {
      if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
      await forceSetSession(phone, (s) => { s.humanOwnership = { assumedAt: new Date().toISOString(), attendantName: "Atendente Fictícia", cycleId: s.cycleId || null }; });
      return apiTurn({ acao: "encaminhar_humano", motivo: "orcamento_lista" });
    });
    const r = await sendText(phone, "preciso de orçamento de 100 canetas", { msgId: "a2_h1" });
    assert.deepEqual(bodies(r.calls), []);
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "assistant" && m.agentV2).length, 0);
    assert.notEqual(s.handoffReason, "erro_tecnico");
  });
});

describe("A2 — falha de mídia preserva referência e motivo", () => {
  test("download falha após a nova tentativa: o histórico guarda o arquivo (id, tipo, motivo) e a equipe é acionada", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("/v19.0/media_falha")) return { ok: false, status: 500, text: async () => "meta fora" };
      return orig(url, opts);
    };
    const phone = "5519940000010";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => (params.tools ? apiTurn() : anthropicSpy.textResponse("{}")));
    try {
      await postWebhook(imageWebhookBody(phone, { msgId: "a2_img1", mediaId: "media_falha", caption: "lista da escola, ignorar os itens riscados" }));
    } finally { globalThis.fetch = orig; }
    const s = await getSession(phone);
    const stub = s.history.find((m) => m.metaMessageId === "a2_img1");
    assert.ok(stub, "a mensagem com a mídia NÃO se perdeu");
    assert.equal(stub.mediaFailed, true);
    assert.equal(stub.mediaId, "media_falha");
    assert.equal(stub.mediaType, "image");
    assert.match(stub.mediaFailureReason, /500/);
    assert.match(String(stub.content), /itens riscados/, "a legenda (instrução do cliente) foi preservada");
    assert.equal(s.history.filter((m) => m.metaMessageId === "a2_img1").length, 1);
    assert.equal(s.handoffReason, "midia_nao_interpretada");
  });

  test("falha transitória do download: a nova tentativa resolve (nada de 'arquivo não lido')", async () => {
    const orig = globalThis.fetch;
    let n = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("/v19.0/media_flaky") && n++ === 0) return { ok: false, status: 503, text: async () => "ocupado" };
      return orig(url, opts);
    };
    const phone = "5519940000011";
    await seedPj(phone);
    anthropicSpy.setResponder(async (params) => (params.tools ? apiTurn() : anthropicSpy.textResponse("{}")));
    try { await postWebhook(imageWebhookBody(phone, { msgId: "a2_img2", mediaId: "media_flaky" })); } finally { globalThis.fetch = orig; }
    const s = await getSession(phone);
    const m = s.history.find((x) => x.metaMessageId === "a2_img2");
    assert.ok(m && !m.mediaFailed);
  });
});
