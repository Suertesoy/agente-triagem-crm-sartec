// Guardas de acesso das rotas /api:
//   withAuth(handler)  — rotas administrativas do CRM (sessão + origem)
//   cronAuthStatus(req) — alvo do Vercel Cron (Bearer CRON_SECRET)
//
// A identidade do operador NUNCA vem do corpo da requisição: attendantId,
// attendantName, telefone etc. enviados pelo frontend não provam nada. Só o
// cookie de sessão assinado, validado no servidor, autoriza.
import { createHash, timingSafeEqual } from "node:crypto";
import { isAuthConfigured } from "./config.js";
import { isOriginAllowed } from "./origin.js";
import { getAuthRedis } from "./redis.js";
import { validateSession } from "./session.js";

const MIN_CRON_SECRET_LENGTH = 16;

function deny(res, status, code, error) {
  res.setHeader?.("Cache-Control", "no-store");
  return res.status(status).json({ error, code });
}

export function withAuth(handler) {
  return async function guardedHandler(req, res) {
    if (!isAuthConfigured()) {
      console.error("[auth] ❌ PANEL_PASSWORD_HASH/PANEL_SESSION_SECRET não configurados — API bloqueada");
      return deny(res, 503, "auth_not_configured", "Autenticação não configurada");
    }

    if (!isOriginAllowed(req)) {
      return deny(res, 403, "bad_origin", "Origem não permitida");
    }

    let session;
    try {
      session = await validateSession(getAuthRedis(), req);
    } catch (err) {
      console.error("[auth] ❌ Falha ao validar sessão:", err.message);
      return deny(res, 503, "auth_unavailable", "Autenticação indisponível");
    }
    if (!session) {
      return deny(res, 401, "unauthenticated", "Não autenticado");
    }

    // Contexto de autenticação para auditoria: a sessão de login (opaca) — NÃO a identidade
    // de um atendente, que ainda não existe (senha compartilhada). Nunca vem do corpo da requisição.
    req.auth = {
      kind: "shared_password",
      identified: false,
      sessionRef: createHash("sha256").update(String(session.sid)).digest("hex").slice(0, 8),
    };
    res.setHeader?.("Cache-Control", "no-store");
    return handler(req, res);
  };
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

// "ok" | "unconfigured" | "unauthorized"
export function cronAuthStatus(req) {
  const secret = process.env.CRON_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_CRON_SECRET_LENGTH) return "unconfigured";
  const h = req.headers || {};
  const provided = h.authorization ?? h.Authorization ?? "";
  return timingSafeEqual(digest(provided), digest(`Bearer ${secret}`)) ? "ok" : "unauthorized";
}
