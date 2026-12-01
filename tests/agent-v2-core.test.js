// Agente conversacional V2 — núcleo puro (sem rede, sem Redis).
// Os testes conferem AÇÕES, LIMITES e ESTRUTURA. Nenhum teste exige frase exata
// da IA: a qualidade da linguagem é medida na avaliação (scripts/agent-v2-eval).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { validateReply } from "../lib/agent/v2/guard.js";
import { deriveAttendanceState, ATTENDANCE_STATES, ownershipFingerprint, mergeLiveOwnership } from "../lib/agent/v2/attendance.js";
import { buildTurnContext, authorLabel } from "../lib/agent/v2/context.js";
import { applyPolicy, buildRequest, GUARD_FALLBACK_TEXT } from "../lib/agent/v2/engine.js";
import { parseTurn, TURN_TOOL, TURN_TOOL_NAME } from "../lib/agent/v2/tool.js";
import { STATIC_SYSTEM_PROMPT, PROMPT_VERSION } from "../lib/agent/v2/prompt.js";
import { FACTS, OFFICIAL_LITERALS } from "../lib/agent/v2/knowledge.js";
import { costOf, isConversationalV2Enabled, getV2Model } from "../lib/agent/v2/config.js";

const NOW = new Date("2026-11-30T15:00:00Z");
const ago = (min) => new Date(NOW.getTime() - min * 60000).toISOString();
const decision = (over = {}) => ({
  intencao: "outro", perfil: "desconhecido", categoria: "cliente",
  sinais: { frustracao: false, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false },
  acao: "nenhuma", motivo: "nenhum", prioridade: "normal", responder: true, resposta: "ok",
  fatos_usados: [], resumo_interno: "", itens: [], ...over,
});

describe("V2 — verificador (guard)", () => {
  test("valores só passam se o fato que os contém foi citado; inventados nunca", () => {
    const d = decision({ fatos_usados: ["xerox_precos"] });
    assert.equal(validateReply("A cópia P&B em A4 sai por R$0,50.", { decision: d }).ok, true);
    const notCited = validateReply("A cópia P&B em A4 sai por R$0,50.", { decision: decision() });
    assert.equal(notCited.ok, false);
    assert.match(notCited.violations[0].detail, /não foi citado/);
    const invented = validateReply("O caderno custa R$ 23,90.", { decision: d });
    assert.equal(invented.ok, false);
    assert.equal(invented.violations[0].code, "literal_nao_rastreavel");
  });
  test("telefone e link inventados são barrados; os oficiais citados passam; o que o cliente escreveu passa", () => {
    assert.equal(validateReply("Liga no (12) 99999-0000.", { decision: decision({ fatos_usados: ["telefone"] }) }).ok, false);
    assert.equal(validateReply("O telefone da loja é (12) 3934-1666.", { decision: decision({ fatos_usados: ["telefone"] }) }).ok, true);
    assert.equal(validateReply("Fala com o setor de cópias: https://wa.me/551239341666", { decision: decision({ fatos_usados: ["xerox_setor"] }) }).ok, true);
    assert.equal(validateReply("Anotei as 3 resmas por R$ 30.", { decision: decision(), conversationText: "Cliente: quero 3 resmas, vi por R$ 30 no site" }).ok, true);
  });
  test("afirmar encaminhamento exige encaminhamento gravado; avisar pessoa específica nunca", () => {
    const claim = "Vou encaminhar você para a nossa equipe.";
    assert.equal(validateReply(claim, { decision: decision() }).violations[0].code, "acao_nao_executada");
    assert.equal(validateReply(claim, { decision: decision(), handoffExecuted: true }).ok, true);
    assert.equal(validateReply(claim, { decision: decision(), alreadyHandedOff: true }).ok, true);
    const person = validateReply("Já avisei o Pedro, ele vai te chamar.", { decision: decision(), handoffExecuted: true, attendantNames: ["Pedro"] });
    assert.ok(person.violations.some((v) => v.code === "notificacao_pessoal"));
    assert.ok(person.violations.some((v) => v.code === "fala_pelo_atendente"));
  });
  test("estoque: não afirma nem nega disponibilidade; catálogo como categoria é permitido", () => {
    for (const t of ["Tem sim, temos em estoque!", "Infelizmente não temos esse modelo.", "Esse item está disponível."]) {
      assert.ok(validateReply(t, { decision: decision(), handoffExecuted: true }).violations.some((v) => v.code === "estoque_afirmado"), t);
    }
    assert.equal(validateReply("Trabalhamos com cadernos; vou pedir para a equipe conferir se temos esse modelo e o valor.", { decision: decision(), handoffExecuted: true }).ok, true);
  });
  test("identidade, funcionamento de hoje e capacidade inventada", () => {
    assert.equal(validateReply("Oi! Aqui é a Ana, da Sartec.", { decision: decision() }).ok, false);
    assert.equal(validateReply("Sou atendente da loja.", { decision: decision() }).ok, false);
    assert.equal(validateReply("Não sou humano, sou o assistente virtual da Sartec.", { decision: decision() }).ok, true);
    assert.equal(validateReply("Estamos abertos agora, pode vir!", { decision: decision() }).ok, false);
    assert.equal(validateReply("Não consegui abrir o seu PDF.", { decision: decision(), mediaReadable: null }).ok, false);
    assert.equal(validateReply("Não consegui abrir o seu arquivo, pode mandar uma foto?", { decision: decision(), mediaReadable: false }).ok, true);
  });
  test("fornecedor não recebe pedido de CNPJ, lista ou orçamento (coerência com a leitura da própria IA)", () => {
    const d = decision({ categoria: "fornecedor", intencao: "fornecedor" });
    assert.ok(validateReply("Pode mandar o CNPJ e a lista de itens para orçamento?", { decision: d, handoffExecuted: true }).violations.some((v) => v.code === "fornecedor_tratado_como_comprador"));
    assert.equal(validateReply("Vou encaminhar você para a nossa equipe dar continuidade.", { decision: d, handoffExecuted: true }).ok, true);
  });
  test("o literal de fallback é verdadeiro quando há encaminhamento", () => {
    assert.equal(validateReply(GUARD_FALLBACK_TEXT, { decision: decision(), alreadyHandedOff: true }).ok, true);
  });
});

describe("V2 — estado do atendimento (posse)", () => {
  const base = { status: "ativo", currentCycleStartedAt: ago(60), history: [] };
  test("triagem, aguardando, conduzindo (posse persistente no ciclo) e resolvido", () => {
    assert.equal(deriveAttendanceState(base, NOW).state, ATTENDANCE_STATES.TRIAGE);
    const waiting = { ...base, handoffDone: true, status: "aguardando_humano" };
    assert.equal(deriveAttendanceState(waiting, NOW).state, ATTENDANCE_STATES.WAITING);
    assert.equal(deriveAttendanceState({ ...waiting, activeAttendant: { id: "ana", name: "Ana" }, activeAttendantAt: ago(2) }, NOW).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    // Posse velha (painel fechado sem limpar) não conta.
    assert.equal(deriveAttendanceState({ ...waiting, activeAttendant: { id: "ana" }, activeAttendantAt: ago(20) }, NOW).state, ATTENDANCE_STATES.WAITING);
    const human = (min) => ({ role: "assistant", sentByHuman: true, attendantName: "Ana", content: "oi", createdAt: ago(min) });
    assert.equal(deriveAttendanceState({ ...waiting, history: [human(10)] }, NOW).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    // V2.1.1: resposta humana antiga continua sendo posse (orçamento pode levar horas).
    assert.equal(deriveAttendanceState({ ...waiting, history: [human(45)] }, NOW).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    assert.equal(deriveAttendanceState({ ...waiting, currentCycleStartedAt: ago(60 * 6), history: [human(60 * 5)] }, NOW).state, ATTENDANCE_STATES.HUMAN_ACTIVE);
    // Resposta humana de CICLO ANTERIOR não conta (caso Tintex).
    assert.equal(deriveAttendanceState({ ...waiting, currentCycleStartedAt: ago(5), history: [human(30)] }, NOW).state, ATTENDANCE_STATES.WAITING);
    assert.equal(deriveAttendanceState({ ...base, status: "resolvido" }, NOW).state, ATTENDANCE_STATES.RESOLVED);
  });
  test("assinatura de posse e preservação da posse gravada pelo painel sem lock", () => {
    const s = { status: "ativo", history: [] };
    const fp = ownershipFingerprint(s);
    s.status = "aguardando_humano"; // encaminhamento da própria IA não muda a assinatura
    assert.equal(ownershipFingerprint(s), fp);
    assert.equal(mergeLiveOwnership(s, { activeAttendant: { id: "ana", name: "Ana" }, activeAttendantAt: ago(0) }), true);
    assert.equal(s.activeAttendant.id, "ana");
    assert.notEqual(ownershipFingerprint(s), fp);
  });
});

describe("V2 — contexto: autoria e ciclos (correções da auditoria)", () => {
  // Reconstrução anonimizada do caso Tintex (25/11).
  const tintex = {
    status: "ativo", clientType: "pj", currentCycleStartedAt: ago(2), returning: { startedAt: ago(2) },
    previousCycles: [{ resolvedAt: ago(1500), demandType: "produto", agentSummary: "Fornecedor pede contato do setor de compras", cardTitle: "Produtos" }],
    history: [
      { role: "user", content: "Sou fornecedor e gostaria de falar com setor de compras", createdAt: ago(9000) },
      { role: "assistant", content: "boa tarde! 12 3934-1666 PEDRO", sentByHuman: true, attendantName: "Ana Flores", createdAt: ago(2700) },
      { role: "user", content: "Vc consegue ver as msg anteriores, Pedro?", createdAt: ago(2670) },
      { role: "user", content: "Bom dia", createdAt: ago(1) },
    ],
  };
  test("mensagem humana vira 'Atendente (nome)', nunca fala do assistente; ciclo anterior só como resumo", () => {
    const ctx = buildTurnContext(tintex, { now: NOW, attendance: deriveAttendanceState(tintex, NOW) });
    assert.equal(authorLabel(tintex.history[1]), "Atendente (Ana Flores)");
    assert.match(ctx.contextText, /Atendente \(Ana Flores\)[^\n]*PEDRO/);
    assert.doesNotMatch(ctx.contextText, /Assistente virtual[^\n]*PEDRO/);
    const [before, after] = ctx.contextText.split("Conversa do ciclo atual");
    assert.match(before, /Ciclos anteriores/);
    assert.match(before, /Fornecedor pede contato do setor de compras/);
    assert.doesNotMatch(after, /Pedro\?/, "a pergunta antiga não entra como conversa atual");
    assert.match(ctx.contextText, /## 5\. Mensagem recebida\nCliente · há 1 min: Bom dia$/);
    assert.equal(ctx.pendingText, "Bom dia");
  });
  test("estado, ações executadas e eventos do turno chegam como fatos", () => {
    const s = { ...tintex, handoffDone: true, status: "aguardando_humano", handoffAt: ago(1), handoff: { reason: "fornecedor", priority: "normal", requestedAt: ago(1) } };
    const ctx = buildTurnContext(s, { now: NOW, attendance: deriveAttendanceState(s, NOW), events: ["o cliente se identificou como Pessoa jurídica"], pjLunch: true });
    assert.match(ctx.contextText, /aguardando_atendente/);
    assert.match(ctx.contextText, /encaminhamento para a equipe GRAVADO[^;]*motivo: fornecedor/);
    assert.match(ctx.contextText, /Pessoa jurídica \(agora\)/);
    assert.match(ctx.contextText, /horário de almoço/);
  });
  test("mídia do turno vai como bloco; mídia ilegível é declarada", () => {
    const s = { status: "ativo", history: [{ role: "user", content: "olha a lista", mediaType: "image", createdAt: ago(0) }] };
    const ok = buildTurnContext(s, { now: NOW, attendance: { state: "triagem" }, media: { kind: "image", mimeType: "image/png", base64: "AAA" } });
    assert.equal(ok.content[0].type, "image");
    const bad = buildTurnContext(s, { now: NOW, attendance: { state: "triagem" }, media: { kind: "image", base64: "AAA" }, mediaReadable: false });
    assert.equal(bad.content.length, 1);
    assert.match(bad.contextText, /NÃO pôde ser lida/);
  });
});

describe("V2 — política do código sobre a decisão da IA", () => {
  const triage = { state: ATTENDANCE_STATES.TRIAGE };
  test("fornecedor: encaminha com motivo próprio, independente de PF/PJ", () => {
    const p = applyPolicy({ decision: decision({ intencao: "fornecedor", categoria: "fornecedor", perfil: "pj" }), session: { clientType: "pj" }, attendance: triage });
    assert.deepEqual([p.action.type, p.action.reason], ["handoff", "fornecedor"]);
  });
  test("pedido de humano, estoque/preço e lista sempre encaminham (garantia do código)", () => {
    for (const [intencao, reason] of [["pedido_humano", "pedido_humano"], ["consulta_estoque_preco", "estoque_preco"], ["orcamento_lista", "orcamento_lista"]]) {
      const p = applyPolicy({ decision: decision({ intencao }), session: {}, attendance: triage });
      assert.deepEqual([p.action.type, p.action.reason, p.action.source], ["handoff", reason, "policy_intent"], intencao);
      assert.ok(p.needsRevision, "texto escrito sem saber do encaminhamento é revisado");
    }
  });
  test("pergunta 'é humano?' não encaminha; compra PJ vai para a fila PJ", () => {
    assert.equal(applyPolicy({ decision: decision({ intencao: "pergunta_identidade" }), session: {}, attendance: triage }).action.type, "none");
    const pj = applyPolicy({ decision: decision({ intencao: "compra_produto", perfil: "pj", acao: "encaminhar_humano", motivo: "estoque_preco" }), session: {}, attendance: triage });
    assert.deepEqual([pj.action.type, pj.action.reason], ["handoff", "pj"]);
  });
  test("rede de segurança: reclamação/urgência no texto encaminham mesmo se a IA não pediu", () => {
    const p = applyPolicy({ decision: decision({ intencao: "outro" }), session: {}, attendance: triage, pendingText: "meu pedido veio errado" });
    assert.deepEqual([p.action.type, p.action.reason], ["handoff", "reclamacao"]);
  });
  test("aguardando: frustração responde SEM destacar o card (V2.1); complemento recente fica em silêncio", () => {
    const waiting = { state: ATTENDANCE_STATES.WAITING };
    const s = { handoffDone: true, lastAgentV2ReplyAt: ago(1) };
    const frust = applyPolicy({ decision: decision({ intencao: "reclamacao_atendimento", sinais: { frustracao: true, mudanca_de_assunto: false, cliente_repetiu_informacao: false, urgencia: false } }), session: s, attendance: waiting, now: NOW });
    assert.equal(frust.action.type, "none", "V2.1: sem destaque automático por frustração");
    assert.equal(frust.responder, true);
    const compl = applyPolicy({ decision: decision({ intencao: "complemento_informacao" }), session: s, attendance: waiting, now: NOW, pendingText: "é o caderno azul" });
    assert.equal(compl.responder, false);
  });
  test("já encaminhado: pedir 'encaminhar' de novo sem motivo não destaca o card nem vira reclamação", () => {
    const p = applyPolicy({ decision: decision({ acao: "encaminhar_humano", motivo: "pj" }), session: { handoffDone: true }, attendance: { state: ATTENDANCE_STATES.WAITING } });
    assert.equal(p.action.type, "none");
  });
  test("atendente conduzindo: nunca fala", () => {
    const p = applyPolicy({ decision: decision({ intencao: "pergunta_identidade" }), session: { handoffDone: true }, attendance: { state: ATTENDANCE_STATES.HUMAN_ACTIVE } });
    assert.equal(p.responder, false);
  });
});

describe("V2 — contrato, prompt e requisição", () => {
  test("ferramenta estrita com todos os campos obrigatórios; parse normaliza", () => {
    assert.equal(TURN_TOOL.strict, true);
    assert.equal(TURN_TOOL.input_schema.additionalProperties, false);
    assert.deepEqual([...TURN_TOOL.input_schema.required].sort(), Object.keys(TURN_TOOL.input_schema.properties).sort());
    const d = parseTurn({ content: [{ type: "tool_use", name: TURN_TOOL_NAME, input: { ...decision(), motivo: "inexistente", fatos_usados: ["telefone", "x"] } }] });
    assert.equal(d.motivo, null);
    assert.deepEqual(d.fatos_usados, ["telefone"]);
    assert.equal(parseTurn({ content: [{ type: "text", text: "oi" }] }), null);
  });
  test("prompt em 5 seções, estático (sem dados por requisição) e sem frases prontas obrigatórias", () => {
    for (const s of ["## 1. Identidade e personalidade", "## 2. Conhecimento oficial da Sartec", "## 3. Limites operacionais"]) assert.ok(STATIC_SYSTEM_PROMPT.includes(s), s);
    assert.match(STATIC_SYSTEM_PROMPT, /NÃO são textos para copiar/);
    assert.doesNotMatch(STATIC_SYSTEM_PROMPT, /\d{4}-\d{2}-\d{2}T/);
    for (const f of Object.values(FACTS)) assert.ok(STATIC_SYSTEM_PROMPT.includes(f));
    assert.ok(PROMPT_VERSION.startsWith("v2"));
    assert.ok(OFFICIAL_LITERALS.money.has("R$0,50") && OFFICIAL_LITERALS.phone.has("39341666"));
  });
  test("requisição: cache no prefixo estático, tool_choice auto (compatível com Sonnet 5.5), esforço só nos modelos 5.x", () => {
    const r = buildRequest({ model: "claude-sonnet-5-5", effort: "low", content: [{ type: "text", text: "x" }] });
    assert.deepEqual(r.tool_choice, { type: "auto" });
    assert.deepEqual(r.system[0].cache_control, { type: "ephemeral" });
    assert.equal(r.system[0].text, STATIC_SYSTEM_PROMPT);
    assert.deepEqual(r.output_config, { effort: "low" });
    assert.equal(buildRequest({ model: "claude-haiku-4-5-20251001", content: [] }).output_config, undefined);
  });
  test("flag desligada por padrão; modelo padrão explícito; custo calculado com cache", () => {
    assert.equal(isConversationalV2Enabled({}), false);
    assert.equal(isConversationalV2Enabled({ AGENT_CONVERSATIONAL_V2: "true" }), true);
    assert.equal(getV2Model({ AGENT_V2_MODEL: "claude-haiku-5-5" }), "claude-haiku-5-5");
    assert.equal(getV2Model({ AGENT_V2_MODEL: "gpt" }), "claude-haiku-5-5", "padrão V2.1: Haiku 5.5");
    const c = costOf("claude-haiku-5-5", { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000 });
    assert.ok(Math.abs(c - (1000 * 0.10 + 200 * 0.50 + 3000 * 0.01) / 1e6) < 1e-12);
  });
});
