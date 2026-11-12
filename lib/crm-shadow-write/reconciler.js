import {
  holdShadowEntity,
  listShadowHolds,
  listShadowOutbox,
  recordShadowFailureCas,
  removeShadowReceiptCas,
  shadowEntityMember,
} from "./redis-outbox.js";
import { withCancelableTimeout } from "./timeout.js";
import { SHADOW_METRICS, recordShadowMetric } from "./health.js";

const CONFIRMED_STATUSES = new Set(["applied", "stale_ignored"]);
const RECONCILIATION_STATUSES = new Set(["duplicate_requires_reconciliation", "identity_conflict"]);

export async function flushShadowReceipt({ redis, receipt, store, timeoutMs }) {
  try {
    // retida (pendência histórica ou conflito): permanece na outbox, nunca é gravada automaticamente
    if ((await listShadowHolds(redis)).has(shadowEntityMember(receipt.entityType, receipt.entityKey))) {
      return { status: "held", removed: false };
    }
    const result = await withCancelableTimeout(
      (signal) => store.writeShadowEntity(
        receipt.entityType,
        receipt.payload,
        receipt.shadowRevision,
        { signal }
      ),
      timeoutMs
    );
    const status = result?.status || result;
    if (RECONCILIATION_STATUSES.has(status)) {
      const error = new Error(`Shadow requer reconciliação explícita: ${status}`);
      await recordShadowFailureCas(redis, receipt, error);
      // conflito de identidade exige reconciliação: retém para não ser reprocessado a cada drain nem travar a fila
      await holdShadowEntity(redis, receipt.entityType, receipt.entityKey);
      await recordShadowMetric(redis, SHADOW_METRICS.CONFLICT, { detail: `${receipt.entityType}:${status}` });
      return { status: "conflict", detail: status, removed: false, held: true };
    }
    if (!CONFIRMED_STATUSES.has(status)) {
      throw new Error(`Resposta shadow inesperada: ${status || "vazia"}`);
    }
    const removed = await removeShadowReceiptCas(redis, receipt);
    return { status, removed: removed === 1 };
  } catch (error) {
    // a própria contabilização de falha nunca pode lançar (o recibo continua na outbox de qualquer forma)
    try { await recordShadowFailureCas(redis, receipt, error); } catch { /* Redis indisponível */ }
    const timedOut = error?.code === "SHADOW_TIMEOUT";
    await recordShadowMetric(redis, timedOut ? SHADOW_METRICS.FLUSH_TIMEOUT : SHADOW_METRICS.FLUSH_FAILED, { detail: error });
    return { status: "failed", removed: false, error };
  }
}

export async function drainShadowOutbox({
  redis,
  store,
  timeoutMs,
  batchSize = 25,
  deadlineMs = null,
  now = () => Date.now(),
  logger = console,
}) {
  const startedAt = now();
  const holds = await listShadowHolds(redis);
  const receipts = await listShadowOutbox(redis, { limit: batchSize, exclude: holds });
  const summary = {
    scanned: receipts.length, applied: 0, staleIgnored: 0, conflicts: 0, failed: 0, removed: 0,
    held: holds.size, deferred: 0, deadlineReached: false,
  };
  for (let index = 0; index < receipts.length; index += 1) {
    // orçamento de tempo: não deixa o drain estourar a função que o hospeda (cron); o que sobrar continua na outbox
    if (deadlineMs != null && now() - startedAt >= deadlineMs) {
      summary.deadlineReached = true;
      summary.deferred = receipts.length - index;
      break;
    }
    const result = await flushShadowReceipt({ redis, receipt: receipts[index], store, timeoutMs });
    if (result.status === "applied") summary.applied += 1;
    else if (result.status === "stale_ignored") summary.staleIgnored += 1;
    else if (result.status === "conflict") summary.conflicts += 1;
    else if (result.status !== "held") summary.failed += 1;
    if (result.removed) summary.removed += 1;
  }
  logger?.log?.(`[crm-shadow] backlog: scanned=${summary.scanned} removed=${summary.removed} failed=${summary.failed} conflicts=${summary.conflicts} held=${summary.held} deferred=${summary.deferred}`);
  return summary;
}
