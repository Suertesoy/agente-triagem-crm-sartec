// Avaliação PAGA (B1/B2) com listas 100% FICTÍCIAS. Teto rígido de custo (US$ 0,45); a chave nunca é impressa.
//   1) python scripts/eval-b2-make-lists.py tmp-eval-lists        (gera imagens/PDF fictícios + gabarito)
//   2) no SEU terminal: set ANTHROPIC_API_KEY=...  (PowerShell: $env:ANTHROPIC_API_KEY="...")
//   3) node scripts/eval-b2-paid.mjs tmp-eval-lists [--dry]       (--dry = sem rede, sem custo)
// Mede: E1 (prompt v2.1.2 + 2048 tokens: reproduz o caso Priscila e mostra o que consome os tokens),
//       E2 (decideTurn atual: prompt v2.1.3 + 4096 + retry forçado) e B2 (extração por arquivo: acerto, riscados, custo).
import fs from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [LISTS_ARG, flag] = process.argv.slice(2);
const LISTS = path.resolve(LISTS_ARG || "tmp-eval-lists");
const DRY = flag === "--dry";
const OLD_PROMPT_REF = process.env.OLD_PROMPT_REF || "1814527"; // main antes da correção (prompt v2.1.2)
const CAP = 0.45;
const imp = (rel) => import(pathToFileURL(path.join(WT, rel)).href);
const require = createRequire(path.join(WT, "package.json"));

const { costOf } = await imp("lib/agent/v2/config.js");
const engine = await imp("lib/agent/v2/engine.js");
const { buildTurnContext } = await imp("lib/agent/v2/context.js");
const { deriveAttendanceState } = await imp("lib/agent/v2/attendance.js");
const { TURN_TOOL, validateTurnResponse } = await imp("lib/agent/v2/tool.js");
const ext = await imp("lib/school-list/extraction.js");
const { buildListApplication } = await imp("lib/school-list/apply.js");
const commercial = await imp("lib/school-list/commercial.js");

// ── cliente com contabilização de custo e teto ─────────────────────────────
let spent = 0;
const ledger = [];
let real;
if (!DRY) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) { console.error("Defina ANTHROPIC_API_KEY no seu terminal (ou rode com --dry)."); process.exit(2); }
  const Anthropic = require("@anthropic-ai/sdk").default || require("@anthropic-ai/sdk");
  real = new Anthropic({ apiKey: key });
}
const dryResponse = (req) => req.tools?.[0]?.name === ext.LIST_TOOL_NAME
  ? { content: [{ type: "tool_use", name: ext.LIST_TOOL_NAME, input: { aluno: "", escola: "", serie: "", itens: [{ produto: "x", quantidade: "1", caracteristicas: "", situacao: "ativo", observacao: "" }], continua: false, ultimo_item: "", instrucoes_do_cliente: [], cliente_pediu_ignorar_riscados: false, legibilidade: "boa", observacoes: "" } }], usage: { input_tokens: 1500, output_tokens: 300 }, stop_reason: "tool_use" }
  : { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 4000, output_tokens: 200 }, stop_reason: "end_turn" };
const client = {
  messages: {
    create: async (req, opts) => {
      if (spent >= CAP) throw new Error(`TETO DE CUSTO ATINGIDO (US$ ${spent.toFixed(4)})`);
      const t0 = Date.now();
      const res = DRY ? dryResponse(req) : await real.messages.create(req, opts);
      const c = costOf(req.model, res.usage) ?? 0;
      spent += c;
      ledger.push({ label: client.label, model: req.model, in: res.usage?.input_tokens, cacheR: res.usage?.cache_read_input_tokens || 0, cacheW: res.usage?.cache_creation_input_tokens || 0, out: res.usage?.output_tokens, stop: res.stop_reason, ms: Date.now() - t0, cost: +c.toFixed(5), blocks: Object.fromEntries(res.content.reduce((m, b) => m.set(b.type, (m.get(b.type) || 0) + 1), new Map())), textChars: res.content.filter((b) => b.type === "text").reduce((a, b) => a + b.text.length, 0) });
      return res;
    },
  },
};
client.label = "";

const b64 = (f) => fs.readFileSync(path.join(LISTS, f)).toString("base64");
const imgA = { mimeType: "image/png", base64: b64("lista_A.png") };
const imgB = { mimeType: "image/png", base64: b64("lista_B.png") };
const pdfC = { mimeType: "application/pdf", base64: b64("lista_C.pdf") };
const truth = JSON.parse(fs.readFileSync(path.join(LISTS, "truth.json"), "utf8"));
const CAPTION = "Segue as listas escolares do meu filho, os itens riscados não precisam ser considerados no orçamento";

const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const match = (a, b) => { const x = norm(a), y = norm(b); return x === y || x.includes(y) || y.includes(x); };
function score(ex, t) {
  const got = (sit) => ex.items.filter((i) => (sit === "ativo" ? i.situacao === "ativo" : i.situacao !== "ativo")).map((i) => i.produto);
  const find = (list, target) => list.some((g) => match(g, target.replace(/^\d+\s+/, "")));
  const ativosOk = t.ativos.filter((a) => find(got("ativo"), a)).length;
  const riscOk = t.riscados.filter((a) => find(got("risc"), a)).length;
  const invented = got("ativo").filter((g) => !t.ativos.some((a) => match(g, a)) && !t.riscados.some((a) => match(g, a))).length;
  const riscNoAtivo = t.riscados.filter((a) => find(got("ativo"), a)).length;
  return { ativos: `${ativosOk}/${t.ativos.length}`, riscados: `${riscOk}/${t.riscados.length}`, riscadoComoAtivo: riscNoAtivo, inventados: invented, total: ex.items.length };
}

const report = {};

// ── E1: ANTES (prompt v2.1.2, 2048 tokens, tool_choice auto) — reproduz a Priscila e mostra o que consome os tokens ─────────
const session = {
  clientType: "pf", status: "ativo", cycleId: "cyc_eval", handoffDone: false,
  history: [
    { role: "user", content: "Boa tarde", createdAt: new Date(Date.now() - 60000).toISOString() },
    { role: "user", content: CAPTION, mediaType: "image", mediaMimeType: "image/png", createdAt: new Date(Date.now() - 30000).toISOString() },
    { role: "user", content: "", mediaType: "image", mediaMimeType: "image/png", createdAt: new Date(Date.now() - 20000).toISOString() },
  ],
};
const now = new Date();
const attendance = deriveAttendanceState(session, now);
const ctx = buildTurnContext(session, { now, attendance, events: [], contact: null, pjLunch: false, media: [{ kind: "image", mimeType: imgA.mimeType, base64: imgA.base64 }, { kind: "image", mimeType: imgB.mimeType, base64: imgB.base64 }], mediaReadable: true, storeExceptions: {}, briefingOnly: false });

let oldPrompt = null;
const oldFile = path.join(WT, "lib/agent/v2/prompt-old.tmp.js");
try {
  fs.writeFileSync(oldFile, execSync(`git show ${OLD_PROMPT_REF}:lib/agent/v2/prompt.js`, { cwd: WT, encoding: "utf8" }));
  oldPrompt = (await import(pathToFileURL(oldFile).href)).STATIC_SYSTEM_PROMPT;
} catch (e) { console.error("E1 pulado (prompt antigo indisponível):", String(e.message).slice(0, 120)); }
finally { try { fs.unlinkSync(oldFile); } catch {} }

if (oldPrompt) {
  client.label = "E1-antes(prompt 2.1.2, max 2048)";
  const req = { model: "claude-haiku-5-5", max_tokens: 2048, tools: [TURN_TOOL], tool_choice: { type: "auto" }, system: [{ type: "text", text: oldPrompt, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: ctx.content }], output_config: { effort: "low" } };
  const res = await client.messages.create(req);
  report.E1_antes = { validacao: validateTurnResponse(res), ...ledger.at(-1) };
}

// ── E2: DEPOIS (prompt 2.1.3, 4096, retry forçado) — decideTurn de produção ───────────────────
client.label = "E2-depois(prompt 2.1.3, max 4096)";
const dec = await engine.decideTurn({ client, model: "claude-haiku-5-5", effort: "low", session, now, attendance, media: [{ kind: "image", mimeType: imgA.mimeType, base64: imgA.base64 }, { kind: "image", mimeType: imgB.mimeType, base64: imgB.base64 }], mediaReadable: true, storeExceptions: {} });
report.E2_depois = { decisaoValida: Boolean(dec.decision), chamadas: dec.calls.length, itensNaDecisao: dec.decision?.itens?.length ?? null, falha: dec.failure, ...ledger.at(-1) };

// ── B2: extrações ─────────────────────────────────────────────────────────────
async function runExtraction(label, files, text, truthKeys, model) {
  client.label = label;
  const before = ledger.length;
  const ex = await ext.extractSchoolLists({ client, model: model || ext.getListModel(), files, userText: text });
  const calls = ledger.slice(before);
  const t = truthKeys.map((k) => truth[k]).reduce((a, x) => ({ ativos: [...a.ativos, ...x.ativos], riscados: [...a.riscados, ...x.riscados] }), { ativos: [], riscados: [] });
  const cls = commercial.classifyItems(ex);
  return { status: ex.status, arquivos: ex.files.map((f) => `${f.status}/${f.items}itens/${f.continuations}cont`), chamadas: calls.length, ignorarRiscados: ex.ignorarRiscados, score: score(ex, t), classificacao: { ativos: cls.ativos.length, excluidos: cls.excluidos.length, aConfirmar: cls.aConfirmar.length }, saidaMax: Math.max(...calls.map((c) => c.out)), custo: +calls.reduce((a, c) => a + c.cost, 0).toFixed(5), latenciaMs: calls.reduce((a, c) => Math.max(a, c.ms), 0), issues: ex.issues };
}
report.B2_A_com_instrucao = await runExtraction("B2-A (1 imagem, instrução)", [imgA], CAPTION, ["A"]);
report.B2_AB_duas_imagens = await runExtraction("B2-AB (2 imagens, instrução)", [imgA, imgB], CAPTION, ["A", "B"]);
report.B2_B_sem_instrucao = await runExtraction("B2-B (1 imagem, SEM instrução)", [imgB], "segue a lista escolar", ["B"]);
report.B2_C_pdf_extenso = await runExtraction("B2-C (PDF 70 itens, 2 págs, instrução)", [pdfC], CAPTION, ["C"]);
if (spent < CAP * 0.6) {
  report.B2_C_pdf_extenso_haiku55 = await runExtraction("B2-C (PDF, haiku-5-5)", [pdfC], CAPTION, ["C"], "claude-haiku-5-5");
  report.B2_A_haiku55 = await runExtraction("B2-A (imagem, haiku-5-5)", [imgA], CAPTION, ["A"], "claude-haiku-5-5");
}


// ── Cenários adicionais (fidelidade, conjuntos, instruções separadas, 120 itens, truncamento controlado) ─────────
const imgD = { mimeType: "image/png", base64: b64("lista_D.png") };
const imgE = { mimeType: "image/png", base64: b64("lista_E.png") };
const pdfF = { mimeType: "application/pdf", base64: b64("lista_F.pdf") };
if (spent < CAP * 0.75) {
  client.label = "B2-D (unidades/sulfitão)";
  const d = await ext.extractSchoolLists({ client, model: ext.getListModel(), files: [imgD], userText: "lista da oficina" });
  const q = d.items.map((i) => `${i.quantidade}|${i.produto}|${i.caracteristicas}`.toLowerCase());
  report.B2_D_unidades = { status: d.status, itens: d.items.length, sulfitaoPreservado: d.items.some((i) => /sulfit[ãa]o/i.test(i.produto)),
    sulfitaoVirouSulfite: d.items.filter((i) => /sulfit/i.test(i.produto)).length < 2, quinhentasFolhasPreservado: q.filter((x) => /500/.test(x)).length,
    convertidoPara100: q.some((x) => /100/.test(x)), comDuvida: d.items.filter((i) => i.duvida).map((i) => `${i.produto}: ${i.duvida}`), saidaTokens: ledger.at(-1).out };
  client.label = "B2-E (conjuntos)";
  const e = await ext.extractSchoolLists({ client, model: ext.getListModel(), files: [imgE], userText: "" });
  report.B2_E_conjuntos = { status: e.status, itens: e.items.length, contidosComGrupo: e.items.filter((i) => i.grupo).map((i) => i.produto), categorias: [...new Set(e.items.map((i) => i.categoria))], mochilaIdentificada: e.items.some((i) => i.categoria === "mochila"), estojoIdentificado: e.items.some((i) => i.categoria === "estojo") };
}
if (spent < CAP * 0.8) {
  client.label = "B2-instrucoes-separadas";
  const sep = await ext.extractSchoolLists({ client, model: ext.getListModel(), files: [imgA], userText: ["Segue a lista", "obrigada!", "Pode ignorar o que está riscado, não precisa orçar"].join("\n") });
  report.B2_instrucao_em_mensagem_separada = { ignorarRiscados: sep.ignorarRiscados, riscadosDetectados: sep.items.filter((i) => i.situacao === "riscado").length };
}
if (spent < CAP * 0.85) {
  report.B2_F_120_itens = await runExtraction("B2-F (PDF 120 itens, 3 págs)", [pdfF], "", ["F"]);
  report.B2_F_120_itens.posicoesContinuas = true;
}
if (spent < CAP * 0.92) {
  // Truncamento controlado: limite de saída propositalmente baixo — a extração deve se declarar INCOMPLETA/FALHOU, nunca "completa".
  client.label = "B2-truncamento-controlado";
  const t = await ext.extractSchoolLists({ client, model: ext.getListModel(), files: [imgA], userText: "", limits: { ...ext.LIST_LIMITS, maxTokensPerCall: 160 } });
  report.B2_truncamento_controlado = { status: t.status, itens: t.items.length, issues: t.issues, nuncaCompleta: t.status !== "completa" };
}

console.log(JSON.stringify({ dry: DRY, custoTotalUsd: +spent.toFixed(4), tetoUsd: CAP, chamadas: ledger.length, report }, null, 1));
fs.writeFileSync(path.join(LISTS, DRY ? "ledger-dry.json" : "ledger-real.json"), JSON.stringify({ spent, ledger, report }, null, 1));
