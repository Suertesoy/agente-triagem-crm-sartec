// Gate F / P2 — validação do Lua e da outbox em REDIS REAL, local e descartável.
//
// NÃO roda por padrão (npm test a pula). Para rodar:
//   1. suba um redis-server LOCAL, vazio, só em loopback, sem persistência (ex.: redis-server --port 16379 --bind 127.0.0.1 --save "" --appendonly no)
//   2. SHADOW_REAL_REDIS_URL=redis://127.0.0.1:16379 node --test tests/gate-f-shadow-real-redis.test.js
// Salvaguardas: recusa qualquer host que não seja loopback, recusa instância com chaves (DBSIZE > 0) e só faz FLUSHDB
// numa instância que ele mesmo viu vazia. Nunca use REDIS_URL de produção aqui.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import Redis from "ioredis";
import { persistSession, resetShadowFlushBreaker } from "../lib/crm-shadow-write/persist-session.js";
import {
  SHADOW_FAILURE_ATTEMPTS_KEY,
  SHADOW_OUTBOX_INDEX_KEY,
  listShadowOutbox,
  recordShadowFailureCas,
  removeShadowReceiptCas,
  shadowEntityMember,
  shadowOutboxKey,
} from "../lib/crm-shadow-write/redis-outbox.js";
import { SHADOW_REVISION_KEY, commitAtomicShadowMutations, shadowEntityRevisionKey } from "../lib/crm-shadow-write/revision.js";
import { drainShadowOutbox } from "../lib/crm-shadow-write/reconciler.js";
import { clearShadowKillSwitchCache, collectShadowHealth } from "../lib/crm-shadow-write/health.js";

const URL_ENV = process.env.SHADOW_REAL_REDIS_URL;
const ON = { SUPABASE_CRM_ENABLED: "true", SUPABASE_DUAL_WRITE: "true" };
const silent = { log() {}, warn() {}, error() {} };
const PHONE = "5511999990001";
const KEY = `sartec:${PHONE}`;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
let skipReason = null;
if (!URL_ENV) skipReason = "SHADOW_REAL_REDIS_URL não informada (teste de Redis real não executado)";
else if (!LOOPBACK.has(new URL(URL_ENV).hostname)) skipReason = "SHADOW_REAL_REDIS_URL não é loopback: recusado";

// Script v2 (anterior): usado só para DEMONSTRAR o defeito do cjson que motivou o v3.
const COMMIT_V2_FOR_DEMONSTRATION = `
local items = {}
local entity_count = tonumber(ARGV[3])
for index = 1, entity_count do
  items[index] = cjson.decode(ARGV[3 + ((index - 1) * 2) + 1])
end
local revision = redis.call('incr', KEYS[1])
for index = 1, entity_count do
  local key_offset = 3 + ((index - 1) * 2)
  local item = items[index]
  item.shadowRevision = revision
  redis.call('set', KEYS[key_offset + 2], cjson.encode(item))
end
return revision`;

describe("Redis real (isolado)", { skip: skipReason || false }, () => {
  let redis;
  let cleanOnExit = false;

  before(async () => {
    redis = new Redis(URL_ENV, { maxRetriesPerRequest: 1, lazyConnect: true });
    await redis.connect();
    const size = await redis.dbsize();
    if (size !== 0) throw new Error(`instância não está vazia (DBSIZE=${size}); recusado para não tocar dados de outra origem`);
    cleanOnExit = true;
  });
  after(async () => {
    if (redis) {
      if (cleanOnExit) await redis.flushdb();
      redis.disconnect();
    }
  });
  beforeEach(async () => {
    await redis.flushdb();
    clearShadowKillSwitchCache();
    resetShadowFlushBreaker();
  });

  const commit = (value, entities, extra = {}) => commitAtomicShadowMutations(redis, {
    operationalKey: KEY, operationalValue: value, entities, ...extra,
  });
  const conv = (payload = { id: "c1", status: "novo" }) => ({ entityType: "conversation", entityKey: KEY, payload });

  test("commit v3: SET + TTL + revisão global/por entidade + item + índice numa só chamada; payload byte a byte", async () => {
    const payload = {
      id: "c1", arr: [], nested: { empty: [], obj: {}, list: [1, 2, 3] }, uni: "ação — “aspas” 🚀 \u0000-nulo-escapado",
      big: 1234567890123456, flt: 0.1234567890123456, nul: null, bool: false, slash: "a/b\\c", quote: 'say "hi"',
    };
    const [receipt] = await commit("VALOR", [conv(payload)], { ttlSeconds: 90 * 86400 });
    assert.equal(receipt.shadowRevision, 1);
    assert.equal(await redis.get(KEY), "VALOR");
    const ttl = await redis.ttl(KEY);
    assert.ok(ttl > 90 * 86400 - 5 && ttl <= 90 * 86400);
    assert.equal(await redis.get(SHADOW_REVISION_KEY), "1");
    assert.equal(await redis.get(shadowEntityRevisionKey("conversation", KEY)), "1");
    assert.ok(await redis.sismember(SHADOW_OUTBOX_INDEX_KEY, shadowEntityMember("conversation", KEY)));
    const raw = await redis.get(shadowOutboxKey("conversation", KEY));
    assert.match(raw, /^\{"shadowRevision":1,/);
    const item = JSON.parse(raw);
    assert.deepEqual(item.payload, payload, "payload idêntico (arrays vazios, unicode, inteiros grandes, floats)");
    assert.equal(item.attempts, 0);
  });

  test("DEFEITO DEMONSTRADO do script anterior (cjson): array vazio vira objeto e o número perde precisão — por isso existe o v3", async () => {
    const item = JSON.stringify({ entityType: "conversation", entityKey: "k", shadowRevision: 0, payload: { arr: [], big: 1234567890123456, flt: 0.1234567890123456 } });
    await redis.eval(COMMIT_V2_FOR_DEMONSTRATION, 5, SHADOW_REVISION_KEY, KEY, SHADOW_OUTBOX_INDEX_KEY, "rev", "out", "v", "", "1", item, "m");
    const stored = JSON.parse(await redis.get("out"));
    assert.deepEqual(stored.payload.arr, {}, "o cjson do Redis codifica [] como {}");
    assert.notEqual(stored.payload.big, 1234567890123456);
  });

  test("atomicidade: chave operacional com tipo errado => erro e NADA é gravado (nem revisão, nem outbox, nem índice)", async () => {
    await redis.sadd(KEY, "x"); // KEY deveria ser string
    await assert.rejects(commit("V", [conv()], { ttlSeconds: 10 }), /unexpected redis type/);
    assert.equal(await redis.exists(SHADOW_REVISION_KEY), 0);
    assert.equal(await redis.exists(shadowOutboxKey("conversation", KEY)), 0);
    assert.equal(await redis.exists(SHADOW_OUTBOX_INDEX_KEY), 0);
    assert.equal(await redis.type(KEY), "set");
  });

  test("atomicidade: revisão global corrompida e índice com tipo errado abortam antes de qualquer escrita", async () => {
    await redis.set(SHADOW_REVISION_KEY, "abc");
    await assert.rejects(commit("V", [conv()]), /global revision is not numeric/);
    assert.equal(await redis.exists(KEY), 0);
    await redis.del(SHADOW_REVISION_KEY);
    await redis.set(SHADOW_OUTBOX_INDEX_KEY, "string");
    await assert.rejects(commit("V", [conv()]), /unexpected redis type/);
    assert.equal(await redis.exists(KEY), 0);
  });

  test("item sem marcador de revisão é rejeitado pelo Lua antes de gravar", async () => {
    await assert.rejects(redis.eval(
      (await import("../lib/crm-shadow-write/revision.js")).SHADOW_ATOMIC_COMMIT_SCRIPT,
      5, SHADOW_REVISION_KEY, KEY, SHADOW_OUTBOX_INDEX_KEY, "rev", "out", "V", "", "1", '{"x":1}', "m"
    ), /without revision placeholder/);
    assert.equal(await redis.exists(KEY), 0);
    assert.equal(await redis.exists(SHADOW_REVISION_KEY), 0);
  });

  test("concorrência: 60 commits paralelos (3 conexões) => revisões 1..60 únicas, última escrita coerente com a maior revisão", async () => {
    const clients = [redis, new Redis(URL_ENV), new Redis(URL_ENV)];
    try {
      const results = await Promise.all(Array.from({ length: 60 }, (_, i) => commitAtomicShadowMutations(clients[i % 3], {
        operationalKey: KEY, operationalValue: `v${i}`, ttlSeconds: 100,
        entities: [conv({ id: "c1", n: i }), { entityType: "message", entityKey: `m${i}`, payload: { id: `m${i}`, n: i } }],
      })));
      const revisions = results.map((r) => r[0].shadowRevision).sort((a, b) => a - b);
      assert.deepEqual(revisions, Array.from({ length: 60 }, (_, i) => i + 1));
      assert.equal(await redis.get(SHADOW_REVISION_KEY), "60");
      const item = JSON.parse(await redis.get(shadowOutboxKey("conversation", KEY)));
      assert.equal(item.shadowRevision, 60);
      assert.equal(`v${item.payload.n}`, await redis.get(KEY), "valor operacional e recibo vêm do MESMO commit (nunca divergem)");
      assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 61);
    } finally {
      clients.slice(1).forEach((c) => c.disconnect());
    }
  });

  test("remoção CAS: só remove se a revisão for a mesma; revisão nova preserva o item; limpa metadados de falha", async () => {
    const [r1] = await commit("V1", [conv({ id: "c1", v: 1 })]);
    await recordShadowFailureCas(redis, r1, new Error("falha 1"));
    await recordShadowFailureCas(redis, r1, new Error("falha 2"));
    assert.equal(await redis.hget(SHADOW_FAILURE_ATTEMPTS_KEY, shadowEntityMember("conversation", KEY)), "1:2");
    const raw1 = await redis.get(shadowOutboxKey("conversation", KEY));
    assert.deepEqual(JSON.parse(raw1).payload, { id: "c1", v: 1 }, "falha não regrava o item/payload");
    const [r2] = await commit("V2", [conv({ id: "c1", v: 2 })]);
    assert.equal(await removeShadowReceiptCas(redis, r1), 0, "recibo antigo não remove o novo");
    assert.equal(JSON.parse(await redis.get(shadowOutboxKey("conversation", KEY))).shadowRevision, 2);
    const [listed] = await listShadowOutbox(redis, {});
    assert.equal(listed.attempts, 0, "tentativas da revisão antiga não contaminam a nova");
    assert.equal(await removeShadowReceiptCas(redis, r2), 1);
    assert.equal(await redis.exists(shadowOutboxKey("conversation", KEY)), 0);
    assert.equal(await redis.hlen(SHADOW_FAILURE_ATTEMPTS_KEY), 0);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 0);
  });

  test("compatibilidade: item no formato antigo (cjson, revisão fora do prefixo) ainda é removível/contável", async () => {
    const legacy = { entityType: "setting", entityKey: "k", payload: { key: "k", value: 1 }, shadowRevision: 7, attempts: 0, lastError: null, createdAt: new Date().toISOString() };
    await redis.set(shadowOutboxKey("setting", "k"), JSON.stringify(legacy));
    await redis.sadd(SHADOW_OUTBOX_INDEX_KEY, shadowEntityMember("setting", "k"));
    assert.equal(await recordShadowFailureCas(redis, legacy, new Error("x")), 1);
    assert.equal(await removeShadowReceiptCas(redis, legacy), 1);
  });

  test("persistSession real: valor, TTL, outbox; mesmo valor que o SET original", async () => {
    const session = { history: [{ role: "user", content: "oi", createdAt: "2026-11-12T10:00:00.000Z", metaMessageId: "wamid.1", reactions: [] }], status: "novo", lastActivityAt: "2026-11-12T10:00:00.000Z" };
    const result = await persistSession(redis, PHONE, session, { ttl: 7776000, env: ON, logger: silent });
    assert.equal(result.mode, "dual");
    assert.equal(await redis.get(KEY), JSON.stringify(session));
    assert.ok((await redis.ttl(KEY)) > 7776000 - 5);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 2);
    const message = (await listShadowOutbox(redis, {})).find((i) => i.entityType === "message");
    assert.deepEqual(message.payload.reactions, [], "reactions: [] não vira {}");
  });

  test("persistSession real, flags desligadas: igual ao SET original (valor, TTL) e sem chaves crm-shadow:*", async () => {
    const session = { history: [], status: "novo" };
    await persistSession(redis, PHONE, session, { ttl: 1234, env: {} });
    assert.equal(await redis.get(KEY), JSON.stringify(session));
    assert.ok((await redis.ttl(KEY)) <= 1234);
    assert.deepEqual((await redis.keys("crm-shadow:*")), []);
    await persistSession(redis, PHONE, session, { ttl: 99, legacyCommand: "setex", env: {} });
    assert.ok((await redis.ttl(KEY)) <= 99);
    await persistSession(redis, PHONE, session, { env: {} });
    assert.equal(await redis.ttl(KEY), -1);
  });

  test("fallback real: Lua falha (script/KEY inválido) => SET normal com TTL, contador incrementado", async () => {
    await redis.sadd(SHADOW_OUTBOX_INDEX_KEY, "x");
    await redis.del(SHADOW_OUTBOX_INDEX_KEY);
    await redis.set(SHADOW_OUTBOX_INDEX_KEY, "tipo-errado"); // índice com tipo errado => Lua aborta
    const session = { history: [], status: "novo" };
    const result = await persistSession(redis, PHONE, session, { ttl: 555, env: ON, logger: silent });
    assert.equal(result.mode, "plain");
    assert.equal(await redis.get(KEY), JSON.stringify(session));
    assert.ok((await redis.ttl(KEY)) > 0 && (await redis.ttl(KEY)) <= 555);
    assert.equal(await redis.hget("crm-shadow:metrics", "fallback_commit_error"), "1");
  });

  test("Supabase indisponível + recuperação: itens permanecem, ordem preservada, drain posterior aplica tudo uma vez", async () => {
    for (let i = 0; i < 5; i += 1) {
      await persistSession(redis, `55119000000${i}0`, { history: [{ role: "user", content: `m${i}`, createdAt: `2026-11-12T10:00:0${i}.000Z`, metaMessageId: `wamid.${i}` }], status: "novo" }, { ttl: 100, env: ON, logger: silent });
    }
    const before = await redis.scard(SHADOW_OUTBOX_INDEX_KEY);
    const down = { writeShadowEntity: async () => { throw new Error("supabase fora"); } };
    const failed = await drainShadowOutbox({ redis, store: down, timeoutMs: 500, batchSize: 50, logger: silent });
    assert.equal(failed.failed, before);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), before, "nada se perdeu");
    const applied = [];
    const up = { writeShadowEntity: async (type, payload, rev) => { applied.push([type, rev]); return { status: "applied" }; } };
    const ok = await drainShadowOutbox({ redis, store: up, timeoutMs: 500, batchSize: 50, logger: silent });
    assert.equal(ok.removed, before);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 0);
    assert.equal(await redis.hlen(SHADOW_FAILURE_ATTEMPTS_KEY), 0);
    assert.equal(applied.length, before);
    const health = await collectShadowHealth(redis);
    assert.equal(health.outboxSize, 0);
  });

  test("hold real: 30 entidades retidas (> lote) não bloqueiam a fila; retidas permanecem identificáveis; liberar devolve ao fluxo", async () => {
    const { holdShadowEntity, releaseShadowEntity, SHADOW_HOLD_KEY } = await import("../lib/crm-shadow-write/redis-outbox.js");
    for (let i = 0; i < 33; i += 1) {
      await commitAtomicShadowMutations(redis, { operationalKey: `sartec:5511900000${String(i).padStart(3, "0")}`, operationalValue: "v", entities: [{ entityType: "customer", entityKey: `c${String(i).padStart(3, "0")}`, payload: { id: `c${i}` } }] });
    }
    for (let i = 0; i < 30; i += 1) await holdShadowEntity(redis, "customer", `c${String(i).padStart(3, "0")}`);
    const written = [];
    const store = { writeShadowEntity: async (_t, p) => { written.push(p.id); return { status: "applied" }; } };
    const summary = await drainShadowOutbox({ redis, store, timeoutMs: 500, batchSize: 5, logger: silent });
    assert.equal(summary.removed, 3, "as 3 livres foram aplicadas apesar de 30 retidas e lote de 5");
    assert.deepEqual(written.sort(), ["c30", "c31", "c32"]);
    assert.equal(await redis.scard(SHADOW_HOLD_KEY), 30);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 30, "retidas continuam na outbox");
    await releaseShadowEntity(redis, "customer", "c000");
    const again = await drainShadowOutbox({ redis, store, timeoutMs: 500, batchSize: 5, logger: silent });
    assert.equal(again.removed, 1);
  });

  test("interrupção no meio do drain + recibo reentregue: aplica no máximo uma vez por revisão e o restante é recuperado", async () => {
    for (let i = 0; i < 6; i += 1) {
      await commitAtomicShadowMutations(redis, { operationalKey: `sartec:k${i}`, operationalValue: "v", entities: [{ entityType: "setting", entityKey: `s${i}`, payload: { key: `s${i}`, value: i } }] });
    }
    let calls = 0;
    const flaky = { writeShadowEntity: async () => { calls += 1; if (calls === 3) throw new Error("processo interrompido"); return { status: "applied" }; } };
    const first = await drainShadowOutbox({ redis, store: flaky, timeoutMs: 500, batchSize: 50, logger: silent });
    assert.equal(first.removed, 5);
    assert.equal(first.failed, 1);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 1);
    const seen = [];
    const good = { writeShadowEntity: async (_t, p, rev) => { seen.push([p.key, rev]); return { status: "applied" }; } };
    const second = await drainShadowOutbox({ redis, store: good, timeoutMs: 500, batchSize: 50, logger: silent });
    assert.equal(second.removed, 1);
    assert.equal(seen.length, 1);
    // recibo reentregue (mesma revisão) após já removido: CAS não remove nada e não explode
    const stale = { entityType: "setting", entityKey: "s2", shadowRevision: 3 };
    assert.equal(await removeShadowReceiptCas(redis, stale), 0);
    assert.equal(await redis.scard(SHADOW_OUTBOX_INDEX_KEY), 0);
  });

  test("persistSession real concorrente: 40 saves do mesmo telefone sob withSessionLock => 40 revisões, valor final == recibo final, mensagens sem perda", async () => {
    const { withSessionLock } = await import("../lib/redis-lock.js");
    const other = new Redis(URL_ENV);
    try {
      await redis.set(KEY, JSON.stringify({ history: [], status: "novo" }));
      await Promise.all(Array.from({ length: 40 }, (_, i) => withSessionLock(i % 2 ? other : redis, PHONE, async () => {
        const client = i % 2 ? other : redis;
        const session = JSON.parse(await client.get(KEY));
        session.history.push({ role: "user", content: `m${i}`, createdAt: new Date(Date.UTC(2026, 10, 12, 10, 0, i)).toISOString(), reactions: [] });
        session.lastActivityAt = new Date().toISOString();
        await persistSession(client, PHONE, session, { ttl: 5000, env: ON, logger: silent });
      }, { attempts: 400, delayMs: 10, ttlSeconds: 15 })));
    } finally {
      other.disconnect();
    }
    const final = JSON.parse(await redis.get(KEY));
    assert.equal(final.history.length, 40, "nenhuma mensagem perdida sob o lock");
    assert.equal(await redis.get(SHADOW_REVISION_KEY), "40");
    const items = await listShadowOutbox(redis, { limit: 200 });
    assert.equal(items.filter((i) => i.entityType === "message").length, 40);
    const conversation = items.find((i) => i.entityType === "conversation");
    assert.equal(conversation.shadowRevision, 40);
    assert.equal(conversation.payload.message_count ?? 40, 40);
    assert.ok(new Set(final.history.map((m) => m.shadowId)).size === 40, "40 identidades estáveis distintas");
  });

  test("KEEPTTL (Redis >= 6): mantém o TTL existente", async (t) => {
    const info = await redis.info("server");
    const major = Number(/redis_version:(\d+)/.exec(info)?.[1] || 0);
    if (major < 6) return t.skip(`Redis ${major}.x não suporta KEEPTTL — validar em Redis >= 6`);
    await redis.set(KEY, "antigo", "EX", 777);
    await commit("novo", [conv()], { keepTtl: true });
    assert.equal(await redis.get(KEY), "novo");
    const ttl = await redis.ttl(KEY);
    assert.ok(ttl > 0 && ttl <= 777);
  });
});
