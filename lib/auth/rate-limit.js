// Limite de tentativas de login (Redis — vale entre instâncias serverless).
// Por IP: LOGIN_LIMITS.maxFailuresPerIp falhas na janela => bloqueio até a
// janela expirar. Global: freio contra ataque distribuído (só afeta NOVOS
// logins; sessões ativas continuam funcionando).
import { createHash } from "node:crypto";
import { LOGIN_LIMITS } from "./config.js";

// Fora do namespace "sartec:*" (ver nota em session.js).
const PREFIX = "crm-auth:fail:";
const GLOBAL_KEY = PREFIX + "global";

export function clientIp(req) {
  const h = req.headers || {};
  const raw =
    h["x-vercel-forwarded-for"] ||
    h["x-real-ip"] ||
    String(h["x-forwarded-for"] || "").split(",")[0] ||
    req.socket?.remoteAddress ||
    "unknown";
  return String(raw).trim() || "unknown";
}

function ipKey(ip) {
  return PREFIX + "ip:" + createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

// { allowed: boolean, retryAfterSeconds: number }
export async function checkLoginAllowed(redis, ip) {
  const [ipCount, globalCount] = await Promise.all([redis.get(ipKey(ip)), redis.get(GLOBAL_KEY)]);
  if (Number(ipCount || 0) >= LOGIN_LIMITS.maxFailuresPerIp ||
      Number(globalCount || 0) >= LOGIN_LIMITS.maxFailuresGlobal) {
    return { allowed: false, retryAfterSeconds: LOGIN_LIMITS.windowSeconds };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

async function bump(redis, key) {
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, LOGIN_LIMITS.windowSeconds);
  return n;
}

export async function recordLoginFailure(redis, ip) {
  await bump(redis, ipKey(ip));
  await bump(redis, GLOBAL_KEY);
}

export async function clearLoginFailures(redis, ip) {
  await redis.del(ipKey(ip));
}
