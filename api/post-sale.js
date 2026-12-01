// ============================================================
// Sartec Papelaria — Pós-venda manual (solicitação de avaliação no Google)
// POST /api/post-sale
//   { action: "preview",    phone, resolutionId }                 → prévia, sem efeito colateral
//   { action: "send",       phone, resolutionId, attendantName }  → envia o template (manual)
//   { action: "dismiss",    phone, resolutionId, reason, attendantName }
//   { action: "reconcile",  phone, resolutionId, outcome: "sent", evidence, attendantName }
//   { action: "preference", phone, change, source?, note?, confirmed: true, attendantName }
//   { action: "diagnose",   password }  → TEMPORÁRIO: reautenticação + GETs somente leitura e de escopo fixo na Graph API (132001)
//
// Rota administrativa: withAuth (cookie de sessão + origem) SEMPRE, qualquer
// que seja o estado das flags. Com a interface desligada (POST_SALE_REVIEW_UI
// ≠ true) todas as ações são recusadas. attendantName é apenas o nome
// DECLARADO pelo perfil do painel (mesmo padrão do send.js); o ator auditável
// é a sessão de login (ACTORS.panel → sessionRef).
// Nada aqui é chamado automaticamente — não há cron nem disparo em massa.
// ============================================================

import Redis from "ioredis";
import { withAuth } from "../lib/auth/guard.js";
import { ACTORS } from "../lib/agent/events.js";
import {
  getReviewConfig,
  configBlockReason,
  derivePostSaleView,
  buildReviewPreview,
  DISMISS_REASONS,
  CONSENT_SOURCES,
} from "../lib/post-sale/review-request.js";
import {
  requestGoogleReview,
  dismissPostSale,
  reconcileUnknownReview,
  setContactPreference,
  readReviewGuard,
  readContactPreference,
  computeContactBlock,
  summarizePreference,
} from "../lib/post-sale/review-service.js";
import { diagnoseReviewTemplate, SARTEC_REVIEW_TEMPLATE_ID } from "../lib/post-sale/meta-diagnose.js";
import { verifyPassword } from "../lib/auth/password.js";
import { getPasswordHash } from "../lib/auth/config.js";
import { getAuthRedis } from "../lib/auth/redis.js";
import { clientIp, checkLoginAllowed, recordLoginFailure, clearLoginFailures } from "../lib/auth/rate-limit.js";

let redisClient = null;
let warnedInconsistentFlags = false;

function getRedis() {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL, {
      connectTimeout: 5000,
      maxRetriesPerRequest: 2,
    });
    redisClient.on("error", (err) => console.error("[Redis/post-sale] ❌", err.message));
  }
  return redisClient;
}

export const config = {
  api: { bodyParser: { sizeLimit: "16kb" } },
};

const ACTIONS = new Set(["preview", "send", "dismiss", "reconcile", "preference", "diagnose"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const reviewConfig = getReviewConfig();
  if (reviewConfig.inconsistentFlags && !warnedInconsistentFlags) {
    warnedInconsistentFlags = true;
    console.warn("[post-sale] ⚠️ POST_SALE_REVIEW_ENABLED=true sem POST_SALE_REVIEW_UI=true — pós-venda tratado como DESLIGADO");
  }
  if (!reviewConfig.uiVisible) {
    return res.status(403).json({ error: "Pós-venda desativado nesta instalação.", code: "ui_disabled" });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = String(body.action || "");
  if (action === "diagnose") {
    // TEMPORÁRIO. Além da sessão (withAuth), exige reautenticação com a senha
    // do painel, sob o mesmo limite de tentativas do login. Sem parâmetros de
    // consulta vindos do corpo: o escopo é fixo no servidor (templates da Sartec).
    try {
      const authRedis = getAuthRedis();
      const ip = clientIp(req);
      const gate = await checkLoginAllowed(authRedis, ip);
      if (!gate.allowed) return res.status(429).json({ error: "Muitas tentativas.", code: "rate_limited" });
      const ok = await verifyPassword(String(body.password || ""), getPasswordHash());
      if (!ok) {
        await recordLoginFailure(authRedis, ip);
        console.warn("[post-sale] ⛔ diagnose: reautenticação recusada");
        return res.status(401).json({ error: "Senha incorreta.", code: "invalid_credentials" });
      }
      await clearLoginFailures(authRedis, ip);
      const report = await diagnoseReviewTemplate({ config: reviewConfig, templateId: SARTEC_REVIEW_TEMPLATE_ID });
      console.log(`[post-sale] 🔎 diagnose ${JSON.stringify(report)}`);
      return res.status(200).json({ success: true, report });
    } catch (err) {
      console.error("[post-sale] ❌ diagnose", err.message);
      return res.status(500).json({ error: "Falha no diagnóstico", code: "internal" });
    }
  }
  const phone = String(body.phone || "").replace(/\D/g, "");
  const resolutionId = String(body.resolutionId || "");

  if (!ACTIONS.has(action)) return res.status(400).json({ error: "Ação inválida", code: "invalid_action" });
  if (phone.length < 10 || phone.length > 15) return res.status(400).json({ error: "Telefone inválido", code: "invalid_phone" });
  if (action !== "preference" && !UUID_RE.test(resolutionId)) {
    return res.status(400).json({ error: "resolutionId inválido", code: "invalid_resolution" });
  }

  const actor = ACTORS.panel(req);
  const attendantName = typeof body.attendantName === "string" ? body.attendantName : null;
  const redis = getRedis();

  try {
    if (action === "preview") {
      // Somente leitura: não reserva, não grava, não muda posse nem pipeline.
      const raw = await redis.get(`sartec:${phone}`);
      if (!raw) return res.status(404).json({ error: "Conversa não encontrada", code: "not_found" });
      const session = JSON.parse(raw);
      if (session.postSaleFeedback?.resolutionId !== resolutionId) {
        return res.status(409).json({ error: "O atendimento mudou. Atualize a tela.", code: "stale_resolution" });
      }
      const [guard, pref] = await Promise.all([readReviewGuard(redis, phone), readContactPreference(redis, phone)]);
      const block = computeContactBlock(guard, reviewConfig);
      return res.status(200).json({
        success: true,
        preview: buildReviewPreview({ clientName: session.clientName, config: reviewConfig }),
        view: derivePostSaleView(session, { config: reviewConfig }),
        contactBlock: block,
        contactPreference: {
          ...summarizePreference(pref),
          consentSource: pref?.marketingConsent?.source || null,
          consentAt: pref?.marketingConsent?.at || null,
        },
        sendBlockedReason: configBlockReason(reviewConfig),
        dismissReasons: DISMISS_REASONS,
        consentSources: CONSENT_SOURCES,
      });
    }

    let result;
    if (action === "send") {
      result = await requestGoogleReview(redis, { phone, resolutionId, attendantName, actor, config: reviewConfig });
    } else if (action === "dismiss") {
      result = await dismissPostSale(redis, { phone, resolutionId, reason: String(body.reason || ""), attendantName, actor, config: reviewConfig });
    } else if (action === "reconcile") {
      result = await reconcileUnknownReview(redis, {
        phone, resolutionId, outcome: String(body.outcome || ""), evidence: body.evidence, attendantName, actor, config: reviewConfig,
      });
    } else {
      result = await setContactPreference(redis, {
        phone, change: String(body.change || ""), source: String(body.source || ""), note: body.note,
        confirmed: body.confirmed === true, attendantName, actor, config: reviewConfig,
      });
    }
    return res.status(result.httpStatus).json(result.body);
  } catch (err) {
    if (err?.code === "REDIS_LOCK_TIMEOUT") {
      return res.status(409).json({ error: "Atendimento ocupado no momento. Tente novamente.", code: "busy" });
    }
    console.error(`[post-sale] ❌ action=${action}`, err.message);
    return res.status(500).json({ error: "Erro interno no pós-venda", code: "internal" });
  }
}

export default withAuth(handler);
