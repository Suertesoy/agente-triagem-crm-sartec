// ============================================================
// Sartec — Pendências de PROCESSAMENTO de mensagens recebidas (recebimento durável, A1)
//   GET  /api/inbox                → alertas de todas as conversas (esgotadas/atrasadas)
//   GET  /api/inbox?phone=XXXX     → mensagens daquela conversa ainda não incorporadas (com o conteúdo)
//   POST /api/inbox {action:"retry", id}   → reabre uma mensagem esgotada e tenta incorporá-la agora
// Não confundir com falha de ENTREGA de template (lastTemplateDeliveryStatus): são coisas diferentes.
// ============================================================
import Redis from "ioredis";
import { withAuth } from "../lib/auth/guard.js";
import { listInboxAlerts, listInboxForPhone, reopenDeadInbound, resumeInbound } from "../lib/inbox.js";

let redisClient = null;
function getRedis() {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL, { connectTimeout: 5000, maxRetriesPerRequest: 2 });
    redisClient.on("error", (err) => console.error("[Redis/inbox] ❌", err.message));
  }
  return redisClient;
}

async function handler(req, res) {
  const redis = getRedis();
  try {
    if (req.method === "GET") {
      const phone = String(req.query?.phone || "").replace(/\D/g, "");
      if (phone) return res.status(200).json({ phone, mensagens: await listInboxForPhone(redis, phone) });
      return res.status(200).json({ alertas: await listInboxAlerts(redis) });
    }
    if (req.method === "POST") {
      const { action, id } = req.body || {};
      if (action !== "retry" || !id) return res.status(400).json({ error: "action=retry e id são obrigatórios" });
      const reopened = await reopenDeadInbound(redis, String(id));
      if (!reopened.ok) return res.status(404).json({ error: "Mensagem não encontrada (já incorporada?)" });
      // Tenta agora (o cron retoma se falhar). Import tardio: o webhook importa lib/inbox.js, não o contrário.
      const { processRecoveredInbound } = await import("./webhook.js");
      const r = await resumeInbound(redis, reopened.rec, () => processRecoveredInbound(reopened.rec));
      return res.status(200).json({ ok: true, resultado: r.status });
    }
    return res.status(405).json({ error: "Method Not Allowed" });
  } catch (err) {
    console.error("[Inbox/API] ❌", err.message);
    return res.status(500).json({ error: "Erro ao consultar pendências de processamento" });
  }
}

export default withAuth(handler);
