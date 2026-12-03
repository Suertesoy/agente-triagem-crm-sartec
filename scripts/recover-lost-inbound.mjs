// Recuperação PONTUAL de informação que não chegou ao histórico (casos de 01–02/12/2026) — DRY-RUN SOMENTE.
//
//   node scripts/recover-lost-inbound.mjs --env-file <arquivo .env de produção> --plan <casos.json> [--out resultado.json]
//   (--env-file, --plan e --out ficam FORA do repositório: contêm credenciais e dados de clientes)
//
// Lê o Redis e confere os arquivos no R2 (HEAD), e IMPRIME exatamente os registros que seriam acrescentados ao
// histórico, com os horários originais e a origem de cada dado. NÃO escreve em nada: o modo de aplicação não existe
// nesta versão (só será criado depois de aprovação). Nunca imprime credenciais, URL do Redis nem segredos.
//
// Origem dos dados do plano: logs de runtime da Vercel (horários dos `[Msg]`, ids de requisição, chaves R2 `[R2] upload ok`).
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

// ── Casos: vêm de um arquivo EXTERNO (--plan), fora do repositório ──────────────────────────────
// O repositório não contém telefones, nomes nem textos de clientes. Formato: docs/examples/recovery-plan.example.json
const PLAN_FILE = opt("--plan");
if (!PLAN_FILE) { console.error("Informe --plan <arquivo.json> (fora do repositório; modelo em docs/examples/recovery-plan.example.json)."); process.exit(2); }
const insideRepo = (f) => { const rel = path.relative(ROOT, path.resolve(f)); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };
if (insideRepo(PLAN_FILE)) { console.error("--plan não pode estar dentro do repositório (contém dados pessoais de clientes)."); process.exit(2); }
if (OUT && insideRepo(OUT)) { console.error("--out não pode estar dentro do repositório (contém dados pessoais de clientes)."); process.exit(2); }
const CASES = JSON.parse(fs.readFileSync(PLAN_FILE, "utf8"));
if (!Array.isArray(CASES) || !CASES.every((c) => c && c.id && c.phone && c.kind && c.record)) { console.error("Plano inválido: esperado um array de casos {id, phone, kind, record, …}."); process.exit(2); }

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
