// Painel: estados novos da fila (em triagem / retorno / selos) e aviso de cron parado.
// Verificações estáticas + sintaxe do script principal (o painel é um HTML único).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(REPO, "painel", "index.html"), "utf8");

describe("painel — estados de triagem e selos", () => {
  test("o script principal continua sintaticamente válido", () => {
    const marker = html.indexOf("// ║  AUTENTICAÇÃO");
    const start = html.lastIndexOf("<script>", marker) + "<script>".length;
    const end = html.lastIndexOf("</script>");
    assert.ok(marker > 0 && end > start);
    assert.doesNotThrow(() => new Function(html.slice(start, end)));
  });

  test("'em_triagem' vai para a coluna Novo e tem selo próprio (o card não some durante a triagem)", () => {
    assert.match(html, /c\.status === "triagem_incompleta" \|\| c\.status === "em_triagem"\)\s*\{\s*byCol\["novo"\]\.push\(c\)/);
    assert.match(html, /badge-em-triagem/);
    assert.match(html, /Em triagem/);
  });

  test("selos de motivo/retorno vêm de c.tags; V2.1: 'Urgente' nunca vira selo", () => {
    assert.match(html, /\(c\.tags \|\| \[\]\)\.filter\(t => t !== "Urgente"\)\.map/);
    assert.match(html, /tag-retorno/);
  });

  test("aviso de cron parado: lê sweepHealth do /api/queue e mostra faixa de alerta", () => {
    assert.match(html, /showSweepHealth\(data\.sweepHealth\)/);
    assert.match(html, /function showSweepHealth\(h\)/);
    assert.match(html, /sweep-health-banner/);
    assert.match(html, /role", "alert"/);
  });

  test("o painel não depende de campos novos para funcionar com respostas antigas da API", () => {
    // tags/sweepHealth ausentes não podem quebrar a renderização
    assert.match(html, /\(c\.tags \|\| \[\]\)/);
    assert.match(html, /if \(!h \|\| h\.stale !== true\)/);
  });
});
