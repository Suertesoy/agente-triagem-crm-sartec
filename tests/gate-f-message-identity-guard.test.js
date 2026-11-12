// Gate F — guarda de identidade de mensagens na CAMADA DA APLICAÇÃO (lib/crm-store/message-identity.js +
// SupabaseCrmStore.upsertMessagesGuarded + commitPlanResumable). Cliente Supabase FALSO que emula o RPC ATUAL
// (sem guarda, com a promoção destrutiva de 11/11/2026): prova que a escrita destrutiva é impedida mesmo se uma
// colisão não tiver sido detectada antes, e que nenhum checkpoint avança para item retido.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SupabaseCrmStore } from "../lib/crm-store/supabase-store.js";
import {
  MESSAGE_WRITE_KINDS as K, classifyMessageWrite, sameMessageIdentity, slotKey,
} from "../lib/crm-store/message-identity.js";
import { commitPlanResumable, createCheckpointState } from "../scripts/migrate-redis-to-supabase.js";

const CONV = "00000000-0000-4000-8000-000000000002";
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const oldRow = (over = {}) => ({
  id: id(1), conversation_id: CONV, direction: "inbound", role: "user", content: "mensagem ANTIGA", content_json: null,
  meta_message_id: null, legacy_history_index: 9, legacy_payload_hash: "hash-old", created_at: "2026-07-02T17:33:39.686Z",
  raw_payload: { marcador: "antigo" }, shadow_revision: 0, ...over,
});
const incoming = (over = {}) => ({
  id: id(100), conversation_id: CONV, direction: "inbound", role: "user", content: "mensagem nova", content_json: null,
  meta_message_id: "wamid.NEW", legacy_history_index: 9, legacy_payload_hash: "hash-new",
  created_at: "2026-11-05T13:32:54.568Z", raw_payload: { marcador: "novo" }, shadow_revision: 0, ...over,
});

// Cliente falso: tabela crm_messages em memória + RPC que reproduz o comportamento ATUAL (promoção destrutiva).
function fakeClient(rows) {
  const rpcCalls = [];
  const client = {
    rpcCalls,
    rows,
    from() {
      const state = { ins: [], gt: null, limit: Infinity };
      const builder = {
        select() { return builder; },
        in(col, vals) { state.ins.push([col, new Set(vals)]); return builder; },
        order() { return builder; },
        limit(n) { state.limit = n; return builder; },
        gt(_c, v) { state.gt = v; return builder; },
        then(resolve) {
          const data = rows
            .filter((r) => state.ins.every(([col, set]) => set.has(r[col])) && (state.gt === null || r.id > state.gt))
            .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, state.limit).map((r) => structuredClone(r));
          resolve({ data, error: null });
        },
      };
      return builder;
    },
    rpc(name, { p_payload: p, p_shadow_revision: revision, p_historical: historical }) {
      rpcCalls.push(p.id);
      const run = () => {
        if (p.meta_message_id && p.legacy_history_index !== null && p.legacy_history_index !== undefined) {
          const legacy = rows.find((r) => r.conversation_id === p.conversation_id && r.legacy_history_index === p.legacy_history_index && !r.meta_message_id);
          const target = rows.find((r) => r.id === p.id);
          if (legacy && target) return "identity_conflict";
          if (legacy) legacy.id = p.id; // promoção SEM prova de identidade (RPC atual)
        }
        const existing = rows.find((r) => r.id === p.id);
        if (p.meta_message_id && rows.some((r) => r.meta_message_id === p.meta_message_id && r.id !== p.id)) throw new Error("duplicate key value violates unique constraint crm_messages_meta_message_id_uidx");
        if (!existing) { rows.push(structuredClone({ ...p, shadow_revision: revision })); return "applied"; }
        if (revision > existing.shadow_revision || (historical && revision === 0 && existing.shadow_revision === 0)) {
          Object.assign(existing, structuredClone(p), { created_at: existing.created_at ?? p.created_at, shadow_revision: revision });
          return "applied";
        }
        return "stale_ignored";
      };
      return Promise.resolve({ data: run(), error: null });
    },
  };
  return client;
}
const storeWith = (rows) => {
  const client = fakeClient(rows);
  return { store: new SupabaseCrmStore(client), client };
};

test("identidade: mesmo role+conteúdo+created_at; created_at nulo só vale nos dois lados", () => {
  assert.equal(sameMessageIdentity(oldRow(), incoming({ content: "mensagem ANTIGA", created_at: "2026-07-02T17:33:39.686Z" })), true);
  assert.equal(sameMessageIdentity(oldRow(), incoming()), false);
  assert.equal(sameMessageIdentity(oldRow({ created_at: null }), incoming({ content: "mensagem ANTIGA", created_at: null })), true);
  assert.equal(sameMessageIdentity(oldRow({ created_at: null }), incoming({ content: "mensagem ANTIGA" })), false);
  assert.equal(sameMessageIdentity(oldRow({ content: "" }), incoming({ content: null, created_at: "2026-07-02T17:33:39.686Z" })), true);
});

test("classificação: posição livre, coexistência, promoção provada, colisões retidas", () => {
  const lookup = (rows) => ({
    rowById: new Map(rows.map((r) => [r.id, r])),
    rowsBySlot: rows.reduce((m, r) => m.set(slotKey(r.conversation_id, r.legacy_history_index), [...(m.get(slotKey(r.conversation_id, r.legacy_history_index)) || []), r]), new Map()),
  });
  assert.equal(classifyMessageWrite(incoming(), lookup([])).kind, K.SAFE_INSERT);
  assert.equal(classifyMessageWrite(incoming(), lookup([oldRow()])).kind, K.HELD_SLOT_COLLISION);
  assert.equal(classifyMessageWrite(incoming(), lookup([oldRow({ meta_message_id: "wamid.OLD" })])).kind, K.SLOT_SHARED_COEXIST);
  assert.equal(classifyMessageWrite(incoming({ meta_message_id: null }), lookup([oldRow()])).kind, K.SLOT_SHARED_COEXIST);
  assert.equal(classifyMessageWrite(incoming({ content: "mensagem ANTIGA", created_at: "2026-07-02T17:33:39.686Z" }), lookup([oldRow()])).kind, K.PROMOTION_PROVEN);
  assert.equal(classifyMessageWrite(incoming({ id: id(1), meta_message_id: null }), lookup([oldRow()])).kind, K.HELD_ID_CONFLICT);
  assert.equal(classifyMessageWrite(incoming({ id: id(1), meta_message_id: null, content: "mensagem ANTIGA", created_at: "2026-07-02T17:33:39.686Z" }), lookup([oldRow()])).kind, K.IDEMPOTENT_REAPPLY);
});

test("1) colisão com histórica SEM Meta ID: retida, RPC NUNCA chamado para ela, antiga idêntica (id, conteúdo, created_at)", async () => {
  const { store, client } = storeWith([oldRow()]);
  const before = structuredClone(client.rows);
  const result = await store.upsertMessagesGuarded([incoming()]);
  assert.deepEqual(result.held.map((h) => h.kind), [K.HELD_SLOT_COLLISION]);
  assert.equal(result.applied, 0);
  assert.deepEqual(client.rpcCalls, []);
  assert.deepEqual(client.rows, before);
});

test("1b) o RPC atual SEM a guarda realmente destruiria a antiga (controle do teste)", async () => {
  const { store, client } = storeWith([oldRow()]);
  await store.writeHistoricalEntity("message", incoming(), 0); // via direta, sem a guarda
  assert.equal(client.rows.some((r) => r.id === id(1)), false);
  assert.equal(client.rows[0].content, "mensagem nova");
});

test("2) colisão com histórica COM Meta ID: coexistem, a antiga não muda", async () => {
  const { store, client } = storeWith([oldRow({ meta_message_id: "wamid.OLD" })]);
  const before = structuredClone(client.rows[0]);
  const result = await store.upsertMessagesGuarded([incoming()]);
  assert.equal(result.applied, 1);
  assert.deepEqual(result.held, []);
  assert.deepEqual(client.rows.find((r) => r.id === id(1)), before);
  assert.equal(client.rows.length, 2);
});

test("3) retomada idempotente: reenviar a mesma mensagem não duplica nem retém", async () => {
  const { store, client } = storeWith([]);
  assert.equal((await store.upsertMessagesGuarded([incoming()])).applied, 1);
  const first = structuredClone(client.rows);
  const again = await store.upsertMessagesGuarded([incoming()]);
  assert.equal(again.applied, 1);
  assert.deepEqual(again.held, []);
  assert.deepEqual(client.rows, first);
});

test("4/5) exclusivas do Supabase e identidade+created_at das antigas preservados num lote misto", async () => {
  const rows = [oldRow(), oldRow({ id: id(2), legacy_history_index: 3, content: "só no Supabase" }), oldRow({ id: id(3), legacy_history_index: 4, meta_message_id: "wamid.X", content: "só no Supabase 2" })];
  const { store, client } = storeWith(rows);
  const before = structuredClone(client.rows);
  const result = await store.upsertMessagesGuarded([
    incoming(), // colide com id(1)
    incoming({ id: id(101), meta_message_id: "wamid.N2", legacy_history_index: 20 }), // livre
    incoming({ id: id(102), meta_message_id: "wamid.N3", legacy_history_index: 4 }), // coexiste com Meta
  ]);
  assert.equal(result.applied, 2);
  assert.deepEqual(result.held.map((h) => h.id), [id(100)]);
  for (const prev of before) assert.deepEqual(client.rows.find((r) => r.id === prev.id), prev);
  assert.equal(client.rows.length, 5);
});

test("RPC com a guarda instalada devolvendo identity_conflict também retém (defesa em profundidade)", async () => {
  const { store, client } = storeWith([]);
  client.rpc = () => Promise.resolve({ data: "identity_conflict", error: null });
  const result = await store.upsertMessagesGuarded([incoming()]);
  assert.equal(result.applied, 0);
  assert.equal(result.other, 0);
  assert.deepEqual(result.held.map((h) => h.kind), ["HELD_BY_RPC_GUARD"]);
});

test("6) checkpoint: item retido por colisão NÃO entra no checkpoint; os demais entram; nada é marcado indevidamente", async () => {
  const { store, client } = storeWith([oldRow()]);
  const progress = [];
  store.updateMigrationRunProgress = async (_id, payload) => { progress.push(payload.counters.checkpoint.messages.slice()); };
  store.finishMigrationRun = async () => {};
  const messages = [incoming(), incoming({ id: id(101), meta_message_id: "wamid.N2", legacy_history_index: 20 })];
  const plan = {
    customers: [], conversations: [], feedbackRows: [], pipelineRows: [], messages,
    report: { counters: { shadowApplied: {}, shadowStaleIgnored: {} } },
  };
  const checkpoint = createCheckpointState();
  const result = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId: "run", checkpoint, batchSize: 100, maxBatches: 5 });
  assert.deepEqual([...result.checkpoint.messages], [id(101)]);
  assert.deepEqual(progress.at(-1), [id(101)]);
  assert.deepEqual(result.held.map((h) => [h.lane, h.id, h.kind]), [["messages", id(100), K.HELD_SLOT_COLLISION]]);
  assert.equal(client.rows.find((r) => r.id === id(1)).content, "mensagem ANTIGA");
  // Retomada: o retido continua pendente e continua retido (não é reescrito, não vira "feito").
  const again = await commitPlanResumable(plan, { store, supabaseEnabled: true, runId: "run", checkpoint: createCheckpointState({ messages: [id(101)] }), batchSize: 100, maxBatches: 5 });
  assert.deepEqual([...again.checkpoint.messages], [id(101)]);
  assert.equal(again.held.length, 1);
});

test("store sem a via guardada: escrita de mensagens é RECUSADA (fail-closed)", async () => {
  const legacyStore = { updateMigrationRunProgress: async () => {}, finishMigrationRun: async () => {}, upsertMessages: async () => ({ applied: 1, staleIgnored: 0, other: 0 }) };
  const plan = { customers: [], conversations: [], feedbackRows: [], pipelineRows: [], messages: [incoming()], report: { counters: { shadowApplied: {}, shadowStaleIgnored: {} } } };
  await assert.rejects(() => commitPlanResumable(plan, { store: legacyStore, supabaseEnabled: true, runId: "r", checkpoint: createCheckpointState(), batchSize: 10, maxBatches: 1 }), /guarda de identidade obrigatória/);
});

test("Meta ID já pertencente a outra linha: retido sem enviar ao RPC (evita violação do índice único)", async () => {
  const { store, client } = storeWith([oldRow({ id: id(7), meta_message_id: "wamid.DUP", legacy_history_index: 2 })]);
  const result = await store.upsertMessagesGuarded([incoming({ meta_message_id: "wamid.DUP", legacy_history_index: 30 })]);
  assert.deepEqual(result.held.map((h) => h.kind), [K.HELD_META_ID_CONFLICT]);
  assert.deepEqual(client.rpcCalls, []);
});

test("15 casos 'posição ocupada por mensagem com Meta ID': todos escritos, sem retidos, sem violar constraints, antigas intactas", async () => {
  const olds = Array.from({ length: 15 }, (_, i) => oldRow({ id: id(300 + i), meta_message_id: `wamid.OLD${i}`, legacy_history_index: 5, content: `antiga ${i}`, created_at: `2026-07-${String(10 + i).padStart(2, "0")}T10:00:00Z` }));
  const { store, client } = storeWith(olds);
  const before = structuredClone(client.rows);
  const news = Array.from({ length: 15 }, (_, i) => incoming({ id: id(400 + i), meta_message_id: `wamid.NEW${i}`, legacy_history_index: 5, content: `nova ${i}` }));
  const result = await store.upsertMessagesGuarded(news);
  assert.equal(result.applied, 15);
  assert.deepEqual(result.held, []);
  assert.equal(result.kinds[K.SLOT_SHARED_COEXIST], 15);
  for (const prev of before) assert.deepEqual(client.rows.find((r) => r.id === prev.id), prev);
});
