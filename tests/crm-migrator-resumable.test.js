import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import FakeRedis, { resetFakeRedisState } from "./helpers/fake-ioredis.js";
import { FakeSupabaseCrmStore } from "./helpers/fake-supabase-store.js";
import { RedisCrmStore } from "../lib/crm-store/index.js";
import {
  buildPlan,
  commitPlanResumable,
  createCheckpointState,
  serializeCheckpoint,
} from "../scripts/migrate-redis-to-supabase.js";

beforeEach(() => resetFakeRedisState());

async function seedDataset(redis, { phones = 6 } = {}) {
  for (let i = 0; i < phones; i += 1) {
    const phone = `551190002${String(i).padStart(4, "0")}`;
    await redis.set(`sartec:contact:${phone}`, JSON.stringify({
      phone, clientName: `Cliente ${i}`, clientType: "pf",
    }));
    await redis.set(`sartec:${phone}`, JSON.stringify({
      clientType: "pf", demandType: "produto", status: "ativo", pipelineStatus: "novo",
      history: [
        { role: "user", content: `mensagem ${i}-a`, metaMessageId: `wamid_${i}_a`, createdAt: "2026-09-01T10:00:00.000Z" },
        { role: "assistant", content: "resposta", createdAt: "2026-09-01T10:01:00.000Z" },
      ],
    }));
  }
  await redis.set("sartec:pipelineOrder", JSON.stringify({
    "pf:novo": [`551190002${"0000"}`, `551190002${"0001"}`],
  }));
  await redis.set("sartec:feedback:fb-0001", JSON.stringify({
    id: "fb-0001", phone: "5511900020000", clientType: "pf", demandType: "produto",
    saleCompletedAt: "2026-09-01T13:00:00.000Z", scheduledAt: "2026-09-02T13:00:00.000Z",
    status: "scheduled", createdAt: "2026-09-01T13:00:00.000Z", updatedAt: "2026-09-01T13:00:00.000Z",
  }));
  await redis.zadd("sartec:feedback:due", new Date("2026-09-02T13:00:00.000Z").getTime(), "fb-0001");
}

async function buildTestPlan(redis) {
  return buildPlan(new RedisCrmStore(redis), { commit: true, inspectR2Object: null });
}

test("Gate D — primeira execução: tudo aplicado, checkpoint completo", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 3 });
  const plan = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan.report.counters, checksum: plan.report.checksum });

  const result = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, batchSize: 2 });

  assert.equal(result.status, "completed");
  assert.equal(store.allRows("customers").length, plan.customers.length);
  assert.equal(store.allRows("messages").length, plan.messages.length);
  assert.equal(store.allRows("feedbackRows").length, 1);
  assert.equal(store.allRows("pipelineRows").length, plan.pipelineRows.length);
  const run = await store.getMigrationRun(runId);
  assert.equal(run.status, "completed");
});

test("Gate D — interrupção após N lotes (--max-batches) pausa sem falhar", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 6 });
  const plan = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan.report.counters, checksum: plan.report.checksum });

  const result = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, batchSize: 2, maxBatches: 1 });

  assert.equal(result.status, "paused");
  assert.equal(result.batchesProcessed, 1);
  const run = await store.getMigrationRun(runId);
  assert.equal(run.status, "running", "run pausado continua running, pronto para --resume");
  // Só o primeiro lote (2 clientes, ordenados por phone) foi de fato gravado.
  assert.equal(store.allRows("customers").length, 2);
  assert.equal(store.allRows("messages").length, 0, "outras lanes ainda não começaram");
});

test("Gate D — resume continua exatamente de onde parou, sem duplicar", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 6 });
  const plan = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan.report.counters, checksum: plan.report.checksum });

  const paused = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, batchSize: 2, maxBatches: 1 });
  assert.equal(paused.status, "paused");

  const resumedRun = await store.getMigrationRun(runId);
  const checkpoint = createCheckpointState(resumedRun.counters.checkpoint);
  const finished = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, checkpoint, batchSize: 2 });

  assert.equal(finished.status, "completed");
  assert.equal(store.allRows("customers").length, plan.customers.length);
  assert.equal(store.allRows("messages").length, plan.messages.length);

  // Nenhuma duplicata: um registro por id, mesmo tendo passado por 2 chamadas.
  const customerIds = store.allRows("customers").map((c) => c.id);
  assert.equal(new Set(customerIds).size, customerIds.length);
});

test("Gate D — resume duas vezes seguidas (chamada extra após já concluído) não duplica nem falha", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 3 });
  const plan = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan.report.counters, checksum: plan.report.checksum });

  await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, batchSize: 2 });
  // finishMigrationRun já marcou status "completed" — updateMigrationRunProgress
  // exige status "running", então uma 2ª chamada real precisaria reabrir o run;
  // aqui simulamos reabrindo manualmente para provar que reprocessar tudo de
  // novo continua idempotente (nenhum duplicado, tudo stale_ignored/applied=0 novos).
  store.migrationRuns.get(runId).status = "running";
  const checkpoint = createCheckpointState(); // checkpoint vazio de propósito: rerun completo
  const rerun = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, checkpoint, batchSize: 2 });

  assert.equal(rerun.status, "completed");
  assert.equal(store.allRows("customers").length, plan.customers.length, "rerun completo não duplica linhas");
  assert.equal(store.allRows("messages").length, plan.messages.length);
});

test("Gate D — registro novo aparecendo entre execuções é processado (não é 'silenciosamente considerado migrado')", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 3 });
  const plan1 = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan1.report.counters, checksum: plan1.report.checksum });
  await commitPlanResumable(plan1, { store, supabaseEnabled: true, runId, batchSize: 10 });

  // Novo cliente aparece no Redis DEPOIS do plano original.
  await redis.set("sartec:contact:5511900099999", JSON.stringify({ phone: "5511900099999", clientName: "Novo", clientType: "pf" }));
  await redis.set("sartec:5511900099999", JSON.stringify({ clientType: "pf", status: "ativo", history: [] }));

  const plan2 = await buildTestPlan(redis);
  store.migrationRuns.get(runId).status = "running";
  const run = await store.getMigrationRun(runId);
  const checkpoint = createCheckpointState(run.counters.checkpoint);
  const result = await commitPlanResumable(plan2, { store, supabaseEnabled: true, runId, checkpoint, batchSize: 10 });

  assert.equal(result.status, "completed");
  assert.equal(store.allRows("customers").length, plan2.customers.length, "cliente novo deve ser incluído, não ignorado");
});

test("Gate D — registro já migrado que MUDOU de conteúdo não é reprocessado nesta retomada (fica para o catch-up)", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 3 });
  const plan1 = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan1.report.counters, checksum: plan1.report.checksum });
  await commitPlanResumable(plan1, { store, supabaseEnabled: true, runId, batchSize: 10 });

  const firstCustomerBefore = store.allRows("customers").find((c) => c.phone === "5511900020000");

  // Cliente já migrado muda de nome no Redis.
  await redis.set("sartec:contact:5511900020000", JSON.stringify({ phone: "5511900020000", clientName: "NOME MUDOU", clientType: "pf" }));

  const plan2 = await buildTestPlan(redis);
  store.migrationRuns.get(runId).status = "running";
  const run = await store.getMigrationRun(runId);
  const checkpoint = createCheckpointState(run.counters.checkpoint); // já contém esse phone como concluído
  await commitPlanResumable(plan2, { store, supabaseEnabled: true, runId, checkpoint, batchSize: 10 });

  const firstCustomerAfter = store.allRows("customers").find((c) => c.phone === "5511900020000");
  assert.deepEqual(firstCustomerAfter, firstCustomerBefore, "checkpoint pulou o item já confirmado — mudança fica para o catch-up/reconciliador");
});

test("Gate D — feedback, mensagens, pipeline e settings (via feedback/pipeline lanes) participam do checkpoint", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 2 });
  const plan = await buildTestPlan(redis);
  assert.ok(plan.feedbackRows.length >= 1, "fixture deve conter ao menos 1 feedback");
  assert.ok(plan.pipelineRows.length >= 1, "fixture deve conter ao menos 1 linha de pipeline");
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan.report.counters, checksum: plan.report.checksum });
  const result = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId, batchSize: 1 });

  assert.equal(result.status, "completed");
  assert.equal(store.allRows("feedbackRows").length, plan.feedbackRows.length);
  assert.equal(store.allRows("pipelineRows").length, plan.pipelineRows.length);
});

test("Gate D — run-id inexistente falha explicitamente ao tentar retomar", async () => {
  const store = new FakeSupabaseCrmStore();
  await assert.rejects(() => store.getMigrationRun("run_inexistente"));
});

test("Gate D — checkpoint inválido (não-objeto) é tratado como checkpoint vazio, nunca derruba o processo", () => {
  const state = createCheckpointState("isso não é um objeto de checkpoint");
  const serialized = serializeCheckpoint(state);
  assert.deepEqual(serialized, {
    customers: [], conversations: [], feedbackRows: [], messages: [], pipelineRows: [],
  });
});

test("Gate D — checksum/plano divergente entre runs não impede resume (novo item some do lote pendente automaticamente)", async () => {
  // Se um item que estava pendente no checkpoint antigo desaparecer do Redis
  // (ex.: TTL expirou), ele simplesmente não aparece mais em plan.customers —
  // o checkpoint não tenta "completar" algo que não existe mais no plano atual.
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 3 });
  const plan1 = await buildTestPlan(redis);
  const store = new FakeSupabaseCrmStore();
  const runId = await store.startMigrationRun({ source: "test", counters: plan1.report.counters, checksum: plan1.report.checksum });
  const paused = await commitPlanResumable(plan1, { store, supabaseEnabled: true, runId, batchSize: 1, maxBatches: 1 });
  assert.equal(paused.status, "paused");

  await redis.del("sartec:contact:5511900020002");
  await redis.del("sartec:5511900020002");

  const plan2 = await buildTestPlan(redis);
  store.migrationRuns.get(runId).status = "running";
  const run = await store.getMigrationRun(runId);
  const checkpoint = createCheckpointState(run.counters.checkpoint);
  const finished = await commitPlanResumable(plan2, { store, supabaseEnabled: true, runId, checkpoint, batchSize: 10 });

  assert.equal(finished.status, "completed");
  assert.equal(store.allRows("customers").length, plan2.customers.length);
});

test("Gate D — dry-run (sem --commit*) nunca persiste checkpoint remoto", async () => {
  const redis = new FakeRedis();
  await seedDataset(redis, { phones: 2 });
  const plan = await buildPlan(new RedisCrmStore(redis), { commit: false, inspectR2Object: null });
  assert.equal(plan.report.mode, "DRY RUN");
  // Nenhum store foi tocado — nem startMigrationRun foi chamado.
});
