// Preparação da persistência definitiva: settings (quickMessages/pjLunchMode), ordem do Kanban e feedback passam pelo mesmo
// commit atômico (Redis + outbox) do dual-write. Flags desligadas => comandos Redis idênticos aos endpoints originais.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import FakeRedis from "./helpers/fake-ioredis.js";
import { FakeSupabaseCrmStore } from "./helpers/fake-supabase-store.js";
import {
  persistFeedbackRecord,
  persistPipelineOrder,
  persistSetting,
  resetShadowFlushBreaker,
} from "../lib/crm-shadow-write/persist-session.js";
import { SHADOW_OUTBOX_INDEX_KEY, listShadowOutbox } from "../lib/crm-shadow-write/redis-outbox.js";
import { clearShadowKillSwitchCache, SHADOW_KILL_SWITCH_KEY } from "../lib/crm-shadow-write/health.js";
import { drainShadowOutbox } from "../lib/crm-shadow-write/reconciler.js";

const ON = { SUPABASE_CRM_ENABLED: "true", SUPABASE_DUAL_WRITE: "true" };
const silent = { log() {}, warn() {}, error() {} };
const TTL = 60 * 60 * 24 * 90;

beforeEach(() => { FakeRedis._reset(); clearShadowKillSwitchCache(); resetShadowFlushBreaker(); });

function recordingRedis() {
  const redis = new FakeRedis();
  const calls = [];
  return new Proxy(redis, {
    get(target, prop) {
      if (prop === "calls") return calls;
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args) => { calls.push([prop, ...args]); return value.apply(target, args); };
    },
  });
}
const feedback = () => ({
  id: "11111111-1111-4111-8111-111111111111", phone: "5511999990001", clientName: "Cliente", clientType: "pf", demandType: "lista",
  status: "scheduled", saleCompletedAt: "2026-11-18T12:00:00.000Z", scheduledAt: "2026-11-19T13:00:00.000Z",
});

test("flags desligadas: exatamente o SET original (sem TTL em settings, EX em pipeline/feedback), nenhuma chave crm-shadow", async () => {
  const redis = recordingRedis();
  const list = [{ id: "a", title: "Oi", text: "Olá", order: 1 }];
  assert.equal((await persistSetting(redis, "quickMessages", list, { env: {}, logger: silent })).mode, "plain");
  const order = { "pf:novo": ["5511999990001"] };
  await persistPipelineOrder(redis, order, "pf:novo", { ttl: TTL, env: {}, logger: silent });
  const record = feedback();
  await persistFeedbackRecord(redis, record, { ttl: TTL, env: {}, logger: silent });
  assert.deepEqual(redis.calls.filter(([c]) => c !== "get"), [
    ["set", "sartec:settings:quickMessages", JSON.stringify(list)],
    ["set", "sartec:pipelineOrder", JSON.stringify(order), "EX", TTL],
    ["set", `sartec:feedback:${record.id}`, JSON.stringify(record), "EX", TTL],
  ]);
  assert.deepEqual((await redis.scan("0", "MATCH", "crm-shadow:*", "COUNT", 100))[1], []);
});

test("flags ligadas: mesmo valor operacional + recibos setting/pipeline/feedback na outbox, TTL preservado", async () => {
  const redis = new FakeRedis();
  const lunch = { enabled: true, updatedAt: "2026-11-19T12:00:00.000Z", updatedBy: "Lucas" };
  const order = { "pf:novo": ["5511999990001", "5511999990002"], "pj:novo": ["5511999990003"] };
  const record = feedback();
  assert.equal((await persistSetting(redis, "pjLunchMode", lunch, { env: ON, logger: silent })).mode, "dual");
  assert.equal((await persistPipelineOrder(redis, order, "pf:novo", { ttl: TTL, env: ON, logger: silent })).mode, "dual");
  assert.equal((await persistFeedbackRecord(redis, record, { ttl: TTL, env: ON, logger: silent })).mode, "dual");
  assert.equal(await redis.get("sartec:settings:pjLunchMode"), JSON.stringify(lunch));
  assert.equal(await redis.get("sartec:pipelineOrder"), JSON.stringify(order));
  assert.equal(await redis.get(`sartec:feedback:${record.id}`), JSON.stringify(record));
  assert.ok((await redis.ttl("sartec:pipelineOrder")) > TTL - 5);
  assert.equal(await redis.ttl("sartec:settings:pjLunchMode"), -1, "settings seguem sem TTL");
  const items = await listShadowOutbox(redis, { limit: 50 });
  assert.deepEqual(items.map((i) => i.entityType).sort(), ["feedback", "pipeline", "setting"]);
  const pipeline = items.find((i) => i.entityType === "pipeline");
  assert.equal(pipeline.entityKey, "pf:novo");
  assert.deepEqual(pipeline.payload, { client_type: "pf", column_key: "novo", phone_order: ["5511999990001", "5511999990002"] }, "só a coluna alterada");
});

test("drain grava as três entidades no store e esvazia a outbox; reaplicar é idempotente", async () => {
  const redis = new FakeRedis();
  await persistSetting(redis, "quickMessages", [{ id: "a" }], { env: ON, logger: silent });
  await persistPipelineOrder(redis, { "pj:novo": ["5511999990003"] }, "pj:novo", { ttl: TTL, env: ON, logger: silent });
  await persistFeedbackRecord(redis, feedback(), { ttl: TTL, env: ON, logger: silent });
  const store = new FakeSupabaseCrmStore();
  const first = await drainShadowOutbox({ redis, store, timeoutMs: 1000, logger: silent });
  assert.equal(first.removed, 3);
  assert.equal(first.failed, 0);
  assert.equal(store.tables.settings.size, 1);
  assert.equal(store.tables.pipelineRows.size, 1);
  assert.equal(store.tables.feedbackRows.size, 1);
  assert.equal((await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).length, 0);
  await persistSetting(redis, "quickMessages", [{ id: "a" }], { env: ON, logger: silent });
  await drainShadowOutbox({ redis, store, timeoutMs: 1000, logger: silent });
  assert.equal(store.tables.settings.size, 1, "sem duplicar");
});

test("payload recusado (coluna inválida) ou kill switch => SET normal; o atendimento nunca é bloqueado", async () => {
  const redis = new FakeRedis();
  const bad = { "xx:novo": ["5511999990001"] };
  const result = await persistPipelineOrder(redis, bad, "xx:novo", { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.mode, "plain");
  assert.equal(result.reason, "fallback");
  assert.equal(await redis.get("sartec:pipelineOrder"), JSON.stringify(bad));
  await redis.set(SHADOW_KILL_SWITCH_KEY, "1");
  clearShadowKillSwitchCache();
  const killed = await persistSetting(redis, "quickMessages", [], { env: ON, logger: silent });
  assert.equal(killed.reason, "kill_switch");
  assert.equal(await redis.get("sartec:settings:quickMessages"), "[]");
});

test("falha do Lua no commit => SET normal com o mesmo valor", async () => {
  const redis = new FakeRedis();
  redis.eval = async () => { throw new Error("NOSCRIPT boom"); };
  const record = feedback();
  const result = await persistFeedbackRecord(redis, record, { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.reason, "fallback");
  assert.equal(await redis.get(`sartec:feedback:${record.id}`), JSON.stringify(record));
});
