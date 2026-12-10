// Cidade da lista escolar do site ("*Cidade:* X", logo abaixo de "*WhatsApp:*").
// Backend: entra pelo webhook real (harness com Redis/Anthropic fakes, sem rede).
// Painel: parser extraído do HTML real; exibição sempre escapada e com fallback.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { anthropicSpy, sendText, getSession, callQueue } from "./helpers/harness.js";

const PANEL = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "painel", "index.html"), "utf8");

const msg = (cityLine) => [
  "Olá, Sartec! Sou Maria Teste.", "", "[SITE_LISTA_ESCOLAR]", "",
  "*WhatsApp:* (12) 99999-8888",
  ...(cityLine === null ? [] : [cityLine]), "",
  "*Lista 1 · Aluno Ficticio*", "Escola: Colégio Teste", "Ano/Série: 5º ano", "",
  "• 2x Caderno universitário", "• 1x Estojo",
].join("\n");

const MULTI = (cityLine) => [
  "Olá, Sartec! Sou Maria Teste.", "", "[SITE_LISTA_ESCOLAR]", "",
  "*WhatsApp:* (12) 99999-8888", cityLine, "",
  "*Lista 1 · Aluno Ficticio*", "Escola: Colégio Teste", "Ano/Série: 5º ano", "", "• 2x Caderno universitário", "• 1x Estojo", "",
  "*Lista 2 · Irma Ficticia*", "Escola: Colégio Teste", "Ano/Série: 2º ano", "", "• 3x Cola bastão",
].join("\n");

describe("cidade da lista — backend (webhook)", () => {
  test("extrai a cidade para schoolList.city e a linha não vira item", async () => {
    anthropicSpy.resetAnthropicSpy();
    const phone = "+5512910000101";
    await sendText(phone, msg("*Cidade:* São José dos Campos"), { msgId: "wamid_city_1" });
    const s = await getSession(phone);
    assert.equal(s.schoolList.city, "São José dos Campos");
    assert.deepEqual(s.schoolList.items, ["2x Caderno universitário", "1x Estojo"]);
    assert.ok(!JSON.stringify(s.schoolList.items).includes("Cidade"));
    assert.equal(s.schoolList.school, "Colégio Teste");
    assert.equal(anthropicSpy.callCount, 0);
  });

  test("rawText e histórico preservam a mensagem original, com a linha da cidade", async () => {
    const s = await getSession("+5512910000101");
    assert.match(s.schoolList.rawText, /\*Cidade:\* São José dos Campos/);
    assert.ok(s.history.some((m) => m.role === "user" && m.content === msg("*Cidade:* São José dos Campos")));
  });

  test("a cidade chega ao painel pela fila (/api/queue)", async () => {
    const data = await callQueue();
    const card = data.conversations.find((c) => c.phone === "+5512910000101");
    assert.equal(card.schoolList.city, "São José dos Campos");
  });

  test("formato antigo (sem a linha) segue processado, com cidade vazia", async () => {
    const phone = "+5512910000102";
    await sendText(phone, msg(null), { msgId: "wamid_city_2" });
    const s = await getSession(phone);
    assert.equal(s.demandType, "lista");
    assert.equal(s.schoolList.city, null);
    assert.deepEqual(s.schoolList.items, ["2x Caderno universitário", "1x Estojo"]);
  });

  test("'Cidade:' sem valor → vazio; valor longo é limitado; HTML fica como texto (escape é no painel)", async () => {
    const a = "+5512910000103";
    await sendText(a, msg("*Cidade:*"), { msgId: "wamid_city_3" });
    assert.equal((await getSession(a)).schoolList.city, null);
    const b = "+5512910000104";
    await sendText(b, msg("*Cidade:* " + "X".repeat(200)), { msgId: "wamid_city_4" });
    assert.equal((await getSession(b)).schoolList.city.length, 80);
  });

  test("várias listas: a cidade do cabeçalho vale para o pedido e itens de todas as listas são mantidos", async () => {
    const phone = "+5512910000105";
    await sendText(phone, MULTI("*Cidade:* Jacareí"), { msgId: "wamid_city_6" });
    const s = await getSession(phone);
    assert.equal(s.schoolList.city, "Jacareí");
    assert.deepEqual(s.schoolList.items, ["2x Caderno universitário", "1x Estojo", "3x Cola bastão"]);
  });

  test("cabeçalho com '*WhatsApp informado no site:*' em linha própria também aceita a cidade", async () => {
    const phone = "+5512910000106";
    const m = msg("*Cidade:* Taubaté").replace("*WhatsApp:* (12) 99999-8888", "*WhatsApp informado no site:*\n(12) 99999-8888");
    await sendText(phone, m, { msgId: "wamid_city_7" });
    assert.equal((await getSession(phone)).schoolList.city, "Taubaté");
    assert.equal(parse(m).city, "Taubaté");
    assert.equal(parse(m).whatsapp, "(12) 99999-8888");
  });

  test("segunda mensagem sem cidade não apaga a cidade já registrada", async () => {
    const phone = "+5512910000101";
    await sendText(phone, msg(null), { msgId: "wamid_city_5" });
    assert.equal((await getSession(phone)).schoolList.city, "São José dos Campos");
  });
});

function panelFn(name) {
  const i = PANEL.indexOf(`function ${name}(`);
  return PANEL.slice(i, PANEL.indexOf("\n}\n", i) + 2);
}
const parse = new Function(
  ["_sslCity", "_sslField", "_sslParseItems", "_sslSplitItemObs", "_sslParseLooseItems", "parseSiteSchoolList"].map(panelFn).join("\n") + "\nreturn parseSiteSchoolList;",
)();

describe("cidade da lista — painel", () => {
  test("parser: cidade estruturada, sem virar item; ausente → vazio", () => {
    const r = parse(msg("*Cidade:* São José dos Campos"));
    assert.equal(r.city, "São José dos Campos");
    assert.deepEqual(r.lists[0].items.map((i) => i.name), ["Caderno universitário", "Estojo"]);
    assert.equal(r.whatsapp, "(12) 99999-8888");
    assert.equal(parse(msg(null)).city, "");
  });

  test("painel: várias listas compartilham a cidade do cabeçalho e nenhuma lista a recebe como item", () => {
    const r = parse(MULTI("*Cidade:* Jacareí"));
    assert.equal(r.city, "Jacareí");
    assert.equal(r.lists.length, 2);
    assert.deepEqual(r.lists.map((l) => l.items.map((i) => i.name)), [["Caderno universitário", "Estojo"], ["Cola bastão"]]);
  });

  test("CSS: a cidade quebra em qualquer ponto (80 caracteres sem espaço não estoura o layout)", () => {
    assert.match(PANEL, /\.cidade-val \{[^}]*overflow-wrap: anywhere/);
    assert.equal((PANEL.match(/cidade-val/g) || []).length >= 5, true);
  });

  test("cidade 'Cidade:' dentro de uma lista (campo de bloco) não é lida como cidade do pedido", () => {
    const m = msg(null).replace("Escola: Colégio Teste", "Escola: Colégio Teste\nCidade: Outra");
    assert.equal(parse(m).city, "");
  });

  test("exibição: valor sempre escapado e fallback 'Cidade não informada' nas telas", () => {
    assert.match(PANEL, /esc\(schoolList\.city\)/);
    assert.match(PANEL, /_esc\(parsed\.city\)/);
    assert.match(PANEL, /_esc\(lst\.city\)/);
    assert.equal((PANEL.match(/Cidade não informada|_CIDADE_NAO_INFORMADA/g) || []).length >= 4, true);
    assert.equal(parse(msg("*Cidade:* <img src=x onerror=alert(1)>")).city, "<img src=x onerror=alert(1)>");
    const esc = new Function(PANEL.match(/const _esc = [\s\S]*?;|function _esc\([\s\S]*?\n}\n/)[0] + "\nreturn _esc;")();
    assert.ok(!esc("<img src=x onerror=alert(1)>").includes("<"));
  });

  test("a cidade não é registrada em log (nenhum console.* com city/cidade)", () => {
    assert.doesNotMatch(PANEL, /console\.\w+\([^)]*(?:\.city|parsed\.city)/);
    const wh = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "api", "webhook.js"), "utf8");
    assert.doesNotMatch(wh, /console\.\w+\([^)]*\.city/);
  });
});
