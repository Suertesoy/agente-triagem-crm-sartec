// Regressão: lentidão ao digitar no painel.
//
// Causa: loadQueue() roda a cada 6s e chamava renderPipeline() — que derruba e
// reconstrói TODOS os cards do Kanban (PF + PJ, incluindo a coluna Resolvidos) —
// mesmo com o Kanban oculto (aba Conversas) ou com o chat aberto. Em Chrome
// real: ~40ms (60 conversas), ~190ms (300), ~520ms (800) de main thread
// bloqueada a cada poll, atrasando as teclas do composer.
//
// Correção: adiar só a reconstrução do DOM quando o Kanban não está em vista
// (shouldDeferPipelineRender) e redesenhar ao voltar (flushPipelineIfDirty).
// Alertas de mensagem nova continuam rodando (flushCardNewArrivals).
// Mesmo padrão dos outros testes do painel: funções extraídas do próprio
// painel/index.html e avaliadas isoladamente.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(HERE, "..", "painel", "index.html"), "utf8");

function extract(regex, label) {
  const m = html.match(regex);
  if (!m) throw new Error(`${label} não encontrado em painel/index.html`);
  return m[0];
}

const deferSrc = extract(/function shouldDeferPipelineRender\([\s\S]*?\n\}\r?\n/, "shouldDeferPipelineRender()");
const flushSrc = extract(/function flushPipelineIfDirty\([\s\S]*?\n\}\r?\n/, "flushPipelineIfDirty()");
const loadQueueSrc = extract(/async function loadQueue\([\s\S]*?\n\}\r?\n/, "loadQueue()");
const inPlaceSrc = extract(/function updateInPlaceDeliveryStatuses\([\s\S]*?\n\}\r?\n/, "updateInPlaceDeliveryStatuses()");

function makeEnv(state) {
  const calls = { renderPipeline: 0, renderMob: 0 };
  const env = new Function("state", "calls", `
    let currentTab = state.currentTab, openModalPhone = state.openModalPhone, _pipelineDirty = state._pipelineDirty;
    const window = { __onboardingActive: state.onboarding, innerWidth: state.width ?? 1280 };
    const allConvs = [];
    const _mobActiveStage = {};
    function renderPipeline() { calls.renderPipeline++; }
    function renderMobStageCards() { calls.renderMob++; }
    ${deferSrc}
    ${flushSrc}
    return {
      defer: shouldDeferPipelineRender, flush: flushPipelineIfDirty,
      set(k, v) { if (k === "tab") currentTab = v; if (k === "modal") openModalPhone = v; if (k === "dirty") _pipelineDirty = v; },
      get dirty() { return _pipelineDirty; },
    };
  `)(state, calls);
  return { env, calls };
}

describe("adiamento da reconstrução do Kanban", () => {
  test("Kanban visível e sem chat aberto: renderiza normalmente", () => {
    for (const tab of ["pf", "pj"]) {
      const { env } = makeEnv({ currentTab: tab, openModalPhone: null, _pipelineDirty: false });
      assert.equal(env.defer(), false);
    }
  });

  test("aba Conversas/Métricas ou chat aberto: adia", () => {
    assert.equal(makeEnv({ currentTab: "convs", openModalPhone: null }).env.defer(), true);
    assert.equal(makeEnv({ currentTab: "metrics", openModalPhone: null }).env.defer(), true);
    assert.equal(makeEnv({ currentTab: "pf", openModalPhone: "5511999999999" }).env.defer(), true);
  });

  test("ao voltar ao Kanban com dados pendentes, redesenha uma vez e limpa o flag", () => {
    const { env, calls } = makeEnv({ currentTab: "pf", openModalPhone: null, _pipelineDirty: true });
    env.flush();
    assert.equal(calls.renderPipeline, 1);
    assert.equal(env.dirty, false);
    env.flush();
    assert.equal(calls.renderPipeline, 1, "sem pendência não redesenha de novo");
  });

  test("flush não redesenha enquanto o Kanban continua fora de vista", () => {
    const { env, calls } = makeEnv({ currentTab: "convs", openModalPhone: null, _pipelineDirty: true });
    env.flush();
    assert.equal(calls.renderPipeline, 0);
    assert.equal(env.dirty, true);
  });

  test("mobile também redesenha os cards por estágio no flush", () => {
    const { env, calls } = makeEnv({ currentTab: "pf", openModalPhone: null, _pipelineDirty: true, width: 390 });
    env.flush();
    assert.equal(calls.renderMob, 2);
  });
});

describe("loadQueue e switchTab", () => {
  test("loadQueue decide por shouldDeferPipelineRender e mantém os alertas de mensagem nova", () => {
    assert.match(loadQueueSrc, /shouldDeferPipelineRender\(\)/);
    assert.match(loadQueueSrc, /_pipelineDirty = true/);
    assert.match(loadQueueSrc, /processCardNewMsg\(c\.phone, c\)/);
    assert.match(loadQueueSrc, /flushCardNewArrivals\(allConvs\)/);
    // dados/cabeçalho/título continuam sendo atualizados em todo poll
    assert.match(loadQueueSrc, /updateHeader\(allConvs\)/);
    assert.match(loadQueueSrc, /updateDocTitle\(allConvs\)/);
  });

  test("renderPipeline continua disparando os alertas via flushCardNewArrivals", () => {
    const rp = extract(/function renderPipeline\([\s\S]*?\n\}\r?\n/, "renderPipeline()");
    assert.match(rp, /flushCardNewArrivals\(convs\)/);
  });

  test("switchTab redesenha o Kanban pendente", () => {
    const st = extract(/function switchTab\([\s\S]*?\n\}\r?\n/, "switchTab()");
    assert.match(st, /flushPipelineIfDirty\(\)/);
  });
});

describe("updateInPlaceDeliveryStatuses", () => {
  test("não faz um querySelector por mensagem (indexa as bolhas uma vez)", () => {
    assert.doesNotMatch(inPlaceSrc, /querySelector\(`\[data-meta-msg-id/);
    assert.match(inPlaceSrc, /querySelectorAll\("\[data-meta-msg-id\]"\)/);
  });

  test("continua atualizando o status da bolha correta", () => {
    function el(id) {
      const status = { textContent: "Enviado", className: "msg-status st-sent", classList: { contains: c => status.className.split(" ").includes(c) }, previousElementSibling: null, remove() {} };
      return { dataset: { metaMsgId: id }, status, querySelector: s => (s === ".msg-status" ? status : null) };
    }
    const a = el("wamid.A"), b = el("wamid.B");
    const container = { querySelectorAll: () => [a, b] };
    const run = new Function("formatDeliveryStatus", `${inPlaceSrc}; return updateInPlaceDeliveryStatuses;`)(
      msg => ({ cls: "st-read", text: msg.text }));
    run(container, [
      { metaMessageId: "wamid.B", role: "assistant", text: "Lido" },
      { metaMessageId: "wamid.X", role: "assistant", text: "ignorada" },
      { metaMessageId: "wamid.A", role: "user", text: "cliente: ignorada" },
    ]);
    assert.equal(b.status.textContent, "Lido");
    assert.equal(a.status.textContent, "Enviado");
  });
});
