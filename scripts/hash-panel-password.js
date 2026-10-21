// Gera os valores de ambiente da autenticação do painel (Gate S0).
//
//   npm run auth:hash-password
//
// Pergunta a senha no terminal (sem eco) e imprime APENAS:
//   PANEL_PASSWORD_HASH=<hash scrypt>      (o hash não revela a senha)
//   PANEL_SESSION_SECRET=<64 hex aleatórios>
//   CRON_SECRET=<64 hex aleatórios>          (autoriza o Vercel Cron; só crie se ainda não existir)
// A senha em si nunca é impressa nem gravada. Cole os valores direto no
// painel da Vercel (Settings → Environment Variables) — nunca em arquivo
// versionado, chat ou ticket.
import { randomBytes } from "node:crypto";
import { hashPassword } from "../lib/auth/password.js";

const MIN_LENGTH = 12;

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Execute em um terminal interativo (a senha não pode vir por pipe/argumento)."));
      return;
    }
    process.stdout.write(prompt);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    let value = "";
    const onData = (ch) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n" || c === "\u0004") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (c === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    process.stdin.on("data", onData);
  });
}

const password = await readHidden("Nova senha do painel (mín. 12 caracteres): ");
if (password.length < MIN_LENGTH) {
  console.error(`Senha curta demais (mínimo ${MIN_LENGTH}).`);
  process.exit(1);
}
const confirm = await readHidden("Repita a senha: ");
if (confirm !== password) {
  console.error("As senhas não coincidem.");
  process.exit(1);
}

console.log("\nCopie para a Vercel (Production e Preview):\n");
console.log(`PANEL_PASSWORD_HASH=${await hashPassword(password)}`);
console.log(`PANEL_SESSION_SECRET=${randomBytes(32).toString("hex")}`);
console.log(`CRON_SECRET=${randomBytes(32).toString("hex")}`);
console.log("\n(META_APP_SECRET vem do painel da Meta: app → Configurações → Básico → Chave secreta do app.)");
