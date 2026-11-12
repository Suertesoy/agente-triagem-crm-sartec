import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  evaluateOutboxGuardRails,
  previewOutbox,
  runOutboxOnce,
} from "../scripts/run-shadow-outbox.js";
import FakeRedis, { resetFakeRedisState } from "./helpers/fake-ioredis.js";
import { FakeSupabaseCrmStore } from "./helpers/fake-supabase-store.js";
import { enqueueShadowReceipt } from "../lib/crm-shadow-write/redis-outbox.js";

beforeEach(() => resetFakeRedisState());

test("Gate D — guard rail: sem --apply, sempre bloqueado (dry-run é o padrão)", () => {
  const result = evaluateOutboxGuardRails({ env: { SUPABASE_CRM_ENABLED: "true" }, applyRequested: false, outboxSize: 5 });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "DRY_RUN_DEFAULT");
});

test("Gate D — guard rail: --apply sem SUPABASE_CRM_ENABLED=true é bloqueado", () => {
  const result = evaluateOutboxGuardRails({ env: {}, applyRequested: true, outboxSize: 5 });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "SUPABASE_CRM_ENABLED_NAO_ATIVA");
});

test("Gate D — guard rail: --apply com outbox vazia é bloqueado", () => {
  const result = evaluateOutboxGuardRails({ env: { SUPABASE_CRM_ENABLED: "true" }, applyRequested: true, outboxSize: 0 });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "OUTBOX_VAZIA");
});

test("Gate D — guard rail: ambiente Supabase indisponível bloqueia mesmo com todo o resto OK", () => {
  const result = evaluateOutboxGuardRails({
    env: { SUPABASE_CRM_ENABLED: "true" },
    applyRequested: true,
    outboxSize: 3,
    supabaseClientFactory: () => { throw new Error("SUPABASE_CRM_URL ausente"); },
  });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /SUPABASE_INDISPONIVEL/);
});

test("Gate D — guard rail: só permite quando as 4 condições coincidem", () => {
  const result = evaluateOutboxGuardRails({
    env: { SUPABASE_CRM_ENABLED: "true" },
    applyRequested: true,
    outboxSize: 3,
    supabaseClientFactory: () => ({}),
  });
  assert.equal(result.allowed, true);
});

test("Gate D — não aceita execução acidental só porque uma variável existe (valor vazio/lixo continua bloqueando)", () => {
  const result = evaluateOutboxGuardRails({ env: { SUPABASE_CRM_ENABLED: "" }, applyRequested: true, outboxSize: 3 });
  assert.equal(result.allowed, false);
});

test("Gate D — previewOutbox: conta por entidade sem PII, nunca escreve", async () => {
  const redis = new FakeRedis();
  await enqueueShadowReceipt(redis, { entityType: "customer", entityKey: "5511900050001", payload: { phone: "5511900050001" } });
  await enqueueShadowReceipt(redis, { entityType: "message", entityKey: "m1", payload: { id: "m1", content: "oi" } });

  const preview = await previewOutbox(redis);
  assert.equal(preview.scanned, 2);
  assert.equal(preview.byEntity.customer, 1);
  assert.equal(preview.byEntity.message, 1);
  assert.equal(preview.sanitizationFailures, 0);
  const serialized = JSON.stringify(preview);
  assert.doesNotMatch(serialized, /5511900050001/);
  assert.doesNotMatch(serialized, /\boi\b/);
});

test("Gate D — runOutboxOnce (fake Supabase): drena, aplica e remove item confirmado", async () => {
  const redis = new FakeRedis();
  await enqueueShadowReceipt(redis, {
    entityType: "setting",
    entityKey: "quickMessages",
    payload: { key: "quickMessages", value: ["Oi"] },
  });
  const store = new FakeSupabaseCrmStore();

  const before = await previewOutbox(redis);
  assert.equal(before.scanned, 1);

  const result = await runOutboxOnce({ redis, store, limit: 25, env: { SUPABASE_CRM_ENABLED: "true" } });
  assert.equal(result.applied, 1);
  assert.equal(result.failed, 0);

  const after = await previewOutbox(redis);
  assert.equal(after.scanned, 0, "item aplicado com sucesso deve sair da outbox");
});

test("Gate D — limite por execução (--limit) respeita batchSize do drain", async () => {
  const redis = new FakeRedis();
  for (let i = 0; i < 5; i += 1) {
    await enqueueShadowReceipt(redis, { entityType: "setting", entityKey: `k${i}`, payload: { key: `k${i}`, value: i } });
  }
  const store = new FakeSupabaseCrmStore();

  const result = await runOutboxOnce({ redis, store, limit: 2, env: { SUPABASE_CRM_ENABLED: "true" } });
  assert.equal(result.scanned, 2, "só o lote pedido é varrido nesta execução");
  const remaining = await previewOutbox(redis);
  assert.equal(remaining.scanned, 3);
});
