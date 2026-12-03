// Agente conversacional V2 pelo webhook REAL (flag ligada), com modelo simulado.
// Dados SINTÉTICOS. Verifica ações, estados e o caminho do texto (o que a IA
// escreveu é o que sai, depois de verificado) — nunca uma frase exata.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis, rawClient, anthropicSpy, outboundMessages, sendText, sendInteractiveButton,
  callBurstSweep, getSession, forceSetSession,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME } from "../lib/agent/v2/tool.js";
import { GUARD_FALLBACK_TEXT } from "../lib/agent/v2/engine.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

const turn = (over = {}) => ({
  intencao: "outro", perfil: "desconhecido", categoria: "cliente",
  sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
  acao: "nenhuma", motivo: "nenhum", prioridade: "normal", responder: true, resposta: "",
  fatos_usados: [], resumo_interno: "resumo de teste", itens: [], ...over,
});
const toolResponse = (input) => ({
  content: [{ type: "tool_use", id: "toolu_v2", name: TURN_TOOL_NAME, input: completeTurn(input) }],
  usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 },
  stop_reason: "tool_use",
});
// Responder em sequência: cada chamada ao agente consome o próximo turno; a extração
// de lista escolar (sem tools) recebe JSON vazio.
function script(...turns) {
  const queue = [...turns];
  const seen = [];
  anthropicSpy.setResponder(async (params) => {
    if (!params.tools || params.tools[0]?.name === "registrar_lista") return anthropicSpy.textResponse("{}");
    seen.push(params);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (typeof next === "function") return next(params);
    if (next instanceof Error) throw next;
    return toolResponse(next);
  });
  return seen;
}
const trace = async (phone) => (await rawClient.lrange(`sartec:agentv2:trace:${phone}`, 0, -1)).map((x) => JSON.parse(x));

beforeEach(() => {
  FakeRedis._reset();
  anthropicSpy.resetAnthropicSpy();
  process.env.AGENT_CONVERSATIONAL_V2 = "true";
  process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
  // Turno agrupado curto para o teste (mesma convenção de agent-approved-replies.test.js).
  process.env.AGENT_BURST_QUIET_MS = "30";
  process.env.AGENT_BURST_FAST_QUIET_MS = "30";
  process.env.AGENT_BURST_MAX_MS = "300";
});
after(() => {
  for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_FAST_QUIET_MS", "AGENT_BURST_MAX_MS"]) delete process.env[k];
});

describe("V2 pelo webhook — compreensão e ações", () => {
  test("'Falo com humano?': a IA responde a pergunta (sem botões, sem encaminhar à força)", async () => {
    const phone = "+5512981000001";
    const reply = "Não, eu sou o assistente virtual da Sartec. Posso adiantar seu atendimento ou passar você para a equipe, se preferir.";
    const seen = script(turn({ intencao: "pergunta_identidade", resposta: reply }));
    const { calls } = await sendText(phone, "Falo com humano?", { msgId: "h1" });
    assert.deepEqual(texts(calls), [reply], "o texto enviado é o escrito pela IA");
    const s = await getSession(phone);
    assert.equal(Boolean(s.handoffDone), false);
    assert.equal(seen.length, 1);
    // Requisição: prefixo estático com cache, mensagem com autoria e seções 4/5.
    assert.deepEqual(seen[0].system[0].cache_control, { type: "ephemeral" });
    assert.match(seen[0].messages[0].content.at(-1).text, /## 5\. Mensagem recebida\nCliente[^\n]*Falo com humano\?/);
    const [t] = await trace(phone);
    assert.equal(t.model, "claude-haiku-5-5");
    assert.equal(t.usage.cacheRead, 3000);
    assert.ok(t.usage.cost > 0);
  });

  test("pedido direto de atendente: encaminhamento GRAVADO antes do texto, que é da IA", async () => {
    const phone = "+5512981000002";
    const reply = "Beleza, vou te passar para a nossa equipe continuar por aqui.";
    script(turn({ intencao: "pedido_humano", acao: "encaminhar_humano", motivo: "pedido_humano", resposta: reply }));
    const { calls } = await sendText(phone, "quero falar com um atendente", { msgId: "h2" });
    assert.deepEqual(texts(calls), [reply]);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.equal(s.handoffReason, "pedido_humano");
    assert.equal(s.handoff.trigger, "agent_v2_ai");
    const last = s.history.at(-1);
    assert.equal(last.agentV2, true);
    assert.ok(new Date(s.handoff.persistedAt) <= new Date(last.createdAt), "estado gravado antes da resposta");
  });

  test("fornecedor (com 'compras' no texto): categoria Fornecedor, NÃO vira PJ; pedido de CNPJ é recusado e reescrito", async () => {
    const phone = "+5512981000003";
    const good = "Beleza, vou encaminhar você para a nossa equipe dar continuidade.";
    const seen = script(
      turn({ intencao: "fornecedor", categoria: "fornecedor", acao: "encaminhar_humano", motivo: "fornecedor", resposta: "Claro! Pode mandar o CNPJ e a lista de produtos?" }),
      turn({ intencao: "fornecedor", categoria: "fornecedor", acao: "encaminhar_humano", motivo: "fornecedor", resposta: good }),
    );
    await sendText(phone, "Sou fornecedor e gostaria de falar com o setor de compras, por gentileza", { msgId: "f1" });
    await sleep(70);
    const sw = await callBurstSweep();
    assert.deepEqual(texts(sw.calls), [good]);
    assert.equal(seen.length, 2, "uma regeneração");
    assert.match(seen[1].messages[0].content.at(-1).text, /fornecedor_tratado_como_comprador/);
    const s = await getSession(phone);
    assert.equal(s.handoffReason, "fornecedor");
    assert.equal(s.demandType, "fornecedor");
    assert.notEqual(s.clientType, "pj", "fornecedor independe de PF/PJ");
    assert.match(s.cardTitle, /^Fornecedor/);
  });

  test("botão PJ: encaminhamento PJ imediato e gravado; a mensagem é da IA (sem o texto fixo de orçamento/CNPJ)", async () => {
    const phone = "+5512981000004";
    const reply = "Certo, vou passar você para a equipe de empresas.";
    script(turn({ perfil: "pj", intencao: "cumprimento", resposta: reply }));
    const hi = await sendText(phone, "Bom dia", { msgId: "pj0" });
    assert.equal(outboundMessages(hi.calls)[0].type, "interactive", "cumprimento sem pedido: botões (componente interativo)");
    const { calls } = await sendInteractiveButton(phone, { id: "client_type_pj", msgId: "pj1" });
    assert.deepEqual(texts(calls), [reply]);
    const s = await getSession(phone);
    assert.deepEqual([s.clientType, s.handoffReason, s.handoff.trigger], ["pj", "pj", "pj_instant"]);
    assert.ok(!texts(calls)[0].includes("CNPJ"));
  });

  test("aguardando a equipe: complemento simples fica em silêncio; reclamação de demora responde sem destacar o card (V2.1)", async () => {
    const phone = "+5512981000005";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", handoffDone: true, status: "aguardando_humano", handoffAt: ago(30), handoffReason: "estoque_preco",
      handoffPriority: "normal", handoff: { reason: "estoque_preco", priority: "normal", requestedAt: ago(30) },
      currentCycleStartedAt: ago(40), history: [{ role: "user", content: "vocês têm caderno de desenho A3?", createdAt: ago(31) }],
    }));
    script(turn({ intencao: "complemento_informacao", responder: false, itens: ["caderno de desenho A3, capa preta"] }));
    // V2.1.2: aguardando a equipe, as mensagens também são agrupadas (resposta pelo sweep).
    const c1 = await sendText(phone, "de capa preta", { msgId: "w1" });
    assert.deepEqual(texts(c1.calls), []);
    await sleep(70);
    assert.deepEqual(texts((await callBurstSweep()).calls), []);
    assert.deepEqual((await getSession(phone)).agentItems, ["caderno de desenho A3, capa preta"], "contexto atualizado");

    const reply = "Poxa, desculpe a demora. Sua conversa continua na fila da equipe.";
    script(turn({ intencao: "reclamacao_atendimento", sinais: { frustracao: true, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false }, resposta: reply }));
    const c2 = await sendText(phone, "ninguém vai me responder??", { msgId: "w2" });
    assert.deepEqual(texts(c2.calls), []);
    await sleep(70);
    assert.deepEqual(texts((await callBurstSweep()).calls), [reply]);
    const s = await getSession(phone);
    assert.equal(s.handoffPriority, "normal", "V2.1: sem destaque automático");
    assert.ok(!(s.events || []).some((e) => e.type === "attention_requested"));
  });

  test("atendente conduzindo: nenhuma resposta e, por padrão, nenhuma chamada ao modelo; briefing silencioso só com a flag", async () => {
    const phone = "+5512981000006";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", handoffDone: true, status: "aguardando_humano", currentCycleStartedAt: ago(20),
      activeAttendant: { id: "ana", name: "Ana" }, activeAttendantAt: ago(1), history: [],
    }));
    const seen = script(turn({ resposta: "não deveria sair", responder: true, acao: "encaminhar_humano", motivo: "pedido_humano" }));
    const { calls } = await sendText(phone, "oi, alguma novidade?", { msgId: "o1" });
    assert.deepEqual(texts(calls), []);
    assert.equal(seen.length, 0, "padrão: AGENT_V2_SILENT_BRIEFING desligado → nenhuma chamada");
    process.env.AGENT_V2_SILENT_BRIEFING = "true";
    try {
      const r2 = await sendText(phone, "pode ser azul", { msgId: "o2" });
      assert.deepEqual(texts(r2.calls), []);
    } finally { delete process.env.AGENT_V2_SILENT_BRIEFING; }
    assert.equal(seen.length, 1, "com a flag: uma chamada em modo silencioso, só para o briefing");
    assert.match(seen[0].messages[0].content.at(-1).text, /MODO SILENCIOSO/);
    const s = await getSession(phone);
    assert.ok(!s.history.some((m) => m.agentV2), "nenhuma mensagem da IA");
    assert.equal(s.handoff, undefined, "nenhuma ação executada");
  });

  test("corrida: atendente abre a conversa DURANTE a geração → a resposta não sai e a posse não é apagada", async () => {
    const phone = "+5512981000007";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", handoffDone: true, status: "aguardando_humano", currentCycleStartedAt: ago(20), history: [],
    }));
    script(async () => {
      // O painel grava a posse sem lock enquanto o modelo responde.
      const raw = JSON.parse(await rawClient.get(`sartec:${phone}`));
      raw.activeAttendant = { id: "bruno", name: "Bruno" };
      raw.activeAttendantAt = new Date().toISOString();
      await rawClient.set(`sartec:${phone}`, JSON.stringify(raw));
      return toolResponse(turn({ intencao: "pergunta_identidade", resposta: "Sou o assistente virtual da Sartec." }));
    });
    const { calls } = await sendText(phone, "estou falando com robô?", { msgId: "r1" });
    assert.deepEqual(texts(calls), []);
    await sleep(70);
    const sw = await callBurstSweep();
    assert.deepEqual(texts(sw.calls), [], "resultado descartado: a posse mudou durante a geração");
    const s = await getSession(phone);
    assert.equal(s.activeAttendant?.id, "bruno", "posse gravada pelo painel preservada");
    assert.ok(!s.history.some((m) => m.agentV2));
  });
});

describe("V2 pelo webhook — limites, falhas e fluxos preservados", () => {
  test("estoque: afirmar disponibilidade é recusado duas vezes → literal de segurança, com encaminhamento gravado", async () => {
    const phone = "+5512981000008";
    const seen = script(turn({ intencao: "consulta_estoque_preco", acao: "encaminhar_humano", motivo: "estoque_preco", resposta: "Tem sim! Temos em estoque." }));
    await sendText(phone, "vocês têm mochila da Barbie?", { msgId: "e1" });
    await sleep(70);
    const sw = await callBurstSweep();
    assert.deepEqual(texts(sw.calls), [GUARD_FALLBACK_TEXT]);
    assert.equal(seen.length, 2, "uma regeneração e depois o literal");
    const s = await getSession(phone);
    assert.equal(s.handoffReason, "estoque_preco");
    const [t] = await trace(phone);
    assert.equal(t.fallback, "verificacao");
  });

  test("API indisponível (ex.: sem crédito): fallback técnico com encaminhamento; já na fila → silêncio", async () => {
    const phone = "+5512981000009";
    script(new Error("Your credit balance is too low"));
    const { calls } = await sendText(phone, "quero falar com um atendente agora", { msgId: "x1" });
    const s = await getSession(phone);
    // A2: pedido explícito de humano não depende do modelo — encaminha pelo gatilho, com o texto aprovado.
    assert.equal(s.handoffReason, "pedido_humano");
    assert.equal(texts(calls).length, 1);
    assert.doesNotMatch(texts(calls)[0], /problema técnico|erro/i);
    const again = await sendText(phone, "alô?", { msgId: "x2" });
    assert.deepEqual(texts(again.calls), []);
    const [t] = await trace(phone);
    assert.equal(t.fallback, "api_indisponivel");
  });

  test("retorno após resolução com problema: novo ciclo encaminhado (garantia) e resposta da IA", async () => {
    const phone = "+5512981000010";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", status: "resolvido", resolvedAt: ago(60 * 30), handoffDone: true, currentCycleStartedAt: ago(60 * 40),
      history: [{ role: "user", content: "quero 2 cadernos", createdAt: ago(60 * 40) }, { role: "assistant", sentByHuman: true, attendantName: "Ana", content: "separado!", createdAt: ago(60 * 39) }],
    }));
    const reply = "Poxa, sinto muito. Já deixei seu atendimento com a equipe para resolver isso.";
    script(turn({ intencao: "problema_pedido", prioridade: "alta", resposta: reply }));
    const { calls } = await sendText(phone, "o pedido veio errado", { msgId: "ret1" });
    assert.deepEqual(texts(calls), [reply]);
    const s = await getSession(phone);
    assert.deepEqual([s.status, s.handoff.trigger, s.handoffReason], ["aguardando_humano", "return_after_resolve", "reclamacao"]);
  });

  test("lista escolar: encaminha com itens registrados e mantém a extração estruturada", async () => {
    const phone = "+5512981000011";
    const reply = "Recebi a lista, vou passar para a equipe montar o orçamento.";
    script(turn({ intencao: "lista_escolar", perfil: "pf", itens: ["2 cadernos 96 folhas", "1 caixa de lápis de cor"], resposta: reply }));
    await sendText(phone, "Lista escolar do 3º ano: 2 cadernos 96 folhas, 1 caixa de lápis de cor", { msgId: "l1" });
    await sleep(70);
    const sw = await callBurstSweep();
    assert.deepEqual(texts(sw.calls), [reply]);
    const s = await getSession(phone);
    assert.equal(s.handoffReason, "orcamento_lista");
    assert.deepEqual(s.agentItems, ["2 cadernos 96 folhas", "1 caixa de lápis de cor"]);
  });

  test("pós-venda: agradecimento à solicitação de avaliação continua resolvido, sem chamar o modelo", async () => {
    const phone = "+5512981000012";
    const rid = "11111111-1111-4111-8111-111111111111";
    await forceSetSession(phone, (s) => Object.assign(s, {
      clientType: "pf", status: "resolvido", resolvedAt: ago(60 * 30), handoffDone: true,
      postSaleFeedback: { resolutionId: rid, createdAt: ago(60 * 30), review: { state: "requested", requestedAt: ago(60) } },
      history: [{ role: "assistant", content: "Muito obrigado por escolher a Sartec Papelaria!", messageType: "template", sentByTemplate: true, postSaleReview: true, createdAt: ago(60) }],
    }));
    const seen = script(turn({ resposta: "não deveria sair" }));
    const { calls } = await sendText(phone, "avaliei, obrigada!", { msgId: "pv1" });
    assert.deepEqual(texts(calls), []);
    assert.equal(seen.length, 0);
    assert.equal((await getSession(phone)).status, "resolvido");
  });

  test("flag desligada: nenhum trace V2 e o fluxo anterior responde", async () => {
    delete process.env.AGENT_CONVERSATIONAL_V2;
    anthropicSpy.setResponder((p) => (p.tools ? anthropicSpy.toolDecision({ acao: "encaminhar", motivo: "pedido_humano", resumo: "x" }) : anthropicSpy.textResponse("{}")));
    const phone = "+5512981000013";
    const { calls } = await sendText(phone, "quero falar com um atendente", { msgId: "off1" });
    assert.equal(texts(calls).length, 1);
    assert.deepEqual(await trace(phone), []);
  });
});
