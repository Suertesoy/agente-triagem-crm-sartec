// Barreira contra dados reais de clientes no repositório: telefones plausíveis e arquivos de auditoria/recuperação/exportação.
// Números de TESTE devem ser claramente fictícios (ex.: 5511999990000, 5512970000001: pelo menos 3 dígitos iguais seguidos no
// assinante). Dados reais entram por arquivos externos (ver docs/examples/recovery-plan.example.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", ".git", ".vercel", ".claude"]);
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => SKIP.has(e.name) ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.relative(ROOT, path.join(dir, e.name)).split(path.sep).join("/")]);
const files = walk(ROOT);

test("nenhum arquivo versionado de auditoria, recuperação ou exportação com dados de clientes", () => {
  const bad = files.filter((f) => !f.startsWith("docs/examples/") && /(recuperacao|recovery|dry-run|audit|export|exportacao).*\.(json|csv|ndjson|jsonl)$/i.test(f));
  assert.deepEqual(bad, []);
});

test("nenhum telefone de celular com aparência de real no repositório", () => {
  const offenders = [];
  for (const f of files) {
    if (/\.(png|jpe?g|gif|ico|webp|pdf|woff2?|lock)$/i.test(f) || f === "package-lock.json" || f === "tests/no-real-pii.test.js") continue;
    // EXCEÇÃO CONHECIDA (a remover): número de uma funcionária como padrão de DENISE_WHATSAPP_PHONE. Em produção a variável não
    // está definida, então remover o padrão interromperia o encaminhamento de mídia. Plano: definir a variável na Vercel (exige
    // autorização) e, depois, apagar o padrão e esta exceção.
    if (f === "api/forward-media.js") continue;
    let txt; try { txt = fs.readFileSync(path.join(ROOT, f), "utf8"); } catch { continue; }
    for (const m of txt.matchAll(/(?<!\d)55\d{2}9(\d{8})(?!\d)/g)) {
      if (!/(\d)\1\1/.test(m[1])) offenders.push(`${f}: ${m[0].slice(0, 4)}*****${m[0].slice(-3)}`);
    }
    for (const m of txt.matchAll(/\+55 ?\d{2} ?9(\d{4}) ?-?(\d{4})(?!\d)/g)) {
      if (!/(\d)\1\1/.test(m[1] + m[2])) offenders.push(`${f}: telefone formatado`);
    }
  }
  assert.deepEqual(offenders, [], "use números fictícios (3+ dígitos iguais seguidos) nos testes e nos exemplos");
});
