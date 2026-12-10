// Painel no celular: "Organizar lista" vira cartão por item a ≤600px (o Item tinha ~45px a 390px).
// Verificações estáticas do CSS/HTML do painel real; a conferência visual a 390px é feita à parte.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "painel", "index.html"), "utf8");
const start = html.indexOf("Celular (≤600px): cada item vira um cartão");
const mq = html.slice(html.indexOf("@media (max-width: 600px)", start), html.indexOf("\n    }\n", html.indexOf(".org-rm-row { width: 44px", start)) + 7);

describe("Organizar lista no celular", () => {
  test("há uma media query ≤600px própria, escopada ao modal da lista (#ssl-org-modal)", () => {
    assert.ok(start > 0 && mq.startsWith("@media (max-width: 600px)"));
    const selectors = mq.match(/^\s{6}[^\s{}][^{]*\{/gm).map((s) => s.trim());
    assert.ok(selectors.length >= 15);
    for (const s of selectors) {
      assert.match(s, /#ssl-org-modal|\.sep-school-opt|\.org-orient input/, `seletor fora do escopo: ${s}`);
    }
  });

  test("a tabela vira cartões: cabeçalho oculto, linhas em grade, rótulos Qtd./Item/Observações", () => {
    assert.match(mq, /\.org-tbl thead \{ display: none; \}/);
    assert.match(mq, /\.org-tbl tr \{\s*display: grid;/);
    assert.match(mq, /td:nth-child\(1\)::before \{ content: "Qtd\."/);
    assert.match(mq, /td:nth-child\(2\)::before \{ content: "Item"/);
    assert.match(mq, /td:nth-child\(3\)::before \{ content: "Observações"/);
    assert.match(mq, /width: auto !important/, "anula as larguras inline (58/200/36px) das células");
  });

  test("alvos de toque ≥44px e fonte de 16px nos campos (sem zoom do iOS)", () => {
    assert.match(mq, /input\[type=text\][^}]*min-height: 44px; font-size: 16px/);
    assert.match(mq, /\.org-rm-row \{ width: 44px; height: 44px/);
    assert.match(mq, /\.org-modal-btn \{ min-height: 44px; \}/);
    assert.match(mq, /\.sep-school-opt \{ min-height: 44px/);
  });

  test("a ordem das células (Qtd., Item, Observações, remover) é a mesma nas linhas iniciais e nas novas", () => {
    const order = (src) => [...src.matchAll(/class="(org-item-qty|org-item-name|org-item-obs|org-rm-row)"/g)].map((m) => m[1]);
    const initial = html.slice(html.indexOf("rowsHtml +=\n        '<tr data-list=\"' + listIdx + '\" data-row=\"' + rowIdx + '\">'"), html.indexOf("var nqHtml"));
    const added = html.slice(html.indexOf("function orgAddRow"), html.indexOf("function orgRemoveRow"));
    const expected = ["org-item-qty", "org-item-name", "org-item-obs", "org-rm-row"];
    assert.deepEqual(order(initial).slice(-4), expected);
    assert.deepEqual(order(added), expected);
  });

  test("o layout de computador não é tocado: regras base da tabela seguem fora da media query", () => {
    assert.match(html, /\.org-tbl \{ width: 100%; border-collapse: collapse; font-size: \.84rem; margin-bottom: 10px; \}/);
    assert.match(html, /<td style="width:58px;"><input type="number"/);
    assert.match(html, /<td style="width:200px;"><input type="text"/);
  });

  test("vínculo da separação: as opções 'sem vínculo' usam .sep-school-opt", () => {
    assert.equal((html.match(/class="sep-school-opt"/g) || []).length, 2);
  });
});

// ── Alvos de toque no celular (atendimento, Kanban, Conversas, Dados do pedido, Organizar separação) ──
const tail = html.slice(html.indexOf("/* ══ Celular (≤600px): alvos de toque"), html.indexOf("</style>"));

describe("alvos de toque ≥44px no celular", () => {
  test("tudo vive dentro de @media (max-width: 600px): nada novo vaza para o computador", () => {
    assert.equal((tail.match(/@media \(max-width: 600px\) \{/g) || []).length, 2);
    let depth = 0, outside = "";
    for (const ch of tail.replace(/\/\*[\s\S]*?\*\//g, "")) {
      if (ch === "{") depth++;
      if (depth === 0 && ch !== "}") outside += ch;
      if (ch === "}") depth--;
    }
    assert.equal(depth, 0, "chaves balanceadas");
    assert.equal(outside.replace(/@media \(max-width: 600px\)/g, "").trim(), "", "só há @media no nível superior");
  });

  const rule = (sel) => {
    const i = tail.indexOf(sel + " {");
    assert.ok(i > 0, `regra ausente: ${sel}`);
    return tail.slice(i, tail.indexOf("}", i));
  };
  const min44 = /min-height: 44px|height: 44px/;

  test("a) atendimento: Resolver, Contato, Assumir, Organizar lista, Me apresentar, copiar", () => {
    for (const sel of [".convs-chat-hdr .btn-resolve-chat, .modal-header .btn-resolve-modal", ".convs-chat-hdr .btn-contact-chat, .modal-header .btn-contact-modal", ".convs-chat-hdr .copy-icon-btn", ".btn-assume-none", ".btn-organizar-lista", ".mob-introduce-btn, .attendant-compact-row .mob-introduce-btn"]) {
      assert.match(rule(sel), min44, sel);
    }
  });

  test("b) Kanban: chips, PF/PJ (topo e card), Finalizar, copiar, categoria, etapa, Abrir", () => {
    for (const sel of [".mob-chip", ".mob-pfpj-btn", ".copy-icon-btn", ".card-cat-row .demand-select, .demand-select", ".pftgl-btn", ".btn-resolve-inline", ".card-cta-row, .card-open-hint", ".mob-stage-select"]) {
      assert.match(rule(sel), min44, sel);
    }
    assert.match(rule(".card-cat-row .demand-select, .demand-select"), /font-size: 16px/, "categoria sem zoom do iOS");
  });

  test("b) Kanban: textos de 9–10px sobem para um tamanho legível (≥11,5px)", () => {
    for (const sel of [".card-cat-label", ".card-footer-timer", ".mob-stage-label"]) {
      const m = rule(sel).match(/font-size: ([\d.]+)rem/);
      assert.ok(m && parseFloat(m[1]) * 16 >= 11.5, sel);
    }
    assert.match(rule(".pftgl-btn"), /font-size: \.75rem/);
    assert.match(rule(".btn-resolve-inline"), /font-size: \.78rem/);
  });

  test("c) Conversas: busca (16px), abas Conversas/Contatos, pílulas, ordenar e menu ⋯", () => {
    assert.match(rule("#convs-search-input"), /min-height: 44px; font-size: 16px/);
    for (const sel of [".convs-mode-btn", ".filter-pill", "#conv-sort-compact-btn", ".conv-menu-btn"]) assert.match(rule(sel), /min-(height|width): 44px/, sel);
  });

  test("Dados do pedido: summary, interruptor, campos (16px) e Salvar com 44px; sem esticar o checkbox", () => {
    assert.match(rule("#modal-dados-section summary"), min44);
    assert.match(rule("#modal-dados-section .toggle-label-row"), min44);
    assert.match(tail, /#modal-dados-section \.form-row input:not\(\[type=checkbox\]\), #modal-dados-section \.form-row select, #modal-dados-section \.form-row textarea \{ min-height: 44px; font-size: 16px; \}/);
    assert.match(rule("#modal-dados-section .btn-save"), min44);
    assert.match(rule("#modal-dados-section .dados-form"), /minmax\(0, 1fr\)/, "colunas não crescem com a fonte maior (sem overflow lateral)");
  });

  test("Organizar separação: orçamento vira cartão por item (Descrição sem corte), botões e checkbox de 44px", () => {
    assert.match(tail, /#ssl-sep-modal \.org-tbl thead \{ display: none; \}/);
    assert.match(tail, /#ssl-sep-modal \.org-tbl tr \{\s*display: grid; grid-template-columns: repeat\(6, 1fr\)/);
    assert.match(tail, /nth-child\(3\) \{ grid-column: 1 \/ -1; grid-row: 2/, "Descrição ocupa a largura toda");
    assert.match(tail, /td\[colspan\] \{ grid-column: 1 \/ -1; \}/, "linha 'nenhum item' continua inteira");
    assert.match(rule("#ssl-sep-modal .org-modal-btn"), min44);
    assert.match(tail, /input\.bud-approved \{ width: 44px; height: 44px/);
    assert.match(tail, /#ssl-sep-modal \.org-tbl input\[type=text\] \{[^}]*min-height: 44px; font-size: 16px/);
  });

  test("a ordem das 7 células do orçamento é a mesma nas linhas iniciais e nas novas", () => {
    const order = (src) => [...src.matchAll(/class="(bud-approved|bud-cod|bud-desc|bud-qty|bud-vu|bud-tot|org-rm-row)"/g)].map((m) => m[1]);
    const expected = ["bud-approved", "bud-cod", "bud-desc", "bud-qty", "bud-vu", "bud-tot", "org-rm-row"];
    assert.deepEqual(order(html.slice(html.indexOf("function sepHandleBudgetSuccess"), html.indexOf("function sepBuildSchoolLinkBlockHtml"))), expected);
    assert.deepEqual(order(html.slice(html.indexOf("function orgAddBudgetRow"), html.indexOf("function orgAddBudgetRow") + 1800)), expected);
  });
});
