// Ponto único de persistência do dual-write (Gate F / P2).
//
// Contrato:
//  - Dual-write DESLIGADO (padrão) => `persistSession`/`persistContact` executam EXATAMENTE o `redis.set` que o endpoint
//    executava antes (mesma chave, mesmo JSON, mesmos flags EX/sem TTL; `setex` quando o chamador já usava). Nenhum GET,
//    nenhuma importação pesada, nenhum Supabase.
//  - LIGADO => monta as entidades (conversa sempre; mensagens novas/alteradas por diff contra o valor anterior), grava o
//    estado operacional + recibos da outbox numa ÚNICA chamada Lua (commit atômico) e, opcionalmente, tenta o flush logo
//    em seguida (best-effort, com disjuntor). O Redis continua sendo a fonte de verdade.
//  - Qualquer falha de mapeamento/diff/Lua => cai no SET normal (nunca bloqueia o atendimento) e é CONTADA + logada.
//    Falha do SET normal propaga exatamente como antes (é o erro do próprio Redis).
//
// Este módulo só importa módulos leves de forma estática; Supabase e mappers são carregados sob demanda (dual-write ligado).
import { createHash, randomUUID } from "node:crypto";
import { getCrmShadowFlags, getCrmShadowTimeoutMs } from "./flags.js";
import { SHADOW_METRICS, isShadowKillSwitchOn, recordShadowMetric } from "./health.js";

export const MAX_MESSAGES_PER_COMMIT = 200;
export const INLINE_FLUSH_BUDGET_MS = 3000;
export const INLINE_FLUSH_BREAKER_MS = 30_000;

const STAGE_REASON = {
  diff: SHADOW_METRICS.FALLBACK_DIFF_ERROR,
  map: SHADOW_METRICS.FALLBACK_PAYLOAD_INVALID,
  commit: SHADOW_METRICS.FALLBACK_COMMIT_ERROR,
};
const breaker = { openUntil: 0 };
export function resetShadowFlushBreaker() { breaker.openUntil = 0; }

function plainSessionWrite(redis, key, value, { ttl, legacyCommand }) {
  if (legacyCommand === "setex") return redis.setex(key, ttl, value);
  if (ttl) return redis.set(key, value, "EX", ttl);
  return redis.set(key, value);
}

// ── diff de histórico ────────────────────────────────────────────────────────────────────────────────────────────────
const hashContent = (message) => createHash("sha256").update(JSON.stringify(message.content ?? null)).digest("hex").slice(0, 24);
const stableStringify = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
  : v));
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const messageKey = (message) => (message.shadowId ? `s:${message.shadowId}` : (message.metaMessageId ? `m:${message.metaMessageId}` : null));

/**
 * Classifica cada mensagem do histórico novo contra o anterior. Retorna { emits, stamped }.
 * emits[i] = { index, message, held }  — held=true: mensagem HISTÓRICA sem id estável que foi alterada (retida; nunca gravada
 * automaticamente). Mensagens novas sem Meta ID são carimbadas com `shadowId` (identidade estável, fora da posição).
 */
export function diffSessionHistory(previousHistory, nextHistory) {
  const prevAll = Array.isArray(previousHistory) ? previousHistory : [];
  const byKey = new Map();
  const legacyByPos = new Map();
  const legacyContent = new Map();
  prevAll.forEach((message, index) => {
    if (!isObject(message)) return;
    const key = messageKey(message);
    if (key) { byKey.set(key, message); return; }
    legacyByPos.set(`${index}|${message.role}|${message.createdAt ?? ""}`, message);
    const ck = `${message.role}|${message.createdAt ?? ""}|${hashContent(message)}`;
    legacyContent.set(ck, (legacyContent.get(ck) || 0) + 1);
  });
  const emits = [];
  const stamped = [];
  (Array.isArray(nextHistory) ? nextHistory : []).forEach((message, index) => {
    if (!isObject(message)) return;
    const key = messageKey(message);
    if (key) {
      const before = byKey.get(key);
      if (!before || stableStringify(before) !== stableStringify(message)) emits.push({ index, message, held: false });
      return;
    }
    const before = legacyByPos.get(`${index}|${message.role}|${message.createdAt ?? ""}`);
    if (before) {
      if (stableStringify(before) !== stableStringify(message)) emits.push({ index, message, held: true });
      return;
    }
    const ck = `${message.role}|${message.createdAt ?? ""}|${hashContent(message)}`;
    if ((legacyContent.get(ck) || 0) > 0) { // mensagem histórica que só mudou de posição: já existe, não regravar
      legacyContent.set(ck, legacyContent.get(ck) - 1);
      return;
    }
    message.shadowId = randomUUID();
    stamped.push(message);
    emits.push({ index, message, held: false });
  });
  return { emits, stamped };
}

// ── infraestrutura comum ─────────────────────────────────────────────────────────────────────────────────────────────
async function loadShadowModules() {
  const [mapper, outbox, revision, reconciler] = await Promise.all([
    import("../crm-store/mapper.js"),
    import("./redis-outbox.js"),
    import("./revision.js"),
    import("./reconciler.js"),
  ]);
  return { mapper, outbox, revision, reconciler };
}

async function inlineFlush({ redis, receipts, env, logger, store }) {
  if (Date.now() < breaker.openUntil) return { skipped: "breaker_open" };
  const started = Date.now();
  const { reconciler } = await loadShadowModules();
  let realStore = store;
  const timeoutMs = getCrmShadowTimeoutMs(env, logger);
  const results = [];
  for (const receipt of receipts) {
    if (Date.now() - started >= INLINE_FLUSH_BUDGET_MS) break;
    try {
      if (!realStore) {
        const { SupabaseCrmStore } = await import("../crm-store/supabase-store.js");
        realStore = new SupabaseCrmStore();
      }
      const outcome = await reconciler.flushShadowReceipt({ redis, receipt, store: realStore, timeoutMs });
      results.push(outcome.status);
      if (outcome.status === "failed") { breaker.openUntil = Date.now() + INLINE_FLUSH_BREAKER_MS; break; }
    } catch {
      breaker.openUntil = Date.now() + INLINE_FLUSH_BREAKER_MS;
      break;
    }
  }
  return { results };
}

async function fallback(redis, reason, error, logger) {
  await recordShadowMetric(redis, reason, { logger, detail: error });
}

// ── API pública ──────────────────────────────────────────────────────────────────────────────────────────────────────
export async function persistSession(redis, phone, session, options = {}) {
  const { ttl = null, legacyCommand = null, previous, env = process.env, logger = console, store } = options;
  const key = `sartec:${phone}`;
  const plain = () => plainSessionWrite(redis, key, JSON.stringify(session), { ttl, legacyCommand });

  const flags = getCrmShadowFlags(env, logger);
  if (!flags.dualWriteEnabled) {
    await plain();
    return { mode: "plain", reason: "disabled", receipts: [] };
  }
  if (await isShadowKillSwitchOn(redis)) {
    await plain();
    return { mode: "plain", reason: "kill_switch", receipts: [] };
  }

  let stamped = [];
  const unstamp = () => { for (const message of stamped) delete message.shadowId; stamped = []; };
  let committed;
  let stage = "diff";
  try {
    const { mapper, outbox, revision } = await loadShadowModules();
    let previousSession = previous;
    if (previousSession === undefined) {
      const raw = await redis.get(key);
      previousSession = raw ? JSON.parse(raw) : null;
    } else if (typeof previousSession === "string") {
      previousSession = JSON.parse(previousSession);
    }
    const diff = diffSessionHistory(previousSession?.history, session?.history);
    stamped = diff.stamped;
    if (diff.emits.length > MAX_MESSAGES_PER_COMMIT) {
      throw new Error(`diff com ${diff.emits.length} mensagens excede ${MAX_MESSAGES_PER_COMMIT}`);
    }
    stage = "map";
    const normalizedPhone = mapper.normalizeSartecPhone(phone);
    const conversation = mapper.mapLiveConversation(phone, session).conversation;
    const prepared = [{ entityType: "conversation", entityKey: key, payload: conversation }];
    const held = [];
    for (const { index, message, held: isHeld } of diff.emits) {
      const mapped = mapper.mapHistoryMessage({
        phone: normalizedPhone, conversationId: conversation.id, message, legacyHistoryIndex: index,
      }).message;
      prepared.push({ entityType: "message", entityKey: mapped.id, payload: mapped });
      if (isHeld) held.push(mapped.id);
    }
    for (const entity of prepared) outbox.assertSanitizedShadowPayload(entity.payload);
    stage = "commit";
    for (const id of held) await outbox.holdShadowEntity(redis, "message", id); // retida ANTES do commit
    if (held.length) await recordShadowMetric(redis, SHADOW_METRICS.HELD_HISTORICAL_CHANGE, { count: held.length, logger });
    committed = await revision.commitAtomicShadowMutations(redis, {
      operationalKey: key,
      operationalValue: JSON.stringify(session),
      entities: prepared,
      ttlSeconds: ttl ? Number(ttl) : null,
    });
  } catch (error) {
    unstamp();
    const reason = STAGE_REASON[stage];
    await fallback(redis, reason, error, logger);
    await plain(); // se também falhar, propaga como antes
    return { mode: "plain", reason: "fallback", fallbackReason: reason, receipts: [] };
  }
  const wantsInline = options.inlineFlush ?? env.SUPABASE_SHADOW_INLINE_FLUSH === "true";
  if (wantsInline) {
    try { await inlineFlush({ redis, receipts: committed, env, logger, store }); } catch { /* best-effort */ }
  }
  return { mode: "dual", receipts: committed };
}

export async function persistContact(redis, phone, contact, options = {}) {
  const { env = process.env, logger = console, store } = options;
  const key = `sartec:contact:${phone}`;
  const plain = () => redis.set(key, JSON.stringify(contact));
  const flags = getCrmShadowFlags(env, logger);
  if (!flags.dualWriteEnabled) {
    await plain();
    return { mode: "plain", reason: "disabled", receipts: [] };
  }
  if (await isShadowKillSwitchOn(redis)) {
    await plain();
    return { mode: "plain", reason: "kill_switch", receipts: [] };
  }
  let committed;
  let stage = "map";
  try {
    const { mapper, outbox, revision } = await loadShadowModules();
    const customer = mapper.mapLiveCustomer(phone, contact).customer;
    outbox.assertSanitizedShadowPayload(customer);
    stage = "commit";
    committed = await revision.commitAtomicShadowMutations(redis, {
      operationalKey: key,
      operationalValue: JSON.stringify(contact),
      entities: [{ entityType: "customer", entityKey: mapper.normalizeSartecPhone(phone), payload: customer }],
      ttlSeconds: null,
    });
  } catch (error) {
    const reason = STAGE_REASON[stage];
    await fallback(redis, reason, error, logger);
    await plain();
    return { mode: "plain", reason: "fallback", fallbackReason: reason, receipts: [] };
  }
  const wantsInline = options.inlineFlush ?? env.SUPABASE_SHADOW_INLINE_FLUSH === "true";
  if (wantsInline) {
    try { await inlineFlush({ redis, receipts: committed, env, logger, store }); } catch { /* best-effort */ }
  }
  return { mode: "dual", receipts: committed };
}

// ── Entidades auxiliares (settings, ordem do Kanban, feedback) ───────────────────────────────────────────────────────
// Mesmo contrato de persistSession/persistContact: flags desligadas => EXATAMENTE o `redis.set` original (chave, JSON, EX);
// ligadas => estado operacional + recibo da outbox numa única chamada Lua; qualquer falha de mapeamento/commit => SET normal.
async function persistKeyedEntity(redis, { key, value, ttl = null, entityType, entityKey, buildPayload }, options = {}) {
  const { env = process.env, logger = console, store } = options;
  const serialized = JSON.stringify(value);
  const plain = () => plainSessionWrite(redis, key, serialized, { ttl, legacyCommand: null });
  const flags = getCrmShadowFlags(env, logger);
  if (!flags.dualWriteEnabled) {
    await plain();
    return { mode: "plain", reason: "disabled", receipts: [] };
  }
  if (await isShadowKillSwitchOn(redis)) {
    await plain();
    return { mode: "plain", reason: "kill_switch", receipts: [] };
  }
  let committed;
  let stage = "map";
  try {
    const { mapper, outbox, revision } = await loadShadowModules();
    const payload = buildPayload(mapper);
    outbox.assertSanitizedShadowPayload(payload);
    stage = "commit";
    committed = await revision.commitAtomicShadowMutations(redis, {
      operationalKey: key,
      operationalValue: serialized,
      entities: [{ entityType, entityKey: String(entityKey), payload }],
      ttlSeconds: ttl ? Number(ttl) : null,
    });
  } catch (error) {
    const reason = STAGE_REASON[stage];
    await fallback(redis, reason, error, logger);
    await plain();
    return { mode: "plain", reason: "fallback", fallbackReason: reason, receipts: [] };
  }
  const wantsInline = options.inlineFlush ?? env.SUPABASE_SHADOW_INLINE_FLUSH === "true";
  if (wantsInline) {
    try { await inlineFlush({ redis, receipts: committed, env, logger, store }); } catch { /* best-effort */ }
  }
  return { mode: "dual", receipts: committed };
}

/** sartec:settings:<shortKey> (quickMessages, pjLunchMode) → crm_settings. Sem TTL, como no original. */
export function persistSetting(redis, shortKey, value, options = {}) {
  return persistKeyedEntity(redis, {
    key: `sartec:settings:${shortKey}`,
    value,
    entityType: "setting",
    entityKey: shortKey,
    buildPayload: () => ({ key: String(shortKey), value: structuredClone(value) }),
  }, options);
}

/**
 * sartec:pipelineOrder (objeto único "pf:coluna" → [telefones]) → UMA linha de crm_pipeline_order (a coluna alterada).
 * `order` é o objeto COMPLETO já alterado (o que o endpoint grava); `changedKey` é a coluna que mudou.
 */
export function persistPipelineOrder(redis, order, changedKey, options = {}) {
  return persistKeyedEntity(redis, {
    key: "sartec:pipelineOrder",
    value: order,
    ttl: options.ttl ?? null,
    entityType: "pipeline",
    entityKey: changedKey,
    buildPayload: (mapper) => {
      const { rows } = mapper.mapPipelineOrder({ [changedKey]: order[changedKey] });
      if (rows.length !== 1) throw new Error("coluna de pipeline inválida");
      return rows[0];
    },
  }, options);
}

/** sartec:feedback:<id> → crm_feedback (o ZADD do agendamento continua só no Redis). */
export function persistFeedbackRecord(redis, record, options = {}) {
  return persistKeyedEntity(redis, {
    key: `sartec:feedback:${record.id}`,
    value: record,
    ttl: options.ttl ?? null,
    entityType: "feedback",
    entityKey: record.id,
    buildPayload: (mapper) => {
      const phone = mapper.normalizeSartecPhone(record.phone);
      return mapper.mapPostSaleFeedback({
        record,
        customerId: mapper.deterministicUuid("sartec-customer", phone),
        conversationId: mapper.deterministicUuid("sartec-conversation", `sartec:${phone}`),
      }).feedback;
    },
  }, options);
}
