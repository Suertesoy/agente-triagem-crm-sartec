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
