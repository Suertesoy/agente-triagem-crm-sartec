// ============================================================
// Sartec CRM — Autenticação do painel (senha compartilhada, TEMPORÁRIA)
// Vercel Serverless Function: /api/auth
//
//   POST /api/auth?action=login    { password }  → Set-Cookie de sessão
//   POST /api/auth?action=logout                 → revoga a sessão
//   GET  /api/auth?action=session                → 200 autenticado | 401
//
// A senha é validada no servidor contra PANEL_PASSWORD_HASH (scrypt); a
// sessão é um cookie HttpOnly/Secure/SameSite=Strict assinado com
// PANEL_SESSION_SECRET e registrado no Redis. Esta rota é a única API (além
// do webhook da Meta e do cron) que NÃO exige sessão prévia.
// A identificação individual dos atendentes é um gate posterior.
// ============================================================

import { getPasswordHash, isAuthConfigured } from "../lib/auth/config.js";
import { isOriginAllowed } from "../lib/auth/origin.js";
import { verifyPassword } from "../lib/auth/password.js";
import {
  checkLoginAllowed,
  clearLoginFailures,
  clientIp,
  recordLoginFailure,
} from "../lib/auth/rate-limit.js";
import { getAuthRedis } from "../lib/auth/redis.js";
import {
  createSession,
  destroySession,
  sessionClearCookie,
  sessionSetCookie,
  validateSession,
} from "../lib/auth/session.js";

function reply(res, status, body, headers = {}) {
  res.setHeader?.("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader?.(k, v);
  return res.status(status).json(body);
}

function parseBody(req) {
  const b = req.body;
  if (b && typeof b === "object") return b;
  if (typeof b === "string") {
    try { return JSON.parse(b); } catch { return {}; }
  }
  return {};
}

export default async function handler(req, res) {
  const action = req.query?.action;

  if (!isAuthConfigured()) {
    console.error("[auth] ❌ PANEL_PASSWORD_HASH/PANEL_SESSION_SECRET não configurados");
    return reply(res, 503, { error: "Autenticação não configurada", code: "auth_not_configured" });
  }

  if (action === "session") {
    if (req.method !== "GET") return reply(res, 405, { error: "Method Not Allowed" });
    try {
      const session = await validateSession(getAuthRedis(), req);
      if (!session) return reply(res, 401, { authenticated: false, code: "unauthenticated" });
      return reply(res, 200, { authenticated: true });
    } catch (err) {
      console.error("[auth/session] ❌", err.message);
      return reply(res, 503, { error: "Autenticação indisponível", code: "auth_unavailable" });
    }
  }

  if (action === "login" || action === "logout") {
    if (req.method !== "POST") return reply(res, 405, { error: "Method Not Allowed" });
    if (!isOriginAllowed(req)) {
      return reply(res, 403, { error: "Origem não permitida", code: "bad_origin" });
    }
    return action === "login" ? handleLogin(req, res) : handleLogout(req, res);
  }

  return reply(res, 400, { error: "action inválida. Use login, logout ou session" });
}

async function handleLogin(req, res) {
  const { password } = parseBody(req);
  const ip = clientIp(req);

  try {
    const redis = getAuthRedis();

    const gate = await checkLoginAllowed(redis, ip);
    if (!gate.allowed) {
      console.warn("[auth/login] ⛔ bloqueado por excesso de tentativas");
      return reply(
        res, 429,
        { error: "Muitas tentativas. Aguarde alguns minutos e tente novamente.", code: "rate_limited" },
        { "Retry-After": String(gate.retryAfterSeconds) }
      );
    }

    const ok = await verifyPassword(password, getPasswordHash());
    if (!ok) {
      await recordLoginFailure(redis, ip);
      console.warn("[auth/login] ❌ senha incorreta");
      return reply(res, 401, { error: "Senha incorreta.", code: "invalid_credentials" });
    }

    await clearLoginFailures(redis, ip);
    const { cookieValue, maxAgeSeconds } = await createSession(redis);
    console.log("[auth/login] ✅ sessão criada");
    return reply(res, 200, { ok: true }, { "Set-Cookie": sessionSetCookie(cookieValue, maxAgeSeconds) });
  } catch (err) {
    console.error("[auth/login] ❌", err.message);
    return reply(res, 503, { error: "Autenticação indisponível", code: "auth_unavailable" });
  }
}

async function handleLogout(req, res) {
  try {
    await destroySession(getAuthRedis(), req);
  } catch (err) {
    // Mesmo se o Redis falhar, o cookie é apagado no navegador; a sessão
    // no servidor expira sozinha pelo TTL.
    console.error("[auth/logout] ❌", err.message);
  }
  return reply(res, 200, { ok: true }, { "Set-Cookie": sessionClearCookie() });
}
