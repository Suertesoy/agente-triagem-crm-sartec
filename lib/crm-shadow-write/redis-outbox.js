const ENTITY_TYPES = new Set(["customer", "conversation", "message", "pipeline", "setting", "feedback"]);

export const SHADOW_OUTBOX_INDEX_KEY = "crm-shadow:outbox:index";
// Metadados de falha ficam FORA do item (hash por membro): o item (com o payload) nunca é regravado dentro do Redis.
export const SHADOW_FAILURE_ATTEMPTS_KEY = "crm-shadow:failures:attempts"; // membro -> "<revisão>:<tentativas>"
export const SHADOW_FAILURE_ERROR_KEY = "crm-shadow:failures:error"; // membro -> último erro resumido

// Lê a revisão do item sem decodificar o payload (prefixo fixo gravado por commit-v3); itens antigos (cjson) caem no decode só de leitura.
const REVISION_LUA = `local function item_revision(raw)
  local r = string.match(raw, '^{"shadowRevision":(%d+),')
  if r then return r end
  local ok, item = pcall(cjson.decode, raw)
  if ok and type(item) == 'table' and item.shadowRevision ~= nil then return string.format('%d', item.shadowRevision) end
  return nil
end`;

export const SHADOW_OUTBOX_REMOVE_SCRIPT = `-- crm-shadow:remove-v2
${REVISION_LUA}
local raw = redis.call('get', KEYS[1])
if not raw then
  redis.call('srem', KEYS[2], ARGV[2])
  redis.call('hdel', KEYS[3], ARGV[2])
  redis.call('hdel', KEYS[4], ARGV[2])
  return 0
end
if item_revision(raw) ~= ARGV[1] then return 0 end
redis.call('del', KEYS[1])
redis.call('srem', KEYS[2], ARGV[2])
redis.call('hdel', KEYS[3], ARGV[2])
redis.call('hdel', KEYS[4], ARGV[2])
return 1`;

export const SHADOW_OUTBOX_FAILURE_SCRIPT = `-- crm-shadow:failure-v2
${REVISION_LUA}
local raw = redis.call('get', KEYS[1])
if not raw then return 0 end
if item_revision(raw) ~= ARGV[1] then return 0 end
local attempts = 0
local current = redis.call('hget', KEYS[2], ARGV[3])
if current then
  local rev, count = string.match(current, '^(%d+):(%d+)$')
  if rev == ARGV[1] then attempts = tonumber(count) end
end
attempts = attempts + 1
redis.call('hset', KEYS[2], ARGV[3], ARGV[1] .. ':' .. string.format('%d', attempts))
redis.call('hset', KEYS[3], ARGV[3], ARGV[2])
return attempts`;

export function assertShadowEntityType(entityType) {
  if (!ENTITY_TYPES.has(entityType)) throw new Error(`Tipo de entidade shadow inválido: ${entityType}`);
  return entityType;
}

export function shadowEntityMember(entityType, entityKey) {
  assertShadowEntityType(entityType);
  if (entityKey == null || entityKey === "") throw new Error("Chave da entidade shadow é obrigatória");
  return `${entityType}:${encodeURIComponent(String(entityKey))}`;
}

export function shadowOutboxKey(entityType, entityKey) {
  return `crm-shadow:outbox:${shadowEntityMember(entityType, entityKey)}`;
}

function inspectSanitized(value, path = "payload") {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
    throw new Error(`${path} contém blob/binário`);
  }
  if (typeof value === "string") {
    if (/^data:[^;]+;base64,/i.test(value) || (value.length > 256 && /^[a-z0-9+/=\r\n]+$/i.test(value))) {
      throw new Error(`${path} contém base64`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => inspectSanitized(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (/^(mediaData|mediaBase64)$|base64|blob|secret|token|password|authorization/i.test(key)) {
      throw new Error(`${path}.${key} não pode ser persistido na outbox`);
    }
    if (key === "data" && path.endsWith(".source")) {
      throw new Error(`${path}.data não pode ser persistido na outbox`);
    }
    inspectSanitized(item, `${path}.${key}`);
  }
}

export function assertSanitizedShadowPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Payload shadow deve ser um objeto mapeado");
  }
  inspectSanitized(payload);
  return payload;
}

export function createShadowOutboxItem({
  entityType,
  entityKey,
  payload,
  shadowRevision = 0,
  createdAt = new Date().toISOString(),
  attempts = 0,
  lastError = null,
}) {
  assertShadowEntityType(entityType);
  assertSanitizedShadowPayload(payload);
  return {
    entityType,
    entityKey: String(entityKey),
    shadowRevision,
    payload: structuredClone(payload),
    createdAt,
    attempts,
    lastError,
  };
}

export function summarizeShadowError(error) {
  const message = String(error?.message || error || "erro desconhecido")
    .replace(/\b\d{8,15}\b/g, "[redacted]")
    .replace(/(bearer|token|secret|password)\s*[:=]?\s*\S+/gi, "$1=[redacted]")
    .slice(0, 160);
  return `${error?.code ? `${error.code}: ` : ""}${message}`;
}

export async function enqueueShadowReceipt(redis, item) {
  const safe = createShadowOutboxItem(item);
  const member = shadowEntityMember(safe.entityType, safe.entityKey);
  await redis.set(shadowOutboxKey(safe.entityType, safe.entityKey), JSON.stringify(safe));
  await redis.sadd(SHADOW_OUTBOX_INDEX_KEY, member);
  return safe;
}

// Retenção (hold): entidades que NÃO devem ser gravadas automaticamente no Supabase (pendências históricas com decisão em aberto,
// ou conflitos de identidade que exigem reconciliação). Continuam na outbox (nada se perde), mas o drain e o flush as ignoram.
export const SHADOW_HOLD_KEY = "crm-shadow:hold";

export async function holdShadowEntity(redis, entityType, entityKey) {
  return redis.sadd(SHADOW_HOLD_KEY, shadowEntityMember(entityType, entityKey));
}

export async function releaseShadowEntity(redis, entityType, entityKey) {
  return redis.srem(SHADOW_HOLD_KEY, shadowEntityMember(entityType, entityKey));
}

export async function listShadowHolds(redis) {
  return new Set(await redis.smembers(SHADOW_HOLD_KEY));
}

const ENTITY_RANK = { conversation: 0, customer: 1, message: 2, feedback: 3, pipeline: 4, setting: 5 };

async function readFailureMeta(redis) {
  const [attempts, errors] = await Promise.all([
    redis.hgetall(SHADOW_FAILURE_ATTEMPTS_KEY),
    redis.hgetall(SHADOW_FAILURE_ERROR_KEY),
  ]);
  return { attempts: attempts || {}, errors: errors || {} };
}

function applyFailureMeta(item, member, meta) {
  const current = meta.attempts[member];
  if (current) {
    const [rev, count] = String(current).split(":");
    if (Number(rev) === Number(item.shadowRevision)) {
      item.attempts = Number(count) || 0;
      item.lastError = meta.errors[member] ?? item.lastError ?? null;
    }
  }
  return item;
}

// Lista a outbox SEM travar em itens que falham: ordena por (tentativas asc, criação asc, tipo) dentro de uma janela limitada
// (`scanCap`), então um item "envenenado" (muitas tentativas) vai para o fim e não esgota o lote. Entidades retidas (hold) são
// excluídas antes do corte, então a retenção nunca consome o lote.
export async function listShadowOutbox(redis, { limit = 100, exclude = null, scanCap = 1000, order = "fair" } = {}) {
  const all = await redis.smembers(SHADOW_OUTBOX_INDEX_KEY);
  const eligible = (exclude && exclude.size > 0 ? all.filter((member) => !exclude.has(member)) : all).sort();
  const window = eligible.slice(0, order === "fair" ? scanCap : limit);
  const meta = window.length > 0 ? await readFailureMeta(redis) : { attempts: {}, errors: {} };
  const items = [];
  for (let offset = 0; offset < window.length; offset += 100) {
    const chunk = window.slice(offset, offset + 100);
    const raws = await redis.mget(...chunk.map((member) => `crm-shadow:outbox:${member}`));
    for (let index = 0; index < chunk.length; index += 1) {
      if (!raws[index]) {
        await redis.srem(SHADOW_OUTBOX_INDEX_KEY, chunk[index]);
        continue;
      }
      items.push(applyFailureMeta(JSON.parse(raws[index]), chunk[index], meta));
    }
  }
  if (order === "fair") {
    items.sort((a, b) =>
      (a.attempts || 0) - (b.attempts || 0)
      || String(a.createdAt).localeCompare(String(b.createdAt))
      || (ENTITY_RANK[a.entityType] ?? 9) - (ENTITY_RANK[b.entityType] ?? 9)
      || String(a.entityKey).localeCompare(String(b.entityKey)));
  }
  return items.slice(0, limit);
}

export async function removeShadowReceiptCas(redis, receipt) {
  const member = shadowEntityMember(receipt.entityType, receipt.entityKey);
  return redis.eval(
    SHADOW_OUTBOX_REMOVE_SCRIPT,
    4,
    shadowOutboxKey(receipt.entityType, receipt.entityKey),
    SHADOW_OUTBOX_INDEX_KEY,
    SHADOW_FAILURE_ATTEMPTS_KEY,
    SHADOW_FAILURE_ERROR_KEY,
    String(receipt.shadowRevision),
    member
  );
}

export async function recordShadowFailureCas(redis, receipt, error) {
  const member = shadowEntityMember(receipt.entityType, receipt.entityKey);
  return redis.eval(
    SHADOW_OUTBOX_FAILURE_SCRIPT,
    3,
    shadowOutboxKey(receipt.entityType, receipt.entityKey),
    SHADOW_FAILURE_ATTEMPTS_KEY,
    SHADOW_FAILURE_ERROR_KEY,
    String(receipt.shadowRevision),
    summarizeShadowError(error),
    member
  );
}
