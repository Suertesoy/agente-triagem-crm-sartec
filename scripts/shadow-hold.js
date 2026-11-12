#!/usr/bin/env node
// Gate F / P2 — gerencia a retenção (hold) e o kill-switch do dual-write, e mostra a saúde. NÃO executa nada sem --apply.
//   node scripts/shadow-hold.js --health                       (somente leitura)
//   node scripts/shadow-hold.js --list                         (somente leitura)
//   node scripts/shadow-hold.js --file=holds.json              (dry-run: mostra o que seria retido)
//   node scripts/shadow-hold.js --file=holds.json --apply      (retém: SADD crm-shadow:hold)
//   node scripts/shadow-hold.js --file=holds.json --release --apply
//   node scripts/shadow-hold.js --kill-switch=on|off --apply   (SET/DEL crm-shadow:disabled)
// holds.json: [{ "entityType": "customer", "entityKey": "5511..." }, { "entityType": "conversation", "entityKey": "sartec:5511..." }, { "entityType": "message", "entityKey": "<uuid>" }]
// Só escreve chaves `crm-shadow:*`. Nunca toca sessão/contato/painel. Não faz parte de nenhum endpoint.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import Redis from "ioredis";
import {
  SHADOW_HOLD_KEY,
  holdShadowEntity,
  releaseShadowEntity,
  shadowEntityMember,
} from "../lib/crm-shadow-write/redis-outbox.js";
import { SHADOW_KILL_SWITCH_KEY, collectShadowHealth, evaluateShadowAlerts } from "../lib/crm-shadow-write/health.js";

export function planHoldChanges(entries, { release = false } = {}) {
  if (!Array.isArray(entries)) throw new Error("arquivo de retenção deve ser um array");
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new Error(`item ${index} inválido`);
    return { entityType: entry.entityType, entityKey: String(entry.entityKey), member: shadowEntityMember(entry.entityType, entry.entityKey), action: release ? "release" : "hold" };
  });
}

export async function applyHoldChanges(redis, plan) {
  let changed = 0;
  for (const item of plan) {
    const result = item.action === "hold"
      ? await holdShadowEntity(redis, item.entityType, item.entityKey)
      : await releaseShadowEntity(redis, item.entityType, item.entityKey);
    changed += Number(result) || 0;
  }
  return { requested: plan.length, changed };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  const value = (name) => flag(name)?.split("=").slice(1).join("=");
  const apply = Boolean(flag("apply"));
  if (!process.env.REDIS_URL) throw new Error("REDIS_URL não configurada.");
  const redis = new Redis(process.env.REDIS_URL, { connectTimeout: 5000, maxRetriesPerRequest: 2, lazyConnect: true });
  redis.on("error", (e) => console.error(`[shadow-hold/redis] ${e.message}`));
  try {
    await redis.connect();
    if (flag("health")) {
      const health = await collectShadowHealth(redis);
      console.log(JSON.stringify({ ...health, alerts: evaluateShadowAlerts(health) }, null, 2));
      return;
    }
    if (flag("list")) {
      console.log(JSON.stringify((await redis.smembers(SHADOW_HOLD_KEY)).sort(), null, 2));
      return;
    }
    if (flag("kill-switch")) {
      const mode = value("kill-switch");
      if (!["on", "off"].includes(mode)) throw new Error("--kill-switch=on|off");
      if (!apply) return console.log(`[shadow-hold] dry-run: kill-switch ${mode} NÃO aplicado (use --apply)`);
      if (mode === "on") await redis.set(SHADOW_KILL_SWITCH_KEY, "1"); else await redis.del(SHADOW_KILL_SWITCH_KEY);
      return console.log(`[shadow-hold] kill-switch ${mode}`);
    }
    const file = value("file");
    if (!file) throw new Error("informe --health, --list, --kill-switch ou --file");
    const plan = planHoldChanges(JSON.parse(await readFile(file, "utf8")), { release: Boolean(flag("release")) });
    if (!apply) return console.log(`[shadow-hold] dry-run: ${plan.length} entidade(s) seriam ${flag("release") ? "liberadas" : "retidas"} (use --apply)`);
    console.log(`[shadow-hold] ${JSON.stringify(await applyHoldChanges(redis, plan))}`);
  } finally {
    try { await redis.quit(); } catch { redis.disconnect(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`shadow-hold interrompido: ${error.message}`); process.exitCode = 1; });
}
