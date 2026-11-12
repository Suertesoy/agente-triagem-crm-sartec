// Gate F / P2 — persistSession/persistContact, outbox endurecida, drain, saúde e cron. Redis = fake (o Lua real é validado em
// tests/gate-f-shadow-real-redis.test.js, que só roda contra um Redis local descartável explicitamente informado).
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import FakeRedis from "./helpers/fake-ioredis.js";
import {
  diffSessionHistory,
  persistContact,
  persistSession,
  resetShadowFlushBreaker,
} from "../lib/crm-shadow-write/persist-session.js";
import {
  SHADOW_HOLD_KEY,
  SHADOW_OUTBOX_INDEX_KEY,
  holdShadowEntity,
  listShadowOutbox,
  recordShadowFailureCas,
  shadowEntityMember,
} from "../lib/crm-shadow-write/redis-outbox.js";
import {
  SHADOW_KILL_SWITCH_KEY,
  SHADOW_METRICS,
  SHADOW_METRICS_KEY,
  clearShadowKillSwitchCache,
  collectShadowHealth,
  evaluateShadowAlerts,
  recordShadowMetric,
} from "../lib/crm-shadow-write/health.js";
import { SHADOW_REVISION_KEY } from "../lib/crm-shadow-write/revision.js";
import { drainShadowOutbox, flushShadowReceipt } from "../lib/crm-shadow-write/reconciler.js";
import { drainShadowOutbox as drainFacade } from "../lib/crm-shadow-write/index.js";
import { runShadowMaintenance } from "../lib/crm-shadow-write/maintenance.js";
import { deterministicUuid, mapHistoryMessage } from "../lib/crm-store/mapper.js";
import { stripAllowedShadowImports } from "./helpers/shadow-import-allowlist.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const ON = { SUPABASE_CRM_ENABLED: "true", SUPABASE_DUAL_WRITE: "true" };
const silent = { log() {}, warn() {}, error() {} };
const PHONE = "5511999990001";
const KEY = `sartec:${PHONE}`;
const TTL = 60 * 60 * 24 * 90;

beforeEach(() => {
  FakeRedis._reset();
  clearShadowKillSwitchCache();
  resetShadowFlushBreaker();
});

// Redis que grava todo comando recebido (para provar equivalência com o `redis.set` original).
function recordingRedis(overrides = {}) {
  const redis = new FakeRedis();
  const calls = [];
  return new Proxy(redis, {
    get(target, prop) {
      if (prop === "calls") return calls;
      if (overrides[prop]) return (...args) => { calls.push([prop, ...args]); return overrides[prop](target, ...args); };
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args) => { calls.push([prop, ...args]); return value.apply(target, args); };
    },
  });
}

const msg = (over = {}) => ({ role: "user", content: "oi", createdAt: "2026-11-12T10:00:00.000Z", ...over });
const baseSession = (history = []) => ({
  history, status: "aguardando_humano", pipelineStatus: "novo", clientName: "Cliente",
  lastActivityAt: "2026-11-12T10:00:00.000Z", lastDate: "2026-11-12",
});
const memberTypes = async (redis) => (await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).map((m) => m.split(":")[0]).sort();
const okStore = (log = []) => ({ writeShadowEntity: async (type, payload, rev) => { log.push({ type, rev, payload }); return { status: "applied" }; } });

// ── 2. equivalência com as flags desligadas ──────────────────────────────────────────────────────────────────────────
test("flags desligadas: persistSession == redis.set(key, JSON, 'EX', ttl) — um único comando, sem GET, sem outbox", async () => {
  const redis = recordingRedis();
  const session = baseSession([msg()]);
  const result = await persistSession(redis, PHONE, session, { ttl: TTL, env: {} });
  assert.equal(result.mode, "plain");
  assert.deepEqual(redis.calls, [["set", KEY, JSON.stringify(session), "EX", TTL]]);
  assert.equal(await redis.get(KEY), JSON.stringify(session));
  assert.equal(await redis.smembers(SHADOW_OUTBOX_INDEX_KEY).then((m) => m.length), 0);
  assert.equal(session.history[0].shadowId, undefined, "sem dual-write nenhuma mensagem é carimbada");
});

test("flags desligadas: sem TTL, setex (delete-media) e variações de flag inválida/parcial mantêm o comando original", async () => {
  for (const env of [{}, { SUPABASE_CRM_ENABLED: "true" }, { SUPABASE_DUAL_WRITE: "true" }, { SUPABASE_CRM_ENABLED: "x", SUPABASE_DUAL_WRITE: "true" }, { SUPABASE_CRM_ENABLED: "true", SUPABASE_DUAL_WRITE: "false" }]) {
    const noTtl = recordingRedis();
    await persistSession(noTtl, PHONE, baseSession(), { env, logger: silent });
    assert.deepEqual(noTtl.calls, [["set", KEY, JSON.stringify(baseSession())]]);
    const legacy = recordingRedis();
    await persistSession(legacy, PHONE, baseSession(), { ttl: 123, legacyCommand: "setex", env, logger: silent });
    assert.deepEqual(legacy.calls, [["setex", KEY, 123, JSON.stringify(baseSession())]]);
  }
});

test("flags desligadas: persistContact == redis.set(contactKey, JSON) sem TTL; erro do Redis propaga como antes", async () => {
  const redis = recordingRedis();
  const contact = { phone: PHONE, clientName: "A" };
  await persistContact(redis, PHONE, contact, { env: {} });
  assert.deepEqual(redis.calls, [["set", `sartec:contact:${PHONE}`, JSON.stringify(contact)]]);
  const broken = recordingRedis({ set: async () => { throw new Error("redis down"); } });
  await assert.rejects(persistSession(broken, PHONE, baseSession(), { ttl: TTL, env: {} }), /redis down/);
  await assert.rejects(persistContact(broken, PHONE, contact, { env: {} }), /redis down/);
});

test("nenhum endpoint de api/ restou com redis.set direto de sessão/contato (todos passam por persistSession/persistContact)", async () => {
  const files = (await readdir(path.join(ROOT, "api"))).filter((f) => f.endsWith(".js") && !f.startsWith("gate-f-"));
  const offenders = [];
  for (const file of files) {
    const source = await readFile(path.join(ROOT, "api", file), "utf8");
    // sessão: `sartec:${phone}` / sessionKey / redisKey; contato: `sartec:contact:${phone}`
    const direct = source.match(/\.(set|setex)\(\s*(`sartec:\$\{phone\}`|`sartec:contact:\$\{phone\}`|sessionKey|redisKey)\b/g);
    if (direct) offenders.push(`${file}: ${direct.join(", ")}`);
  }
  assert.deepEqual(offenders, []);
});

test("api/ importa apenas as facades leves; elas não importam Supabase/crm-store de forma estática", async () => {
  const files = (await readdir(path.join(ROOT, "api"))).filter((f) => f.endsWith(".js") && !f.startsWith("gate-f-"));
  for (const file of files) {
    const source = await readFile(path.join(ROOT, "api", file), "utf8");
    const leftover = stripAllowedShadowImports(source);
    assert.doesNotMatch(leftover, /crm-shadow-write|crm-store|supabase|SUPABASE_/i, file);
  }
  for (const facade of ["persist-session.js", "maintenance.js"]) {
    const source = await readFile(path.join(ROOT, "lib", "crm-shadow-write", facade), "utf8");
    const staticImports = source.match(/^import .* from "([^"]+)";$/gm) || [];
    for (const line of staticImports) assert.doesNotMatch(line, /supabase|crm-store|index\.js|reconciler/i, `${facade}: ${line}`);
  }
});

// ── 3. dual-write ligado: commit atômico, diff, identidade ───────────────────────────────────────────────────────────
test("ligado: SET operacional com TTL + revisão + outbox (conversa e mensagens novas) numa chamada atômica", async () => {
  const redis = recordingRedis();
  const session = baseSession([msg({ metaMessageId: "wamid.A" }), msg({ role: "assistant", content: "olá", createdAt: "2026-11-12T10:00:05.000Z" })]);
  const result = await persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.mode, "dual");
  assert.equal(result.receipts.length, 3);
  assert.deepEqual(await memberTypes(redis), ["conversation", "message", "message"]);
  assert.equal(await redis.get(KEY), JSON.stringify(session), "valor operacional idêntico ao do SET original (já com o carimbo)");
  assert.equal(await redis.get(SHADOW_REVISION_KEY), "1");
  const evals = redis.calls.filter((c) => c[0] === "eval");
  assert.equal(evals.length, 1, "uma única chamada Lua para tudo");
  assert.ok(typeof session.history[1].shadowId === "string", "mensagem nova sem Meta ID recebe identidade estável");
  assert.equal(session.history[0].shadowId, undefined, "mensagem com Meta ID não é carimbada");
});

test("ligado: save sem mudança de histórico emite só a conversa; mudança de status de mensagem emite só aquela mensagem", async () => {
  const redis = new FakeRedis();
  const session = baseSession([msg({ metaMessageId: "wamid.A", deliveryStatus: "sent" })]);
  await persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent });
  await redis.srem(SHADOW_OUTBOX_INDEX_KEY, ...(await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)));
  const same = JSON.parse(await redis.get(KEY));
  await persistSession(redis, PHONE, same, { ttl: TTL, env: ON, logger: silent });
  assert.deepEqual(await memberTypes(redis), ["conversation"]);
  const changed = JSON.parse(await redis.get(KEY));
  changed.history[0].deliveryStatus = "read";
  await persistSession(redis, PHONE, changed, { ttl: TTL, env: ON, logger: silent });
  assert.deepEqual(await memberTypes(redis), ["conversation", "message"]);
});

test("identidade: mensagem nova sem Meta ID mantém o mesmo id mesmo se o histórico encolher e voltar a crescer; id nunca depende da posição", async () => {
  const redis = new FakeRedis();
  const s1 = baseSession([msg({ content: "primeira" })]);
  await persistSession(redis, PHONE, s1, { ttl: TTL, env: ON, logger: silent });
  const firstId = s1.history[0].shadowId;
  const idOf = (m, index) => mapHistoryMessage({ phone: PHONE, conversationId: "c", message: m, legacyHistoryIndex: index }).message.id;
  assert.equal(idOf(s1.history[0], 0), idOf(s1.history[0], 7), "mesmo shadowId => mesmo id em qualquer posição");
  // histórico encolhe (novo ciclo) e uma OUTRA mensagem ocupa a posição 0: ganha id próprio (não reutiliza o anterior)
  const s2 = baseSession([msg({ content: "outra", createdAt: "2026-11-12T11:00:00.000Z" })]);
  s2.lastActivityAt = "2026-11-12T11:00:00.000Z";
  await persistSession(redis, PHONE, s2, { ttl: TTL, env: ON, logger: silent });
  assert.notEqual(s2.history[0].shadowId, firstId);
  assert.notEqual(idOf(s2.history[0], 0), idOf(s1.history[0], 0));
});

test("histórico anterior sem carimbo: id continua legacy:{fone}:{índice} (nunca reidentificado) e mensagem apenas deslocada não é regravada", () => {
  const legacyA = msg({ content: "A" });
  const legacyB = msg({ content: "B", createdAt: "2026-11-12T10:01:00.000Z" });
  const before = [legacyA, legacyB];
  // as duas continuam, iguais => nada a emitir
  assert.deepEqual(diffSessionHistory(before, structuredClone(before)).emits, []);
  // A foi removida do início: B deslocou de posição, mas é a mesma mensagem => nada a emitir, nada a carimbar
  const shifted = diffSessionHistory(before, [structuredClone(legacyB)]);
  assert.deepEqual(shifted.emits, []);
  assert.deepEqual(shifted.stamped, []);
  const row = mapHistoryMessage({ phone: PHONE, conversationId: "c", message: legacyA, legacyHistoryIndex: 3 }).message;
  assert.equal(row.id, deterministicUuid("sartec-message", `legacy:${PHONE}:3`));
});

test("mensagem histórica sem id estável ALTERADA fica retida (hold) antes do commit e nunca é drenada", async () => {
  const redis = new FakeRedis();
  const old = baseSession([msg({ content: "histórica" })]);
  await redis.set(KEY, JSON.stringify(old));
  const changed = structuredClone(old);
  changed.history[0].transcription = "transcrito agora";
  const result = await persistSession(redis, PHONE, changed, { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.mode, "dual");
  const messageId = deterministicUuid("sartec-message", `legacy:${PHONE}:0`);
  assert.ok((await redis.smembers(SHADOW_HOLD_KEY)).includes(shadowEntityMember("message", messageId)));
  const written = [];
  const summary = await drainShadowOutbox({ redis, store: okStore(written), timeoutMs: 1000, logger: silent });
  assert.ok(!written.some((w) => w.type === "message"), "a mensagem retida não foi gravada");
  assert.equal(written.filter((w) => w.type === "conversation").length, 1, "a conversa seguiu (retenção não trava a fila)");
  assert.equal(summary.held, 1);
  assert.ok((await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).includes(shadowEntityMember("message", messageId)), "continua identificável na outbox");
  const health = await collectShadowHealth(redis);
  assert.equal(health.held, 1);
  assert.equal((await redis.hgetall(SHADOW_METRICS_KEY)).held_historical_change, "1");
});

// ── 2/3. falhas e fallback ───────────────────────────────────────────────────────────────────────────────────────────
test("falha do Lua/Redis no commit => SET normal com o mesmo valor e TTL, métrica de fallback, sem lançar", async () => {
  const redis = recordingRedis({ eval: async () => { throw new Error("NOSCRIPT boom"); } });
  const session = baseSession([msg(), msg({ role: "assistant", content: "x", createdAt: "2026-11-12T10:00:09.000Z" })]);
  const result = await persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.mode, "plain");
  assert.equal(result.fallbackReason, SHADOW_METRICS.FALLBACK_COMMIT_ERROR);
  assert.equal(await redis.get(KEY), JSON.stringify(session));
  assert.ok(redis.calls.some((c) => c[0] === "set" && c[1] === KEY && c[3] === "EX" && c[4] === TTL));
  assert.equal(session.history.some((m) => m.shadowId), false, "carimbos desfeitos: a mensagem continua 'nova' no próximo save");
  const metrics = await redis.hgetall(SHADOW_METRICS_KEY);
  assert.equal(metrics[SHADOW_METRICS.FALLBACK_COMMIT_ERROR], "1");
  assert.ok(Number(metrics[`${SHADOW_METRICS.FALLBACK_COMMIT_ERROR}:last_at`]) > 0);
});

test("payload recusado (base64/segredo) => fallback payload_invalid com SET normal", async () => {
  const redis = new FakeRedis();
  const bad = baseSession([msg({ content: "ok" })]);
  bad.clientName = "ok";
  bad.history[0].mediaData = "x".repeat(10);
  const calls = [];
  const spy = { ...Object.getOwnPropertyDescriptors(Object.getPrototypeOf(redis)) };
  void spy; void calls;
  // força recusa pelo sanitizador: campo proibido dentro do raw_payload via chave "token"
  bad.history[0].token = "segredo";
  const result = await persistSession(redis, PHONE, bad, { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.mode, "plain");
  assert.equal(result.fallbackReason, SHADOW_METRICS.FALLBACK_PAYLOAD_INVALID);
  assert.equal(await redis.get(KEY), JSON.stringify(bad));
  assert.equal(await redis.smembers(SHADOW_OUTBOX_INDEX_KEY).then((m) => m.length), 0);
});

test("falha ao ler o valor anterior (JSON corrompido) => fallback diff_error; SET normal que também falha propaga o erro do Redis", async () => {
  const redis = new FakeRedis();
  await redis.set(KEY, "{não é json");
  const result = await persistSession(redis, PHONE, baseSession([msg()]), { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.fallbackReason, SHADOW_METRICS.FALLBACK_DIFF_ERROR);
  assert.equal(await redis.get(KEY), JSON.stringify(baseSession([msg()])));
  const down = recordingRedis({ get: async () => { throw new Error("ECONNRESET"); }, set: async () => { throw new Error("redis down"); } });
  await assert.rejects(persistSession(down, PHONE, baseSession(), { ttl: TTL, env: ON, logger: silent }), /redis down/);
});

test("diff gigante (> 200 mensagens) não monta commit: fallback + SET normal", async () => {
  const redis = new FakeRedis();
  const history = Array.from({ length: 201 }, (_, i) => msg({ content: `m${i}`, createdAt: `2026-11-12T10:${String(i % 60).padStart(2, "0")}:00.000Z` }));
  const result = await persistSession(redis, PHONE, baseSession(history), { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.fallbackReason, SHADOW_METRICS.FALLBACK_DIFF_ERROR);
  assert.equal(JSON.parse(await redis.get(KEY)).history.length, 201);
});

test("kill-switch em Redis: persistSession vira SET puro e o drain para (sem deploy)", async () => {
  const redis = recordingRedis();
  await redis.set(SHADOW_KILL_SWITCH_KEY, "1");
  const result = await persistSession(redis, PHONE, baseSession([msg()]), { ttl: TTL, env: ON, logger: silent });
  assert.equal(result.reason, "kill_switch");
  assert.equal(redis.calls.filter((c) => c[0] === "eval").length, 0);
  assert.equal(await redis.smembers(SHADOW_OUTBOX_INDEX_KEY).then((m) => m.length), 0);
  const drained = await drainFacade({ redis, store: okStore(), batchSize: 10, env: ON, logger: silent });
  assert.equal(drained.killSwitch, true);
});

test("persistContact ligado: commita customer atômico; falha do Lua cai no SET normal", async () => {
  const redis = new FakeRedis();
  const contact = { phone: PHONE, clientName: "Cli", clientType: "pf", lastSeenAt: "2026-11-12T10:00:00.000Z" };
  const ok = await persistContact(redis, PHONE, contact, { env: ON, logger: silent });
  assert.equal(ok.mode, "dual");
  assert.deepEqual(await memberTypes(redis), ["customer"]);
  assert.equal(await redis.get(`sartec:contact:${PHONE}`), JSON.stringify(contact));
  const broken = recordingRedis({ eval: async () => { throw new Error("boom"); } });
  const fb = await persistContact(broken, PHONE, contact, { env: ON, logger: silent });
  assert.equal(fb.mode, "plain");
  assert.equal(await broken.get(`sartec:contact:${PHONE}`), JSON.stringify(contact));
});

// ── Supabase indisponível / flush inline ─────────────────────────────────────────────────────────────────────────────
test("flush inline: Supabase fora/lento nunca lança nem bloqueia; recibo fica na outbox e o disjuntor abre", async () => {
  const redis = new FakeRedis();
  let calls = 0;
  const down = { writeShadowEntity: async () => { calls += 1; throw new Error("supabase indisponível"); } };
  const session = baseSession([msg({ metaMessageId: "wamid.Z" })]);
  const result = await persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent, inlineFlush: true, store: down });
  assert.equal(result.mode, "dual");
  assert.equal(await redis.get(KEY), JSON.stringify(session));
  assert.equal(calls, 1, "parou na primeira falha (disjuntor)");
  assert.equal((await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).length, 2, "nada se perdeu");
  const again = JSON.parse(await redis.get(KEY));
  again.status = "resolvido";
  await persistSession(redis, PHONE, again, { ttl: TTL, env: ON, logger: silent, inlineFlush: true, store: down });
  assert.equal(calls, 1, "disjuntor aberto: não tenta de novo durante a janela");
  const metrics = await redis.hgetall(SHADOW_METRICS_KEY);
  assert.equal(metrics[SHADOW_METRICS.FLUSH_FAILED], "1");
});

test("flush inline com Supabase ok: remove os recibos da outbox", async () => {
  const redis = new FakeRedis();
  const log = [];
  await persistSession(redis, PHONE, baseSession([msg({ metaMessageId: "wamid.Y" })]), { ttl: TTL, env: ON, logger: silent, inlineFlush: true, store: okStore(log) });
  assert.equal((await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).length, 0);
  assert.deepEqual(log.map((l) => l.type), ["conversation", "message"]);
});

test("flush de timeout do Supabase registra flush_timeout e mantém o recibo", async () => {
  const redis = new FakeRedis();
  await persistSession(redis, PHONE, baseSession(), { ttl: TTL, env: ON, logger: silent });
  const [receipt] = await listShadowOutbox(redis, {});
  const slow = { writeShadowEntity: (_t, _p, _r, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) };
  const outcome = await flushShadowReceipt({ redis, receipt, store: slow, timeoutMs: 20 });
  assert.equal(outcome.status, "failed");
  assert.equal((await redis.hgetall(SHADOW_METRICS_KEY)).flush_timeout, "1");
  assert.equal((await listShadowOutbox(redis, {}))[0].attempts, 1);
});

// ── outbox: ordem, justiça, recuperação ──────────────────────────────────────────────────────────────────────────────
test("fila justa: itens 'envenenados' (muitas tentativas) vão para o fim e não esgotam o lote; conversa antes das mensagens", async () => {
  const redis = new FakeRedis();
  // 6 conversas: as 3 primeiras (ordem alfabética) falham sempre
  const phones = ["5511900000001", "5511900000002", "5511900000003", "5511900000004", "5511900000005", "5511900000006"];
  for (const phone of phones) {
    await persistSession(redis, phone, baseSession([msg({ metaMessageId: `wamid.${phone}` })]), { ttl: TTL, env: ON, logger: silent });
  }
  const poison = new Set(phones.slice(0, 3).map((p) => shadowEntityMember("conversation", `sartec:${p}`)));
  for (const item of await listShadowOutbox(redis, { limit: 100 })) {
    if (poison.has(shadowEntityMember(item.entityType, item.entityKey))) {
      for (let i = 0; i < 6; i += 1) await recordShadowFailureCas(redis, item, new Error("constraint violation"));
    }
  }
  const batch = await listShadowOutbox(redis, { limit: 4 });
  assert.equal(batch.filter((i) => poison.has(shadowEntityMember(i.entityType, i.entityKey))).length, 0, "lote preenchido só com itens saudáveis");
  const full = await listShadowOutbox(redis, { limit: 100 });
  for (const item of full.filter((i) => i.entityType === "message")) {
    const conv = full.findIndex((i) => i.entityType === "conversation" && i.payload.id === item.payload.conversation_id);
    if (conv !== -1 && (full[conv].attempts || 0) <= (item.attempts || 0)) assert.ok(conv < full.indexOf(item), "conversa antes das suas mensagens");
  }
  const written = [];
  const summary = await drainShadowOutbox({ redis, store: okStore(written), timeoutMs: 1000, batchSize: 4, logger: silent });
  assert.equal(summary.removed, 4);
});

test("drain: reaplicar é idempotente; recuperação após interrupção (processo caiu entre commit e flush) é feita pelo próximo drain", async () => {
  const redis = new FakeRedis();
  await persistSession(redis, PHONE, baseSession([msg({ metaMessageId: "wamid.R1" })]), { ttl: TTL, env: ON, logger: silent });
  // "crash": o flush nunca rodou. Novo processo (nova instância do módulo/cache) drena.
  const applied = [];
  const first = await drainShadowOutbox({ redis, store: okStore(applied), timeoutMs: 1000, logger: silent });
  assert.equal(first.removed, 2);
  const second = await drainShadowOutbox({ redis, store: okStore(applied), timeoutMs: 1000, logger: silent });
  assert.equal(second.scanned, 0);
  assert.equal(applied.length, 2);
});

test("revisão nova durante o flush: o recibo antigo não remove o novo (CAS por revisão) e a última escrita vence", async () => {
  const redis = new FakeRedis();
  const session = baseSession();
  await persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent });
  const [old] = await listShadowOutbox(redis, {});
  const slowStore = { writeShadowEntity: async () => {
    const next = JSON.parse(await redis.get(KEY)); next.status = "resolvido";
    await persistSession(redis, PHONE, next, { ttl: TTL, env: ON, logger: silent });
    return { status: "applied" };
  } };
  const outcome = await flushShadowReceipt({ redis, receipt: old, store: slowStore, timeoutMs: 1000 });
  assert.equal(outcome.removed, false);
  const [remaining] = await listShadowOutbox(redis, {});
  assert.equal(remaining.shadowRevision, 2);
  assert.equal(remaining.payload.status, "resolvido");
});

test("concorrência (fake): 25 saves simultâneos do mesmo telefone => revisões únicas e monotônicas, sem perder recibos de mensagens distintas", async () => {
  const redis = new FakeRedis();
  await redis.set(KEY, JSON.stringify(baseSession()));
  const runs = await Promise.all(Array.from({ length: 25 }, (_, i) => {
    const session = baseSession([msg({ content: `m${i}`, createdAt: `2026-11-12T10:00:${String(i).padStart(2, "0")}.000Z` })]);
    return persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent, previous: JSON.stringify(baseSession()) });
  }));
  const revisions = runs.map((r) => r.receipts[0].shadowRevision);
  assert.equal(new Set(revisions).size, 25);
  assert.equal(await redis.get(SHADOW_REVISION_KEY), "25");
  assert.equal((await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).filter((m) => m.startsWith("message:")).length, 25);
});

test("payload com array vazio e unicode atravessa o commit byte a byte (o Lua não re-serializa o item)", async () => {
  const redis = new FakeRedis();
  const session = baseSession([msg({ metaMessageId: "wamid.E", reactions: [], content: "ação — “aspas” 🚀" })]);
  await persistSession(redis, PHONE, session, { ttl: TTL, env: ON, logger: silent });
  const items = await listShadowOutbox(redis, { limit: 10 });
  const message = items.find((i) => i.entityType === "message");
  assert.equal(message.payload.content, "ação — “aspas” 🚀");
  const raw = await redis.get(`crm-shadow:outbox:${shadowEntityMember("message", message.entityKey)}`);
  assert.match(raw, /^\{"shadowRevision":1,/);
  assert.ok(!raw.includes("@@REV@@"));
  assert.ok(raw.includes('"reactions":[]'), "array vazio preservado (cjson do Redis o transformaria em {})");
});

// ── observabilidade ──────────────────────────────────────────────────────────────────────────────────────────────────
test("saúde: tamanho, idade do mais antigo, tentativas, retidos (identificáveis) e contadores; alertas por limiar", async () => {
  const redis = new FakeRedis();
  await persistSession(redis, PHONE, baseSession([msg({ metaMessageId: "wamid.H" })]), { ttl: TTL, env: ON, logger: silent });
  const [first] = await listShadowOutbox(redis, {});
  await recordShadowFailureCas(redis, first, new Error("falha"));
  await holdShadowEntity(redis, "message", "msg-retida");
  await recordShadowMetric(redis, SHADOW_METRICS.FALLBACK_COMMIT_ERROR, { logger: silent });
  const later = Date.now() + 11 * 60_000;
  const health = await collectShadowHealth(redis, { now: later });
  assert.equal(health.outboxSize, 2);
  assert.equal(health.held, 1);
  assert.deepEqual(health.heldSample, ["message:msg-retida"]);
  assert.ok(health.oldestAgeMs >= 10 * 60_000);
  assert.equal(health.failing, 1);
  assert.equal(health.maxAttempts, 1);
  assert.doesNotMatch(String(health.oldestEntity), /\d{8,}/, "telefone nunca aparece em logs/resposta");
  const codes = evaluateShadowAlerts(health, { now: later }).map((a) => a.code);
  assert.ok(codes.includes("OLDEST_EVENT_AGE"));
  assert.ok(codes.includes("FALLBACK"));
  const quiet = evaluateShadowAlerts({ ...health, oldestAgeMs: 1000, lastAt: {} }, { now: later });
  assert.deepEqual(quiet, []);
  assert.ok(evaluateShadowAlerts({ ...health, activeSize: 101, oldestAgeMs: 0 }, { now: later }).some((a) => a.code === "BACKLOG"));
});

test("cron: flags desligadas => manutenção retorna null sem NENHUMA chamada ao Redis (cron idêntico ao atual)", async () => {
  const redis = recordingRedis();
  assert.equal(await runShadowMaintenance(redis, { env: {}, logger: silent }), null);
  assert.equal(await runShadowMaintenance(redis, { env: { SUPABASE_DUAL_WRITE: "true" }, logger: silent }), null);
  assert.deepEqual(redis.calls, []);
});

test("cron: ligado => drena com orçamento de tempo, coleta saúde e nunca lança mesmo com Supabase/Redis falhando", async () => {
  const redis = new FakeRedis();
  await persistSession(redis, PHONE, baseSession([msg({ metaMessageId: "wamid.C" })]), { ttl: TTL, env: ON, logger: silent });
  const log = [];
  const out = await runShadowMaintenance(redis, { env: ON, logger: silent, store: okStore(log) });
  assert.equal(out.drain.removed, 2);
  assert.equal(out.health.outboxSize, 0);
  assert.deepEqual(out.alerts, []);
  await persistSession(redis, PHONE, baseSession([msg({ metaMessageId: "wamid.D" })]), { ttl: TTL, env: ON, logger: silent });
  const failing = { writeShadowEntity: async () => { throw new Error("supabase fora"); } };
  const bad = await runShadowMaintenance(redis, { env: ON, logger: silent, store: failing });
  assert.equal(bad.drain.failed, 2);
  const broken = { smembers: async () => { throw new Error("redis down"); }, get: async () => { throw new Error("redis down"); } };
  assert.ok(await runShadowMaintenance(broken, { env: ON, logger: silent, store: okStore() }));
});

test("drain respeita o orçamento de tempo (deadline) e deixa o restante na outbox", async () => {
  const redis = new FakeRedis();
  for (let i = 0; i < 5; i += 1) {
    await persistSession(redis, `55119000000${i}0`, baseSession(), { ttl: TTL, env: ON, logger: silent });
  }
  let t = 0;
  const summary = await drainShadowOutbox({
    redis, store: { writeShadowEntity: async () => { t += 100; return { status: "applied" }; } }, timeoutMs: 1000,
    batchSize: 50, deadlineMs: 250, now: () => t, logger: silent,
  });
  assert.equal(summary.deadlineReached, true);
  assert.equal(summary.removed, 3);
  assert.equal(summary.deferred, 2);
  assert.equal((await redis.smembers(SHADOW_OUTBOX_INDEX_KEY)).length, 2);
});

test("conflito de identidade: recibo retido + métrica + alerta, e a fila segue para as outras entidades", async () => {
  const redis = new FakeRedis();
  await persistSession(redis, PHONE, baseSession([msg({ metaMessageId: "wamid.K" })]), { ttl: TTL, env: ON, logger: silent });
  await persistSession(redis, "5511999990002", baseSession(), { ttl: TTL, env: ON, logger: silent });
  const store = { writeShadowEntity: async (type) => ({ status: type === "message" ? "identity_conflict" : "applied" }) };
  const summary = await drainShadowOutbox({ redis, store, timeoutMs: 1000, logger: silent });
  assert.equal(summary.conflicts, 1);
  const holds = await redis.smembers(SHADOW_HOLD_KEY);
  assert.equal(holds.length, 1);
  assert.match(holds[0], /^message:/);
  const health = await collectShadowHealth(redis);
  assert.ok(evaluateShadowAlerts(health).some((a) => a.code === "CONFLICT"));
  const again = await drainShadowOutbox({ redis, store, timeoutMs: 1000, logger: silent });
  assert.equal(again.scanned, 0, "retido não é reprocessado a cada drain");
});

test("shadow-hold: planejamento puro, aplicação só em chaves crm-shadow:* e liberação devolve a entidade ao fluxo", async () => {
  const { planHoldChanges, applyHoldChanges } = await import("../scripts/shadow-hold.js");
  const redis = recordingRedis();
  const plan = planHoldChanges([{ entityType: "customer", entityKey: PHONE }, { entityType: "message", entityKey: "abc" }]);
  assert.equal(plan.length, 2);
  assert.throws(() => planHoldChanges([{ entityType: "inexistente", entityKey: "x" }]));
  assert.deepEqual(await applyHoldChanges(redis, plan), { requested: 2, changed: 2 });
  assert.deepEqual(redis.calls.filter((c) => c[0] === "sadd").map((c) => c[1]), [SHADOW_HOLD_KEY, SHADOW_HOLD_KEY]);
  await applyHoldChanges(redis, planHoldChanges([{ entityType: "customer", entityKey: PHONE }], { release: true }));
  assert.deepEqual(await redis.smembers(SHADOW_HOLD_KEY), ["message:abc"]);
});

test("mensagem carimbada que depois recebe Meta ID mantém o MESMO id (não vira duas linhas) e não é reemitida como nova", async () => {
  const redis = new FakeRedis();
  const s1 = baseSession([msg({ role: "assistant", content: "resposta do agente" })]);
  await persistSession(redis, PHONE, s1, { ttl: TTL, env: ON, logger: silent });
  const stamped = s1.history[0];
  const idBefore = mapHistoryMessage({ phone: PHONE, conversationId: "c", message: stamped, legacyHistoryIndex: 0 }).message.id;
  const s2 = JSON.parse(await redis.get(KEY));
  s2.history[0].metaMessageId = "wamid.GAINED";
  const idAfter = mapHistoryMessage({ phone: PHONE, conversationId: "c", message: s2.history[0], legacyHistoryIndex: 0 }).message.id;
  assert.equal(idAfter, idBefore, "id estável mesmo depois de ganhar Meta ID");
  assert.equal(mapHistoryMessage({ phone: PHONE, conversationId: "c", message: s2.history[0], legacyHistoryIndex: 0 }).message.meta_message_id, "wamid.GAINED");
  const result = await persistSession(redis, PHONE, s2, { ttl: TTL, env: ON, logger: silent });
  const messages = result.receipts.filter((r) => r.entityType === "message");
  assert.equal(messages.length, 1, "a mudança (ganhou Meta ID) é uma atualização da mesma mensagem");
  assert.equal(messages[0].entityKey, idBefore);
});

test("sanitizador aceita flags mediaDataRemoved* (delete-media) e continua recusando mediaData/base64/segredos", async () => {
  const { assertSanitizedShadowPayload } = await import("../lib/crm-shadow-write/redis-outbox.js");
  assert.doesNotThrow(() => assertSanitizedShadowPayload({ raw_payload: { mediaDataRemoved: true, mediaDataRemovedAt: "x", mediaDataRemovedReason: "y" } }));
  assert.throws(() => assertSanitizedShadowPayload({ raw_payload: { mediaData: "AAAA" } }), /mediaData/);
  assert.throws(() => assertSanitizedShadowPayload({ a: { accessToken: "x" } }), /token/i);
});
