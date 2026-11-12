// Manutenção periódica do dual-write, chamada pelo cron existente (/api/agent-burst-sweep, 1/min). Nenhuma infraestrutura nova.
//  - Flags desligadas => retorna null SEM tocar Redis/Supabase (o cron se comporta exatamente como antes).
//  - Ligadas => drena a outbox com orçamento de tempo, coleta a saúde e loga alertas. NUNCA lança: o cron não pode falhar por isso.
import { getCrmShadowFlags } from "./flags.js";

export const MAINTENANCE_DEADLINE_MS = 8000;
export const MAINTENANCE_BATCH_SIZE = 50;

export async function runShadowMaintenance(redis, {
  env = process.env,
  logger = console,
  store,
  deadlineMs = MAINTENANCE_DEADLINE_MS,
  batchSize = MAINTENANCE_BATCH_SIZE,
  now = Date.now(),
} = {}) {
  const flags = getCrmShadowFlags(env, { warn() {} });
  if (!flags.crmEnabled || !flags.valid) return null;
  try {
    const { drainShadowOutbox } = await import("./index.js");
    const { collectShadowHealth, evaluateShadowAlerts, recordShadowMetric, SHADOW_METRICS } = await import("./health.js");
    let drain;
    try {
      drain = await drainShadowOutbox({ redis, store, batchSize, deadlineMs, env, logger });
    } catch (error) {
      await recordShadowMetric(redis, SHADOW_METRICS.DRAIN_ERROR, { logger, detail: error });
      drain = { error: String(error?.message || error).slice(0, 120) };
    }
    const health = await collectShadowHealth(redis, { now });
    const alerts = evaluateShadowAlerts(health, { now });
    const line = `[crm-shadow] health outbox=${health.outboxSize} ativos=${health.activeSize} retidos=${health.held} `
      + `maisAntigoMs=${health.oldestAgeMs ?? "-"} falhando=${health.failing} maxTentativas=${health.maxAttempts} alertas=${alerts.length}`;
    if (alerts.length) logger?.error?.(`${line} ${JSON.stringify(alerts)}`);
    else logger?.log?.(line);
    return { drain, health: { ...health, heldSample: undefined }, alerts };
  } catch (error) {
    logger?.error?.(`[crm-shadow] manutenção falhou: ${String(error?.message || error).slice(0, 120)}`);
    return { error: true };
  }
}
