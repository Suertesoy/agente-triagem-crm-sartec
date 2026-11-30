import { getSupabaseCrmClient } from "../supabase-server.js";
import { assessHeldDistinctness, classifyMessageWrite, isHeldKind, slotKey, summarizeKinds } from "./message-identity.js";

function throwIfError(context, error) {
  if (error) throw new Error(`${context}: ${error.message}`);
}

const SHADOW_RPCS = {
  customer: "crm_shadow_upsert_customer",
  conversation: "crm_shadow_upsert_conversation",
  message: "crm_shadow_upsert_message",
  pipeline: "crm_shadow_upsert_pipeline_order",
  setting: "crm_shadow_upsert_setting",
  feedback: "crm_shadow_upsert_feedback",
};

// Colunas reais de crm_messages que o INSERT próprio pode enviar (nada além disso vai ao PostgREST).
const MESSAGE_COLUMNS = ["id", "conversation_id", "direction", "role", "source", "message_type", "content", "content_json", "meta_message_id",
  "reply_to_meta_message_id", "reply_to_from", "sent_by_human", "attendant_id", "attendant_external_id", "attendant_name", "media_type",
  "media_mime_type", "media_filename", "media_storage_key", "media_storage_provider", "media_storage_failed", "media_deleted",
  "media_unavailable", "transcription", "transcription_error", "delivery_status", "delivery_status_at", "delivery_error", "template_type",
  "template_name", "template_label", "template_text", "sent_by_template", "reactions", "raw_payload", "created_at", "legacy_history_index",
  "legacy_payload_hash"];

function summarizeStatuses(results) {
  return results.reduce((summary, result) => {
    if (result.status === "applied") summary.applied += 1;
    else if (result.status === "stale_ignored") summary.staleIgnored += 1;
    else summary.other += 1;
    return summary;
  }, { applied: 0, staleIgnored: 0, other: 0 });
}

async function resolveRpc(client, rpc, args, signal) {
  let request = client.rpc(rpc, args);
  if (signal && typeof request?.abortSignal === "function") request = request.abortSignal(signal);
  return request;
}

export class SupabaseCrmStore {
  constructor(client = getSupabaseCrmClient()) {
    this.client = client;
  }

  async startMigrationRun({ source, counters, checksum, notes }) {
    const { data, error } = await this.client
      .from("crm_migration_runs")
      .insert({
        migration_type: "redis_to_supabase",
        source,
        status: "running",
        counters,
        checksum,
        notes,
        started_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    throwIfError("Falha ao iniciar crm_migration_runs", error);
    return data.id;
  }

  // Gate D — leitura/atualização de progresso para resume. Não é uma tabela
  // nova: crm_migration_runs.counters já é jsonb livre desde a fundação
  // original; o checkpoint vive como uma subchave dentro dele
  // (counters.checkpoint), sem exigir nenhuma migration.
  async getMigrationRun(id) {
    const { data, error } = await this.client
      .from("crm_migration_runs")
      .select("id, migration_type, status, counters, checksum, source, notes, started_at, completed_at")
      .eq("id", id)
      .single();
    throwIfError("Falha ao ler crm_migration_runs", error);
    return data;
  }

  async updateMigrationRunProgress(id, { counters, checksum }) {
    const { error } = await this.client
      .from("crm_migration_runs")
      .update({ counters, ...(checksum ? { checksum } : {}) })
      .eq("id", id)
      .eq("status", "running");
    throwIfError("Falha ao atualizar progresso de crm_migration_runs", error);
  }

  async finishMigrationRun(id, { status, counters, checksum, notes }) {
    const { error } = await this.client
      .from("crm_migration_runs")
      .update({
        status,
        counters,
        checksum,
        notes,
        completed_at: new Date().toISOString(),
      })
      .eq("id", id);
    throwIfError("Falha ao finalizar crm_migration_runs", error);
  }

  // Gate F (retention-audit) — SOMENTE LEITURA: created_at de mensagens por id,
  // para as checkpointadas que já não existem na origem. Devolve Map id → ISO|null;
  // ids não encontrados simplesmente não aparecem no Map.
  async messageCreatedAtByIds(ids, chunkSize = 100) {
    const found = new Map();
    for (let index = 0; index < ids.length; index += chunkSize) {
      const chunk = ids.slice(index, index + chunkSize);
      const { data, error } = await this.client.from("crm_messages").select("id, created_at").in("id", chunk);
      throwIfError("Falha ao ler crm_messages", error);
      for (const row of data || []) found.set(row.id, row.created_at ?? null);
    }
    return found;
  }

  // Gate F (reconcile-audit / catchup-dry-run) — SOMENTE LEITURA.
  // Paginação completa por keyset em `id` (não depende do limite de 1000 linhas
  // do PostgREST: avança pelo último id recebido e só para numa página vazia).
  // `partitions` (1, 2, 4, 8 ou 16) divide o espaço de uuid em faixas DISJUNTAS e
  // exaustivas pelo 1º dígito hexadecimal; cada faixa é paginada por keyset e
  // no máximo `concurrency` faixas leem ao mesmo tempo. As contagens exatas
  // (head) antes/depois só EXPÕEM mudança durante a leitura — a identidade é
  // sempre comparada por chave, nunca por contagem.
  async readAllRows(table, columns, { pageSize = 1000, maxPages = 200, partitions = 1, concurrency = 4 } = {}) {
    if (![1, 2, 4, 8, 16].includes(partitions)) throw new Error("partitions deve ser 1, 2, 4, 8 ou 16");
    const countRows = async () => {
      const { count, error } = await this.client.from(table).select("id", { count: "exact", head: true });
      throwIfError(`Falha ao contar ${table}`, error);
      return count;
    };
    const bound = (digit) => `${digit.toString(16)}0000000-0000-0000-0000-000000000000`;
    const step = 16 / partitions;
    const readRange = async (index) => {
      const lower = index === 0 ? null : bound(index * step);
      const upper = index === partitions - 1 ? null : bound((index + 1) * step);
      const rows = [];
      let last = null;
      let pages = 0;
      for (;;) {
        if (pages >= maxPages) throw new Error(`Leitura de ${table} excedeu ${maxPages} páginas`);
        let query = this.client.from(table).select(columns.join(",")).order("id", { ascending: true }).limit(pageSize);
        if (last !== null) query = query.gt("id", last);
        else if (lower !== null) query = query.gte("id", lower);
        if (upper !== null) query = query.lt("id", upper);
        const { data, error } = await query;
        throwIfError(`Falha ao ler ${table}`, error);
        pages += 1;
        if (!data || data.length === 0) break;
        rows.push(...data);
        last = data[data.length - 1].id;
      }
      return { rows, pages };
    };
    const countBefore = await countRows();
    const results = new Array(partitions);
    let next = 0;
    const worker = async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= partitions) return;
        results[index] = await readRange(index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, partitions) }, worker));
    const rows = results.flatMap((result) => result.rows);
    const pages = results.reduce((total, result) => total + result.pages, 0);
    const countAfter = await countRows();
    return { rows, pages, partitions, count_before: countBefore, count_after: countAfter };
  }

  async upsertCustomer(customer) {
    const result = await this.writeHistoricalEntity("customer", customer, customer.shadow_revision ?? 0);
    return { id: customer.id, ...result };
  }

  async upsertConversation(conversation) {
    const result = await this.writeHistoricalEntity("conversation", conversation, conversation.shadow_revision ?? 0);
    return { id: conversation.id, ...result };
  }

  async upsertMessages(messages, chunkSize = 200) {
    const results = [];
    for (let index = 0; index < messages.length; index += chunkSize) {
      const chunk = messages.slice(index, index + chunkSize);
      results.push(...await Promise.all(chunk.map((message) => this.writeHistoricalEntity(
        "message",
        message,
        message.shadow_revision ?? 0
      ))));
    }
    return summarizeStatuses(results);
  }

  // Gate F: leitura das linhas do alvo que podem colidir com um lote de mensagens: por id e por
  // (conversation_id, legacy_history_index). Keyset por id (não depende do teto de 1000 do PostgREST).
  async readMessageIdentities(messages, { idChunk = 100, convChunk = 40, pageSize = 1000 } = {}) {
    const columns = "id, conversation_id, legacy_history_index, meta_message_id, role, content, content_json, created_at, shadow_revision, raw_created_at:raw_payload->>createdAt";
    const rowById = new Map();
    const rowByMeta = new Map();
    const rowsBySlot = new Map();
    const remember = (row) => {
      rowById.set(row.id, row);
      if (row.meta_message_id) rowByMeta.set(row.meta_message_id, row);
      if (Number.isInteger(row.legacy_history_index)) {
        const key = slotKey(row.conversation_id, row.legacy_history_index);
        const list = rowsBySlot.get(key) || [];
        if (!list.some((x) => x.id === row.id)) list.push(row);
        rowsBySlot.set(key, list);
      }
    };
    const ids = [...new Set(messages.map((m) => m.id))];
    for (let i = 0; i < ids.length; i += idChunk) {
      const { data, error } = await this.client.from("crm_messages").select(columns).in("id", ids.slice(i, i + idChunk));
      throwIfError("Falha ao ler crm_messages por id", error);
      for (const row of data || []) remember(row);
    }
    const metaIds = [...new Set(messages.map((m) => m.meta_message_id).filter(Boolean))];
    for (let i = 0; i < metaIds.length; i += idChunk) {
      const { data, error } = await this.client.from("crm_messages").select(columns).in("meta_message_id", metaIds.slice(i, i + idChunk));
      throwIfError("Falha ao ler crm_messages por Meta ID", error);
      for (const row of data || []) remember(row);
    }
    const byConv = new Map();
    for (const m of messages) {
      if (!Number.isInteger(m.legacy_history_index)) continue;
      if (!byConv.has(m.conversation_id)) byConv.set(m.conversation_id, new Set());
      byConv.get(m.conversation_id).add(m.legacy_history_index);
    }
    const convIds = [...byConv.keys()];
    for (let i = 0; i < convIds.length; i += convChunk) {
      const chunk = convIds.slice(i, i + convChunk);
      const idxs = [...new Set(chunk.flatMap((c) => [...byConv.get(c)]))];
      let last = null;
      for (let page = 0; page < 200; page += 1) {
        let query = this.client.from("crm_messages").select(columns)
          .in("conversation_id", chunk).in("legacy_history_index", idxs).order("id", { ascending: true }).limit(pageSize);
        if (last !== null) query = query.gt("id", last);
        const { data, error } = await query;
        throwIfError("Falha ao ler crm_messages por posição", error);
        if (!data || data.length === 0) break;
        for (const row of data) remember(row);
        last = data[data.length - 1].id;
        if (data.length < pageSize) break;
      }
    }
    return { rowById, rowsBySlot, rowByMeta };
  }

  // Classificação SOMENTE LEITURA de um lote (não escreve nada).
  async classifyMessages(messages) {
    const lookup = await this.readMessageIdentities(messages);
    return messages.map((message) => ({ id: message.id, ...classifyMessageWrite(message, lookup) }));
  }

  // Leitura de UMA linha por chave natural (re-leitura imediatamente antes de uma escrita CAS). null se não houver exatamente uma.
  async readRowByKey(table, keyColumn, key, columns) {
    const { data, error } = await this.client.from(table).select(columns.join(",")).eq(keyColumn, key).limit(2);
    throwIfError(`Falha ao reler ${table}`, error);
    return data && data.length === 1 ? data[0] : null;
  }

  // Avaliação SOMENTE LEITURA de distinção das retidas (ver assessHeldDistinctness).
  async assessHeldMessages(messages) {
    const lookup = await this.readMessageIdentities(messages);
    return messages.map((message) => ({ id: message.id, ...assessHeldDistinctness(message, lookup) }));
  }

  // Catch-up das mensagens RETIDAS por colisão de posição: INSERT puro (ON CONFLICT (id) DO NOTHING) de quem é
  // PROVADAMENTE outra mensagem, reavaliado contra o alvo ATUAL imediatamente antes. Nunca atualiza nem promove:
  // as linhas históricas não são tocadas. Qualquer dúvida => não insere e devolve o motivo.
  async insertDistinctMessages(messages, { maxMessages = 10 } = {}) {
    if (messages.length > maxMessages) throw new Error("BATCH_EXCEEDS_LIMIT");
    const assessed = await this.assessHeldMessages(messages);
    const byId = new Map(messages.map((m) => [m.id, m]));
    const ok = assessed.filter((a) => a.proven_distinct);
    const already = assessed.filter((a) => a.kind === "IDEMPOTENT_REAPPLY").length; // mesma linha já presente: nada a fazer
    const refused = assessed.filter((a) => !a.proven_distinct && a.kind !== "IDEMPOTENT_REAPPLY").map((a) => ({ id: a.id, reason: a.reason, kind: a.kind }));
    const results = [];
    for (const entry of ok) {
      const message = byId.get(entry.id);
      const { data, error } = await this.client.from("crm_messages")
        .upsert({ ...Object.fromEntries(MESSAGE_COLUMNS.filter((c) => message[c] !== undefined).map((c) => [c, message[c]])), shadow_revision: 0 }, { onConflict: "id", ignoreDuplicates: true }).select("id");
      throwIfError("Falha ao inserir mensagem distinta", error);
      results.push({ id: entry.id, inserted: Array.isArray(data) && data.length === 1 });
    }
    return { inserted: results.filter((r) => r.inserted).length, already_present: already + results.filter((r) => !r.inserted).length, refused };
  }

  // Escrita guardada (fail-closed): reclassifica o lote contra o alvo ATUAL e só envia ao RPC o que não
  // pode sobrescrever outra mensagem. Retidos NÃO são enviados e voltam em `held`; o chamador não pode
  // checkpointá-los. Defesa em profundidade: se o RPC (com a guarda instalada) devolver
  // identity_conflict ou duplicate_requires_reconciliation, o item também vira retido.
  async upsertMessagesGuarded(messages, chunkSize = 200) {
    const classes = await this.classifyMessages(messages);
    const heldById = new Map(classes.filter((c) => isHeldKind(c.kind)).map((c) => [c.id, c]));
    const sendable = messages.filter((m) => !heldById.has(m.id));
    const summary = { applied: 0, staleIgnored: 0, other: 0 };
    const held = [...heldById.values()].map((c) => ({ id: c.id, kind: c.kind, reason: c.reason }));
    for (let index = 0; index < sendable.length; index += chunkSize) {
      const chunk = sendable.slice(index, index + chunkSize);
      const results = await Promise.all(chunk.map(async (message) => ({
        message, ...(await this.writeHistoricalEntity("message", message, message.shadow_revision ?? 0)),
      })));
      for (const { message, status } of results) {
        if (status === "applied") summary.applied += 1;
        else if (status === "stale_ignored") summary.staleIgnored += 1;
        else if (status === "identity_conflict" || status === "duplicate_requires_reconciliation") {
          held.push({ id: message.id, kind: "HELD_BY_RPC_GUARD", reason: status });
        } else summary.other += 1;
      }
    }
    return { ...summary, held, kinds: summarizeKinds(classes) };
  }

  async upsertPipelineOrder(rows) {
    const results = await Promise.all(rows.map((row) => this.writeHistoricalEntity(
      "pipeline",
      row,
      row.shadow_revision ?? 0
    )));
    return summarizeStatuses(results);
  }

  async upsertSetting(setting) {
    return this.writeShadowEntity("setting", setting, setting.shadow_revision ?? 0);
  }

  async upsertFeedback(feedback) {
    const result = await this.writeHistoricalEntity("feedback", feedback, feedback.shadow_revision ?? 0);
    return { id: feedback.id, ...result };
  }

  async writeShadowEntity(entityType, payload, shadowRevision, { signal } = {}) {
    return this.#writeEntity(entityType, payload, shadowRevision, false, signal);
  }

  async writeHistoricalEntity(entityType, payload, shadowRevision, { signal } = {}) {
    return this.#writeEntity(entityType, payload, shadowRevision, true, signal);
  }

  async #writeEntity(entityType, payload, shadowRevision, historical, signal) {
    const rpc = SHADOW_RPCS[entityType];
    if (!rpc) throw new Error(`Entidade shadow não suportada: ${entityType}`);
    const { data, error } = await resolveRpc(this.client, rpc, {
      p_payload: payload,
      p_shadow_revision: shadowRevision,
      p_historical: historical,
    }, signal);
    throwIfError(`Falha no RPC ${rpc}`, error);
    const status = Array.isArray(data) ? data[0]?.status || data[0] : data?.status || data;
    if (!status) throw new Error(`RPC ${rpc} retornou resposta vazia`);
    return { status };
  }
}
