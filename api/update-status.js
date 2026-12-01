// ============================================================
// Sartec Papelaria — Atualizar status do pipeline
// PUT /api/update-status  { phone, pipelineStatus, clientType? }
// ============================================================

import Redis from "ioredis";
import { withSessionLock } from "../lib/redis-lock.js";
import { withAuth } from "../lib/auth/guard.js";
import { ACTORS, ensureCycle, flushEvents, recordEvent } from "../lib/agent/events.js";
import { applyStageColor } from "../lib/agent/card-color.js";
import { persistSession } from "../lib/crm-shadow-write/persist-session.js";

let redisClient = null;

function getRedis() {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL, {
      connectTimeout: 5000,
      maxRetriesPerRequest: 2,
    });
    redisClient.on("error", (err) => console.error("[Redis/update-status] ❌", err.message));
  }
  return redisClient;
}

const SESSION_TTL = 60 * 60 * 24 * 90; // 90 dias — retenção mínima de histórico

const VALID_PF = ["novo", "em_atendimento", "orcamento_enviado", "confirmado", "finalizado"];
const VALID_PJ = ["novo", "em_cotacao", "proposta_enviada", "confirmado", "entregue"];

async function handler(req, res) {
  if (req.method !== "PUT") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const { phone, pipelineStatus, clientType } = req.body || {};

  if (!phone || !pipelineStatus) {
    return res.status(400).json({ error: "Campos phone e pipelineStatus são obrigatórios" });
  }

  const type  = clientType || "pf";
  const valid = type === "pj" ? VALID_PJ : VALID_PF;

  if (!valid.includes(pipelineStatus)) {
    return res.status(400).json({
      error: `pipelineStatus inválido para clientType "${type}"`,
      valid,
    });
  }

  try {
    const redis = getRedis();
    let notFound = false;
    let savedSession;
    await withSessionLock(redis, phone, async () => {
      const raw = await redis.get(`sartec:${phone}`);
      if (!raw) { notFound = true; return; }

      const session    = JSON.parse(raw);
      const prevStatus = session.status;

      session.pipelineStatus = pipelineStatus;
      session.panelType      = type; // V2.1.2: painel operacional; o perfil comercial (clientType) não muda
      // V2.1: movimentação humana define a cor do card pela etapa (prevalece
      // sobre a cor inicial da IA neste ciclo; persiste para todos os atendentes).
      ensureCycle(session);
      applyStageColor(session, pipelineStatus, { by: "panel" });

      // Reabrir: se estava resolvido/triagem_incompleta e voltou ao pipeline ativo
      if (
        (prevStatus === "resolvido" || prevStatus === "triagem_incompleta") &&
        pipelineStatus !== "resolvido"
      ) {
        session.status     = "aguardando_humano";
        session.resolvedAt = null;
        session.triageVisible = false;
        recordEvent(session, "reopened", {
          actor: ACTORS.panel(req),
          reason: "panel_status_change",
          from: prevStatus,
          to: "aguardando_humano",
          pipelineStatus,
        });
        console.log(`[update-status] 🔄 Reabertura: +${phone}`);
      }

      await persistSession(redis, phone, session, { ttl: SESSION_TTL });
      flushEvents(phone, session);
      savedSession = session;
    });

    if (notFound) return res.status(404).json({ error: "Conversa não encontrada" });

    console.log(`[update-status] ✅ +${phone} → ${pipelineStatus} (${type})`);
    return res.status(200).json({
      success: true,
      pipelineStatus,
      clientType: type,
      status: savedSession.status,
    });
  } catch (err) {
    console.error("[update-status] ❌", err.message);
    return res.status(500).json({ error: "Erro ao atualizar status", detail: err.message });
  }
}

// Rota administrativa do CRM: exige sessão válida (ver lib/auth/guard.js).
export default withAuth(handler);
