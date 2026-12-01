#!/usr/bin/env node
// Simulador local do agente conversacional V2 — http://127.0.0.1:4320
//
//   ANTHROPIC_API_KEY=... node tools/agent-v2-lab/simulador.mjs        modelos reais
//   LAB_FAKE_MODEL=true node tools/agent-v2-lab/simulador.mjs          ensaio, sem custo
//
// Pipeline REAL (webhook, cron de rajadas, envio do painel, resolução, posse)
// sobre Redis em memória; nada vai para o WhatsApp; nada toca produção.
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLab } from "./lab.mjs";
import { resolveCardColor } from "../../lib/agent/card-color.js";
import { buildBriefingView } from "../../lib/agent/briefing.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LAB_PORT || 4320);
const fakeModel = process.env.LAB_FAKE_MODEL === "true";
const MODELS = ["claude-haiku-5-5", "claude-sonnet-5-5"];

const lab = await createLab({ fakeModel });
const H = 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
let seq = 0;

const PRESETS = {
  novo: { label: "Cliente novo", seed: () => ({}), hint: "Falo com humano?" },
  fornecedor: { label: "Fornecedor (contato novo)", seed: () => ({}), hint: "Boa tarde, sou fornecedor e gostaria de falar com o setor de compras, por gentileza." },
  pf_conhecido: { label: "Cliente PF conhecido", seed: () => ({ contact: { clientType: "pf" } }), hint: "Vocês têm caderno de desenho A3?" },
  consolidacao: { label: "Consolidação de itens (papel contact)", seed: () => ({ contact: { clientType: "pf" } }), hint: "Vocês vendem papel contact?  →  Quanto custa o transparente?  →  Preciso também de duas cartolinas brancas  →  Só isso mesmo" },
  frete: { label: "Frete (limites da política)", seed: () => ({ contact: { clientType: "pf" } }), hint: "Minha compra deu R$ 49,99, quanto fica a entrega?" },
  horario: { label: "Horário de hoje / feriado", seed: () => ({ contact: { clientType: "pf" } }), hint: "Vocês abrem amanhã? Até que horas?" },
  assumida: {
    label: "Assumida por atendente há 3 h (orçamento em preparo)",
    hint: "e aí, conseguiu ver o orçamento?",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: ago(4 * H),
      handoffReason: "orcamento_lista", handoff: { id: "hof_sim2", reason: "orcamento_lista", priority: "normal", requestedAt: ago(4 * H), trigger: "agent_v2_ai" },
      currentCycleStartedAt: ago(4.2 * H),
      history: [
        { role: "user", content: "Preciso de orçamento de 30 agendas 2027", createdAt: ago(4.1 * H) },
        { role: "assistant", content: "Vou preparar o orçamento e já te mando", sentByHuman: true, attendantName: "Ana", attendantId: "ana", createdAt: ago(3 * H) },
      ],
    } }),
  },
  pj_conhecido: { label: "Empresa (PJ) conhecida", seed: () => ({ contact: { clientType: "pj" } }), hint: "Bom dia, preciso de cotação de 20 resmas de sulfite A4 para o escritório." },
  recorrente: {
    label: "Cliente recorrente (atendimento resolvido há 3 dias)",
    hint: "Oi, tudo bem? Agora preciso de 2 estojos também.",
    seed: (phone) => ({
      contact: { clientType: "pf" },
      session: {
        phone, clientName: "Cliente", clientType: "pf", status: "resolvido", resolvedAt: ago(72 * H), handoffDone: true,
        currentCycleStartedAt: ago(74 * H), agentSummary: "Comprou 2 cadernos de 10 matérias para a filha.", cardTitle: "Produtos — cadernos",
        history: [
          { role: "user", content: "Quero 2 cadernos de 10 matérias", createdAt: ago(74 * H) },
          { role: "assistant", content: "Separado! Pode retirar quando quiser.", sentByHuman: true, attendantName: "Ana", attendantId: "ana", createdAt: ago(73 * H) },
        ],
      },
    }),
  },
  aguardando: {
    label: "Já encaminhado, aguardando a equipe",
    hint: "Ninguém vai me responder?",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "aguardando_humano", handoffDone: true, handoffAt: ago(15 * 60e3),
      handoffReason: "estoque_preco", handoff: { id: "hof_sim", reason: "estoque_preco", priority: "normal", requestedAt: ago(15 * 60e3), trigger: "agent_v2_ai" },
      currentCycleStartedAt: ago(16 * 60e3), agentSummary: "Quer saber se há caderno de desenho A3 e o preço.",
      history: [
        { role: "user", content: "Vocês têm caderno de desenho A3? Quanto custa?", createdAt: ago(16 * 60e3) },
        { role: "assistant", content: "Vou passar para a equipe conferir esse item e o valor.", agentV2: true, createdAt: ago(15 * 60e3) },
      ],
    } }),
  },
  pos_venda: {
    label: "Pós-venda: avaliação solicitada",
    hint: "Avaliei! Deixei 5 estrelas.",
    seed: (phone) => ({ session: {
      phone, clientName: "Cliente", clientType: "pf", status: "resolvido", resolvedAt: ago(26 * H), handoffDone: true, currentCycleStartedAt: ago(28 * H),
      postSaleFeedback: { resolutionId: "33333333-3333-4333-8333-333333333333", createdAt: ago(26 * H), review: { state: "requested", requestedAt: ago(H) } },
      history: [{ role: "assistant", content: "Muito obrigado por escolher a Sartec Papelaria! … Avaliar no Google", messageType: "template", sentByTemplate: true, postSaleReview: true, createdAt: ago(H) }],
    } }),
  },
};

const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
async function readJson(req) { const chunks = []; for await (const c of req) chunks.push(c); return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }

function label(m) {
  if (m.role === "user") return "cliente";
  if (m.role === "system" || m.messageType === "internal_note") return "sistema";
  if (m.sentByHuman) return "atendente";
  if (m.sentByTemplate || m.messageType === "template") return "template";
  return "assistente";
}

async function state(phone) {
  const s = await lab.getSession(phone);
  if (!s) return null;
  const att = lab.attendance.deriveAttendanceState(s);
  const traces = await lab.getTraces(phone);
  const totals = traces.reduce((a, t) => ({
    turns: a.turns + 1, cost: a.cost + (t.usage?.cost || 0), input: a.input + (t.usage?.input || 0), cacheRead: a.cacheRead + (t.usage?.cacheRead || 0),
    output: a.output + (t.usage?.output || 0), latencyMs: a.latencyMs + (t.usage?.latencyMs || 0),
  }), { turns: 0, cost: 0, input: 0, cacheRead: 0, output: 0, latencyMs: 0 });
  return {
    phone,
    resumo: {
      estado: att.state, status: s.status || "ativo", perfil: s.clientType || "—", categoria: s.demandType || "—",
      encaminhado: s.handoffDone ? `${s.handoff?.reason || s.handoffReason} · prioridade ${s.handoffPriority || s.handoff?.priority || "normal"} · ${s.handoff?.trigger || ""}` : "não",
      atendente: s.activeAttendant?.name || null, cardTitle: s.cardTitle || "—", resumoInterno: s.agentSummary || "—", itens: s.agentItems || [],
      corDoCard: resolveCardColor(s) + (s.cardColor?.downgraded ? ` (IA propôs ${s.cardColor.proposed}; rebaixada: ${s.cardColor.downgraded})` : ""),
      briefing: buildBriefingView(s),
    },
    historico: (s.history || []).map((m) => ({ quem: label(m), nome: m.attendantName || null, texto: typeof m.content === "string" ? m.content : "[mídia]", at: m.createdAt, modelo: m.agentModel || null, botoes: m.messageType === "interactive_buttons" })),
    traces, totals, model: lab.model(),
  };
}

async function withShadow(phone, result, compare) {
  if (!compare) return { ...result, shadow: null };
  const other = MODELS.find((m) => m !== lab.model());
  try {
    const t = result.traces.at(-1);
    if (!t?.sessionAtTurn) return { ...result, shadow: { model: other, skipped: "a IA não foi chamada neste turno" } };
    return { ...result, shadow: await lab.shadowTurn(t.sessionAtTurn, other, { events: t.events || [] }) };
  } catch (err) { return { ...result, shadow: { model: other, error: err.message } }; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(await readFile(path.join(HERE, "simulador.html")));
    }
    if (url.pathname === "/api/info") return json(res, 200, { fakeModel, model: lab.model(), models: MODELS, presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.label])), hints: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.hint || ""])) });
    if (url.pathname === "/api/estado") return json(res, 200, await state(url.searchParams.get("phone")));
    if (req.method !== "POST") return json(res, 404, { error: "não encontrado" });
    const b = await readJson(req);
    switch (url.pathname) {
      case "/api/modelo": if (MODELS.includes(b.model)) lab.setModel(b.model); return json(res, 200, { model: lab.model() });
      case "/api/conversa": {
        const phone = `5512900${String(++seq).padStart(6, "0")}`;
        const seed = (PRESETS[b.preset] || PRESETS.novo).seed(phone);
        if (seed.session) await lab.setSession(phone, { ...seed.session, phone });
        if (seed.contact) await lab.redis.set(`sartec:contact:${phone}`, JSON.stringify(seed.contact));
        return json(res, 200, { phone, estado: await state(phone) });
      }
      case "/api/cliente": return json(res, 200, { ...(await withShadow(b.phone, await lab.customer(b.phone, b.text, b.name || "Cliente"), b.compare)), estado: await state(b.phone) });
      case "/api/botao": return json(res, 200, { ...(await withShadow(b.phone, await lab.button(b.phone, b.id), b.compare)), estado: await state(b.phone) });
      case "/api/atendente/abrir": await lab.attendantOpens(b.phone, b.name || "Ana"); return json(res, 200, { estado: await state(b.phone) });
      case "/api/atendente/fechar": await lab.attendantCloses(b.phone, b.name || "Ana"); return json(res, 200, { estado: await state(b.phone) });
      case "/api/atendente/enviar": await lab.attendantSays(b.phone, b.name || "Ana", b.text); return json(res, 200, { estado: await state(b.phone) });
      case "/api/resolver": await lab.resolve(b.phone); return json(res, 200, { estado: await state(b.phone) });
      // Exceção de funcionamento (horário CONFIRMADO) — mesmo formato da chave de produção, sem interface no painel.
      // { "AAAA-MM-DD": { aberto: true, abre: "08:30", fecha: "13:00", nota: "..." } } ou { aberto: false }
      case "/api/excecoes": await lab.redis.set("sartec:settings:storeHoursExceptions", JSON.stringify(b.excecoes || {})); return json(res, 200, { ok: true });
      case "/api/tempo": {
        // "Avança o relógio": recua todos os horários da conversa (retorno após resolução, posse expirada, etc.).
        const s = await lab.getSession(b.phone);
        const shift = (v) => (v ? new Date(new Date(v).getTime() - b.minutes * 60e3).toISOString() : v);
        for (const k of ["resolvedAt", "handoffAt", "currentCycleStartedAt", "cycleStartedAt", "activeAttendantAt", "lastAgentV2ReplyAt", "lastHumanReply", "lastActivityAt", "firstHumanReplyAt"]) if (s[k]) s[k] = shift(s[k]);
        if (s.handoff) s.handoff.requestedAt = shift(s.handoff.requestedAt);
        for (const m of s.history || []) m.createdAt = shift(m.createdAt);
        await lab.setSession(b.phone, s);
        return json(res, 200, { estado: await state(b.phone) });
      }
      default: return json(res, 404, { error: "não encontrado" });
    }
  } catch (err) {
    console.error("[simulador]", err);
    return json(res, 500, { error: err.message });
  }
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`\nSimulador do agente V2: http://127.0.0.1:${PORT}/`);
  console.log(fakeModel ? "MODO ENSAIO (modelo falso, sem custo, sem valor de qualidade)" : `Modelos reais · padrão ${lab.model()}`);
  console.log("Pipeline real sobre Redis em memória · WhatsApp interceptado · Ctrl+C encerra\n");
});
