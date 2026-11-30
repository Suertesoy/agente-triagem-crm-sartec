// ============================================================
// Gate C — prova estrutural do schema/fundação dormente de crm_feedback.
//
// Sem conexão a nenhum Supabase (local ou remoto): as afirmações sobre SQL
// (constraints, RLS, grants, semântica ordered do RPC) são verificadas de
// forma estática sobre o texto da migration nova, no mesmo espírito do que
// já é possível confirmar sem executar nada contra um banco real. As
// afirmações sobre o mapper/idempotência são verificadas executando o
// código JS real (sem rede).
// ============================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { mapPostSaleFeedback } from "../lib/crm-store/mapper.js";
import { getCrmShadowFlags } from "../lib/crm-shadow-write/flags.js";
import { assertSanitizedShadowPayload } from "../lib/crm-shadow-write/redis-outbox.js";
import { stripAllowedShadowImports } from "./helpers/shadow-import-allowlist.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase", "migrations");
const NEW_MIGRATION = "20260908234113_add_crm_feedback_ordered_shadow_write.sql";

// Hashes congelados das 5 migrations já consideradas aplicadas historicamente
// (calculados sobre o conteúdo em disco no início do Gate C). Qualquer
// diferença aqui significa que uma migration antiga foi reescrita, o que o
// Gate C proíbe explicitamente.
const FROZEN_OLD_MIGRATIONS = {
  "20260817143651_initial_crm_core_schema.sql":
    "d2152bfbca4c6e71435f629c6e7836951ec12a832a0d40621a2d41b9ece92ab6",
  "20260817143740_add_messages_attendant_index.sql":
    "118fe03ccaac9e472ca4aa187a423ade0f0915bc813d03e25e0751cd58a253c3",
  "20260817143814_restrict_crm_tables_to_server_side.sql":
    "444df31de0c78c410849848827975c6e6f8e2b46383182c7c0042328c22dc641",
  "20260817175639_add_legacy_message_audit_fields.sql":
    "68b2ae19cd42fcef3ef317b6021be093db06da8870a05637b95ff1baad6f08ba",
  "20260818151936_20260817231131_ordered_crm_shadow_write.sql":
    "15864d8aed067ecfc767202ac531e8e94c55559fb7d97e9ce00a47d01f27c627",
};

async function readMigration(name) {
  return readFile(path.join(MIGRATIONS_DIR, name), "utf8");
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

test("Gate C / item 13 — nenhuma migration antiga foi reescrita", async () => {
  for (const [name, expectedHash] of Object.entries(FROZEN_OLD_MIGRATIONS)) {
    const content = await readMigration(name);
    assert.equal(sha256(content), expectedHash, `${name} foi modificado — migrations antigas devem permanecer intocadas`);
  }
});

test("Gate C / item 1 — migration nova define crm_feedback", async () => {
  const sql = await readMigration(NEW_MIGRATION);
  assert.match(sql, /create table public\.crm_feedback/i);
});

test("Gate C / item 2 — constraints essenciais existem", async () => {
  const sql = await readMigration(NEW_MIGRATION);
  assert.match(sql, /id uuid primary key/i, "PK ausente");
  assert.match(
    sql,
    /customer_id uuid not null references public\.crm_customers\(id\) on delete restrict/i,
    "FK customer_id ausente/incorreta"
  );
  assert.match(
    sql,
    /conversation_id uuid references public\.crm_conversations\(id\) on delete set null/i,
    "FK conversation_id ausente/incorreta"
  );
  assert.match(sql, /client_type text not null default 'unknown' check \(client_type in \('pf','pj','unknown'\)\)/i);
  assert.match(sql, /sale_completed_at timestamptz not null/i);
  assert.match(sql, /scheduled_at timestamptz not null/i);
  assert.match(sql, /create index crm_feedback_due_idx on public\.crm_feedback\(scheduled_at\) where status = 'scheduled'/i);
});

test("Gate C / item 3 — shadow_revision existe com guarda de não regressão", async () => {
  const sql = await readMigration(NEW_MIGRATION);
  assert.match(sql, /shadow_revision bigint not null default 0 check \(shadow_revision >= 0\)/i);
});

test("Gate C / item 4 — RPC de feedback segue a mesma semântica ordered dos 5 RPCs existentes", async () => {
  const sql = await readMigration(NEW_MIGRATION);
  assert.match(sql, /create or replace function public\.crm_shadow_upsert_feedback/i);
  assert.match(sql, /security invoker/i);
  assert.match(sql, /set search_path = ''/i);
  assert.match(sql, /on conflict \(id\) do update/i);
  assert.match(
    sql,
    /where excluded\.shadow_revision > public\.crm_feedback\.shadow_revision\s*\n\s*or \(p_historical and excluded\.shadow_revision = 0 and public\.crm_feedback\.shadow_revision = 0\)/i,
    "cláusula de não regressão de revisão ausente ou divergente do padrão"
  );
  assert.match(sql, /return case when affected = 0 then 'stale_ignored' else 'applied' end/i);
});

test("Gate C / item 5 e 6 — RPC de feedback não é concedido a anon nem authenticated", async () => {
  const sql = await readMigration(NEW_MIGRATION);
  assert.match(
    sql,
    /revoke execute on function public\.crm_shadow_upsert_feedback\(jsonb, bigint, boolean\) from public, anon, authenticated/i
  );
  assert.match(
    sql,
    /grant execute on function public\.crm_shadow_upsert_feedback\(jsonb, bigint, boolean\) to service_role/i
  );
  // Garante que não sobrou nenhum "grant ... to anon" / "to authenticated" solto na migration inteira.
  assert.doesNotMatch(sql, /grant\s+.*\bto\s+(anon|authenticated)\b/i);
  assert.match(sql, /revoke all privileges on table public\.crm_feedback from public, anon, authenticated/i);
  assert.match(sql, /grant select, insert, update on table public\.crm_feedback to service_role/i);
});

test("Gate C — RLS habilitado em crm_feedback, sem policy pública", async () => {
  const sql = await readMigration(NEW_MIGRATION);
  assert.match(sql, /alter table public\.crm_feedback enable row level security/i);
  assert.doesNotMatch(sql, /create policy/i, "nenhuma policy deveria existir — acesso é só via service_role/RPC");
});

// ── Mapper: determinismo, idempotência, preservação de campos ──────────────

const FIXED_RECORD = {
  id: "3d72eb63-b90a-4705-ba75-3b51fdcbb783", // resolutionId real, já um UUID estável
  phone: "5512900001101",
  clientName: "Cliente Teste",
  clientType: "pf",
  demandType: "produto",
  saleCompletedAt: "2026-09-01T13:00:00.000Z",
  scheduledAt: "2026-09-02T13:00:00.000Z",
  status: "scheduled",
  templateSentAt: null,
  storeRating: null,
  agentRating: null,
  improvementComment: null,
  answeredAt: null,
  completedAt: null,
  googleInviteSentAt: null,
  createdAt: "2026-09-01T13:00:00.000Z",
  updatedAt: "2026-09-01T13:00:00.000Z",
};
const CUSTOMER_ID = "8f14e45f-ceea-467e-bd0b-88e2b7e4b0a1";
const CONVERSATION_ID = "3b12f7d0-8e1a-4c9d-9f2a-1e6a8a9b4c3d";

test("Gate C / item 7 e 10 — mapper determinístico: mesma entrada produz sempre a mesma identidade/saída", () => {
  const first = mapPostSaleFeedback({ record: FIXED_RECORD, customerId: CUSTOMER_ID, conversationId: CONVERSATION_ID });
  const second = mapPostSaleFeedback({ record: FIXED_RECORD, customerId: CUSTOMER_ID, conversationId: CONVERSATION_ID });
  assert.deepEqual(first.feedback, second.feedback);
  // A identidade é a MESMA fornecida pelo domínio (resolutionId), não uma derivação nova.
  assert.equal(first.feedback.id, FIXED_RECORD.id);
});

test("Gate C / item 7 — mapper NÃO deriva um novo UUID (reaproveita a identidade nativa do domínio)", () => {
  const otherRecordSamePhoneDifferentId = { ...FIXED_RECORD, id: "a1b2c3d4-1111-4111-8111-111111111111" };
  const mapped = mapPostSaleFeedback({ record: otherRecordSamePhoneDifferentId, customerId: CUSTOMER_ID });
  // Duas resoluções do MESMO cliente com resolutionId diferente geram linhas diferentes —
  // a identidade vem inteiramente do domínio, não é recalculada a partir de phone.
  assert.equal(mapped.feedback.id, otherRecordSamePhoneDifferentId.id);
  assert.notEqual(mapped.feedback.id, FIXED_RECORD.id);
});

test("Gate C / item 8 — mapper preserva todos os campos operacionais do serviço de pós-venda", () => {
  const full = {
    ...FIXED_RECORD,
    templateSentAt: "2026-09-02T13:05:00.000Z",
    storeRating: 5,
    agentRating: 4,
    improvementComment: "Atendimento rápido",
    answeredAt: "2026-09-02T13:10:00.000Z",
    completedAt: "2026-09-02T13:10:00.000Z",
    googleInviteSentAt: "2026-09-02T13:11:00.000Z",
  };
  const { feedback } = mapPostSaleFeedback({ record: full, customerId: CUSTOMER_ID, conversationId: CONVERSATION_ID });
  assert.equal(feedback.template_sent_at, full.templateSentAt);
  assert.equal(feedback.store_rating, 5);
  assert.equal(feedback.agent_rating, 4);
  assert.equal(feedback.improvement_comment, "Atendimento rápido");
  assert.equal(feedback.answered_at, full.answeredAt);
  assert.equal(feedback.completed_at, full.completedAt);
  assert.equal(feedback.google_invite_sent_at, full.googleInviteSentAt);
  assert.equal(feedback.client_name, full.clientName);
  assert.equal(feedback.client_type, "pf");
  assert.equal(feedback.demand_type, "produto");
  assert.deepEqual(feedback.legacy_feedback, full);
});

test("Gate C / item 9 — due/scheduled state (ZSET sartec:feedback:due) é preservável no modelo Supabase", () => {
  const { feedback } = mapPostSaleFeedback({ record: FIXED_RECORD, customerId: CUSTOMER_ID, conversationId: CONVERSATION_ID });
  // scheduled_at é o mesmo valor que era o score no ZSET; status='scheduled' é o
  // filtro que, combinado ao índice parcial da migration, reproduz a fila ordenada.
  assert.equal(feedback.scheduled_at, FIXED_RECORD.scheduledAt);
  assert.equal(feedback.status, "scheduled");
});

test("Gate C — mapper rejeita registro sem sale_completed_at/scheduled_at (nunca inventa data)", () => {
  const broken = { ...FIXED_RECORD, scheduledAt: null };
  assert.throws(() => mapPostSaleFeedback({ record: broken, customerId: CUSTOMER_ID }));
});

test("Gate C — mapper reporta campos desconhecidos sem descartá-los silenciosamente", () => {
  const withExtra = { ...FIXED_RECORD, someFutureField: "x" };
  const { unmappedFields } = mapPostSaleFeedback({ record: withExtra, customerId: CUSTOMER_ID });
  assert.deepEqual(unmappedFields, ["someFutureField"]);
});

test("Gate C — payload de feedback passa no sanitizador da outbox (nada de PII/base64 barrado indevidamente)", () => {
  const { feedback } = mapPostSaleFeedback({ record: FIXED_RECORD, customerId: CUSTOMER_ID, conversationId: CONVERSATION_ID });
  assert.doesNotThrow(() => assertSanitizedShadowPayload(feedback));
});

test("Gate C — flags de shadow write permanecem OFF por padrão (nenhuma ativação neste gate)", () => {
  const flags = getCrmShadowFlags({}, { warn() {} });
  assert.equal(flags.crmEnabled, false);
  assert.equal(flags.dualWriteEnabled, false);
});

// ── Itens 11 e 12: nenhum endpoint de produção importa Supabase/shadow writer ──

test("Gate C / itens 11 e 12 — varredura completa de api/*.js (não apenas a lista fixa do teste antigo)", async () => {
  // Gate F — exceção documentada e escopada: api/gate-f-migrate-runner.js é
  // um runner TEMPORÁRIO que roda o migrador Gate D dentro do runtime de um
  // deployment staged isolado (nunca aliasado/promovido, nunca em Production
  // principal, só existe na branch feature/supabase-gate-d-migration-tools) —
  // ver tests/gate-d-production-guard.test.js e tests/gate-f-migrate-runner.test.js
  // para os guard rails que substituem esta blindagem para esse arquivo específico.
  const GATE_F_RUNNER_FILE = "gate-f-migrate-runner.js";
  const apiDir = path.join(REPO_ROOT, "api");
  const entries = await readdir(apiDir, { withFileTypes: true });
  const jsFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".js"));
  assert.ok(jsFiles.length > 0, "esperado encontrar arquivos api/*.js");
  for (const entry of jsFiles) {
    if (entry.name === GATE_F_RUNNER_FILE) continue;
    const source = stripAllowedShadowImports(await readFile(path.join(apiDir, entry.name), "utf8"));
    assert.doesNotMatch(
      source,
      /crm-shadow-write|crm-store|@supabase\/supabase-js/i,
      `${entry.name} não pode importar shadow writer nem Supabase neste gate`
    );
  }
});

// ── Item 14: archives permanecem sem implementação desnecessária ───────────

test("Gate C / item 14 — nenhum migrador/tabela de archive foi criado (fonte vazia no Gate A)", async () => {
  const files = await readdir(MIGRATIONS_DIR);
  for (const file of files) {
    const sql = await readMigration(file);
    assert.doesNotMatch(sql, /create table public\.crm_archive/i, `${file} não deveria criar tabela de archive`);
  }
  const scriptsDir = path.join(REPO_ROOT, "scripts");
  const scriptFiles = await readdir(scriptsDir);
  const archiveScript = scriptFiles.find((f) => /archive.*migrat|migrat.*archive/i.test(f));
  assert.equal(archiveScript, undefined, "nenhum migrador dedicado a archive deveria existir neste gate");
});

// ── Item 15: novos campos persistentes de sessão — representados ou classificados ──

test("Gate C / item 15 — campos de sessão descobertos no Gate A/C estão classificados em código ou documentação", async () => {
  const doc = await readFile(path.join(REPO_ROOT, "docs", "supabase-gate-c-schema.md"), "utf8");
  const discovered = [
    "audioCount", "lastDate", "currentCycleStartedAt", "historySummary", "lastHumanReply",
    "previousResolvedAt", "pjLunchAutoReplySentAt", "pjLunchAutoReplySentFor", "proactiveNote",
    "pfPjPromptSent", "proactivelySent", "requestSource", "pendingPostSaleFeedbacks",
  ];
  for (const field of discovered) {
    assert.match(doc, new RegExp(field), `campo ${field} não está classificado na documentação do Gate C`);
  }
  // postSaleFeedback deixou de ser "não mapeado": agora tem representação real via crm_feedback.
  assert.match(doc, /postSaleFeedback/);
});
