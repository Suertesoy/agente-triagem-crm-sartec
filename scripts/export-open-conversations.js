#!/usr/bin/env node
// Exporta os atendimentos ABERTOS do CRM (Redis) para consulta fora do painel — CSV (Excel) + JSON — e, opcionalmente, um
// despejo completo (NDJSON) das sessões/contatos para preservação. SOMENTE LEITURA: usa apenas SCAN e MGET/GET no Redis.
// Nenhum SET/DEL/EVAL/EXPIRE, nenhuma chamada à Meta/Supabase, nenhum endpoint (em especial, NÃO chama GET /api/queue).
//
//   REDIS_URL=... node scripts/export-open-conversations.js --out=D:/exportacao-sartec            (dry-run: só conta e mostra o plano)
//   REDIS_URL=... node scripts/export-open-conversations.js --out=D:/exportacao-sartec --apply     (grava CSV + JSON)
//   ... --apply --full-dump                                                                          (grava também sessions.ndjson/contacts.ndjson)
//   ... --apply --include-resolved-days=7                                                            (inclui resolvidos recentes)
//   ... --apply --channel-number=55XXXXXXXXXXX --channel-phone-number-id=<id Meta> --channel-label=cloud_api   (grava a identidade do número comercial no manifesto)
//   node scripts/export-open-conversations.js --verify=<pasta>                                       (confere hashes/contagens de uma exportação; só lê arquivos)
//
// Os arquivos contêm dados pessoais (telefones, nomes, mensagens): grave FORA do repositório (o script recusa --out dentro dele),
// guarde com acesso restrito e apague quando deixar de ser necessário. Não imprime telefones no terminal (só contagens).
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HANDOFF_REASON_LABELS } from "../lib/agent/handoff.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPEN_STATUSES = new Set(["aguardando_humano", "em_triagem", "triagem_incompleta"]);
const CONTACT_KEY = /^sartec:contact:\d{8,15}$/;
// chaves auxiliares de dados do negócio (não de controle): configurações, ordem do funil, respostas rápidas, registros de feedback
const EXTRA_KEY = /^(sartec:settings:[A-Za-z]+|sartec:pipelineOrder|sartec:feedback:[0-9a-f-]{36})$/;
const SKIP_KEY = /^sartec:(archive|contact|feedback|burst|settings|metrics|pending_status|pipelineOrder)/;
const TRIAGE_INACTIVE_MS = 5 * 60 * 1000;
const SNIPPET = 140;

const iso = (value) => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const ms = (value) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const clip = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET);

function messageText(message) {
  if (typeof message?.content === "string" && message.content.trim()) return message.content;
  if (Array.isArray(message?.content)) {
    const text = message.content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join(" ");
    if (text.trim()) return text;
  }
  if (message?.transcription) return `[áudio] ${message.transcription}`;
  if (message?.mediaType) return `[${message.mediaType}]`;
  return "";
}

function messageAuthor(message) {
  if (message.role === "user") return "cliente";
  if (message.sentByTemplate || message.messageType === "template") return "template";
  if (message.sentByHuman) return "atendente";
  return "assistente virtual";
}

// Estado exibido (mesma regra do painel: derivado, nunca gravado).
export function displayStatus(session, nowMs) {
  const status = session.status || "ativo";
  if (status === "ativo" && !session.handoffDone) {
    const last = ms(session.lastActivityAt);
    if (last && nowMs - last > TRIAGE_INACTIVE_MS) return "triagem_incompleta";
    if (session.triageVisible) return "em_triagem";
  }
  return status;
}

function summarizeSubject(session, history) {
  if (session.cardTitle) return clip(session.cardTitle);
  const sl = session.schoolList;
  if (sl && (sl.studentName || sl.items?.length)) {
    return clip(`Lista escolar${sl.studentName ? ` — ${sl.studentName}` : ""}${sl.items?.length ? ` (${sl.items.length} itens)` : ""}`);
  }
  const first = history.find((m) => m.role === "user" && messageText(m).trim().length > 5 && !/^\[(áudio|imagem|documento)\]$/i.test(messageText(m).trim()));
  return first ? clip(messageText(first)) : "";
}

/**
 * Linha de exportação de UMA sessão. Função pura (sem I/O). `contact` é opcional (sartec:contact:{fone}).
 * Telefone fica como string de dígitos (E.164 sem "+").
 */
export function buildExportRow(phone, session, contact = null, { now = Date.now() } = {}) {
  const history = Array.isArray(session.history) ? session.history.filter((m) => m && typeof m === "object") : [];
  const visible = history.filter((m) => m.role !== "system" && (messageText(m) || m.mediaType));
  const lastInteraction = visible.at(-1) || null;
  const lastClient = [...visible].reverse().find((m) => m.role === "user") || null;
  const lastHuman = [...visible].reverse().find((m) => m.sentByHuman) || null;
  const lastClientAt = ms(lastClient?.createdAt);
  const lastHumanAt = ms(lastHuman?.createdAt);
  const status = displayStatus(session, now);
  const responsible = session.activeAttendant?.name || lastHuman?.attendantName || "";
  return {
    telefone: phone,
    cliente: session.clientName || contact?.clientName || contact?.whatsappName || "",
    nome_whatsapp: contact?.whatsappName || "",
    tipo: (session.clientType || (session.demandType === "cotacao_pj" ? "pj" : "pf")).toUpperCase(),
    demanda: session.demandType || "",
    assunto: summarizeSubject(session, history),
    estado: status,
    etapa_funil: session.pipelineStatus || "novo",
    responsavel: responsible,
    responsavel_desde: iso(session.activeAttendantAt),
    motivo_encaminhamento: HANDOFF_REASON_LABELS?.[session.handoffReason] || session.handoffReason || "",
    prioridade: session.handoffPriority || session.priorityManual || "",
    encaminhado_em: iso(session.handoffAt),
    ultima_interacao_em: iso(lastInteraction?.createdAt),
    ultima_interacao_de: lastInteraction ? messageAuthor(lastInteraction) : "",
    ultima_interacao_texto: lastInteraction ? clip(messageText(lastInteraction)) : "",
    ultima_msg_cliente_em: iso(lastClient?.createdAt),
    ultima_msg_cliente_texto: lastClient ? clip(messageText(lastClient)) : "",
    ultima_resposta_equipe_em: iso(lastHuman?.createdAt),
    aguardando_nossa_resposta: OPEN_STATUSES.has(status) && Boolean(lastClient) && (lastHumanAt === null || (lastClientAt ?? 0) > lastHumanAt),
    prazo: session.dataLimite || "",
    entrega: session.formaEntrega || "",
    endereco: session.endereco || "",
    escola: session.escola || "",
    serie: session.serie || "",
    observacoes: clip(session.observacoes || ""),
    notas_do_contato: clip(contact?.contactNotes || ""),
    resolvido_em: iso(session.resolvedAt),
    total_mensagens: history.length,
    janela_24h_expira_em: iso(session.windowExpiresAt),
  };
}

export const CSV_COLUMNS = Object.keys(buildExportRow("0", {}, null, { now: 0 }));

const csvCell = (value) => {
  if (value === null || value === undefined) return "";
  const text = typeof value === "boolean" ? (value ? "sim" : "não") : String(value);
  // neutraliza injeção de fórmula em planilhas (=, +, -, @) sem alterar telefones (só dígitos)
  const safe = /^[=+\-@]/.test(text) && !/^\d+$/.test(text) ? `'${text}` : text;
  return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const toCsv = (rows) => `\uFEFF${[CSV_COLUMNS.join(","), ...rows.map((r) => CSV_COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\r\n")}\r\n`;

// Ordem: quem espera resposta nossa primeiro; depois o encaminhamento mais antigo.
export function sortRows(rows) {
  return [...rows].sort((a, b) =>
    Number(b.aguardando_nossa_resposta) - Number(a.aguardando_nossa_resposta)
    || String(a.encaminhado_em || a.ultima_interacao_em || "9").localeCompare(String(b.encaminhado_em || b.ultima_interacao_em || "9")));
}

/** Varredura SOMENTE LEITURA. `redis` precisa de scan/mget (ioredis). Retorna { rows, stats, dump }. */
export async function collectOpenConversations(redis, { now = Date.now(), includeResolvedDays = 0, collectDump = false, batchSize = 50 } = {}) {
  const keys = [];
  const contactKeys = new Set();
  const extraKeys = new Set();
  const ignoredByClass = {};
  let cursor = "0";
  do {
    const [next, found] = await redis.scan(cursor, "MATCH", "sartec:*", "COUNT", 200);
    cursor = next;
    for (const key of found) {
      if (CONTACT_KEY.test(key)) { contactKeys.add(key); continue; }
      if (EXTRA_KEY.test(key)) { extraKeys.add(key); continue; }
      if (SKIP_KEY.test(key) || key.includes(":archive:") || key.includes(":contact:") || key.includes(":feedback:")) {
        const klass = key.split(":")[1] || "?";
        ignoredByClass[klass] = (ignoredByClass[klass] || 0) + 1; // só contagem por classe (sem chaves)
        continue;
      }
      keys.push(key);
    }
  } while (cursor !== "0");

  const rows = [];
  const dump = { sessions: [], contacts: [], extras: [] };
  const stats = { sessionsScanned: keys.length, contactKeys: contactKeys.size, extraKeys: extraKeys.size, ignoredByClass, unreadable: 0, empty: 0, included: 0, excludedResolved: 0, excludedOther: 0 };
  const dumpedContacts = new Set();
  const resolvedCutoff = includeResolvedDays > 0 ? now - includeResolvedDays * 86_400_000 : null;

  for (let offset = 0; offset < keys.length; offset += batchSize) {
    const chunk = keys.slice(offset, offset + batchSize);
    const phones = chunk.map((k) => k.slice("sartec:".length));
    const [values, contactValues] = await Promise.all([
      redis.mget(...chunk),
      redis.mget(...phones.map((p) => `sartec:contact:${p}`)),
    ]);
    for (let i = 0; i < chunk.length; i += 1) {
      if (!values[i]) { stats.empty += 1; continue; }
      let session;
      let contact = null;
      try { session = JSON.parse(values[i]); } catch {
        stats.unreadable += 1;
        if (collectDump) dump.sessions.push({ key: chunk[i], raw: values[i] }); // preserva o bruto mesmo ilegível
        continue;
      }
      try { contact = contactValues[i] ? JSON.parse(contactValues[i]) : null; } catch { contact = null; }
      if (collectDump) {
        dump.sessions.push({ key: chunk[i], value: session });
        if (contact) { dump.contacts.push({ key: `sartec:contact:${phones[i]}`, value: contact }); dumpedContacts.add(`sartec:contact:${phones[i]}`); }
      }
      if (!Array.isArray(session.history) || session.history.length === 0) { stats.empty += 1; continue; }
      const status = displayStatus(session, now);
      const isOpen = OPEN_STATUSES.has(status);
      const resolvedRecently = status === "resolvido" && resolvedCutoff !== null && (ms(session.resolvedAt) ?? 0) >= resolvedCutoff;
      if (!isOpen && !resolvedRecently) {
        if (status === "resolvido") stats.excludedResolved += 1; else stats.excludedOther += 1;
        continue;
      }
      rows.push(buildExportRow(phones[i], session, contact, { now }));
      stats.included += 1;
    }
  }
  if (collectDump) {
    // contatos sem sessão e chaves auxiliares (configurações, ordem do funil, respostas rápidas, feedback): também preservados
    const restContacts = [...contactKeys].filter((k) => !dumpedContacts.has(k));
    for (const [list, target] of [[restContacts, dump.contacts], [[...extraKeys], dump.extras]]) {
      for (let offset = 0; offset < list.length; offset += batchSize) {
        const chunk = list.slice(offset, offset + batchSize);
        const values = await redis.mget(...chunk);
        chunk.forEach((key, i) => {
          if (values[i] == null) return;
          try { target.push({ key, value: JSON.parse(values[i]) }); } catch { target.push({ key, raw: values[i] }); }
        });
      }
    }
  }
  return { rows: sortRows(rows), stats, dump };
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

export function assertOutsideRepo(outDir) {
  const resolved = path.resolve(outDir);
  const rel = path.relative(REPO_ROOT, resolved);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw new Error("--out não pode estar dentro do repositório (os arquivos contêm dados pessoais).");
  }
  return resolved;
}

export async function writeExport(outDir, { rows, stats, dump }, { fullDump = false, now = new Date(), channel = null } = {}) {
  const dir = assertOutsideRepo(outDir);
  await mkdir(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const files = {};
  const put = async (name, content) => { await writeFile(path.join(dir, name), content, "utf8"); files[name] = { bytes: Buffer.byteLength(content), sha256: sha256(content) }; };
  await put(`atendimentos-abertos-${stamp}.csv`, toCsv(rows));
  await put(`atendimentos-abertos-${stamp}.json`, JSON.stringify({ geradoEm: now.toISOString(), canal: channel, estatisticas: stats, atendimentos: rows }, null, 2));
  if (fullDump) {
    await put(`sessions-${stamp}.ndjson`, dump.sessions.map((s) => JSON.stringify(s)).join("\n") + "\n");
    await put(`contacts-${stamp}.ndjson`, dump.contacts.map((c) => JSON.stringify(c)).join("\n") + "\n");
    await put(`extras-${stamp}.ndjson`, dump.extras.map((c) => JSON.stringify(c)).join("\n") + "\n");
  }
  await put(`MANIFESTO-${stamp}.json`, JSON.stringify({ geradoEm: now.toISOString(), canal: channel, estatisticas: stats, contagens: { atendimentosAbertos: rows.length, sessoes: dump.sessions.length, contatos: dump.contacts.length, extras: dump.extras.length, aguardandoNossaResposta: rows.filter((r) => r.aguardando_nossa_resposta).length }, arquivos: files }, null, 2));
  return { dir, files };
}

/** Confere uma exportação já gravada (somente leitura de arquivos): hashes, JSON, contagens de linhas. */
export async function verifyExport(dir) {
  const { readFile, readdir } = await import("node:fs/promises");
  const names = await readdir(dir);
  const manifestName = names.filter((n) => n.startsWith("MANIFESTO-")).sort().at(-1);
  if (!manifestName) throw new Error("MANIFESTO não encontrado");
  const manifest = JSON.parse(await readFile(path.join(dir, manifestName), "utf8"));
  const problems = [];
  const counts = {};
  for (const [name, meta] of Object.entries(manifest.arquivos)) {
    let content;
    try { content = await readFile(path.join(dir, name), "utf8"); } catch { problems.push(`${name}: ausente`); continue; }
    if (sha256(content) !== meta.sha256) problems.push(`${name}: sha256 diverge`);
    if (Buffer.byteLength(content) !== meta.bytes) problems.push(`${name}: tamanho diverge`);
    if (name.endsWith(".json")) { try { const j = JSON.parse(content); if (j.atendimentos) counts.json = j.atendimentos.length; } catch { problems.push(`${name}: JSON inválido`); } }
    if (name.endsWith(".ndjson")) {
      const lines = content.split("\n").filter(Boolean);
      for (const line of lines) { try { JSON.parse(line); } catch { problems.push(`${name}: linha inválida`); break; } }
      counts[name.split("-")[0]] = lines.length;
    }
    if (name.endsWith(".csv")) counts.csv = content.replace(/^\uFEFF/, "").split("\r\n").filter(Boolean).length - 1;
  }
  const c = manifest.contagens || {};
  if (counts.json !== undefined && counts.json !== c.atendimentosAbertos) problems.push("JSON x manifesto: atendimentos divergem");
  if (counts.sessions !== undefined && counts.sessions !== c.sessoes) problems.push("sessions.ndjson x manifesto divergem");
  if (counts.contacts !== undefined && counts.contacts !== c.contatos) problems.push("contacts.ndjson x manifesto divergem");
  if (counts.extras !== undefined && counts.extras !== c.extras) problems.push("extras.ndjson x manifesto divergem");
  if (counts.csv !== undefined && counts.json !== undefined && counts.csv !== counts.json) problems.push("CSV x JSON divergem (verifique quebras de linha em células)");
  return { ok: problems.length === 0, problems, counts, manifest: manifestName };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  const value = (name) => flag(name)?.split("=").slice(1).join("=");
  if (flag("verify")) {
    const result = await verifyExport(assertOutsideRepo(value("verify")));
    console.log(`[export/verify] ${result.ok ? "OK" : "FALHOU"} manifesto=${result.manifest} contagens=${JSON.stringify(result.counts)}${result.problems.length ? ` problemas=${JSON.stringify(result.problems)}` : ""}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const outDir = value("out");
  if (!outDir) throw new Error("informe --out=<pasta fora do repositório>");
  const channel = value("channel-number") || value("channel-phone-number-id") ? { numeroComercial: value("channel-number") || null, phoneNumberId: value("channel-phone-number-id") || null, rotulo: value("channel-label") || "cloud_api", capturadoAte: new Date().toISOString() } : null;
  assertOutsideRepo(outDir);
  if (!process.env.REDIS_URL) throw new Error("REDIS_URL não configurada (use a URL do Redis do CRM; este script só lê).");
  const days = Number(value("include-resolved-days") || 0);
  if (!Number.isFinite(days) || days < 0) throw new Error("--include-resolved-days inválido");
  const { default: Redis } = await import("ioredis");
  const redis = new Redis(process.env.REDIS_URL, { connectTimeout: 5000, maxRetriesPerRequest: 2, lazyConnect: true });
  redis.on("error", (e) => console.error(`[export/redis] ${e.message}`));
  try {
    await redis.connect();
    const result = await collectOpenConversations(redis, { includeResolvedDays: days, collectDump: Boolean(flag("full-dump")) });
    const { stats, rows } = result;
    console.log(`[export] sessões lidas=${stats.sessionsScanned} abertas/incluídas=${stats.included} aguardando_nossa_resposta=${rows.filter((r) => r.aguardando_nossa_resposta).length} `
      + `resolvidas_fora=${stats.excludedResolved} vazias=${stats.empty} ilegíveis=${stats.unreadable}`);
    if (!flag("apply")) return console.log("[export] dry-run: nada foi gravado (use --apply).");
    const written = await writeExport(outDir, result, { fullDump: Boolean(flag("full-dump")), channel });
    console.log(`[export] gravado em ${written.dir}: ${Object.keys(written.files).join(", ")}`);
  } finally {
    try { await redis.quit(); } catch { redis.disconnect(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`export interrompido: ${error.message}`); process.exitCode = 1; });
}
