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

// ── Itens estruturados do pedido (V2.1.1) ─────────────────────────────────
// { produto, quantidade, caracteristicas, situacao: "ativo"|"cancelado" }
export const itemKey = (produto) => key(produto);

export function formatItem(i, { withStatus = false } = {}) {
  const base = [i.quantidade ? `${i.quantidade} ${i.produto}` : i.produto, i.caracteristicas].filter(Boolean).join(", ");
  return withStatus && i.situacao === "cancelado" ? `${base} (cancelado)` : base;
}

/**
 * Funde a lista nova da IA com a anterior, pelo nome do produto:
 *  - mesmo produto → a versão nova substitui (correção de quantidade/característica);
 *  - situacao "cancelado" → fica marcado como cancelado;
 *  - produto da lista anterior que a IA não repetiu → é mantido (uma mensagem
 *    sobre outro assunto não apaga o que continua valendo).
 */
export function mergeItems(prev = [], next = []) {
  const out = (prev || []).map((i) => ({ ...i }));
  const idx = new Map(out.map((i, n) => [itemKey(i.produto), n]));
  for (const it of next || []) {
    const k = itemKey(it.produto);
    if (!k) continue;
    if (idx.has(k)) out[idx.get(k)] = { ...out[idx.get(k)], ...it };
    else { idx.set(k, out.length); out.push({ ...it }); }
  }
  return out;
}

/** Itens estruturados do ciclo atual (vazio se o briefing é de outro ciclo). */
export function cycleItems(session) {
  const b = session?.briefing;
  if (!b || (b.cycleId || null) !== (session.cycleId || null) || !Array.isArray(b.itens)) return [];
  return b.itens;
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
 * V2.1.2: arquivos (fotos/PDFs) do cliente no ciclo atual, contados do histórico
 * — determinístico, sem IA. Nunca afirma que foram interpretados; aponta os que
 * o assistente não conseguiu ler (agentMediaUnread).
 */
export function cycleFilesLine(session) {
  const start = Date.parse(session?.currentCycleStartedAt || session?.cycleStartedAt || "") || 0;
  const files = (session?.history || []).filter((m) => m.role === "user" &&
    (m.mediaType === "image" || m.mediaType === "document") && (Date.parse(m.createdAt) || 0) >= start);
  if (!files.length) return "";
  const imgs = files.filter((f) => f.mediaType === "image").length;
  const docs = files.length - imgs;
  const parts = [
    imgs ? `${imgs} ${imgs === 1 ? "imagem" : "imagens"}` : "",
    docs ? `${docs} ${docs === 1 ? "documento (PDF)" : "documentos (PDF)"}` : "",
  ].filter(Boolean).join(" e ");
  const unread = files.filter((f) => f.agentMediaUnread).length;
  return `Arquivos recebidos: ${parts} — conferir no histórico` +
    (unread ? `; ${unread} não ${unread === 1 ? "foi lido" : "foram lidos"} pelo assistente.` : ".");
}

/**
 * → { identificacao, perfil, pedidoAtual, produtos[], cancelados[], informacoes[], pendencias[], contextoAnterior }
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

  const structured = cycleItems(session);
  const produtos = structured.length
    ? dedupe(structured.filter((i) => i.situacao !== "cancelado").map((i) => formatItem(i)), seen)
    : dedupe(Array.isArray(session.agentItems) ? session.agentItems : [], seen);
  const cancelados = dedupe(structured.filter((i) => i.situacao === "cancelado").map((i) => formatItem(i)), seen);
  const filesLine = cycleFilesLine(session);
  const informacoes = dedupe([...(filesLine ? [filesLine] : []), ...(ai?.informacoes || [])], seen);
  const pendencias = dedupe(ai?.pendencias || [], seen);

  let contextoAnterior = "";
  if (prev && key(prev.text) !== key(pedidoAtual)) {
    const d = dateBR(prev.at);
    contextoAnterior = d ? `${d}: ${prev.text}` : prev.text;
  }

  return { identificacao, perfil, pedidoAtual, produtos, cancelados, informacoes, pendencias, contextoAnterior };
}

/** Assinatura do conteúdo (o painel redesenha só quando muda; sem carimbo de hora). */
export function briefingSignature(view) {
  return view ? JSON.stringify(view) : "";
}
