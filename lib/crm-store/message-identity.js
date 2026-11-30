// Guarda de identidade de mensagens (Gate F). Função PURA, sem I/O.
//
// Incidente de 11/11/2026: duas mensagens novas com Meta ID caíram na mesma posição
// (conversation_id, legacy_history_index) de mensagens antigas sem Meta ID e o RPC
// `crm_shadow_upsert_message` as "promoveu" (trocou o id e regravou o conteúdo) sem provar que
// eram a mesma mensagem. O histórico do Redis encolhe (novo ciclo) e volta a crescer, então a
// posição é REUSADA por mensagens diferentes. Posição igual NUNCA é prova de identidade.
//
// Regra: só é "a mesma mensagem" quem tem mesmo role, mesmo conteúdo (texto e JSON) e mesmo
// created_at (ou ambos sem data). Qualquer dúvida => retido (fail-closed), nunca escrito.

export const MESSAGE_WRITE_KINDS = Object.freeze({
  SAFE_INSERT: "SAFE_INSERT", // id ausente e posição livre
  IDEMPOTENT_REAPPLY: "IDEMPOTENT_REAPPLY", // mesmo id, mesma identidade
  PROMOTION_PROVEN: "PROMOTION_PROVEN", // ocupante sem Meta ID com identidade provada
  SLOT_SHARED_COEXIST: "SLOT_SHARED_COEXIST", // posição ocupada por outra linha, sem sobrescrita (insert com novo id)
  HELD_SLOT_COLLISION: "HELD_SLOT_COLLISION", // promoveria uma mensagem antiga DIFERENTE
  HELD_ID_CONFLICT: "HELD_ID_CONFLICT", // mesmo id, identidade diferente
  HELD_META_ID_CONFLICT: "HELD_META_ID_CONFLICT", // mesmo Meta ID em outra linha (violaria o índice único)
});

const HELD = new Set([MESSAGE_WRITE_KINDS.HELD_SLOT_COLLISION, MESSAGE_WRITE_KINDS.HELD_ID_CONFLICT, MESSAGE_WRITE_KINDS.HELD_META_ID_CONFLICT]);
export const isHeldKind = (kind) => HELD.has(kind);

const norm = (value) => (value === undefined || value === null || value === "" ? null : value);
const normJson = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
const ms = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Symbol("invalid") : parsed;
};

// existing: linha do Supabase { role, content, content_json, created_at }; incoming: mensagem do plano.
export function sameMessageIdentity(existing, incoming) {
  if (!existing || !incoming) return false;
  if (norm(existing.role) !== norm(incoming.role)) return false;
  if (norm(existing.content) !== norm(incoming.content)) return false;
  if (normJson(norm(existing.content_json)) !== normJson(norm(incoming.content_json))) return false;
  const a = ms(existing.created_at);
  const b = ms(incoming.created_at);
  if (typeof a === "symbol" || typeof b === "symbol") return false;
  return a === b; // ambos nulos => true; só um nulo => false
}

export const slotKey = (conversationId, index) => `${conversationId}|${index}`;

// rowById: Map<id,row>; rowsBySlot: Map<slotKey,row[]>: linhas atuais do alvo.
export function classifyMessageWrite(incoming, { rowById, rowsBySlot, rowByMeta = new Map() }) {
  const metaOwner = incoming.meta_message_id ? rowByMeta.get(incoming.meta_message_id) : null;
  if (metaOwner && metaOwner.id !== incoming.id) {
    return { kind: MESSAGE_WRITE_KINDS.HELD_META_ID_CONFLICT, reason: "meta_id_owned_by_other_row" };
  }
  const sameId = rowById.get(incoming.id);
  if (sameId) {
    // Revisão > 0 pertence ao fluxo live (ordenado); a guarda cobre o histórico (revisão 0 sobre 0).
    if ((sameId.shadow_revision ?? 0) !== 0 || (incoming.shadow_revision ?? 0) !== 0) {
      return { kind: MESSAGE_WRITE_KINDS.IDEMPOTENT_REAPPLY, reason: "live_revision_ordering" };
    }
    return sameMessageIdentity(sameId, incoming)
      ? { kind: MESSAGE_WRITE_KINDS.IDEMPOTENT_REAPPLY, reason: "same_identity" }
      : { kind: MESSAGE_WRITE_KINDS.HELD_ID_CONFLICT, reason: "same_id_different_identity" };
  }
  const occupants = (Number.isInteger(incoming.legacy_history_index)
    ? rowsBySlot.get(slotKey(incoming.conversation_id, incoming.legacy_history_index)) || []
    : []).filter((row) => row.id !== incoming.id);
  if (occupants.length === 0) return { kind: MESSAGE_WRITE_KINDS.SAFE_INSERT, reason: "free_slot" };
  // O RPC só promove ocupante SEM Meta ID, e só quando a mensagem nova TEM Meta ID.
  const promotable = incoming.meta_message_id ? occupants.filter((row) => !row.meta_message_id) : [];
  if (promotable.length === 0) return { kind: MESSAGE_WRITE_KINDS.SLOT_SHARED_COEXIST, reason: "slot_occupied_no_overwrite" };
  return promotable.every((row) => sameMessageIdentity(row, incoming))
    ? { kind: MESSAGE_WRITE_KINDS.PROMOTION_PROVEN, reason: "same_identity_gained_meta_id" }
    : { kind: MESSAGE_WRITE_KINDS.HELD_SLOT_COLLISION, reason: "slot_holds_different_historical_message" };
}

export function summarizeKinds(entries) {
  const out = {};
  for (const kind of Object.values(MESSAGE_WRITE_KINDS)) out[kind] = 0;
  for (const entry of entries) out[entry.kind] = (out[entry.kind] || 0) + 1;
  return out;
}

// ── Prova de DISTINÇÃO (catch-up das mensagens retidas) ─────────────────────────────────────────────
// Uma mensagem retida por HELD_SLOT_COLLISION só pode ser inserida como linha PRÓPRIA (sem tocar a antiga) se
// for PROVADAMENTE outra mensagem. Posição igual nunca prova nada. A prova é conservadora: na dúvida continua
// retida. Uma mensagem entra se TODOS os ocupantes da posição sem Meta ID forem provadamente distintos:
//   - papel diferente (uma mensagem nunca troca de papel); ou
//   - conteúdo diferente E created_at diferente por >= 60 s E (raw_payload.createdAt ausente ou diferente).
// Conteúdo igual com horário diferente (ex.: "ok", "obrigado") NÃO é prova: fica retida para revisão.
export const DISTINCT_MIN_DELTA_MS = 60_000;

export function occupantEvidence(incoming, occupant) {
  const roleEqual = norm(occupant.role) === norm(incoming.role);
  const contentEqual = norm(occupant.content) === norm(incoming.content)
    && normJson(norm(occupant.content_json)) === normJson(norm(incoming.content_json));
  const a = ms(occupant.created_at);
  const b = ms(incoming.created_at);
  const raw = ms(occupant.raw_created_at);
  const comparable = typeof a === "number" && typeof b === "number";
  const delta = comparable ? Math.abs(a - b) : null;
  const rawEqual = typeof raw === "number" && typeof b === "number" && raw === b;
  const timeDiffers = comparable && delta >= DISTINCT_MIN_DELTA_MS && !rawEqual;
  const distinct = !roleEqual || (!contentEqual && timeDiffers);
  return {
    occupant_has_meta_id: Boolean(occupant.meta_message_id),
    role_equal: roleEqual,
    content_equal: contentEqual,
    created_at_comparable: comparable,
    created_at_delta_bucket: delta === null ? "unknown" : delta < 1000 ? "lt_1s" : delta < DISTINCT_MIN_DELTA_MS ? "lt_1min" : delta < 86_400_000 ? "lt_1d" : "ge_1d",
    occupant_older: comparable ? a < b : null,
    raw_created_at_equal_incoming: rawEqual,
    proven_distinct: distinct,
  };
}

// lookup: { rowById, rowsBySlot, rowByMeta } (mesmo formato de classifyMessageWrite). Só vale para quem JÁ foi
// classificado como HELD_SLOT_COLLISION; qualquer outra coisa devolve proven_distinct=false com o motivo.
export function assessHeldDistinctness(incoming, lookup) {
  const base = classifyMessageWrite(incoming, lookup);
  if (base.kind !== MESSAGE_WRITE_KINDS.HELD_SLOT_COLLISION) {
    return { kind: base.kind, proven_distinct: false, reason: "not_a_slot_collision", occupants: [] };
  }
  const occupants = (lookup.rowsBySlot.get(slotKey(incoming.conversation_id, incoming.legacy_history_index)) || [])
    .filter((row) => row.id !== incoming.id && !row.meta_message_id);
  const evidence = occupants.map((row) => occupantEvidence(incoming, row));
  const provenAll = evidence.length > 0 && evidence.every((item) => item.proven_distinct);
  return {
    kind: base.kind,
    proven_distinct: provenAll,
    reason: provenAll ? "all_slot_occupants_provably_distinct" : "occupant_not_provably_distinct",
    occupants: evidence,
  };
}
