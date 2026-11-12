#!/usr/bin/env node
// ============================================================
// Gate D — runner seguro para a outbox de shadow write.
//
// A infraestrutura (lib/crm-shadow-write/{index,reconciler,redis-outbox}.js)
// já existe e já é testada desde o Gate A/C. O que faltava era um caminho
// operacional com guard rails cumulativos — este arquivo NÃO reimplementa o
// drain, só decide, com segurança, SE ele pode rodar.
//
// Nunca roda de verdade neste gate: nenhum teste chama isto contra um
// Supabase real, e o CLI recusa --apply sem TODAS as condições abaixo.
// ============================================================

import { pathToFileURL } from "node:url";
import Redis from "ioredis";
import { drainShadowOutbox } from "../lib/crm-shadow-write/index.js";
import { getCrmShadowFlags } from "../lib/crm-shadow-write/flags.js";
import { listShadowOutbox, assertSanitizedShadowPayload } from "../lib/crm-shadow-write/redis-outbox.js";
import { SupabaseCrmStore } from "../lib/crm-store/index.js";

/**
 * Decide se o drain pode rodar de verdade. Falha fechada: qualquer motivo de
 * bloqueio retorna { allowed:false, reason }. Nunca lança — quem chama decide
 * o que fazer com o motivo (normalmente: imprimir e sair com código != 0).
 */
export function evaluateOutboxGuardRails({
  env = process.env,
  applyRequested = false,
  outboxSize = 0,
  supabaseClientFactory = null,
} = {}) {
  if (!applyRequested) {
    return { allowed: false, reason: "DRY_RUN_DEFAULT" };
  }
  const flags = getCrmShadowFlags(env, { warn() {} });
  if (!flags.crmEnabled) {
    return { allowed: false, reason: "SUPABASE_CRM_ENABLED_NAO_ATIVA" };
  }
  if (outboxSize === 0) {
    return { allowed: false, reason: "OUTBOX_VAZIA" };
  }
  if (typeof supabaseClientFactory === "function") {
    try {
      supabaseClientFactory();
    } catch (error) {
      return { allowed: false, reason: `SUPABASE_INDISPONIVEL: ${error.message}` };
    }
  }
  return { allowed: true, reason: null };
}

/**
 * Preview read-only: lista o que está na outbox HOJE, sem escrever nada. É o
 * caminho padrão (sem --apply). Reaproveita listShadowOutbox (só leitura) e
 * revalida cada payload com o mesmo sanitizador da escrita — se algo que não
 * deveria ter entrado na outbox está lá, isso aparece aqui ANTES de qualquer
 * tentativa de escrita futura.
 */
export async function previewOutbox(redis, { limit = 1000 } = {}) {
  const items = await listShadowOutbox(redis, { limit });
  const byEntity = {};
  let sanitizationFailures = 0;
  for (const item of items) {
    byEntity[item.entityType] = (byEntity[item.entityType] || 0) + 1;
    try {
      assertSanitizedShadowPayload(item.payload);
    } catch {
      sanitizationFailures += 1;
    }
  }
  return { scanned: items.length, byEntity, sanitizationFailures };
}

/**
 * Executa o drain de verdade, respeitando --limit (batch por execução) e
 * reportando só contagens agregadas (sem PII — drainShadowOutbox já não
 * expõe chave/telefone/conteúdo no resumo, ver lib/crm-shadow-write/reconciler.js).
 */
export async function runOutboxOnce({ redis, store, limit = 25, env = process.env, logger = console }) {
  return drainShadowOutbox({ redis, store, batchSize: limit, env, logger });
}

function printReport(kind, report) {
  console.log(`\n[outbox/${kind}] ${JSON.stringify(report)}`);
}

async function main() {
  const applyRequested = process.argv.includes("--apply");
  const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
  const limit = limitArg ? Number(limitArg.slice("--limit=".length)) : 25;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("--limit deve ser um inteiro positivo.");
  }

  if (!process.env.REDIS_URL) {
    throw new Error("REDIS_URL não configurada. O runner precisa de acesso ao Redis (leitura sempre; escrita só com --apply).");
  }
  const redis = new Redis(process.env.REDIS_URL, { connectTimeout: 5000, maxRetriesPerRequest: 2, lazyConnect: true });
  redis.on("error", (error) => console.error(`[outbox/redis] ${error.message}`));

  try {
    await redis.connect();
    const preview = await previewOutbox(redis, { limit: 10000 });

    const guard = evaluateOutboxGuardRails({
      applyRequested,
      outboxSize: preview.scanned,
      supabaseClientFactory: () => new SupabaseCrmStore(),
    });

    if (!guard.allowed) {
      printReport("preview", preview);
      console.log(`\n[outbox] escrita NÃO executada (${guard.reason}).`);
      if (guard.reason === "DRY_RUN_DEFAULT") {
        console.log("[outbox] use --apply (com SUPABASE_CRM_ENABLED=true e outbox não vazia) para drenar de verdade.");
      }
      return;
    }

    const store = new SupabaseCrmStore();
    const result = await runOutboxOnce({ redis, store, limit });
    printReport("apply", { ...result, remaining: Math.max(0, preview.scanned - result.scanned) });
  } finally {
    try { await redis.quit(); } catch { redis.disconnect(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Outbox runner interrompido: ${error.message}`);
    process.exitCode = 1;
  });
}
