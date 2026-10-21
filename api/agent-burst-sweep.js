// ============================================================
// Sartec Papelaria — Fechamento do burst PF (agregação/debounce)
// Vercel Serverless Function: /api/agent-burst-sweep.js
//
// Disparado por um Vercel Cron Job de 1 em 1 minuto (ver "crons" em
// vercel.json). Não guarda nenhuma lógica de negócio própria — só decide
// QUANDO um turno pendente já pode ser respondido e delega a geração da
// resposta a runAgentCompletion() (api/webhook.js), a mesma função usada
// para a resposta imediata (ex.: dúvida operacional PF pós-handoff).
//
// Segurança: exige SEMPRE o header Authorization: Bearer <CRON_SECRET> —
// enviado automaticamente pelo Vercel em toda invocação de cron quando a env
// var CRON_SECRET existe no projeto (docs oficiais de Cron Jobs). Falha
// fechada: sem CRON_SECRET configurado (>= 16 caracteres) o endpoint responde
// 503 e NÃO executa — nunca roda anonimamente.
// ============================================================

import {
  getPendingBurstPhones,
  getBurstRecord,
  clearBurst,
} from "../lib/agent-burst.js";
import { withSessionLock } from "../lib/redis-lock.js";
import { cronAuthStatus } from "../lib/auth/guard.js";
import { getRedis, loadSession, runAgentCompletion, sendTextMessage } from "./webhook.js";

/**
 * Processa um único telefone com burst pendente. Sempre roda por baixo do
 * lock de sessão — se uma mensagem nova chegou entre o SMEMBERS e o lock,
 * relê o registro fresco e desiste (generation/dueAt mudaram) em vez de
 * responder com contexto desatualizado ou duplicar uma resposta que outra
 * invocação já está gerando.
 */
async function processPendingPhone(redis, phone, now) {
  await withSessionLock(redis, phone, async () => {
    const fresh = await getBurstRecord(redis, phone);
    if (!fresh) return; // já consumido por outra invocação/trigger imediato

    if (fresh.dueAt > now) return; // uma mensagem nova estendeu o turno — próxima passada do cron cuida

    // Consome ANTES de gerar a resposta: se uma mensagem nova chegar durante a
    // chamada à Anthropic (pode levar alguns segundos), ela inicia um burst
    // NOVO (novo firstMessageAt) em vez de ser silenciosamente engolida por
    // este fechamento.
    await clearBurst(redis, phone);

    const session = await loadSession(phone);
    if (session.handoffDone) return; // virou irrelevante nesse meio-tempo (ex.: PJ instantâneo)

    const reply = await runAgentCompletion(phone, session);
    if (reply) await sendTextMessage(phone, reply);
  });
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }
  const auth = cronAuthStatus(req);
  if (auth === "unconfigured") {
    console.error("[BurstSweep] ❌ CRON_SECRET ausente/curto — execução bloqueada");
    return res.status(503).json({ error: "Cron não configurado" });
  }
  if (auth !== "ok") {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const redis = getRedis();
  const now = Date.now();
  const phones = await getPendingBurstPhones(redis);

  let processed = 0;
  let skipped = 0;
  const errors = [];

  for (const phone of phones) {
    try {
      const before = await getBurstRecord(redis, phone);
      if (!before || before.dueAt > now) { skipped++; continue; }
      await processPendingPhone(redis, phone, now);
      processed++;
    } catch (err) {
      console.error(`[BurstSweep] ❌ +${phone}: ${err.message}`);
      errors.push({ phone, error: err.message });
    }
  }

  console.log(`[BurstSweep] ✅ pendentes=${phones.length} processados=${processed} adiados=${skipped} erros=${errors.length}`);
  return res.status(200).json({ ok: true, pending: phones.length, processed, skipped, errors });
}
