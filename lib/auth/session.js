// Sessão do painel: cookie assinado (HMAC-SHA256) + registro no Redis.
//
// O cookie carrega apenas "v1.<sid>.<assinatura>". A assinatura é conferida
// ANTES de qualquer consulta ao Redis (cookie adulterado nem chega ao banco).
// O registro no Redis permite revogação real (logout apaga a sessão) e
// expiração por inatividade. Trocar PANEL_SESSION_SECRET revoga todas as
// sessões de uma vez.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  SESSION_COOKIE_NAME,
  getSessionSecret,
  getSessionAbsoluteTtlMs,
  getSessionIdleTtlMs,
} from "./config.js";

// Namespace FORA de "sartec:*": as rotas de fila/métricas fazem scan "sartec:*" e
// tratariam estas chaves como sessões de cliente.
const KEY_PREFIX = "crm-auth:session:";
const TOUCH_INTERVAL_MS = 60 * 1000;

function sign(secret, sid) {
  return createHmac("sha256", secret).update(`v1.${sid}`).digest("base64url");
}

export function sessionRedisKey(sid) {
  return KEY_PREFIX + createHash("sha256").update(sid).digest("hex");
}

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (name && !(name in out)) out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

function cookieHeader(req) {
  const h = req.headers || {};
  return h.cookie ?? h.Cookie;
}

function ttlSeconds(record, now) {
  const absoluteLeft = record.createdAt + getSessionAbsoluteTtlMs() - now;
  const idle = getSessionIdleTtlMs();
  return Math.max(1, Math.ceil(Math.min(absoluteLeft, idle) / 1000));
}

export async function createSession(redis, now = Date.now()) {
  const secret = getSessionSecret();
  if (!secret) throw new Error("PANEL_SESSION_SECRET ausente ou curto demais");
  const sid = randomBytes(32).toString("base64url");
  const record = { createdAt: now, lastSeenAt: now };
  await redis.set(sessionRedisKey(sid), JSON.stringify(record), "EX", ttlSeconds(record, now));
  return {
    cookieValue: `v1.${sid}.${sign(secret, sid)}`,
    maxAgeSeconds: Math.floor(getSessionAbsoluteTtlMs() / 1000),
  };
}

// Extrai o sid de um cookie assinado válido; null se ausente/adulterado.
function sidFromCookieValue(value) {
  const secret = getSessionSecret();
  if (!secret || typeof value !== "string") return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const [, sid, sig] = parts;
  if (!sid || !sig || !safeEqual(sig, sign(secret, sid))) return null;
  return sid;
}

// Valida a sessão da requisição. Retorna { sid } ou null. Lança se o Redis
// falhar (o chamador responde 503 — falha fechada).
export async function validateSession(redis, req, now = Date.now()) {
  const value = parseCookies(cookieHeader(req))[SESSION_COOKIE_NAME];
  const sid = sidFromCookieValue(value);
  if (!sid) return null;

  const key = sessionRedisKey(sid);
  const raw = await redis.get(key);
  if (!raw) return null;

  let record;
  try { record = JSON.parse(raw); } catch { await redis.del(key); return null; }
  if (!Number.isFinite(record?.createdAt) || !Number.isFinite(record?.lastSeenAt)) {
    await redis.del(key);
    return null;
  }

  const expired =
    now >= record.createdAt + getSessionAbsoluteTtlMs() ||
    now >= record.lastSeenAt + getSessionIdleTtlMs();
  if (expired) {
    await redis.del(key);
    return null;
  }

  if (now - record.lastSeenAt >= TOUCH_INTERVAL_MS) {
    record.lastSeenAt = now;
    await redis.set(key, JSON.stringify(record), "EX", ttlSeconds(record, now));
  }
  return { sid };
}

export async function destroySession(redis, req) {
  const value = parseCookies(cookieHeader(req))[SESSION_COOKIE_NAME];
  const sid = sidFromCookieValue(value);
  if (sid) await redis.del(sessionRedisKey(sid));
}

export function sessionSetCookie(cookieValue, maxAgeSeconds) {
  return `${SESSION_COOKIE_NAME}=${cookieValue}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}

export function sessionClearCookie() {
  return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}
