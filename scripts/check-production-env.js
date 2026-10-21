// Confere SE as variáveis obrigatórias de segurança existem no ambiente
// Production da Vercel — somente NOMES e presença; nunca lê nem imprime valores.
//
//   npm run check:prod-env
//
// Usa a Vercel CLI com a sessão já autenticada neste computador
// (`vercel env ls`, que mostra "Hidden"/criptografado no lugar dos valores).
// Sai com código 1 se faltar alguma obrigatória — nesse caso NÃO publique:
// sem META_APP_SECRET o webhook rejeita todas as mensagens, sem CRON_SECRET o
// fechamento das respostas do assistente para, sem PANEL_* ninguém entra no painel.
import { spawnSync } from "node:child_process";

const REQUIRED = [
  ["PANEL_PASSWORD_HASH", "login do painel (gere com npm run auth:hash-password)"],
  ["PANEL_SESSION_SECRET", "assinatura do cookie de sessão (gere com npm run auth:hash-password)"],
  ["META_APP_SECRET", "App Secret do app Meta — valida X-Hub-Signature-256 do webhook"],
  ["CRON_SECRET", "autoriza o Vercel Cron em /api/agent-burst-sweep (>= 16 caracteres)"],
];
const EXISTING_CRITICAL = ["REDIS_URL", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_VERIFY_TOKEN", "ANTHROPIC_API_KEY"];

const run = spawnSync("npx", ["--yes", "vercel@latest", "env", "ls", "--environment", "production"], {
  encoding: "utf8",
  shell: process.platform === "win32",
});
if (run.status !== 0) {
  console.error("Não consegui listar as variáveis (a Vercel CLI está autenticada? rode `npx vercel login`).");
  process.exit(2);
}

// Cada linha de dados começa com o NOME da variável; as demais colunas (valor oculto, tipo,
// ambientes) são ignoradas de propósito.
const present = new Set();
for (const line of run.stdout.split(/\r?\n/)) {
  const m = /^\s*([A-Z][A-Z0-9_]*)\s{2,}/.exec(line);
  if (m) present.add(m[1]);
}

let missing = 0;
console.log("Variáveis obrigatórias do Gate S0 (Production):");
for (const [name, why] of REQUIRED) {
  const ok = present.has(name);
  if (!ok) missing++;
  console.log(`  ${ok ? "OK      " : "AUSENTE "} ${name} — ${why}`);
}
console.log("\nVariáveis já existentes de que o atendimento depende:");
for (const name of EXISTING_CRITICAL) {
  console.log(`  ${present.has(name) ? "OK      " : "AUSENTE "} ${name}`);
}

if (missing) {
  console.log(`\n${missing} variável(is) obrigatória(s) ausente(s) — NÃO publicar.`);
  process.exit(1);
}
console.log("\nTudo configurado em Production.");
