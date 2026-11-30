// Observabilidade do dual-write (Gate F / P2). Tudo best-effort e SOMENTE leitura, exceto os contadores (HINCRBY num hash próprio).
// Nada aqui pode bloquear ou falhar o atendimento: toda função engole erro de Redis e devolve o que conseguiu medir.
import {
  SHADOW_FAILURE_ATTEMPTS_KEY,
  SHADOW_FAILURE_ERROR_KEY,
  SHADOW_HOLD_KEY,
  SHADOW_OUTBOX_INDEX_KEY,
  summarizeShadowError,
} from "./redis-outbox.js";

export const SHADOW_METRICS_KEY = "crm-shadow:metrics";
export const SHADOW_KILL_SWITCH_KEY = "crm-shadow:disabled";

// Motivos de fallback/falha contados (cada um é um campo do hash). Qualquer valor > 0 recente deve alertar.
export const SHADOW_METRICS = Object.freeze({
  FALLBACK_PAYLOAD_INVALID: "fallback_payload_invalid", // mapeamento/sanitização recusou: SET normal, NÃO sincroniza
  FALLBACK_COMMIT_ERROR: "fallback_commit_error", // Lua/Redis falhou: SET normal, NÃO sincroniza
  FALLBACK_DIFF_ERROR: "fallback_diff_error", // não foi possível ler o valor anterior/montar o diff
  FLUSH_TIMEOUT: "flush_timeout",
  FLUSH_FAILED: "flush_failed",
  CONFLICT: "conflict", // identidade/reconciliação: recibo retido
  HELD_HISTORICAL_CHANGE: "held_historical_change", // mensagem antiga sem id estável alterada: retida
  DRAIN_ERROR: "drain_error",
  COMMITTED: "committed", // commits atômicos feitos (volume)
});

// membros da outbox podem conter telefone (conversation:sartec:<fone>); logs/resposta do cron nunca o expõem
export const redactMember = (member) => String(member).replace(/\d{8,15}/g, "[fone]");

const LAST_AT_SUFFIX = ":last_at";
const FALLBACK_NAMES = [
  SHADOW_METRICS.FALLBACK_PAYLOAD_INVALID,
  SHADOW_METRICS.FALLBACK_COMMIT_ERROR,
  SHADOW_METRICS.FALLBACK_DIFF_ERROR,
];

export async function recordShadowMetric(redis, name, { count = 1, now = Date.now(), logger = console, detail = null } = {}) {
  try {
    await redis.hincrby(SHADOW_METRICS_KEY, name, count);
    await redis.hset(SHADOW_METRICS_KEY, `${name}${LAST_AT_SUFFIX}`, String(now));
  } catch {
    // métrica é best-effort: o log estruturado abaixo ainda deixa rastro
  }
  if (name !== SHADOW_METRICS.COMMITTED) {
    logger?.warn?.(`[crm-shadow] metric=${name} count=${count}${detail ? ` detail=${summarizeShadowError(detail)}` : ""}`);
  }
}

// Kill-switch em Redis (desliga sem deploy): `SET crm-shadow:disabled 1`. Lido com cache curto para não custar um GET por escrita.
const switchCache = new Map(); // redis -> { value, at }
export const KILL_SWITCH_CACHE_MS = 5000;

export async function isShadowKillSwitchOn(redis, { now = Date.now(), cacheMs = KILL_SWITCH_CACHE_MS } = {}) {
  const cached = switchCache.get(redis);
  if (cached && now - cached.at < cacheMs) return cached.value;
  let value;
  try {
    value = Boolean(await redis.get(SHADOW_KILL_SWITCH_KEY));
  } catch {
    value = true; // se nem o Redis responde, não tente o commit atômico: o SET normal é o caminho seguro
  }
  switchCache.set(redis, { value, at: now });
  return value;
}

export function clearShadowKillSwitchCache() {
  switchCache.clear();
}

export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
  backlog: 100,
  oldestAgeMs: 10 * 60_000,
  recentWindowMs: 15 * 60_000,
});

// Somente leitura. `now` injetável. Janela de varredura limitada (scanCap) para o custo ser previsível.
export async function collectShadowHealth(redis, { now = Date.now(), scanCap = 1000, heldSample = 50 } = {}) {
  const health = {
    outboxSize: 0,
    activeSize: 0,
    held: 0,
    heldSample: [],
    oldestAgeMs: null,
    oldestEntity: null,
    maxAttempts: 0,
    failing: 0,
    byType: {},
    counters: {},
    lastAt: {},
    killSwitch: false,
    complete: true,
    errors: [],
  };
  try {
    const [members, holds] = await Promise.all([
      redis.smembers(SHADOW_OUTBOX_INDEX_KEY),
      redis.smembers(SHADOW_HOLD_KEY),
    ]);
    const holdSet = new Set(holds);
    health.outboxSize = members.length;
    health.held = holds.length;
    health.heldSample = [...holdSet].sort().slice(0, heldSample);
    const active = members.filter((member) => !holdSet.has(member)).sort();
    health.activeSize = active.length;
    const window = active.slice(0, scanCap);
    if (active.length > scanCap) health.complete = false;
    const attempts = window.length ? await redis.hgetall(SHADOW_FAILURE_ATTEMPTS_KEY) : {};
    for (let offset = 0; offset < window.length; offset += 100) {
      const chunk = window.slice(offset, offset + 100);
      const raws = await redis.mget(...chunk.map((member) => `crm-shadow:outbox:${member}`));
      raws.forEach((raw, index) => {
        if (!raw) return;
        let item;
        try { item = JSON.parse(raw); } catch { health.errors.push("item_ilegivel"); return; }
        health.byType[item.entityType] = (health.byType[item.entityType] || 0) + 1;
        const created = Date.parse(item.createdAt);
        if (Number.isFinite(created)) {
          const age = Math.max(0, now - created);
          if (health.oldestAgeMs === null || age > health.oldestAgeMs) {
            health.oldestAgeMs = age;
            health.oldestEntity = redactMember(chunk[index]);
          }
        }
        const meta = attempts[chunk[index]];
        const count = meta ? Number(String(meta).split(":")[1]) || 0 : 0;
        if (count > 0) health.failing += 1;
        if (count > health.maxAttempts) health.maxAttempts = count;
      });
    }
    const raw = (await redis.hgetall(SHADOW_METRICS_KEY)) || {};
    for (const [field, value] of Object.entries(raw)) {
      if (field.endsWith(LAST_AT_SUFFIX)) health.lastAt[field.slice(0, -LAST_AT_SUFFIX.length)] = Number(value);
      else health.counters[field] = Number(value);
    }
    health.killSwitch = Boolean(await redis.get(SHADOW_KILL_SWITCH_KEY));
  } catch (error) {
    health.complete = false;
    health.errors.push(summarizeShadowError(error));
  }
  return health;
}

// Alertas objetivos a partir da saúde coletada. `fallback`/conflito/retido-novo só alertam se ocorreram na janela recente.
export function evaluateShadowAlerts(health, { now = Date.now(), thresholds = DEFAULT_ALERT_THRESHOLDS } = {}) {
  const alerts = [];
  const recent = (name) => {
    const at = health.lastAt?.[name];
    return Number.isFinite(at) && now - at <= thresholds.recentWindowMs;
  };
  if (health.activeSize > thresholds.backlog) alerts.push({ code: "BACKLOG", value: health.activeSize, limit: thresholds.backlog });
  if (health.oldestAgeMs !== null && health.oldestAgeMs > thresholds.oldestAgeMs) {
    alerts.push({ code: "OLDEST_EVENT_AGE", value: health.oldestAgeMs, limit: thresholds.oldestAgeMs, entity: health.oldestEntity });
  }
  for (const name of FALLBACK_NAMES) {
    if (recent(name)) alerts.push({ code: "FALLBACK", reason: name, total: health.counters[name] || 0 });
  }
  for (const name of [SHADOW_METRICS.CONFLICT, SHADOW_METRICS.HELD_HISTORICAL_CHANGE, SHADOW_METRICS.FLUSH_FAILED, SHADOW_METRICS.DRAIN_ERROR]) {
    if (recent(name)) alerts.push({ code: name.toUpperCase(), total: health.counters[name] || 0 });
  }
  if (health.failing > 0 && health.maxAttempts >= 5) alerts.push({ code: "STUCK_RETRIES", maxAttempts: health.maxAttempts, failing: health.failing });
  if (!health.complete) alerts.push({ code: "HEALTH_INCOMPLETE", errors: health.errors });
  return alerts;
}

export { SHADOW_FAILURE_ERROR_KEY };
