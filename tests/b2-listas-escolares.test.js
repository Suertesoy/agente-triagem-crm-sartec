// B2 — leitura fiel de listas escolares × regras comerciais. Dados 100% sintéticos; nenhuma chamada real à Anthropic.
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  FakeRedis, anthropicSpy, outboundMessages, sendText, callBurstSweep, getSession, postWebhook, imageWebhookBody, sendInteractiveButton,
} from "./helpers/harness.js";
import { completeTurn } from "./helpers/v2-fixtures.js";
import { TURN_TOOL_NAME } from "../lib/agent/v2/tool.js";
import {
  extractSchoolLists, validateListResponse, detectIgnoreStruckInstruction, LIST_TOOL, LIST_TOOL_NAME, LIST_LIMITS, LIST_SYSTEM_PROMPT,
} from "../lib/school-list/extraction.js";
import { applyCommercialPolicy, getCommercialPolicy } from "../lib/school-list/commercial.js";
import { buildListApplication } from "../lib/school-list/apply.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bodies = (calls) => outboundMessages(calls).map((m) => m.text?.body ?? m.interactive?.body?.text ?? null);
const file = (tag = "a") => ({ mimeType: "image/jpeg", base64: Buffer.from(`img-${tag}`).toString("base64") });
const pdf = (tag = "p") => ({ mimeType: "application/pdf", base64: Buffer.from(`pdf-${tag}`).toString("base64") });
const it = (produto, quantidade = "1", caracteristicas = "", situacao = "ativo", observacao = "", extra = {}) => ({ produto, quantidade, caracteristicas, situacao, observacao, grupo: "", categoria: "material", duvida: "", ...extra });
const listInput = (over = {}) => ({ aluno: "", escola: "", serie: "", itens: [], continua: false, ultimo_item: "", instrucoes_do_cliente: [], cliente_pediu_ignorar_riscados: false, legibilidade: "boa", observacoes: "", ...over });
const listResp = (input, { stop = "tool_use", usage = { input_tokens: 1500, output_tokens: 700 }, start = 1 } = {}) => ({
  content: [{ type: "tool_use", id: "l", name: LIST_TOOL_NAME, input: { ...input, itens: (input.itens || []).map((x, i) => ({ posicao: start + i, ...x })) } }], usage, stop_reason: stop,
});

function listClient(...responses) {
  const reqs = [];
  const queue = [...responses];
  return { reqs, messages: { create: async (req) => { reqs.push(structuredClone(req)); const r = queue.length > 1 ? queue.shift() : queue[0]; return typeof r === "function" ? r(req) : r; } } };
}
const MODEL = "claude-haiku-4-5-20251001";
const run = (client, files, userText = "", extra = {}) => extractSchoolLists({ client, model: MODEL, files, userText, ...extra });
const reqText = (req) => req.messages[0].content.filter((b) => b.type === "text").map((b) => b.text).join("\n");

// Modelo "paginado": serve a lista verdadeira de 40 em 40, a partir da posição pedida na continuação.
function pagedClient(truth, { perCall = LIST_LIMITS.itemsPerCall, overlap = 0, skip = null, truncateCall = null } = {}) {
  let n = 0;
  return listClient((req) => {
    n += 1;
    const m = /a partir da posição (\d+)/.exec(reqText(req));
    const from = m ? Number(m[1]) : 1;
    if (truncateCall === n) return listResp(listInput({ itens: truth.slice(from - 1, from - 1 + 10) }), { stop: "max_tokens", start: from });
    const start = Math.max(1, from - overlap);
    const page = truth.slice(start - 1, start - 1 + perCall + (from - start));
    let rows = page.map((x, i) => ({ posicao: start + i, ...x }));
    if (skip != null) rows = rows.filter((x) => x.posicao !== skip);
    const last = page.length ? start + page.length - 1 : from - 1;
    return { content: [{ type: "tool_use", id: "l", name: LIST_TOOL_NAME, input: { ...listInput({ continua: last < truth.length, ultimo_item: truth[last - 1]?.produto || "" }), itens: rows } }], usage: { input_tokens: 1500, output_tokens: 900 }, stop_reason: "tool_use" };
  });
}
// Lista longa com produtos REPETIDOS legitimamente (inclusive na virada de página: posições 40/41, 80/81, 120/121).
const longTruth = (n) => Array.from({ length: n }, (_, i) => { const p = i + 1; return it(p % 40 === 0 || p % 40 === 1 ? "Caderno brochura" : `Item ${p}`, String(1 + (i % 3))); });

describe("B2 — itens riscados (duas listas, instrução na legenda)", () => {
  const TEXT = "Segue as listas, os itens riscados não precisam ser considerados no orçamento";
  test("riscados + pedido do cliente → fora da cotação (identificados, com motivo); ativos na cotação; nada inventado", async () => {
    const client = listClient(
      listResp(listInput({ aluno: "Aluno Fictício", escola: "Escola Modelo", serie: "3º ano", cliente_pediu_ignorar_riscados: true, instrucoes_do_cliente: ["itens riscados não precisam ser considerados"],
        itens: [it("Caderno 10 matérias", "2", "capa dura"), it("Lápis preto", "12", "", "riscado", "traço sobre o texto"), it("Tesoura", "1"), it("Cola bastão", "2", "", "riscado", "tachado")] })),
      listResp(listInput({ itens: [it("Estojo", "1", "", "ativo", "", { categoria: "estojo" }), it("Régua 30 cm", "1")] })),
    );
    const ex = await run(client, [file("1"), file("2")], TEXT);
    assert.equal(ex.status, "completa");
    assert.equal(ex.ignorarRiscados, true);
    const app = buildListApplication(ex, { effectiveText: TEXT, fileIds: ["wamid.1", "wamid.2"] });
    // Política confirmada: o estojo sai da cotação automática (continua identificado, com o motivo).
    assert.deepEqual(app.schoolList.items, ["2x Caderno 10 matérias (capa dura)", "1x Tesoura", "1x Régua 30 cm"]);
    assert.equal(app.schoolList.excludedItems.length, 3);
    assert.equal(app.schoolList.excludedItems.filter((x) => /riscado, fora do orçamento a pedido do cliente/.test(x)).length, 2);
    assert.ok(app.schoolList.excludedItems.some((x) => /1x Estojo — fora da cotação por política comercial/.test(x)));
    assert.deepEqual(app.briefing.itens.filter((i) => i.situacao === "cancelado").map((i) => i.produto), ["Lápis preto", "Cola bastão"], "só os riscados a pedido são cancelados");
    assert.equal(app.briefing.itens.filter((i) => i.situacao === "ativo").length, 3);
    assert.equal(app.schoolList.extraction.counts.ativos, 3, "totais só com os ativos");
    assert.deepEqual(ex.items.map((x) => [x.fonte.arquivo, x.fonte.ordem]), [[1, 1], [1, 2], [1, 3], [1, 4], [2, 1], [2, 2]]);
    assert.ok(reqText(client.reqs[0]).includes("itens riscados não precisam"), "a instrução do cliente chega ao modelo");
    assert.deepEqual(client.reqs[0].tool_choice, { type: "tool", name: LIST_TOOL_NAME });
  });
  test("a instrução é detectada também pelo código", async () => {
    const ex = await run(listClient(listResp(listInput({ itens: [it("Apontador", "1", "", "riscado")] }))), [file()], "os riscados não precisam");
    assert.equal(ex.ignorarRiscados, true);
    assert.equal(applyCommercialPolicy(ex).foraDaCotacao[0].motivo, "riscado_a_pedido");
  });
  test("riscado SEM instrução / incerto: nada é decidido sozinho — vira confirmação", async () => {
    const ex = await run(listClient(listResp(listInput({ itens: [it("Caderno", "2"), it("Borracha", "1", "", "riscado", "traço"), it("Grampeador", "1", "", "incerto", "marca a lápis")] }))), [file()], "segue a lista da escola");
    const r = applyCommercialPolicy(ex);
    assert.equal(r.cotacao.length, 1);
    assert.equal(r.foraDaCotacao.length, 0, "nada é cancelado sem instrução");
    assert.deepEqual(r.aConfirmar.map((x) => x.motivo), ["riscado_sem_instrucao", "leitura_incerta"]);
    const app = buildListApplication(ex);
    assert.equal(app.briefing.itens.filter((i) => i.situacao === "cancelado").length, 0);
    assert.ok(app.briefing.pendencias.some((p) => /riscado/.test(p)) && app.briefing.pendencias.some((p) => /Grampeador/.test(p)));
    assert.equal(app.schoolList.confidence, "medium");
  });
  test("detecção da instrução: variações e falsos positivos", () => {
    for (const t of ["os itens riscados não precisam ser considerados", "ignorar os tachados", "tire os itens riscados", "desconsiderem o que está riscado", "o que está riscado não quero", "não precisa dos riscados"]) assert.equal(detectIgnoreStruckInstruction(t), true, t);
    for (const t of ["segue a lista", "preciso de 2 cadernos", "os itens riscados já comprei", "", null]) assert.equal(detectIgnoreStruckInstruction(t), false, String(t));
  });
  test("instrução em MENSAGEM SEPARADA (texto depois das imagens) chega junto: o texto do turno é o conjunto das mensagens", async () => {
    const client = listClient(listResp(listInput({ itens: [it("Lápis", "5", "", "riscado")] })));
    const ex = await run(client, [file()], "Segue a lista\nobrigada! os riscados podem ignorar");
    assert.equal(ex.ignorarRiscados, true);
    assert.ok(reqText(client.reqs[0]).includes("os riscados podem ignorar"));
  });
});

describe("B2 — fidelidade × regras comerciais", () => {
  test("o prompt e o schema carregam as regras de fidelidade (quantidades/unidades, sulfitão, conjuntos, mochila/estojo, sem inventar)", () => {
    for (const re of [/NÃO altere quantidade nem unidade/, /500 folhas/, /sulfitão.*diferente de.*sulfite/, /cada material descrito dentro dele/, /Mochilas e estojos sempre com categoria/, /NÃO invente marcas, modelos, tamanhos, quantidades/, /ambiguidade vai em duvida/]) assert.match(LIST_SYSTEM_PROMPT, re);
    const props = LIST_TOOL.input_schema.properties.itens.items.properties;
    for (const k of ["posicao", "grupo", "categoria", "duvida"]) assert.ok(props[k], `campo ${k}`);
    assert.match(props.produto.description, /sulfitão/);
    assert.match(props.quantidade.description, /Nunca converter/);
  });
  test("quantidades e unidades preservadas literalmente; sulfitão ≠ sulfite; nada é convertido nem agrupado", async () => {
    const ex = await run(listClient(listResp(listInput({ itens: [
      it("Papel sulfite A4", "1 pacote", "500 folhas"), it("Papel sulfitão", "2 folhas", "", "ativo", "", { duvida: "sulfitão ≠ sulfite — confirmar o produto pedido" }),
      it("Papel A4", "500 folhas", ""), it("Fita adesiva", "3 rolos"),
    ] }))), [file()], "");
    const app = buildListApplication(ex);
    assert.deepEqual(app.schoolList.items, ["1 pacote Papel sulfite A4 (500 folhas)", "2 folhas Papel sulfitão", "500 folhas Papel A4", "3 rolos Fita adesiva"]);
    assert.ok(app.schoolList.pendingConfirmation.some((x) => /sulfitão/.test(x) && /ambiguidade/.test(x)), "a ambiguidade vai para confirmação");
    assert.equal(applyCommercialPolicy(ex).cotacao.length, 4, "item ambíguo continua na leitura/cotação, com confirmação pendente");
  });
  test("conjuntos/estojos: o conjunto E cada material contido são identificados individualmente", async () => {
    const ex = await run(listClient(listResp(listInput({ itens: [
      it("Estojo completo", "1", "", "ativo", "", { categoria: "estojo" }),
      it("Lápis preto", "2", "", "ativo", "", { grupo: "Estojo completo" }), it("Borracha", "1", "", "ativo", "", { grupo: "Estojo completo" }), it("Régua 15 cm", "1", "", "ativo", "", { grupo: "Estojo completo" }),
      it("Mochila", "1", "", "ativo", "", { categoria: "mochila" }),
    ] }))), [file()], "");
    const app = buildListApplication(ex);
    assert.equal(app.schoolList.items.length, 3, "o estojo e a mochila saem (política); os materiais contidos seguem identificados e na cotação");
    assert.ok(app.schoolList.items.includes("2x Lápis preto [em: Estojo completo]"));
    assert.equal(app.schoolList.excludedItems.length, 2);
    assert.deepEqual(ex.items.filter((x) => x.categoria !== "material").map((x) => x.categoria), ["estojo", "mochila"]);
  });
  test("conjunto possivelmente indivisível: pendência de confirmação, e os materiais contidos seguem na cotação", async () => {
    const ex = await run(listClient(listResp(listInput({ itens: [
      it("Kit de pintura", "1", "", "ativo", "", { categoria: "conjunto", duvida: "não está claro se o kit é vendido fechado" }),
      it("Tinta guache", "6", "", "ativo", "", { grupo: "Kit de pintura" }), it("Pincel", "2", "", "ativo", "", { grupo: "Kit de pintura" }),
    ] }))), [file()], "");
    const r = applyCommercialPolicy(ex);
    assert.ok(r.aConfirmar.some((x) => x.item.produto === "Kit de pintura" && x.motivo === "ambiguidade"), "a dúvida do conjunto vira pendência");
    assert.ok(r.cotacao.some((x) => x.produto === "Tinta guache") && r.cotacao.some((x) => x.produto === "Pincel"), "materiais contidos seguem na cotação");
    assert.ok(buildListApplication(ex).schoolList.pendingConfirmation.some((x) => /Kit de pintura/.test(x)));
  });
  test("política comercial: mochila/estojo FORA da cotação automática, identificados com quantidade, descrição original e motivo", async () => {
    const ex = await run(listClient(listResp(listInput({ itens: [it("Mochila", "1", "azul com rodinhas", "ativo", "", { categoria: "mochila" }), it("Estojo", "2", "duplo", "ativo", "", { categoria: "estojo" }), it("Caderno", "2")] }))), [file()], "");
    assert.deepEqual(getCommercialPolicy({}).categoriasForaDaCotacao, ["mochila", "estojo"], "padrão confirmado");
    const r = applyCommercialPolicy(ex);
    assert.deepEqual(r.cotacao.map((x) => x.produto), ["Caderno"]);
    assert.deepEqual(r.foraDaCotacao.map((x) => [x.item.produto, x.item.quantidade, x.item.caracteristicas, x.motivo, x.item.categoria]),
      [["Mochila", "1", "azul com rodinhas", "politica_comercial", "mochila"], ["Estojo", "2", "duplo", "politica_comercial", "estojo"]]);
    const app = buildListApplication(ex);
    assert.deepEqual(app.schoolList.excludedItems, ["1x Mochila (azul com rodinhas) — fora da cotação por política comercial", "2x Estojo (duplo) — fora da cotação por política comercial"]);
    assert.equal(app.schoolList.items.length, 1);
    assert.equal(app.briefing.itens.filter((i) => i.situacao === "ativo").length, 1, "fora dos totais da cotação");
    assert.equal(app.briefing.itens.filter((i) => i.situacao === "cancelado").length, 0, "não é 'cancelado': é política, não pedido do cliente");
    assert.ok(app.schoolList.byFile.arquivo_1.fieis.some((x) => x.c === "mochila") && app.schoolList.byFile.arquivo_1.fieis.some((x) => x.c === "estojo"), "a leitura fiel preserva a identificação");
  });
  test("a política é configurável sem deploy (vazio desliga) e categorias inválidas são ignoradas", () => {
    assert.deepEqual(getCommercialPolicy({ SCHOOL_LIST_EXCLUDE_CATEGORIES: "" }).categoriasForaDaCotacao, []);
    assert.deepEqual(getCommercialPolicy({ SCHOOL_LIST_EXCLUDE_CATEGORIES: "mochila, xyz" }).categoriasForaDaCotacao, ["mochila"]);
  });
});

describe("B2 — listas extensas: continuação por posição", () => {
  for (const N of [45, 85, 125]) {
    test(`${N} itens: todas as posições, sem omitir nem duplicar, produtos repetidos legítimos preservados`, async () => {
      const truth = longTruth(N);
      const client = pagedClient(truth);
      const ex = await run(client, [pdf()], "lista completa");
      assert.equal(ex.status, "completa");
      assert.equal(ex.items.length, N);
      assert.deepEqual(ex.items.map((x) => x.posicao), Array.from({ length: N }, (_, i) => i + 1));
      assert.equal(client.reqs.length, Math.ceil(N / LIST_LIMITS.itemsPerCall));
      assert.equal(ex.items.filter((x) => x.produto === "Caderno brochura").length, truth.filter((x) => x.produto === "Caderno brochura").length, "repetição legítima de produto não é descartada");
      assert.ok(client.reqs.slice(1).every((r) => /a partir da posição \d+/.test(reqText(r))), "continuação ancorada na posição");
      const app = buildListApplication(ex, { fileIds: ["w"] });
      assert.equal(app.schoolList.items.length, N);
      assert.equal(app.schoolList.extraction.status, "completa");
    });
  }
  test("o modelo repete itens na continuação (sobreposição): deduplicação exata por posição", async () => {
    const ex = await run(pagedClient(longTruth(85), { overlap: 2 }), [pdf()], "");
    assert.equal(ex.status, "completa");
    assert.deepEqual(ex.items.map((x) => x.posicao), Array.from({ length: 85 }, (_, i) => i + 1));
  });
  test("item OMITIDO numa página: lacuna detectada ⇒ INCOMPLETA (nunca finalizada)", async () => {
    const ex = await run(pagedClient(longTruth(85), { skip: 50 }), [pdf()], "");
    assert.equal(ex.status, "incompleta");
    assert.ok(ex.issues.some((i) => /^lacuna_posicao_50_a_50$/.test(i)), ex.issues.join());
    const app = buildListApplication(ex);
    assert.equal(app.schoolList.extraction.status, "incompleta");
    assert.equal(app.schoolList.confidence, "low");
    assert.ok(app.briefing.pendencias.some((p) => /incompleta/.test(p)));
  });
  test("resposta cortada em qualquer página ⇒ incompleta; itens das páginas anteriores ficam, parciais não entram", async () => {
    const ex = await run(pagedClient(longTruth(125), { truncateCall: 3 }), [pdf()], "");
    assert.equal(ex.status, "incompleta");
    assert.equal(ex.items.length, 80);
    assert.ok(ex.issues.includes("resposta_max_tokens"));
  });
  test("resposta cortada logo na primeira chamada ⇒ falhou, nenhum item parcial aceito", async () => {
    const ex = await run(pagedClient(longTruth(10), { truncateCall: 1 }), [file()], "");
    assert.equal(ex.status, "falhou");
    assert.equal(ex.items.length, 0);
  });
  test("continuações esgotadas e sem progresso nunca viram lista completa (sem loop infinito)", async () => {
    const infinite = pagedClient(longTruth(10_000));
    const ex = await run(infinite, [pdf()], "");
    assert.equal(ex.status, "incompleta");
    assert.equal(infinite.reqs.length, LIST_LIMITS.maxContinuations + 1);
    assert.ok(ex.issues.includes("continuacoes_esgotadas"));
    const stuck = listClient(listResp(listInput({ itens: [], continua: true, ultimo_item: "x" })));
    const st = await run(stuck, [file()], "");
    assert.notEqual(st.status, "completa");
    assert.equal(stuck.reqs.length, 1);
  });
  test("limite de custo da extração: para e marca incompleta", async () => {
    const client = listClient(listResp(listInput({ itens: [it("A"), it("B")], continua: true, ultimo_item: "B" }), { usage: { input_tokens: 3_000_000, output_tokens: 200_000 } }));
    const ex = await run(client, [file()], "");
    assert.equal(ex.status, "incompleta");
    assert.ok(ex.issues.includes("orcamento_esgotado"));
  });
  test("estrutura incompleta/inválida é rejeitada", () => {
    assert.equal(validateListResponse(listResp({ aluno: "", itens: [it("Caderno")] })).reason, "campos_ausentes");
    assert.equal(validateListResponse(listResp(listInput({ itens: [it("X", "1", "", "talvez")] }))).reason, "valores_invalidos");
    assert.equal(validateListResponse(listResp(listInput({ itens: [it("X", "1", "", "ativo", "", { categoria: "outra" })] }))).reason, "valores_invalidos");
    const noPos = listResp(listInput({ itens: [it("X")] })); delete noPos.content[0].input.itens[0].posicao;
    assert.equal(validateListResponse(noPos).reason, "campos_ausentes");
    assert.equal(validateListResponse({ content: [{ type: "text", text: "não sei" }], stop_reason: "end_turn" }).reason, "sem_ferramenta");
    assert.equal(validateListResponse(listResp(listInput(), { stop: "max_tokens" })).reason, "max_tokens");
  });
});

describe("B2 — lista só por TEXTO (sem o limite de 1.200 tokens)", () => {
  test("texto longo usa o mesmo extrator: sem arquivo, continuação por posição, 90 itens completos", async () => {
    const truth = longTruth(90);
    const client = pagedClient(truth);
    const text = truth.map((x, i) => `${i + 1}. ${x.quantidade} ${x.produto}`).join("\n");
    const ex = await run(client, [{ text }], "");
    assert.equal(ex.status, "completa");
    assert.equal(ex.items.length, 90);
    assert.ok(client.reqs.every((r) => !r.messages[0].content.some((b) => b.type === "image" || b.type === "document")), "sem blocos de arquivo");
    assert.ok(reqText(client.reqs[0]).includes("A lista está no próprio TEXTO"));
    assert.equal(client.reqs[0].max_tokens, LIST_LIMITS.maxTokensPerCall);
  });
});

describe("B2 — vários arquivos em LOTES: ordem, rastreabilidade e nenhum arquivo descartado", () => {
  test("2 PDFs com produtos em comum: itens preservados por lista e rastreáveis", async () => {
    const client = listClient(listResp(listInput({ aluno: "Aluno A", itens: [it("Caderno", "2"), it("Lápis", "5")] })), listResp(listInput({ aluno: "Aluno B", itens: [it("Caderno", "3"), it("Tesoura", "1")] })));
    const app = buildListApplication(await run(client, [pdf("1"), pdf("2")], "duas listas"), { fileIds: ["w1", "w2"] });
    assert.deepEqual(app.briefing.itens.map((i) => i.produto), ["Caderno · lista 1", "Lápis", "Caderno · lista 2", "Tesoura"]);
    assert.deepEqual(Object.keys(app.schoolList.byFile), ["w1", "w2"]);
  });
  test("mesmo produto repetido DENTRO do mesmo arquivo (legítimo): os dois ficam, distinguidos pela posição", async () => {
    const app = buildListApplication(await run(listClient(listResp(listInput({ itens: [it("Caderno", "2"), it("Lápis", "1"), it("Caderno", "1")] }))), [file()], ""), { fileIds: ["w1"] });
    assert.equal(app.briefing.itens.filter((i) => /^Caderno/.test(i.produto)).length, 2);
    assert.equal(app.schoolList.items.length, 3);
  });
  test("12 arquivos: 3 lotes (5+5+2), ordem preservada, paralelismo ≤ 5, nenhum descartado", async () => {
    let live = 0, peak = 0;
    const client = listClient(async (req) => {
      live += 1; peak = Math.max(peak, live); await sleep(5);
      const idx = Number(/Arquivo (\d+) de/.exec(reqText(req))[1]);
      live -= 1;
      return listResp(listInput({ itens: [it(`Item do arquivo ${idx}`, String(idx))] }));
    });
    const ex = await run(client, Array.from({ length: 12 }, (_, i) => file(String(i))), "");
    assert.equal(ex.status, "completa");
    assert.equal(ex.batches, 3);
    assert.ok(peak <= LIST_LIMITS.filesPerBatch, `paralelismo ${peak}`);
    assert.deepEqual(ex.items.map((x) => x.fonte.arquivo), Array.from({ length: 12 }, (_, i) => i + 1));
    assert.deepEqual(ex.items.map((x) => x.produto), Array.from({ length: 12 }, (_, i) => `Item do arquivo ${i + 1}`));
  });
  test(`mais de ${LIST_LIMITS.maxTotalFiles} arquivos: lê os primeiros em lotes; o excedente é SINALIZADO (nunca "completa") e segue na conversa`, async () => {
    const client = listClient(listResp(listInput({ itens: [it("Caderno")] })));
    const ex = await run(client, Array.from({ length: 25 }, (_, i) => file(String(i))), "");
    assert.equal(client.reqs.length, LIST_LIMITS.maxTotalFiles);
    assert.equal(ex.status, "incompleta");
    assert.deepEqual(ex.naoLidos, [21, 22, 23, 24, 25]);
    const app = buildListApplication(ex);
    assert.ok(app.briefing.pendencias.some((p) => /5 arquivo\(s\) além do limite/.test(p)));
    assert.equal(app.schoolList.extraction.status, "incompleta");
  });
  test("reprocessar o MESMO arquivo substitui (sem duplicar); arquivo novo acrescenta", async () => {
    const mk = (items) => run(listClient(listResp(listInput({ itens: items }))), [file()], "");
    const first = buildListApplication(await mk([it("Caderno", "2"), it("Lápis", "5")]), { fileIds: ["w1"] });
    const again = buildListApplication(await mk([it("Caderno", "2"), it("Lápis", "5")]), { fileIds: ["w1"], prevSchoolList: first.schoolList });
    assert.equal(again.schoolList.items.length, 2);
    const more = buildListApplication(await mk([it("Mochila", "1", "", "ativo", "", { categoria: "mochila" })]), { fileIds: ["w2"], prevSchoolList: again.schoolList });
    assert.deepEqual(more.schoolList.items, ["2x Caderno", "5x Lápis"]);
    assert.equal(more.schoolList.excludedItems.length, 1, "a mochila do arquivo novo entra como fora da cotação");
  });
  test("arquivo que falha não derruba os demais: incompleta com o que foi lido", async () => {
    const ok = listResp(listInput({ itens: [it("Caderno", "2")] }));
    const client = listClient((req) => (reqText(req).includes("Arquivo 2 de 2") ? listResp(listInput(), { stop: "max_tokens" }) : ok));
    const ex = await run(client, [file("1"), file("2")], "");
    assert.equal(ex.status, "incompleta");
    assert.deepEqual(ex.files.map((f) => f.status), ["completa", "falhou"]);
  });
  test("sem arquivo: nada a extrair", async () => {
    assert.equal((await run(listClient(), [], "texto")).status, "sem_arquivos");
  });
});

// ── Pelo webhook/sweep (V2 ligado) ───────────────────────────────────────────
function script({ turn, list }) {
  const seen = { turn: [], list: [] };
  anthropicSpy.setResponder(async (params) => {
    const name = params.tools?.[0]?.name;
    if (name === LIST_TOOL_NAME) { seen.list.push(params); return list(params, seen.list.length); }
    if (!params.tools) return anthropicSpy.textResponse("{}");
    seen.turn.push(params);
    return typeof turn === "function" ? turn(params) : turn;
  });
  return seen;
}
const turnResp = (over = {}) => ({
  content: [{ type: "tool_use", id: "t", name: TURN_TOOL_NAME, input: completeTurn({ intencao: "lista_escolar", perfil: "pf", acao: "encaminhar_humano", motivo: "orcamento_lista", responder: true, resposta: "Recebi as listas! Já deixei com a equipe para montar o orçamento.", resumo_interno: "listas escolares fictícias", itens: [], ...over }) }],
  usage: { input_tokens: 4300, output_tokens: 600, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 }, stop_reason: "tool_use",
});

describe("B2 — pelo sweep (V2 ligado)", () => {
  beforeEach(() => {
    FakeRedis._reset();
    anthropicSpy.resetAnthropicSpy();
    process.env.AGENT_CONVERSATIONAL_V2 = "true";
    process.env.AGENT_V2_MODEL = "claude-haiku-5-5";
    process.env.AGENT_BURST_QUIET_MS = "30";
    process.env.AGENT_BURST_MAX_MS = "300";
    process.env.INBOX_RECOVERY_MIN_AGE_MS = "0";
  });
  after(() => { for (const k of ["AGENT_CONVERSATIONAL_V2", "AGENT_V2_MODEL", "AGENT_BURST_QUIET_MS", "AGENT_BURST_MAX_MS", "INBOX_RECOVERY_MIN_AGE_MS"]) delete process.env[k]; });
  const start = async (phone, id) => { await sendText(phone, "Boa tarde", { msgId: `${id}a` }); await sendInteractiveButton(phone, { id: "client_type_pf", msgId: `${id}b` }); };

  test("caso Priscila: decisão curta + extração por arquivo; riscados fora da cotação; ativos no briefing; resposta e encaminhamento normais", async () => {
    const phone = "5519950000001";
    const seen = script({
      turn: () => turnResp(),
      list: (params, n) => listResp(n === 1
        ? listInput({ aluno: "Aluno Fictício", escola: "Escola Modelo", serie: "3º ano", cliente_pediu_ignorar_riscados: true, instrucoes_do_cliente: ["itens riscados não precisam ser considerados"],
            itens: [it("Caderno", "2"), it("Lápis preto", "12", "", "riscado", "traço"), it("Tesoura", "1")] })
        : listInput({ itens: [it("Estojo", "1", "", "ativo", "", { categoria: "estojo" }), it("Cola bastão", "2", "", "riscado", "tachado")] })),
    });
    await start(phone, "b2p");
    await postWebhook(imageWebhookBody(phone, { msgId: "b2_3", mediaId: "m1", caption: "Segue as listas escolares do meu filho, os itens riscados não precisam ser considerados no orçamento" }));
    await postWebhook(imageWebhookBody(phone, { msgId: "b2_4", mediaId: "m2" }));
    await sleep(80);
    const sw = await callBurstSweep();
    assert.deepEqual(bodies(sw.calls), ["Recebi as listas! Já deixei com a equipe para montar o orçamento."]);
    assert.equal(seen.turn.length, 1);
    assert.equal(seen.list.length, 2, "uma extração por arquivo");
    assert.equal((JSON.stringify(seen.turn[0].messages).match(/"type":"image"/g) || []).length, 2);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.notEqual(s.handoffReason, "erro_tecnico");
    assert.deepEqual(s.briefing.itens.filter((i) => i.situacao === "ativo").map((i) => i.produto), ["Caderno", "Tesoura"]);
    assert.deepEqual(s.briefing.itens.filter((i) => i.situacao === "cancelado").map((i) => i.produto), ["Lápis preto", "Cola bastão"]);
    assert.deepEqual(s.schoolList.items, ["2x Caderno", "1x Tesoura"]);
    assert.equal(s.schoolList.excludedItems.length, 3, "2 riscados a pedido + o estojo (política comercial)");
    assert.equal(s.schoolList.extraction.status, "completa");
    assert.deepEqual(s.agentItems, ["2 Caderno", "1 Tesoura"]);
  });

  test("7 imagens no mesmo turno: a decisão lê as 5 primeiras, a extração lê as 7 (em lotes); nada é descartado nem vai para 'não interpretada'", async () => {
    const phone = "5519950000003";
    const seen = script({ turn: () => turnResp(), list: (params, n) => listResp(listInput({ itens: [it(`Item ${n}`, "1")] })) });
    await start(phone, "b2m");
    for (let i = 1; i <= 7; i++) await postWebhook(imageWebhookBody(phone, { msgId: `b2m_${i}`, mediaId: `mm${i}`, caption: i === 1 ? "Segue as listas escolares do meu filho" : "" }));
    await sleep(80);
    const sw = await callBurstSweep();
    assert.equal(bodies(sw.calls).length, 1);
    assert.equal((JSON.stringify(seen.turn[0].messages).match(/"type":"image"/g) || []).length, 5, "decisão: primeiras 5");
    assert.equal(seen.list.length, 7, "extração: todas as 7");
    const s = await getSession(phone);
    assert.equal(s.history.filter((m) => m.role === "user" && m.mediaType === "image").length, 7, "todos os arquivos seguem vinculados à conversa");
    assert.notEqual(s.handoffReason, "midia_nao_interpretada");
    assert.equal(s.schoolList.items.length, 7);
    assert.equal(s.schoolList.extraction.status, "completa");
  });

  test("pedido DIRETO de mochila/estojo (fora de lista escolar) NÃO é afetado pela política: nenhuma extração, itens do pedido intactos", async () => {
    const phone = "5519950000004";
    const seen = script({ turn: () => turnResp({ intencao: "compra_produto", acao: "encaminhar_humano", motivo: "estoque_preco", itens: [
      { produto: "Mochila", quantidade: "1", caracteristicas: "preta", situacao: "ativo" }, { produto: "Estojo", quantidade: "2", caracteristicas: "", situacao: "ativo" }], resposta: "Anotei! Já deixei com a equipe verificar." }), list: () => { throw new Error("não deveria extrair"); } });
    await start(phone, "b2d");
    await sendText(phone, "quero comprar uma mochila preta e 2 estojos", { msgId: "b2d_1" });
    await sleep(80);
    await callBurstSweep();
    assert.equal(seen.list.length, 0, "sem extração de lista");
    const s = await getSession(phone);
    assert.equal(s.schoolList ?? null, null);
    assert.deepEqual(s.briefing.itens.filter((i) => i.situacao === "ativo").map((i) => i.produto), ["Mochila", "Estojo"], "continuam como itens do pedido");
  });

  test("extração incompleta não é tratada como completa: pendência para a equipe, encaminhamento segue", async () => {
    const phone = "5519950000002";
    script({ turn: () => turnResp(), list: () => listResp(listInput({ itens: [it("Caderno")] }), { stop: "max_tokens" }) });
    await start(phone, "b2i");
    await postWebhook(imageWebhookBody(phone, { msgId: "b2_7", mediaId: "m3", caption: "lista escolar do meu filho" }));
    await sleep(80);
    const sw = await callBurstSweep();
    assert.equal(bodies(sw.calls).length, 1);
    const s = await getSession(phone);
    assert.equal(s.handoffDone, true);
    assert.equal(s.schoolList.confidence, "low");
    assert.equal(s.schoolList.items.length, 0, "itens de resposta cortada não entram");
  });
});
