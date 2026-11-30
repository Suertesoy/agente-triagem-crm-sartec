// Planejador offline: snapshot sintético (--full-dump) → plano; nada de rede, nada de dados pessoais no relatório.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SnapshotCrmStore } from "../lib/crm-store/snapshot-store.js";
import { buildPlan } from "../scripts/migrate-redis-to-supabase.js";
import { buildCompareSql, summarizePlan } from "../scripts/plan-snapshot-sync.js";

const PHONE_A = "5511911112222";
const PHONE_B = "5511933334444";
const nd = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function makeSnapshot() {
  const dir = mkdtempSync(path.join(tmpdir(), "snap-"));
  const msg = (n, extra = {}) => ({ role: n % 2 ? "assistant" : "user", content: `texto ${n}`, createdAt: `2026-11-1${n}T10:00:00.000Z`, metaMessageId: `wamid.T${n}`, ...extra });
  writeFileSync(path.join(dir, "sessions-2026-11-17T00-00-00-000Z.ndjson"), nd([
    { key: `sartec:${PHONE_A}`, value: { status: "resolvido", clientType: "pf", history: [msg(1), msg(2), msg(3)] } },
    { key: `sartec:${PHONE_B}`, value: { status: "aguardando_humano", clientType: "pj", history: [msg(4)] } },
  ]));
  writeFileSync(path.join(dir, "contacts-2026-11-17T00-00-00-000Z.ndjson"), nd([
    { key: `sartec:contact:${PHONE_A}`, value: { phone: PHONE_A, clientName: "Cliente A", clientType: "pf" } },
  ]));
  writeFileSync(path.join(dir, "extras-2026-11-17T00-00-00-000Z.ndjson"), nd([
    { key: "sartec:pipelineOrder", value: { "pf:novo": [PHONE_A] } },
    { key: "sartec:settings:quickMessages", value: [{ id: "q1", title: "Oi", text: "Olá" }] },
    { key: "sartec:settings:pjLunchMode", value: { enabled: false } },
    { key: "sartec:feedback:11111111-1111-4111-8111-111111111111", value: { id: "11111111-1111-4111-8111-111111111111", phone: PHONE_A, clientType: "pf", saleCompletedAt: "2026-11-10T12:00:00.000Z", scheduledAt: "2026-11-11T13:00:00.000Z", createdAt: "2026-11-10T12:00:00.000Z", updatedAt: "2026-11-10T12:00:00.000Z" } },
  ]));
  return dir;
}

test("buildPlan sobre snapshot: contagens, identidade preservada e nenhuma exigência de rede", async () => {
  const dir = makeSnapshot();
  try {
    const plan = await buildPlan(new SnapshotCrmStore(dir));
    assert.equal(plan.report.counters.redisSessions, 2);
    assert.equal(plan.report.counters.messages, 4);
    assert.equal(plan.report.counters.pipelineRows, 1);
    assert.equal(plan.report.counters.feedbackRows, 1);
    assert.equal(plan.settingsRows.length, 2);
    assert.deepEqual(plan.messages.map((m) => m.meta_message_id).sort(), ["wamid.T1", "wamid.T2", "wamid.T3", "wamid.T4"]);
    const again = await buildPlan(new SnapshotCrmStore(dir));
    assert.equal(again.report.checksum, plan.report.checksum, "plano determinístico (idempotente)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resumo não contém telefone, nome nem conteúdo de mensagem", async () => {
  const dir = makeSnapshot();
  try {
    const store = new SnapshotCrmStore(dir);
    const text = JSON.stringify(summarizePlan(await buildPlan(store), store));
    for (const secret of [PHONE_A, PHONE_B, "Cliente A", "texto 1", "wamid"]) assert.equal(text.includes(secret), false, secret);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SQL de comparação é só SELECT, usa sufixo de 8 dígitos e omite sufixos ambíguos", async () => {
  const sql = buildCompareSql([
    { key: `sartec:${PHONE_A}`, value: { status: "resolvido", history: [{}, {}] } },
    { key: `sartec:${PHONE_B}`, value: { status: "aguardando_humano", history: [{}] } },
    { key: "sartec:5521933334444", value: { status: "resolvido", history: [] } }, // mesmo sufixo de PHONE_B
    { key: "sartec:5511900000000", value: null, error: "x" },
  ]);
  assert.match(sql, /\(11112222,2,'r'\)/);
  assert.match(sql, /\(33334444,1,'a'\)/);
  assert.equal((sql.match(/33334444/g) || []).length, 1);
  assert.equal(/\b(insert|update|delete|drop|alter|truncate|create)\b/i.test(sql.replace(/--.*$/m, "")), false);
});

test("linhas corrompidas viram erro contado, não exceção", async () => {
  const dir = makeSnapshot();
  try {
    writeFileSync(path.join(dir, "sessions-2026-11-18T00-00-00-000Z.ndjson"), `{ruim\n${JSON.stringify({ key: `sartec:${PHONE_A}`, value: { history: [] } })}\n`);
    const plan = await buildPlan(new SnapshotCrmStore(dir));
    assert.equal(plan.report.counters.invalidJson, 1);
    assert.equal(plan.report.counters.redisSessions, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
