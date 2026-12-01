// Briefing do atendimento (V2.1) — visão única, compacta, sem alertas e sem
// metadados de atualização. Pura: monta as seções a partir da sessão; o painel
// só desenha. Seção sem conteúdo não aparece; nada é inferido por palavra-chave
// (o resumo antigo do chat deduzia "Pedido urgente", prazo etc. por regex).
//
// Fontes, em ordem:
//   - session.briefing (IA V2, atualizado a cada turno, só do ciclo atual);
//   - agentSummary / agentItems / cardTitle (fluxo anterior, também do ciclo);
//   - previousCycles (contexto do último atendimento relevante).

const clean = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");
const key = (s) => clean(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function dedupe(list, seen) {
  const out = [];
  for (const raw of list || []) {
    const v = clean(raw);
    const k = key(v);
    if (!v || !k || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

const isRealName = (n) => {
  const v = clean(n);
  return Boolean(v) && v !== "—" && v.toLowerCase() !== "cliente" && !/^\+?\d[\d\s()-]{6,}$/.test(v);
};

function dateBR(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });
}

/** Último atendimento anterior com algo útil a dizer (resumo, pedido ou título). */
export function lastRelevantCycle(session) {
  const cycles = Array.isArray(session?.previousCycles) ? session.previousCycles : [];
  for (let i = cycles.length - 1; i >= 0; i--) {
    const c = cycles[i] || {};
    const text = clean(c.briefing?.pedidoAtual) || clean(c.agentSummary) || clean(c.cardTitle);
    if (text) return { text, at: c.resolvedAt || c.handoffAt || c.startedAt || null };
  }
  return null;
}

/**
 * → { identificacao, perfil, pedidoAtual, produtos[], informacoes[], pendencias[], contextoAnterior }
 *   (campos vazios = seção omitida). Nunca inclui horário de atualização.
 */
export function buildBriefingView(session) {
  if (!session) return null;
  const sameCycle = (b) => b && (b.cycleId || null) === (session.cycleId || null);
  const ai = sameCycle(session.briefing) ? session.briefing : null;
  const seen = new Set();

  const name = isRealName(session.clientName) ? clean(session.clientName) : "";
  const identificacao = name;

  const perfilParts = [];
  if (session.clientType === "pj") perfilParts.push("Pessoa jurídica");
  else if (session.clientType === "pf") perfilParts.push("Pessoa física");
  if (session.contactCategory === "fornecedor" || session.demandType === "fornecedor") perfilParts.push("Fornecedor");
  const prev = lastRelevantCycle(session);
  const recurring = Boolean(session.returning) || (Array.isArray(session.previousCycles) && session.previousCycles.length > 0);
  if (recurring) perfilParts.push("Cliente recorrente");
  const perfil = perfilParts.join(" · ");

  const pedidoAtual = clean(ai?.pedidoAtual) || clean(session.agentSummary) || clean(session.cardTitle) || "";
  if (pedidoAtual) seen.add(key(pedidoAtual));

  const produtos = dedupe(Array.isArray(session.agentItems) ? session.agentItems : [], seen);
  const informacoes = dedupe(ai?.informacoes || [], seen);
  const pendencias = dedupe(ai?.pendencias || [], seen);

  let contextoAnterior = "";
  if (prev && key(prev.text) !== key(pedidoAtual)) {
    const d = dateBR(prev.at);
    contextoAnterior = d ? `${d}: ${prev.text}` : prev.text;
  }

  return { identificacao, perfil, pedidoAtual, produtos, informacoes, pendencias, contextoAnterior };
}

/** Assinatura do conteúdo (o painel redesenha só quando muda; sem carimbo de hora). */
export function briefingSignature(view) {
  return view ? JSON.stringify(view) : "";
}
