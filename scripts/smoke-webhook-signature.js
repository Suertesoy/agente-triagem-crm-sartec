// Smoke test do webhook em um deploy de PREVIEW (Gate S0).
//
//   SMOKE_BASE_URL=https://<preview>.vercel.app META_APP_SECRET=... \
//     npm run smoke:webhook-signature
//
// Envia payloads SINTÉTICOS e inofensivos (nenhuma mensagem de cliente, sem
// telefone real, só um callback de status de um id inexistente) e confere:
//   1. sem assinatura           → 401
//   2. assinatura inválida      → 401
//   3. assinatura correta       → 200  (prova que o corpo cru chega intacto)
//   4. GET ?reset=...           → 410  (reset remoto desabilitado)
// Não imprime o segredo. NÃO aponte para produção sem autorização.
import { createHmac } from "node:crypto";

const base = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
const secret = process.env.META_APP_SECRET;
if (!base || !secret) {
  console.error("Defina SMOKE_BASE_URL e META_APP_SECRET no ambiente.");
  process.exit(2);
}

const url = `${base}/api/webhook`;
const payload = JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ value: { statuses: [{ id: "wamid.SMOKE_INEXISTENTE", status: "delivered", timestamp: "1700000000", recipient_id: "0" }] } }] }],
});
const sig = "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
const post = (headers) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: payload });

const checks = [
  ["POST sem assinatura", async () => (await post({})).status, 401],
  ["POST assinatura inválida", async () => (await post({ "x-hub-signature-256": "sha256=" + "0".repeat(64) })).status, 401],
  ["POST assinatura correta", async () => (await post({ "x-hub-signature-256": sig })).status, 200],
  ["GET ?reset (bloqueado)", async () => (await fetch(`${url}?reset=smoke&all=1&dryRun=1`)).status, 410],
];

let failed = 0;
for (const [name, run, expected] of checks) {
  const got = await run();
  const ok = got === expected;
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}: esperado ${expected}, recebido ${got}`);
}
process.exit(failed ? 1 : 0);
