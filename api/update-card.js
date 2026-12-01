// ============================================================
// Sartec Papelaria — Atualizar campos do card
// PUT /api/update-card  { phone, ...campos }
// Merge parcial: só atualiza os campos enviados.
// ============================================================

import Redis from "ioredis";
import { withSessionLock } from "../lib/redis-lock.js";
import { withAuth } from "../lib/auth/guard.js";
import { persistSession, persistContact, persistPipelineOrder } from "../lib/crm-shadow-write/persist-session.js";
import { applyStageColor } from "../lib/agent/card-color.js";
import { ensureCycle } from "../lib/agent/events.js";
import { panelOf, isPanelType } from "../lib/panel.js";

let redisClient = null;

function getRedis() {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL, {
      connectTimeout: 5000,
      maxRetriesPerRequest: 2,
    });
    redisClient.on("error", (err) => console.error("[Redis/update-card] ❌", err.message));
  }
  return redisClient;
}

const SESSION_TTL = 60 * 60 * 24 * 90; // 90 dias — retenção mínima de histórico

async function upsertContact(redis, phone, incoming) {
  const key = `sartec:contact:${phone}`;
  const now = new Date().toISOString();
  try {
    const raw  = await redis.get(key);
    const prev = raw ? JSON.parse(raw) : {};
    const updated = {
      phone,
      whatsappName:           incoming.whatsappName           || prev.whatsappName           || "",
      clientName:             incoming.clientName             || prev.clientName             || prev.whatsappName || "",
      clientType:             incoming.clientType             || prev.clientType             || "",
      demandType:             incoming.demandType             || prev.demandType             || "",
      firstSeenAt:            prev.firstSeenAt                || now,
      lastSeenAt:             now,
      lastActivityAt:         now,
      lastConversationStatus: incoming.lastConversationStatus || prev.lastConversationStatus || "",
      lastPipelineStatus:     incoming.lastPipelineStatus     || prev.lastPipelineStatus     || "",
      updatedAt:              now,
    };
    await persistContact(redis, phone, updated);
  } catch (err) {
    console.error("[Contact] ❌ upsertContact:", err.message);
  }
}

// Campos aceitos — merge parcial
const ALLOWED_FIELDS = [
  "dataLimite",
  "formaEntrega",
  "endereco",
  "observacoes",
  "escola",
  "serie",
  // Editáveis inline no card
  "clientName",
  "cardTitle",
  "demandType",
  "pipelineStatus",
  // V2.1.2: "clientType" deste endpoint é o toggle PF/PJ do card = PAINEL
  // operacional (session.panelType). Não altera o perfil comercial (clientType).
  // "priorityManual" — removido na V2.1 (cor manual extinta). O valor histórico
  // continua gravado na sessão e não é apagado; só não é mais editável.
];

async function handler(req, res) {
  if (req.method !== "PUT") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const body = req.body || {};

  // ── Modo especial: persistir ordem manual do pipeline ──
  if (body.action === "updatePipelineOrder") {
    const { clientType, columnKey, order } = body;
    if (!clientType || !columnKey || !Array.isArray(order)) {
      return res.status(400).json({ error: "Campos clientType, columnKey e order são obrigatórios" });
    }
    try {
      const redis = getRedis();
      const rawOrder = await redis.get("sartec:pipelineOrder");
      const pipelineOrder = rawOrder ? JSON.parse(rawOrder) : {};
      pipelineOrder[`${clientType}:${columnKey}`] = order;
      await persistPipelineOrder(redis, pipelineOrder, `${clientType}:${columnKey}`, { ttl: SESSION_TTL });
      console.log(`[update-card] 📌 pipelineOrder ${clientType}:${columnKey} = ${order.length} cards`);
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error("[update-card/pipelineOrder] ❌", err.message);
      return res.status(500).json({ error: "Erro ao salvar ordem", detail: err.message });
    }
  }

  const { phone } = body;

  if (!phone) {
    return res.status(400).json({ error: "Campo phone é obrigatório" });
  }

  try {
    const redis = getRedis();
    let notFound = false;
    let savedSession;
    let updated = [];
    await withSessionLock(redis, phone, async () => {
      const raw = await redis.get(`sartec:${phone}`);
      if (!raw) { notFound = true; return; }

      const session = JSON.parse(raw);

      for (const field of ALLOWED_FIELDS) {
        if (body[field] !== undefined) {
          session[field] = body[field];
          updated.push(field);
        }
      }
      const panel = body.panelType ?? body.clientType;
      if (isPanelType(panel)) {
        session.panelType = panel;
        updated.push("panelType");
      }
      // V2.1: etapa alterada pelo painel = movimentação humana → cor da etapa.
      if (body.pipelineStatus !== undefined) {
        ensureCycle(session);
        applyStageColor(session, session.pipelineStatus, { by: "panel" });
      }

      await persistSession(redis, phone, session, { ttl: SESSION_TTL });
      savedSession = session;
    });

    if (!notFound) {
      const contactUpdate = {
        lastConversationStatus: savedSession.status         || "",
        lastPipelineStatus:     savedSession.pipelineStatus || "",
      };
      if (body.clientName) contactUpdate.clientName = body.clientName;
      if (body.demandType) contactUpdate.demandType = body.demandType;
      await upsertContact(redis, phone, contactUpdate);
    }

    if (notFound) return res.status(404).json({ error: "Conversa não encontrada" });

    console.log(`[update-card] ✅ +${phone} | ${updated.join(", ")}`);
    return res.status(200).json({
      success: true,
      updated,
      // Retorna os campos atuais para o painel atualizar sem novo polling
      clientName:     savedSession.clientName     || "—",
      cardTitle:      savedSession.cardTitle      || "",
      demandType:     savedSession.demandType     || "outro",
      clientType:     panelOf(savedSession), // painel (o painel usa este campo nas abas)
      panelType:      panelOf(savedSession),
      profileType:    savedSession.clientType || null,
      pipelineStatus: savedSession.pipelineStatus || "novo",
    });
  } catch (err) {
    console.error("[update-card] ❌", err.message);
    return res.status(500).json({ error: "Erro ao atualizar card", detail: err.message });
  }
}

// Rota administrativa do CRM: exige sessão válida (ver lib/auth/guard.js).
export default withAuth(handler);
