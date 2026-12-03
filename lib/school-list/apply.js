// Aplicação do resultado da extração à sessão — puro, sem IA e sem I/O. Roda SOB o lock (só grava).
// Camadas: extração FIEL (extraction.js) → regras COMERCIAIS (commercial.js) → gravação (aqui).
//
//   cotacao       → schoolList.items e briefing.itens "ativo" (únicos que entram nos totais);
//   foraDaCotacao → schoolList.excludedItems (com motivo) e briefing.itens "cancelado" quando riscado a pedido;
//   aConfirmar    → schoolList.pendingConfirmation (com motivo) e pendências do briefing — nada é decidido sozinho;
//   consolidação por ARQUIVO (byFile): reprocessar o mesmo arquivo substitui, arquivo novo acrescenta;
//   itensFieis    → a leitura original completa (para conferência/auditoria), independente da cotação;
//   extração incompleta nunca é apresentada como lista completa (confiança "low" + pendência).
import { applyCommercialPolicy } from "./commercial.js";
import { itemToText } from "./extraction.js";

const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
const uniq = (arr) => arr.filter((x, i) => x && arr.indexOf(x) === i);
const MOTIVO_TXT = {
  riscado_a_pedido: "riscado, fora do orçamento a pedido do cliente",
  politica_comercial: "fora da cotação por política comercial",
  riscado_sem_instrucao: "riscado na lista (cliente não disse se entra)",
  leitura_incerta: "leitura incerta",
  ambiguidade: "ambiguidade a confirmar",
};

/**
 * @param extraction resultado de extractSchoolLists()
 * @param opts { effectiveText, fileIds: ["wamid…", …] (mesma ordem dos arquivos), prevSchoolList, now, policy }
 */
export function buildListApplication(extraction, { effectiveText = "", fileIds = [], prevSchoolList = null, now = new Date(), policy } = {}) {
  const { cotacao, foraDaCotacao, aConfirmar } = applyCommercialPolicy(extraction, policy);
  const idOf = (arquivo) => fileIds[arquivo - 1] || `arquivo_${arquivo}`;
  const byFile = { ...(prevSchoolList?.byFile || {}) };
  for (const f of extraction.files) {
    const mine = (arr) => arr.filter((x) => (x.item || x).fonte.arquivo === f.index);
    byFile[idOf(f.index)] = {
      status: f.status, legibilidade: f.legibilidade, n: f.items,
      ativos: mine(cotacao).map(itemToText),
      excluidos: mine(foraDaCotacao).map((x) => `${itemToText(x.item)} — ${MOTIVO_TXT[x.motivo]}`),
      aConfirmar: mine(aConfirmar).map((x) => `${itemToText(x.item)} — ${MOTIVO_TXT[x.motivo]}${x.item.observacao ? ` (${x.item.observacao})` : ""}${x.item.duvida ? ` (${x.item.duvida})` : ""}`),
      fieis: extraction.items.filter((x) => x.fonte.arquivo === f.index).slice(0, 250).map((x) => ({ p: x.posicao, t: itemToText(x), s: x.situacao, c: x.categoria, ...(x.duvida ? { d: x.duvida } : {}) })),
    };
  }
  const flat = (k) => Object.values(byFile).flatMap((v) => v[k] || []);
  const files = Object.values(byFile);
  const naoLidos = extraction.naoLidos || [];
  const status = files.length && files.every((v) => v.status === "completa") && !naoLidos.length ? "completa" : "incompleta";
  const confidence = status !== "completa" ? "low"
    : (files.some((v) => v.legibilidade === "ruim") || aConfirmar.length ? "medium" : "high");
  const notes = clip(extraction.instrucoes.join(" | "), 300) || null;

  const schoolList = {
    studentName: extraction.header.aluno || null,
    school: extraction.header.escola || null,
    grade: extraction.header.serie || null,
    items: flat("ativos"),
    excludedItems: flat("excluidos"),
    pendingConfirmation: flat("aConfirmar"),
    byFile,
    notes,
    confidence,
    source: extraction.files.length > 1 ? "multi" : (extraction.files.length === 1 ? "arquivo" : "text"),
    rawText: clip(effectiveText, 800) || null,
    updatedAt: now.toISOString(),
    extraction: {
      status, files: extraction.files.map((f) => ({ index: f.index, status: f.status, items: f.items, continuations: f.continuations, issues: f.issues })),
      counts: { ativos: cotacao.length, excluidos: foraDaCotacao.length, aConfirmar: aConfirmar.length },
      instrucoes: extraction.instrucoes, ignorarRiscados: extraction.ignorarRiscados, issues: uniq(extraction.issues),
      naoLidos, batches: extraction.batches || 1, at: now.toISOString(),
    },
  };

  // Itens do briefing (mergeItems casa por NOME de produto): o mesmo produto em listas diferentes ganha o sufixo
  // da lista para não se sobrescrever; itens do mesmo arquivo com o mesmo nome (repetição legítima) ganham a posição.
  const multi = extraction.files.length > 1;
  const seen = new Map();
  for (const it of [...cotacao, ...foraDaCotacao.map((x) => x.item)]) { const k = norm(it.produto); seen.set(k, [...(seen.get(k) || []), `${it.fonte.arquivo}:${it.posicao}`]); }
  const nameOf = (it) => {
    const occ = seen.get(norm(it.produto)) || [];
    if (occ.length <= 1) return it.produto;
    const sameFile = occ.filter((o) => o.startsWith(`${it.fonte.arquivo}:`)).length > 1;
    return `${it.produto} · ${multi ? `lista ${it.fonte.arquivo}` : ""}${sameFile ? `${multi ? " " : ""}#${it.posicao}` : ""}`.trim();
  };
  const itens = [
    ...cotacao.map((it) => ({ produto: nameOf(it), quantidade: it.quantidade, caracteristicas: it.caracteristicas, situacao: "ativo" })),
    ...foraDaCotacao.filter((x) => x.motivo === "riscado_a_pedido").map((x) => ({ produto: nameOf(x.item), quantidade: x.item.quantidade,
      caracteristicas: clip(`${x.item.caracteristicas}${x.item.caracteristicas ? "; " : ""}${MOTIVO_TXT[x.motivo]}`, 140), situacao: "cancelado" })),
  ];

  const pendencias = [];
  const cnt = (m) => aConfirmar.filter((x) => x.motivo === m);
  if (cnt("riscado_sem_instrucao").length) pendencias.push(`Confirmar com o cliente: ${cnt("riscado_sem_instrucao").length} item(ns) riscado(s) na lista (ele não disse se devem entrar)`);
  if (cnt("leitura_incerta").length) pendencias.push(`Confirmar leitura de ${cnt("leitura_incerta").length} item(ns) incerto(s): ${cnt("leitura_incerta").slice(0, 3).map((x) => clip(x.item.produto, 40)).join("; ")}`);
  if (cnt("ambiguidade").length) pendencias.push(`Confirmar ${cnt("ambiguidade").length} item(ns) ambíguo(s): ${cnt("ambiguidade").slice(0, 3).map((x) => `${clip(x.item.produto, 30)} (${clip(x.item.duvida, 40)})`).join("; ")}`);
  if (status !== "completa") pendencias.push("Leitura da lista incompleta — conferir os arquivos originais antes de orçar");
  if (naoLidos.length) pendencias.push(`${naoLidos.length} arquivo(s) além do limite de leitura automática — estão na conversa, conferir manualmente`);
  if (extraction.files.some((f) => f.legibilidade === "ruim")) pendencias.push("Arquivo com baixa legibilidade — conferir o original");
  const informacoes = [];
  const riscados = foraDaCotacao.filter((x) => x.motivo === "riscado_a_pedido").length;
  if (extraction.ignorarRiscados && riscados) informacoes.push(`Cliente pediu para NÃO considerar os itens riscados (${riscados} fora da cotação)`);
  for (const x of extraction.instrucoes.slice(0, 3)) informacoes.push(`Instrução do cliente: ${clip(x, 120)}`);

  return { schoolList, briefing: { itens, informacoes: uniq(informacoes), pendencias: uniq(pendencias) },
    summary: { status, ativos: cotacao.length, excluidos: foraDaCotacao.length, aConfirmar: aConfirmar.length, files: extraction.files.length, naoLidos: naoLidos.length } };
}
