// Exportação dos atendimentos abertos: somente leitura, filtros corretos, CSV seguro, saída fora do repositório.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import FakeRedis from "./helpers/fake-ioredis.js";
import {
  CSV_COLUMNS, verifyExport, assertOutsideRepo, buildExportRow, collectOpenConversations, displayStatus, toCsv, writeExport,
} from "../scripts/export-open-conversations.js";

const NOW = Date.parse("2026-11-13T15:00:00.000Z");
beforeEach(() => FakeRedis._reset());

const m = (role, content, at, extra = {}) => ({ role, content, createdAt: at, ...extra });
async function seed(redis, phone, session, contact) {
  await redis.set(`sartec:${phone}`, JSON.stringify(session));
  if (contact) await redis.set(`sartec:contact:${phone}`, JSON.stringify(contact));
}
function recording() {
  const redis = new FakeRedis();
  const calls = [];
  return new Proxy(redis, { get(t, p) { if (p === "calls") return calls; const v = t[p]; return typeof v === "function" ? (...a) => { calls.push(String(p)); return v.apply(t, a); } : v; } });
}

test("linha: contato, responsável, estado, assunto e última interação relevante", () => {
  const session = {
    status: "aguardando_humano", handoffDone: true, pipelineStatus: "em_atendimento", clientName: "Maria", clientType: "pf", demandType: "lista",
    handoffReason: "orcamento_lista", handoffAt: "2026-11-13T12:00:00.000Z", activeAttendant: { id: "a1", name: "Ana" }, activeAttendantAt: "2026-11-13T12:05:00.000Z",
    dataLimite: "sexta", schoolList: { studentName: "João", items: [1, 2, 3] },
    history: [
      m("user", "Oi, preciso da lista escolar do João", "2026-11-13T11:59:00.000Z"),
      m("assistant", "Vou passar para a equipe", "2026-11-13T12:00:00.000Z"),
      m("assistant", "Olá, sou a Ana", "2026-11-13T12:06:00.000Z", { sentByHuman: true, attendantName: "Ana" }),
      m("user", "Pode separar até sexta?", "2026-11-13T12:30:00.000Z"),
      m("system", "evento interno", "2026-11-13T12:31:00.000Z"),
    ],
  };
  const row = buildExportRow("5512999990001", session, { whatsappName: "Maria WA", contactNotes: "cliente antiga" }, { now: NOW });
  assert.equal(row.telefone, "5512999990001");
  assert.equal(row.cliente, "Maria");
  assert.equal(row.responsavel, "Ana");
  assert.equal(row.estado, "aguardando_humano");
  assert.equal(row.assunto, "Lista escolar — João (3 itens)");
  assert.equal(row.ultima_interacao_de, "cliente", "mensagem de sistema não conta");
  assert.equal(row.ultima_interacao_texto, "Pode separar até sexta?");
  assert.equal(row.ultima_resposta_equipe_em, "2026-11-13T12:06:00.000Z");
  assert.equal(row.aguardando_nossa_resposta, true);
  assert.equal(row.notas_do_contato, "cliente antiga");
  assert.deepEqual(Object.keys(row), CSV_COLUMNS);
});

test("estado derivado igual ao do painel: triagem parada >5 min vira triagem_incompleta", () => {
  assert.equal(displayStatus({ status: "ativo", lastActivityAt: "2026-11-13T14:00:00.000Z" }, NOW), "triagem_incompleta");
  assert.equal(displayStatus({ status: "ativo", lastActivityAt: "2026-11-13T14:59:00.000Z", triageVisible: true }, NOW), "em_triagem");
  assert.equal(displayStatus({ status: "resolvido" }, NOW), "resolvido");
});

test("coleta: só abertos; resolvidos excluídos (ou incluídos por janela); somente scan/mget; ordena quem espera resposta primeiro", async () => {
  const redis = recording();
  const open = (extra = {}) => ({ status: "aguardando_humano", handoffDone: true, history: [m("user", "preciso de resma A4 urgente", "2026-11-13T13:00:00.000Z")], ...extra });
  await seed(redis, "5512900000001", open({ handoffAt: "2026-11-13T13:00:00.000Z" }), { whatsappName: "A" });
  await seed(redis, "5512900000002", open({ handoffAt: "2026-11-12T13:00:00.000Z", history: [m("user", "oi tudo bem", "2026-11-12T13:00:00.000Z"), m("assistant", "resposta", "2026-11-12T13:05:00.000Z", { sentByHuman: true, attendantName: "Bia" })] }));
  await seed(redis, "5512900000003", { status: "resolvido", resolvedAt: "2026-11-13T10:00:00.000Z", history: [m("user", "obrigado", "2026-11-13T09:00:00.000Z")] });
  await seed(redis, "5512900000004", { status: "resolvido", resolvedAt: "2026-10-01T10:00:00.000Z", history: [m("user", "obrigado", "2026-10-01T09:00:00.000Z")] });
  await redis.set("sartec:pipelineOrder", "{}");
  await redis.set("sartec:settings:pjLunchMode", "{}");
  await redis.set("sartec:5512900000005", "{ruim");
  redis.calls.length = 0;
  const { rows, stats } = await collectOpenConversations(redis, { now: NOW });
  assert.deepEqual(rows.map((r) => r.telefone), ["5512900000001", "5512900000002"], "espera nossa resposta primeiro");
  assert.equal(stats.excludedResolved, 2);
  assert.equal(stats.unreadable, 1);
  assert.ok(redis.calls.every((c) => ["scan", "mget", "get"].includes(c)), `só leitura: ${[...new Set(redis.calls)]}`);
  const withResolved = await collectOpenConversations(redis, { now: NOW, includeResolvedDays: 7 });
  assert.equal(withResolved.rows.length, 3);
});

test("CSV: BOM, aspas, vírgulas/linhas e neutralização de fórmulas; telefones continuam só dígitos", () => {
  const row = { ...buildExportRow("5512900000009", { status: "aguardando_humano", history: [m("user", '=HYPERLINK("http://x")', "2026-11-13T13:00:00.000Z")] }, null, { now: NOW }), cliente: 'Ana, "a Melhor"\nLinha 2' };
  const csv = toCsv([row]);
  assert.ok(csv.startsWith("\uFEFFtelefone,"));
  assert.match(csv, /5512900000009/);
  assert.match(csv, /"Ana, ""a Melhor""\nLinha 2"/);
  assert.doesNotMatch(csv, /,=HYPERLINK/);
  assert.match(csv, /'=HYPERLINK/);
});

test("saída: recusa pasta dentro do repositório; grava CSV/JSON/dump/manifesto com sha256 fora do repositório", async () => {
  assert.throws(() => assertOutsideRepo(path.join(process.cwd(), "exports")), /dentro do repositório/);
  assert.throws(() => assertOutsideRepo(process.cwd()), /dentro do repositório/);
  const redis = new FakeRedis();
  await seed(redis, "5512900000001", { status: "aguardando_humano", history: [m("user", "oi quero orçamento", "2026-11-13T13:00:00.000Z")] }, { whatsappName: "A" });
  const result = await collectOpenConversations(redis, { now: NOW, collectDump: true });
  const dir = await mkdtemp(path.join(os.tmpdir(), "sartec-export-"));
  try {
    const written = await writeExport(dir, result, { fullDump: true, now: new Date(NOW) });
    const names = (await readdir(dir)).sort();
    assert.equal(names.length, 6);
    assert.ok(names.some((n) => n.startsWith("sessions-") && n.endsWith(".ndjson")));
    const manifest = JSON.parse(await readFile(path.join(dir, names.find((n) => n.startsWith("MANIFESTO"))), "utf8"));
    assert.equal(Object.keys(manifest.arquivos).length, 5);
    assert.ok(Object.values(written.files).every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("verify: confere hashes e contagens; detecta arquivo adulterado e o manifesto carrega a identidade do canal", async () => {
  const { writeFile } = await import("node:fs/promises");
  const redis = new FakeRedis();
  await seed(redis, "5512900000001", { status: "aguardando_humano", history: [m("user", "preciso de lista", "2026-11-13T13:00:00.000Z")] }, { whatsappName: "A" });
  await seed(redis, "5512900000002", { status: "resolvido", history: [m("user", "ok", "2026-11-13T10:00:00.000Z")] });
  const result = await collectOpenConversations(redis, { now: NOW, collectDump: true });
  const dir = await mkdtemp(path.join(os.tmpdir(), "sartec-verify-"));
  try {
    await writeExport(dir, result, { fullDump: true, now: new Date(NOW), channel: { numeroComercial: "5512000000000", rotulo: "cloud_api" } });
    const ok = await verifyExport(dir);
    assert.equal(ok.ok, true, JSON.stringify(ok.problems));
    assert.equal(ok.counts.sessions, 2);
    assert.equal(ok.counts.json, 1);
    const names = await readdir(dir);
    const manifest = JSON.parse(await readFile(path.join(dir, names.find((n) => n.startsWith("MANIFESTO"))), "utf8"));
    assert.equal(manifest.canal.rotulo, "cloud_api");
    assert.equal(manifest.contagens.sessoes, 2);
    await writeFile(path.join(dir, names.find((n) => n.startsWith("sessions-"))), "adulterado\n");
    const bad = await verifyExport(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => /sha256|inválida/.test(p)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("full-dump inclui contatos SEM sessão e chaves auxiliares; ignora chaves de controle (só conta por classe) e preserva sessão ilegível em bruto", async () => {
  const redis = recording();
  await seed(redis, "5512900000001", { status: "aguardando_humano", history: [m("user", "preciso de lista", "2026-11-13T13:00:00.000Z")] }, { whatsappName: "A" });
  await redis.set("sartec:contact:5512900000077", JSON.stringify({ phone: "5512900000077", whatsappName: "Só contato" }));
  await redis.set("sartec:settings:pjLunchMode", JSON.stringify({ enabled: false }));
  await redis.set("sartec:pipelineOrder", JSON.stringify({ "pf:novo": ["x"] }));
  await redis.set("sartec:feedback:11111111-2222-3333-4444-555555555555", JSON.stringify({ id: "f1" }));
  await redis.set("sartec:burst:5512900000001", "{}");
  await redis.set("sartec:5512900000002", "{ilegivel");
  redis.calls.length = 0;
  const { dump, stats } = await collectOpenConversations(redis, { now: NOW, collectDump: true });
  assert.equal(dump.sessions.length, 2);
  assert.ok(dump.sessions.some((x) => x.raw === "{ilegivel"));
  assert.equal(dump.contacts.length, 2, "inclui o contato sem sessão");
  assert.equal(dump.extras.length, 3);
  assert.equal(stats.ignoredByClass.burst, 1);
  assert.ok(redis.calls.every((c) => ["scan", "mget", "get"].includes(c)));
});
