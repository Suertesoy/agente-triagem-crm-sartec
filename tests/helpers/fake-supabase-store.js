// Fake in-memory equivalente do SupabaseCrmStore real, reproduzindo a MESMA
// semântica das RPCs crm_shadow_upsert_* (upsert condicional por
// shadow_revision, "historical" aceita revisão 0 quando ambos os lados ainda
// são 0) sem nenhuma rede/Supabase real. Usado pelos testes do Gate D
// (migrador resumível, reconciliador, catch-up, outbox runner, simulação
// end-to-end) — nunca pelo código de produção.

function keyOfCustomer(c) { return c.id; }
function keyOfConversation(c) { return c.id; }
function keyOfMessage(m) { return m.id; }
function keyOfPipeline(p) { return `${p.client_type}:${p.column_key}`; }
function keyOfFeedback(f) { return f.id; }
function keyOfSetting(s) { return s.key; }

// entityType (singular, como usado por lib/crm-shadow-write) -> tabela/keyFn.
const ENTITY_TYPE_MAP = {
  customer: { table: "customers", keyOf: keyOfCustomer },
  conversation: { table: "conversations", keyOf: keyOfConversation },
  message: { table: "messages", keyOf: keyOfMessage },
  pipeline: { table: "pipelineRows", keyOf: keyOfPipeline },
  feedback: { table: "feedbackRows", keyOf: keyOfFeedback },
  setting: { table: "settings", keyOf: keyOfSetting },
};

import { assessHeldDistinctness, classifyMessageWrite, isHeldKind, slotKey, summarizeKinds } from "../../lib/crm-store/message-identity.js";

export class FakeSupabaseCrmStore {
  constructor() {
    this.tables = {
      customers: new Map(),
      conversations: new Map(),
      messages: new Map(),
      pipelineRows: new Map(),
      feedbackRows: new Map(),
      settings: new Map(),
    };
    this.migrationRuns = new Map();
    this._runIdSeq = 0;
  }

  // ── crm_migration_runs (fake) ─────────────────────────────────────────────
  async startMigrationRun({ source, counters, checksum, notes }) {
    const id = `run_${++this._runIdSeq}`;
    this.migrationRuns.set(id, {
      id, migration_type: "redis_to_supabase", status: "running", source, counters, checksum, notes,
      started_at: new Date().toISOString(), completed_at: null,
    });
    return id;
  }

  async getMigrationRun(id) {
    const run = this.migrationRuns.get(id);
    if (!run) throw new Error(`Falha ao ler crm_migration_runs: run ${id} não encontrado`);
    return structuredClone(run);
  }

  async updateMigrationRunProgress(id, { counters, checksum }) {
    const run = this.migrationRuns.get(id);
    if (!run || run.status !== "running") {
      throw new Error(`Falha ao atualizar progresso de crm_migration_runs: run ${id} não está running`);
    }
    run.counters = structuredClone(counters);
    if (checksum) run.checksum = checksum;
  }

  async finishMigrationRun(id, { status, counters, checksum, notes }) {
    const run = this.migrationRuns.get(id);
    if (!run) throw new Error(`Falha ao finalizar crm_migration_runs: run ${id} não encontrado`);
    run.status = status;
    run.counters = structuredClone(counters);
    run.checksum = checksum;
    run.notes = notes;
    run.completed_at = new Date().toISOString();
  }

  // ── upsert condicional genérico (mesma regra das 5+1 RPCs reais) ─────────
  #upsert(table, keyOf, payload, shadowRevision, historical) {
    const map = this.tables[table];
    const key = keyOf(payload);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, structuredClone({ ...payload, shadow_revision: shadowRevision }));
      return "applied";
    }
    const currentRevision = existing.shadow_revision || 0;
    const eligible = shadowRevision > currentRevision
      || (historical && shadowRevision === 0 && currentRevision === 0);
    if (!eligible) return "stale_ignored";
    map.set(key, structuredClone({ ...payload, shadow_revision: shadowRevision }));
    return "applied";
  }

  // Interface real usada por lib/crm-shadow-write (outbox runner/reconciler
  // de outbox) — entityType SINGULAR ("customer","conversation","message",
  // "pipeline","feedback","setting"), diferente das lanes do migrador
  // (que chamam upsertCustomer/upsertConversation/... diretamente).
  async writeShadowEntity(entityType, payload, shadowRevision) {
    return this.#writeEntity(entityType, payload, shadowRevision, false);
  }

  async writeHistoricalEntity(entityType, payload, shadowRevision) {
    return this.#writeEntity(entityType, payload, shadowRevision, true);
  }

  #writeEntity(entityType, payload, shadowRevision, historical) {
    const mapping = ENTITY_TYPE_MAP[entityType];
    if (!mapping) throw new Error(`Entidade shadow não suportada (fake): ${entityType}`);
    const status = this.#upsert(mapping.table, mapping.keyOf, payload, shadowRevision, historical);
    return { status };
  }

  async messageCreatedAtByIds(ids) {
    const found = new Map();
    for (const id of ids) {
      const row = this.tables.messages.get(id);
      if (row) found.set(id, row.created_at ?? null);
    }
    return found;
  }

  // Leitura completa por tabela física (equivalente ao readAllRows real).
  async readAllRows(table, columns) {
    const logical = { crm_customers: "customers", crm_conversations: "conversations", crm_feedback: "feedbackRows",
      crm_messages: "messages", crm_pipeline_order: "pipelineRows" }[table];
    const rows = [...this.tables[logical].values()]
      .map((row) => Object.fromEntries(columns.map((column) => {
        const alias = /^(w+):(w+)->>(w+)$/.exec(column);
        if (alias) return [alias[1], structuredClone(row[alias[2]]?.[alias[3]] ?? null)];
        return [column, structuredClone(row[column] ?? null)];
      })))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return { rows, pages: 1, count_before: rows.length, count_after: rows.length };
  }

  async upsertCustomer(customer) {
    const status = this.#upsert("customers", keyOfCustomer, customer, customer.shadow_revision ?? 0, true);
    return { id: customer.id, status };
  }

  async upsertConversation(conversation) {
    const status = this.#upsert("conversations", keyOfConversation, conversation, conversation.shadow_revision ?? 0, true);
    return { id: conversation.id, status };
  }

  async upsertSetting(setting) {
    const status = this.#upsert("settings", keyOfSetting, setting, setting.shadow_revision ?? 0, false);
    return { key: setting.key, status };
  }

  async upsertFeedback(feedback) {
    const status = this.#upsert("feedbackRows", keyOfFeedback, feedback, feedback.shadow_revision ?? 0, true);
    return { id: feedback.id, status };
  }

  async upsertMessages(messages) {
    const results = messages.map((m) => this.#upsert("messages", keyOfMessage, m, m.shadow_revision ?? 0, true));
    return summarize(results);
  }

  async classifyMessages(messages) {
    const rows = [...this.tables.messages.values()];
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const rowsBySlot = new Map();
    for (const r of rows) {
      if (!Number.isInteger(r.legacy_history_index)) continue;
      const key = slotKey(r.conversation_id, r.legacy_history_index);
      rowsBySlot.set(key, [...(rowsBySlot.get(key) || []), r]);
    }
    return messages.map((m) => ({ id: m.id, ...classifyMessageWrite(m, { rowById, rowsBySlot, rowByMeta: new Map(rows.filter((r) => r.meta_message_id).map((r) => [r.meta_message_id, r])) }) }));
  }

  async readRowByKey(table, keyColumn, key) {
    const logical = { crm_customers: "customers", crm_conversations: "conversations", crm_messages: "messages" }[table];
    const found = [...this.tables[logical].values()].filter((row) => row[keyColumn] === key);
    return found.length === 1 ? structuredClone(found[0]) : null;
  }

  async assessHeldMessages(messages) {
    const rows = [...this.tables.messages.values()].map((r) => ({ ...r, raw_created_at: r.raw_payload?.createdAt ?? null }));
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const rowsBySlot = new Map();
    for (const r of rows) {
      if (!Number.isInteger(r.legacy_history_index)) continue;
      const key = slotKey(r.conversation_id, r.legacy_history_index);
      rowsBySlot.set(key, [...(rowsBySlot.get(key) || []), r]);
    }
    const rowByMeta = new Map(rows.filter((r) => r.meta_message_id).map((r) => [r.meta_message_id, r]));
    return messages.map((m) => ({ id: m.id, ...assessHeldDistinctness(m, { rowById, rowsBySlot, rowByMeta }) }));
  }

  async insertDistinctMessages(messages) {
    const assessed = await this.assessHeldMessages(messages);
    const byId = new Map(messages.map((m) => [m.id, m]));
    let inserted = 0; let already = assessed.filter((x) => x.kind === "IDEMPOTENT_REAPPLY").length;
    for (const a of assessed.filter((x) => x.proven_distinct)) {
      if (this.tables.messages.has(a.id)) { already += 1; continue; }
      this.tables.messages.set(a.id, { ...structuredClone(byId.get(a.id)), shadow_revision: 0 }); inserted += 1;
    }
    return { inserted, already_present: already, refused: assessed.filter((x) => !x.proven_distinct && x.kind !== "IDEMPOTENT_REAPPLY").map((x) => ({ id: x.id, reason: x.reason, kind: x.kind })) };
  }

  // Emula a via guardada do SupabaseCrmStore real (mesmas funções puras de identidade).
  async upsertMessagesGuarded(messages) {
    const rows = [...this.tables.messages.values()];
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const rowsBySlot = new Map();
    for (const r of rows) {
      if (!Number.isInteger(r.legacy_history_index)) continue;
      const key = slotKey(r.conversation_id, r.legacy_history_index);
      rowsBySlot.set(key, [...(rowsBySlot.get(key) || []), r]);
    }
    const classes = messages.map((m) => ({ id: m.id, ...classifyMessageWrite(m, { rowById, rowsBySlot, rowByMeta: new Map(rows.filter((r) => r.meta_message_id).map((r) => [r.meta_message_id, r])) }) }));
    const held = classes.filter((c) => isHeldKind(c.kind)).map((c) => ({ id: c.id, kind: c.kind, reason: c.reason }));
    const heldIds = new Set(held.map((h) => h.id));
    const summary = await this.upsertMessages(messages.filter((m) => !heldIds.has(m.id)));
    return { ...summary, held, kinds: summarizeKinds(classes) };
  }

  async upsertPipelineOrder(rows) {
    const results = rows.map((r) => this.#upsert("pipelineRows", keyOfPipeline, r, r.shadow_revision ?? 0, true));
    return summarize(results);
  }

  // ── helpers de leitura para reconciliador/catch-up/testes ────────────────
  getRow(table, key) {
    const row = this.tables[table].get(key);
    return row ? structuredClone(row) : null;
  }

  allRows(table) {
    return [...this.tables[table].values()].map((row) => structuredClone(row));
  }
}

function summarize(statuses) {
  return statuses.reduce((summary, status) => {
    if (status === "applied") summary.applied += 1;
    else if (status === "stale_ignored") summary.staleIgnored += 1;
    else summary.other += 1;
    return summary;
  }, { applied: 0, staleIgnored: 0, other: 0 });
}
