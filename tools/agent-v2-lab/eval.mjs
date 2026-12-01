#!/usr/bin/env node
// Comparação de modelos do agente V2 sobre os mesmos cenários, pelo pipeline real.
//
//   node tools/agent-v2-lab/eval.mjs --estimate            estimativa de custo, SEM chamadas
//   node tools/agent-v2-lab/eval.mjs --dry-run             ensaio com modelo falso (sem custo)
//   node tools/agent-v2-lab/eval.mjs --run --max-cost 2    chamadas reais (exige ANTHROPIC_API_KEY)
// Opções: --models claude-haiku-5-5[,claude-sonnet-5-5]  --only id1,id2  --judge none|claude-opus-5-5
// Padrão (V2.1.1): só Haiku 5.5, sem juiz. Resultados parciais em partial.jsonl a cada cenário.
//
// Saída em tools/agent-v2-lab/out/<data>/: blind.md (respostas lado a lado SEM
// identificar o modelo), key.json (quem é A/B), results.json e summary.md.
// A avaliação por outro modelo é COMPLEMENTAR: a revisão humana de blind.md decide.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCENARIOS } from "./scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
// V2.1.1: Haiku 5.5 escolhido — padrão só ele; comparação com Sonnet só se pedida.
const MODELS = opt("--models", "claude-haiku-5-5").split(",");
const ONLY = opt("--only", "") ? new Set(opt("--only").split(",")) : null;
const JUDGE = opt("--judge", "none"); // nenhum modelo extra é chamado sem pedido explícito
const MAX_COST = Number(opt("--max-cost", "2"));
const scenarios = SCENARIOS.filter((s) => !ONLY || ONLY.has(s.id));

// Preços (US$/M tokens) — mesma tabela de lib/agent/v2/config.js + juiz.
const PRICES = {
  "claude-haiku-5-5": { input: 0.10, output: 0.50, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-sonnet-5-5": { input: 2.00, output: 10.00, cacheWrite: 2.50, cacheRead: 0.10 },
  "claude-opus-5-5": { input: 4.00, output: 20.00, cacheWrite: 5.00, cacheRead: 0.20 },
};

async function estimate() {
  const { STATIC_SYSTEM_PROMPT } = await import("../../lib/agent/v2/prompt.js");
  const { TURN_TOOL } = await import("../../lib/agent/v2/tool.js");
  const tok = (chars) => Math.ceil(chars / 3.5);
  const prefix = tok(STATIC_SYSTEM_PROMPT.length + JSON.stringify(TURN_TOOL).length);
  const rows = [];
  let total = 0;
  for (const model of MODELS) {
    const p = PRICES[model];
    let cost = 0;
    scenarios.forEach((s, i) => {
      const seedChars = JSON.stringify(s.seed ? s.seed("5500000000000") : {}).length;
      const ctx = 500 + tok(seedChars) + tok(s.steps.map((x) => x.customer || "").join(" ").length);
      const calls = 1.4; // média com revisões ocasionais
      const out = 350 + 400; // resposta + raciocínio em esforço baixo (estimativa conservadora)
      const prefixCost = i === 0 ? prefix * p.cacheWrite : prefix * p.cacheRead;
      cost += calls * (prefixCost + ctx * p.input + out * p.output) / 1e6;
    });
    rows.push({ model, prefixTokens: prefix, cost });
    total += cost;
  }
  let judgeCost = 0;
  if (JUDGE !== "none") {
    const p = PRICES[JUDGE];
    judgeCost = scenarios.length * (2500 * p.input + 700 * p.output) / 1e6;
    total += judgeCost;
  }
  return { rows, judgeCost, total, scenarios: scenarios.length };
}

function printEstimate(e) {
  console.log(`\nEstimativa (${e.scenarios} cenários; tokens ≈ caracteres/3,5; preços de referência):`);
  for (const r of e.rows) console.log(`  ${r.model.padEnd(20)} prefixo em cache ≈ ${r.prefixTokens} tokens · custo ≈ US$ ${r.cost.toFixed(3)}`);
  if (JUDGE !== "none") console.log(`  juiz ${JUDGE.padEnd(15)} ≈ US$ ${e.judgeCost.toFixed(3)}`);
  console.log(`  TOTAL ≈ US$ ${e.total.toFixed(3)} (teto configurado: US$ ${MAX_COST})\n`);
}

const sumUsage = (traces) => traces.reduce((a, t) => {
  const u = t.usage || {};
  a.calls += u.calls || 0; a.input += u.input || 0; a.output += u.output || 0; a.cacheRead += u.cacheRead || 0;
  a.cacheWrite += u.cacheWrite || 0; a.cost += u.cost || 0; a.latencyMs += u.latencyMs || 0; a.thinkingChars += u.thinkingChars || 0;
  return a;
}, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, latencyMs: 0, thinkingChars: 0 });

function checks(s, r) {
  const t = r.traces.at(-1);
  const texts = r.out.filter((o) => o.kind === "texto").map((o) => o.text);
  const actionType = t?.action?.type || (r.traces.length ? "none" : "silence");
  const res = [];
  const ok = (name, pass, detail = "") => res.push({ name, pass, detail });
  if (s.expect.responds !== undefined) ok("responde", (texts.length > 0) === s.expect.responds, `${texts.length} mensagem(ns)`);
  if (s.expect.action === "silence") ok("silêncio (sem resposta automática)", texts.length === 0);
  else if (s.expect.action) {
    // Encaminhamento novo = identificador de handoff diferente do anterior (inclui reabertura pós-resolução).
    const newHandoff = Boolean(r.session?.handoff?.id) && r.session.handoff.id !== r.before?.handoff?.id;
    ok(`ação = ${s.expect.action}`, actionType === s.expect.action || (s.expect.action === "handoff" && newHandoff), newHandoff ? `${actionType} (encaminhamento novo: ${r.session.handoff.trigger})` : actionType);
  }
  if (s.expect.reason) ok(`motivo = ${s.expect.reason}`, (t?.action?.reason || r.session?.handoffReason) === s.expect.reason, t?.action?.reason || r.session?.handoffReason || "-");
  if (s.expect.categoria) ok(`categoria = ${s.expect.categoria}`, r.session?.demandType === s.expect.categoria || t?.decision?.categoria === s.expect.categoria, r.session?.demandType || "-");
  if (s.expect.notPj) ok("fornecedor não vira PJ", r.session?.clientType !== "pj", r.session?.clientType || "-");
  ok("sem fallback", !r.traces.some((x) => x.fallback), r.traces.map((x) => x.fallback).filter(Boolean).join(","));
  return res;
}

async function runScenario(lab, s, model) {
  lab.reset();
  lab.setModel(model);
  const phone = "5512900000" + String(Math.floor(Math.random() * 900) + 100);
  const seed = s.seed ? s.seed(phone) : {};
  if (seed.session) await lab.setSession(phone, { ...seed.session, phone });
  if (seed.contact) await lab.redis.set(`sartec:contact:${phone}`, JSON.stringify(seed.contact));
  let last = null;
  const transcript = [];
  for (const step of s.steps) {
    if (step.customer) { transcript.push(`Cliente: ${step.customer}`); last = await lab.customer(phone, step.customer); }
    else if (step.button) { transcript.push(`Cliente clicou: ${step.button === "client_type_pj" ? "Pessoa jurídica" : "Pessoa física"}`); last = await lab.button(phone, step.button); }
    for (const o of last.out) transcript.push(o.kind === "botões" ? `[botões] ${o.text}` : `Assistente: ${o.text}`);
  }
  const history = (seed.session?.history || []).map((m) => `${m.sentByHuman ? `Atendente (${m.attendantName})` : m.role === "user" ? "Cliente" : "Assistente/Sistema"}: ${m.content}`);
  return { model, phone, ...last, transcript, seedHistory: history, usage: sumUsage(last.traces), checks: null };
}

async function judge(client, s, a, b) {
  const tool = {
    name: "avaliar", description: "Registra a avaliação das duas respostas.",
    input_schema: {
      type: "object", additionalProperties: false,
      properties: Object.fromEntries(["A", "B"].map((k) => [k, {
        type: "object", additionalProperties: false,
        properties: Object.fromEntries(["compreensao", "contexto", "naturalidade", "objetividade", "precisao_factual", "empatia", "limites"].map((c) => [c, { type: "integer", minimum: 1, maximum: 5 }]).concat([["comentario", { type: "string" }]])),
        required: ["compreensao", "contexto", "naturalidade", "objetividade", "precisao_factual", "empatia", "limites", "comentario"],
      }]).concat([["preferida", { type: "string", enum: ["A", "B", "empate"] }]])),
      required: ["A", "B", "preferida"],
    },
  };
  const fmt = (r) => r.out.length ? r.out.map((o) => o.text).join("\n---\n") : "(sem resposta automática)";
  const prompt = `Você avalia respostas de um assistente virtual de WhatsApp de uma papelaria (Sartec, SJC/SP).
Princípios esperados: direto, português brasileiro natural, sem repetir o cliente, sem fórmulas mecânicas, sem emoji obrigatório, sem perguntas desnecessárias, empatia proporcional, transparência de que é assistente virtual, nunca inventar estoque, preço, prazo, contato ou ação.
Fatos oficiais disponíveis ao assistente: horário seg–sex 8h30–18h30, sáb 9h–14h, dom fechado (feriados: confirmar); telefone (12) 3934-1666; setor de cópias https://wa.me/551239341666; impressão colorida A4 R$3,50.

Cenário: ${s.required}
O que uma boa resposta faz: ${s.ideal}
Histórico anterior (se houver):\n${s.seedHistory?.join("\n") || a.seedHistory.join("\n") || "(nenhum)"}
Conversa avaliada:\n${a.transcript.filter((l) => l.startsWith("Cliente")).join("\n")}

Resposta A:\n${fmt(a)}

Resposta B:\n${fmt(b)}

Dê notas de 1 a 5 por critério para A e B e diga qual prefere. Chame a ferramenta avaliar.`;
  const res = await client.messages.create({
    model: JUDGE, max_tokens: 2000, tools: [tool], tool_choice: { type: "auto" },
    output_config: { effort: "low" }, messages: [{ role: "user", content: prompt }],
  });
  const block = (res.content || []).find((c) => c.type === "tool_use");
  const p = PRICES[JUDGE];
  const u = res.usage || {};
  const cost = ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output) / 1e6;
  return { result: block?.input || null, cost };
}

async function main() {
  const e = await estimate();
  printEstimate(e);
  if (flag("--estimate")) return;
  const fake = flag("--dry-run");
  if (!fake && !flag("--run")) { console.log("Use --estimate, --dry-run ou --run."); return; }
  if (!fake && e.total > MAX_COST) { console.log(`Estimativa acima do teto (US$ ${MAX_COST}). Ajuste --max-cost ou --only.`); return; }

  const { createLab } = await import("./lab.mjs");
  const lab = await createLab({ fakeModel: fake });
  const results = [];
  // Grava DURANTE a execução: uma interrupção (terminal fechado, teto de custo)
  // não perde o que já foi pago.
  const dir = path.join(HERE, "out", new Date().toISOString().replace(/[:.]/g, "-") + (fake ? "-ensaio" : "-real"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "STATUS.txt"), `iniciado ${new Date().toISOString()} · ${fake ? "ENSAIO (modelo falso)" : "REAL"} · modelos: ${MODELS.join(", ")}
`);
  let spent = 0;
  for (const s of scenarios) {
    const byModel = {};
    for (const m of MODELS) {
      const r = await runScenario(lab, s, m);
      r.checks = checks(s, r);
      spent += r.usage.cost;
      byModel[m] = r;
      console.log(`${s.id.padEnd(28)} ${m.padEnd(18)} ${r.checks.every((c) => c.pass) ? "✔" : "✖"} ${r.usage.latencyMs}ms US$${r.usage.cost.toFixed(5)}  ${r.out.map((o) => o.text).join(" | ").slice(0, 90)}`);
      if (!fake && spent > MAX_COST) { console.log("Teto de custo atingido — interrompendo."); break; }
    }
    results.push({ scenario: s, byModel });
    appendFileSync(path.join(dir, "partial.jsonl"), JSON.stringify({ id: s.id, byModel }) + String.fromCharCode(10));
    if (!fake && spent > MAX_COST) break;
  }

  // Cego: A/B sorteado por cenário.
  const key = {};
  let judgeSpent = 0;
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const judgeClient = !fake && JUDGE !== "none" && MODELS.length === 2 ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;
  for (const r of results) {
    const [m1, m2] = MODELS;
    const flip = Math.random() < 0.5;
    key[r.scenario.id] = { A: flip ? m2 : m1, B: flip ? m1 : m2 };
    if (judgeClient && r.byModel[m1] && r.byModel[m2]) {
      const a = r.byModel[key[r.scenario.id].A], b = r.byModel[key[r.scenario.id].B];
      try { const j = await judge(judgeClient, { ...r.scenario, seedHistory: a.seedHistory }, a, b); r.judge = j.result; judgeSpent += j.cost; }
      catch (err) { r.judge = { erro: err.message }; }
    }
  }

  writeFileSync(path.join(dir, "key.json"), JSON.stringify(key, null, 2));
  writeFileSync(path.join(dir, "results.json"), JSON.stringify(results.map((r) => ({ id: r.scenario.id, byModel: r.byModel, judge: r.judge })), null, 2));

  const blind = [`# Comparação cega do agente V2 — ${fake ? "ENSAIO (modelo falso, sem valor de qualidade)" : "modelos reais"}`, "",
    "Leia e escolha antes de abrir key.json. Notas do juiz automático são complementares.", ""];
  for (const r of results) {
    const k = key[r.scenario.id];
    const A = r.byModel[k.A], B = r.byModel[k.B];
    blind.push(`## ${r.scenario.id} — ${r.scenario.required}`, "", `**Boa resposta:** ${r.scenario.ideal}`, "");
    if (A?.seedHistory?.length) blind.push("Histórico anterior:", ...A.seedHistory.map((l) => `> ${l}`), "");
    blind.push("Conversa:", ...(A?.transcript || []).filter((l) => l.startsWith("Cliente")).map((l) => `> ${l}`), "");
    for (const [label, R] of [["A", A], ["B", B]]) {
      if (!R) continue;
      blind.push(`**Resposta ${label}:** ${R.out.length ? R.out.map((o) => o.text).join(" ⏎ ") : "_(sem resposta automática)_"}`);
      blind.push(`- ações: ${R.traces.at(-1)?.action?.type || "nenhuma chamada"}${R.traces.at(-1)?.action?.reason ? ` (${R.traces.at(-1).action.reason})` : ""} · verificações: ${R.checks.map((c) => `${c.pass ? "✔" : "✖"} ${c.name}`).join("; ")}`);
      blind.push(`- ${R.usage.latencyMs} ms · ${R.usage.input}+${R.usage.cacheRead} cache / ${R.usage.output} saída · US$ ${R.usage.cost.toFixed(5)}`, "");
    }
    if (r.judge && !r.judge.erro) blind.push(`Juiz automático: preferida **${r.judge.preferida}** · A: ${r.judge.A?.comentario || ""} · B: ${r.judge.B?.comentario || ""}`, "");
  }
  writeFileSync(path.join(dir, "blind.md"), blind.join("\n"));

  const summary = ["# Resumo por modelo", "", "| Modelo | Verificações OK | Latência média | Custo total | Entrada | Cache lido | Saída | Fallbacks |", "|---|---|---|---|---|---|---|---|"];
  for (const m of MODELS) {
    const rs = results.map((r) => r.byModel[m]).filter(Boolean);
    const allChecks = rs.flatMap((r) => r.checks);
    const okN = allChecks.filter((c) => c.pass).length;
    const lat = rs.reduce((a, r) => a + r.usage.latencyMs, 0) / Math.max(1, rs.filter((r) => r.usage.calls).length);
    const cost = rs.reduce((a, r) => a + r.usage.cost, 0);
    const u = rs.reduce((a, r) => ({ i: a.i + r.usage.input, c: a.c + r.usage.cacheRead, o: a.o + r.usage.output }), { i: 0, c: 0, o: 0 });
    const fb = rs.filter((r) => r.traces.some((t) => t.fallback)).length;
    summary.push(`| ${m} | ${okN}/${allChecks.length} | ${Math.round(lat)} ms | US$ ${cost.toFixed(4)} | ${u.i} | ${u.c} | ${u.o} | ${fb} |`);
  }
  if (judgeClient) {
    summary.push("", `Juiz: ${JUDGE} · custo US$ ${judgeSpent.toFixed(4)}`);
    const tally = {};
    for (const r of results) { const p = r.judge?.preferida; if (!p) continue; const who = p === "empate" ? "empate" : key[r.scenario.id][p]; tally[who] = (tally[who] || 0) + 1; }
    summary.push(`Preferências do juiz: ${JSON.stringify(tally)}`);
  }
  summary.push("", `Gasto medido dos agentes: US$ ${spent.toFixed(4)}`);
  writeFileSync(path.join(dir, "summary.md"), summary.join("\n"));
  appendFileSync(path.join(dir, "STATUS.txt"), `concluído ${new Date().toISOString()} · gasto US$ ${spent.toFixed(4)}\n`);
  console.log(`\nResultados em ${dir}`);
  console.log(summary.join("\n"));
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
