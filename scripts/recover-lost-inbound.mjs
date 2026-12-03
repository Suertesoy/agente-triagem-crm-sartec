// Recuperação PONTUAL de informação que não chegou ao histórico (casos de 01–02/12/2026) — DRY-RUN SOMENTE.
//
//   node scripts/recover-lost-inbound.mjs --env-file <arquivo .env de produção> [--out plano.json]
//
// Lê o Redis e confere os arquivos no R2 (HEAD), e IMPRIME exatamente os registros que seriam acrescentados ao
// histórico, com os horários originais e a origem de cada dado. NÃO escreve em nada: o modo de aplicação não existe
// nesta versão (só será criado depois de aprovação). Nunca imprime credenciais, URL do Redis nem segredos.
//
// Origem dos dados: logs de runtime da Vercel (horários dos `[Msg]`, ids de requisição, chaves R2 `[R2] upload ok`).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const ENV_FILE = opt("--env-file");
const OUT = opt("--out");
if (args.includes("--apply")) { console.error("O modo --apply NÃO existe: esta versão é somente dry-run (a aplicação exige aprovação)."); process.exit(2); }
if (!ENV_FILE) { console.error("Informe --env-file <arquivo> (gerado com `vercel env pull`, fora do repositório)."); process.exit(2); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));
const env = Object.fromEntries(fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1], m[2].replace(/^"|"$/g, "")]));
Object.assign(process.env, env);

// ── Fatos extraídos dos logs de produção (ver docs/robustez-agente-2026-12-02.md) ───────────────
const CASES = [
  {
    id: "isabelle-capacidade", phone: "5512997042184", label: "Isabelle Coiado — texto que não chegou ao histórico",
    kind: "texto", checkAbsentText: "Capacidade de armazenamento",
    record: {
      role: "system", messageType: "internal_note", origin: "recovery", recoveredFromLogs: true,
      content: "[Recuperado dos logs — mensagem do CLIENTE de 02/12/2026 15:45 (horário de Brasília) que não chegou ao histórico por falha de lock] \"Capacidade de armazenamento de 15 litros ou 7 kg para diversos itens.\"",
      createdAt: "2026-12-02T18:45:06.773Z",
    },
    source: { vercelRequestId: "qg4pw-1796237106750-6d641ee79b51", logLine: "[Msg] \"Capacidade de armazenamento…\" (18:45:07.021Z); \"[Lock] Timeout\" 18:45:12.098Z" },
    why: "É uma NOTA INTERNA (não uma mensagem do cliente): não altera janela de 24 h, não vira turno do agente e não é enviada ao cliente.",
  },
  {
    id: "isabelle-50uni", phone: "5512997042184", label: "Isabelle Coiado — \"Precisamos de 50 uni\" (provável reenvio pelo cliente)",
    kind: "texto", checkAbsentText: "Precisamos de 50",
    optional: true,
    record: {
      role: "system", messageType: "internal_note", origin: "recovery", recoveredFromLogs: true,
      content: "[Recuperado dos logs — mensagem do CLIENTE de 02/12/2026 15:45 (Brasília)] \"Precisamos de 50 uni\" (o cliente enviou nova mensagem de quantidade às 15:48).",
      createdAt: "2026-12-02T18:45:07.184Z",
    },
    source: { vercelRequestId: "qldhw-1796237106933-81c78d153da3", logLine: "[Msg] \"Precisamos de 50 uni\" (18:45:07.184Z)" },
    why: "OPCIONAL: a quantidade foi reenviada pelo cliente às 18:48:39Z, então a informação operacional já está no histórico. Só vale pelo registro completo.",
  },
  ...[
    { n: 1, mediaId: "1946182929697656", at: "2026-12-01T16:41:25.566Z", uploadAt: "2026-12-01T16:41:29.048Z", req: "ppsvp-1796143285549-0e46cf629717" },
    { n: 2, mediaId: "3436701309835765", at: "2026-12-01T16:47:56.565Z", uploadAt: "2026-12-01T16:47:58.547Z", req: "6vrtf-1796143676543-89934b4e2ebd" },
  ].map((f) => ({
    id: `pdf-${f.mediaId}`, phone: "5512982231239", label: `PDF ${f.n} de 2 (01/12) — arquivo no R2, ausente do histórico`,
    kind: "pdf", mediaId: f.mediaId, uploadAt: f.uploadAt, storageKey: `media/5512982231239/202612/${f.mediaId}.pdf`,
    record: {
      role: "user", content: "O cliente enviou um PDF.", messageType: undefined, mediaType: "document", mediaMimeType: "application/pdf",
      mediaStorageKey: `media/5512982231239/202612/${f.mediaId}.pdf`, mediaStorageProvider: "r2", mediaSize: 121010, mediaFilename: "documento.pdf",
      mediaId: f.mediaId, recovered: true, recoveredFromLogs: true, createdAt: f.at,
    },
    source: { vercelRequestId: f.req, logLine: `[Msg] tipo: document (${f.at}); [R2] upload ok key=…/${f.mediaId}.pdf (${f.uploadAt}); depois [Lock] Timeout` },
    why: "Sem metaMessageId (não consta nos logs). Nome do arquivo desconhecido: \"documento.pdf\". Inserida na posição cronológica; não altera estágio, prioridade, janela nem handoff.",
  })),
];

const Redis = require("ioredis");
const url = env.REDIS_URL;
if (!url) { console.error("REDIS_URL ausente no arquivo."); process.exit(2); }
const redis = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: true });
redis.on("error", () => {}); // o erro padrão do ioredis imprimiria a URL
await redis.connect();
let head = null;
try { head = (await import(pathToFileURL(path.join(ROOT, "api/_lib/media-storage.js")).href)).headMediaObject; } catch { /* sem R2 */ }

const mask = (p) => `${p.slice(0, 4)}****${p.slice(-3)}`;
const plan = [];
for (const c of CASES) {
  const raw = await redis.get(`sartec:${c.phone}`);
  const s = raw ? JSON.parse(raw) : null;
  const entry = { id: c.id, label: c.label, phone: mask(c.phone), session: s ? { status: s.status, pipelineStatus: s.pipelineStatus, historyLen: (s.history || []).length } : "SEM SESSÃO", optional: Boolean(c.optional), why: c.why, source: c.source };
  if (!s) { entry.action = "NADA (sem sessão)"; plan.push(entry); continue; }
  const h = s.history || [];
  if (c.kind === "texto") {
    const present = h.some((m) => typeof m.content === "string" && m.content.includes(c.checkAbsentText));
    const alreadyNote = h.some((m) => m.recoveredFromLogs && String(m.content).includes(c.checkAbsentText));
    entry.estadoAtual = present ? "JÁ PRESENTE no histórico" : "AUSENTE do histórico";
    entry.action = present || alreadyNote ? "NADA (já presente)" : "ACRESCENTAR nota interna";
  } else {
    const present = h.some((m) => (m.mediaStorageKey || "").includes(c.mediaId) || m.mediaId === c.mediaId);
    entry.estadoAtual = present ? "JÁ PRESENTE no histórico" : "AUSENTE do histórico";
    let r2 = "não verificado";
    if (head) { try { const r = await head(c.storageKey); r2 = r ? `existe no R2 (${JSON.stringify({ size: r.ContentLength ?? r.size ?? null, tipo: r.ContentType ?? null })})` : "NÃO encontrado no R2"; } catch (e) { r2 = `falha ao conferir (${String(e.message).slice(0, 60)})`; } }
    if (/falha ao conferir|não verificado/.test(r2)) r2 = "HEAD não executado aqui (credenciais R2 são variáveis Sensitive da Vercel, não legíveis localmente); o upload foi CONFIRMADO nos logs (\"[R2] upload ok\" às " + c.uploadAt + "). Conferir por HEAD na aplicação.";
    entry.r2 = r2;
    entry.action = present ? "NADA (já presente)" : (/NÃO encontrado/.test(r2) ? "NÃO ACRESCENTAR (arquivo não encontrado no R2)" : "ACRESCENTAR entrada de documento (após HEAD no R2 na aplicação)");
  }
  if (entry.action.startsWith("ACRESCENTAR")) {
    // posição cronológica que a entrada ocuparia
    const idx = h.findIndex((m) => m.createdAt && m.createdAt > c.record.createdAt);
    entry.posicao = idx < 0 ? h.length : idx;
    entry.registro = JSON.parse(JSON.stringify(c.record));
  }
  plan.push(entry);
}
await redis.quit().catch(() => {});

console.log(JSON.stringify({ modo: "DRY-RUN (nada foi gravado)", gerado: new Date().toISOString(), itens: plan }, null, 2));
if (OUT) fs.writeFileSync(OUT, JSON.stringify(plan, null, 2));
