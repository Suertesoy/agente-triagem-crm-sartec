// Contexto dinâmico do agente V2 (seções 4 e 5 do prompt): estado real do
// atendimento, ações já executadas, ciclo atual com AUTORIA explícita, resumo
// dos ciclos anteriores e a(s) mensagem(ns) recebida(s) agora.
//
// Corrige dois defeitos da arquitetura anterior (auditoria de 30/11/2026):
//   • mensagens de atendentes chegavam ao modelo como role "assistant" — o
//     modelo as tomava como suas (caso "Pedro consegue ver todo o histórico");
//   • as últimas 10 mensagens de TODOS os ciclos eram misturadas.
// Aqui tudo vai numa única mensagem do usuário, com rótulos de autor, e só o
// ciclo atual entra na íntegra.
import { currentCycleStart } from "./attendance.js";
import { extractLiterals, mergeLiterals } from "./knowledge.js";
import { buildTemporalContext } from "../calendar/store-hours.js";
import { deliveryHintsFromText } from "../delivery.js";
import { cycleItems, formatItem } from "../briefing.js";

const MAX_CYCLE_MESSAGES = 40;          // ciclo atual (mais que isso: mantém as últimas)
const PREVIOUS_CYCLE_TAIL = 6;          // falas finais do ciclo anterior
const PREVIOUS_CYCLES_SUMMARIZED = 3;
const MAX_LINE = 600;

const ms = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };

function textOf(m) {
  if (typeof m.content === "string") {
    if (m.content === "[áudio]" || m.mediaType === "audio") {
      return m.transcription ? `[áudio transcrito] ${m.transcription}` : "[áudio sem transcrição]";
    }
    return m.content;
  }
  if (Array.isArray(m.content)) return m.content.filter((c) => c?.type === "text").map((c) => c.text).join(" ");
  return "";
}

function mediaNote(m) {
  if (m.mediaType === "image") return m.mediaCaption ? "[imagem enviada]" : "[imagem enviada sem legenda]";
  if (m.mediaType === "document") return `[arquivo enviado${m.mediaFilename ? `: ${m.mediaFilename}` : ""}]`;
  if (Array.isArray(m.content) && m.content.some((c) => c?.type === "image")) return "[imagem enviada]";
  if (Array.isArray(m.content) && m.content.some((c) => c?.type === "document")) return "[arquivo enviado]";
  return "";
}

function ago(createdAt, now) {
  const t = ms(createdAt);
  if (t == null) return "";
  const min = Math.max(0, Math.round((now.getTime() - t) / 60000));
  if (min < 1) return "agora";
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.round(h / 24)} dias`;
}

/** Rótulo de autoria de uma entrada do histórico. null = não vai ao modelo. */
export function authorLabel(m) {
  if (!m) return null;
  if (m.messageType === "reaction_event") return null;
  if (m.role === "user") return "Cliente";
  if (m.role === "system" || m.messageType === "internal_note") return "[Sistema]";
  if (m.role === "assistant") {
    if (m.sentByHuman) return `Atendente (${m.attendantName || "equipe"})`;
    if (m.sentByTemplate || m.messageType === "template") return "[Sistema] template enviado pela equipe";
    if (m.messageType === "interactive_buttons") return "Assistente virtual (botões Pessoa física / Pessoa jurídica)";
    return "Assistente virtual";
  }
  return null;
}

export function renderLine(m, now) {
  const label = authorLabel(m);
  if (!label) return null;
  const body = [mediaNote(m), textOf(m)].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (!body) return null;
  const when = ago(m.createdAt, now);
  const extra = m.messageType === "interactive_button" ? " (clicou no botão)" : "";
  const tpl = m.templateLabel ? ` (${m.templateLabel})` : "";
  return `${label}${tpl}${extra}${when ? ` · ${when}` : ""}: ${body.slice(0, MAX_LINE)}`;
}

/** Índice da primeira mensagem do ciclo atual. */
export function cycleStartIndex(session) {
  const start = ms(currentCycleStart(session));
  const h = session.history || [];
  if (start == null) return 0;
  const i = h.findIndex((m) => (ms(m.createdAt) ?? 0) >= start);
  return i < 0 ? h.length : i;
}

/** Textos do cliente no ciclo atual (texto, legenda ou transcrição) — evidência da cor inicial. */
export function cycleClientTexts(session) {
  return (session.history || []).slice(cycleStartIndex(session))
    .filter((m) => m.role === "user")
    .map((m) => [typeof m.content === "string" ? m.content : "", m.transcription || "", m.caption || ""].filter(Boolean).join(" "))
    .filter(Boolean);
}

/**
 * Mensagens do cliente desde a última fala de assistente/atendente (o turno a responder),
 * SEM atravessar a fronteira do ciclo: uma pergunta antiga não respondida de outro
 * atendimento não é "mensagem recebida agora" (caso Tintex).
 */
export function pendingClientMessages(session) {
  const h = session.history || [];
  const out = [];
  const stop = cycleStartIndex(session);
  for (let i = h.length - 1; i >= stop; i--) {
    const m = h[i];
    if (m.role === "assistant") {
      if (m.messageType === "interactive_buttons") continue; // botões não respondem ao pedido
      break;
    }
    if (m.role === "user" && m.messageType !== "reaction_event") out.unshift(m);
  }
  return out;
}

function previousCyclesBlock(session, now, startIdx) {
  const cycles = Array.isArray(session.previousCycles) ? session.previousCycles.slice(-PREVIOUS_CYCLES_SUMMARIZED) : [];
  const lines = [];
  for (const c of cycles) {
    const parts = [];
    if (c.resolvedAt) parts.push(`resolvido ${ago(c.resolvedAt, now)}`);
    if (c.demandType) parts.push(`demanda: ${c.demandType}`);
    if (c.handoffReason) parts.push(`motivo do encaminhamento: ${c.handoffReason}`);
    if (c.cardTitle) parts.push(`card: "${String(c.cardTitle).slice(0, 80)}"`);
    if (c.agentSummary) parts.push(`resumo: ${String(c.agentSummary).slice(0, 200)}`);
    if (parts.length) lines.push(`- ${parts.join(" · ")}`);
  }
  const prev = (session.history || []).slice(0, startIdx).filter((m) => authorLabel(m));
  const tail = prev.slice(-PREVIOUS_CYCLE_TAIL).map((m) => renderLine(m, now)).filter(Boolean);
  if (!lines.length && !tail.length) return "";
  return [
    "Ciclos anteriores (use só se for relevante para o que a pessoa quer agora):",
    ...lines,
    ...(tail.length ? ["Últimas falas do atendimento anterior:", ...tail.map((l) => `  ${l}`)] : []),
  ].join("\n");
}

const STATE_EXPLAIN = {
  triagem: "triagem — ainda não encaminhado para a equipe; você conduz",
  aguardando_atendente: "aguardando_atendente — já está na fila da equipe; ninguém assumiu ainda; você não sabe se alguém já viu",
  devolvida_ao_agente: "devolvida_ao_agente — o atendente liberou a conversa; ela continua na fila da equipe e você pode responder quando agregar, sem falar pelo atendente",
  atendente_conduzindo: "atendente_conduzindo — um atendente assumiu a conversa neste ciclo (mesmo que esteja sem responder há algum tempo)",
  resolvido: "resolvido",
};

/**
 * Monta o conteúdo da mensagem do usuário (seções 4 e 5).
 *  opts.attendance  — deriveAttendanceState()
 *  opts.events      — eventos operacionais DESTE turno, já executados pelo sistema (strings)
 *  opts.contact     — sartec:contact:<tel> (opcional)
 *  opts.pjLunch     — setor PJ em almoço?
 *  opts.media       — { kind: "image"|"document", mimeType, base64 } da mensagem atual (opcional)
 *  opts.mediaReadable — false quando a mídia do turno não pôde ser lida
 * → { content (blocos para a API), contextText, pendingText, clientLiterals }
 */
export function buildTurnContext(session, {
  now = new Date(), attendance, events = [], contact = null, pjLunch = false, media = null, mediaReadable = null,
  storeExceptions = null, briefingOnly = false,
} = {}) {
  const h = session.history || [];
  const startIdx = cycleStartIndex(session);
  const cycle = h.slice(startIdx);
  const pending = pendingClientMessages(session);
  const pendingSet = new Set(pending);
  const earlier = cycle.filter((m) => !pendingSet.has(m)).slice(-MAX_CYCLE_MESSAGES);

  const known = [];
  if (session.clientName) known.push(`nome no WhatsApp: ${session.clientName}`);
  const perfil = session.clientType || contact?.clientType || null;
  if (perfil) known.push(`perfil registrado: ${perfil.toUpperCase()}${session.clientType ? "" : " (de atendimento anterior — confirme só se fizer diferença)"}`);
  if (session.demandType) known.push(`categoria do card: ${session.demandType}`);
  if (session.agentSummary) known.push(`resumo interno atual: ${session.agentSummary}`);
  const structured = cycleItems(session);
  if (structured.length) known.push(`itens registrados (lista atual): ${structured.map((i) => formatItem(i, { withStatus: true })).join("; ")}`);
  else if (Array.isArray(session.agentItems) && session.agentItems.length) known.push(`itens registrados: ${session.agentItems.join("; ")}`);
  if (session.returning || (session.previousCycles || []).length) known.push("cliente que já falou com a loja antes");

  const actions = [];
  if (session.handoffDone && session.handoff) {
    actions.push(`encaminhamento para a equipe GRAVADO ${ago(session.handoff.requestedAt || session.handoffAt, now)} (motivo: ${session.handoff.reason}, prioridade: ${session.handoff.priority})`);
  }
  for (const e of events) actions.push(`${e} (agora)`);

  const stateLine = STATE_EXPLAIN[attendance?.state] || attendance?.state || "triagem";
  const attendantLine = attendance?.lastHumanName
    ? `último atendente que falou neste ciclo: ${attendance.lastHumanName} (${ago(attendance.lastHumanAt, now)})`
    : (attendance?.ownerName ? `conversa aberta no painel por: ${attendance.ownerName}` : "nenhum atendente falou neste ciclo");

  const temporal = buildTemporalContext(now, { exceptions: storeExceptions || {} });
  const pendingTextForHints = pending.map(textOf).filter(Boolean).join(" ");
  const deliveryHints = deliveryHintsFromText(pendingTextForHints);
  const consolidation = session.pendingConsolidation && !session.handoffDone ? session.pendingConsolidation : null;

  // V2.1.2: um turno agrupado pode trazer vários arquivos (ex.: listas de mais de um filho).
  // A IA recebe todos os que o sistema conseguiu anexar, na ordem, e o texto diz
  // exatamente quantos chegaram e quantos foram anexados — nunca que leu o que não leu.
  const mediaList = (Array.isArray(media) ? media : (media ? [media] : [])).filter((m) => m?.base64);
  const pendingFiles = pending.filter((m) => m.mediaType === "image" || m.mediaType === "document").length;
  const fileCount = Math.max(pendingFiles, mediaList.length, media && !Array.isArray(media) ? 1 : 0);
  const fileLine = !fileCount ? null
    : mediaReadable === false
      ? (fileCount === 1
        ? "Mídia desta mensagem: NÃO pôde ser lida pelo sistema (não diga que viu o conteúdo)."
        : `Arquivos deste turno: ${fileCount} — NÃO puderam ser lidos pelo sistema (não diga que viu o conteúdo; a equipe confere no histórico).`)
      : mediaList.length >= fileCount
        ? (fileCount === 1 ? "Mídia desta mensagem: anexada abaixo." : `Arquivos deste turno: ${fileCount}, todos anexados abaixo na ordem em que chegaram.`)
        : `Arquivos deste turno: ${fileCount}; anexados abaixo: ${mediaList.length} (os demais não foram lidos — não diga que viu o conteúdo deles).`;
  const ctxLines = [
    "## 4. Contexto dinâmico",
    "Data e hora (calculadas pelo sistema):",
    ...temporal.lines.map((l) => `- ${l}`),
    deliveryHints.length ? `Frete calculado pelo sistema para os valores citados pelo cliente: ${deliveryHints.join("; ")}.` : null,
    `Estado do atendimento: ${stateLine}.`,
    consolidation ? `Consolidação em andamento: você já perguntou ${consolidation.rounds} vez(es) se a pessoa quer incluir mais itens. Se ela disser que é só isso, não acrescentar nada novo ou pedir atendente, encaminhe.` : null,
    briefingOnly ? "MODO SILENCIOSO: um atendente está conduzindo esta conversa. Não escreva resposta (responder=false, acao=\"nenhuma\"); só atualize itens, briefing e resumo_interno com o que o cliente disse." : null,
    attendantLine + ".",
    pjLunch ? "Equipe do painel PJ em horário de almoço agora. O aviso de almoço é enviado pelo sistema; não escreva sobre almoço nem mencione empresas, PJ ou setor ao cliente." : null,
    known.length ? `O que já se sabe: ${known.join(" · ")}.` : "O que já se sabe: nada além das mensagens abaixo.",
    actions.length ? `Ações do sistema já executadas: ${actions.join("; ")}.` : "Ações do sistema já executadas: nenhuma.",
    fileLine,
    "",
    previousCyclesBlock(session, now, startIdx),
    "",
    "Conversa do ciclo atual (antes das mensagens novas):",
    earlier.length ? earlier.map((m) => renderLine(m, now)).filter(Boolean).join("\n") : "(início do atendimento)",
  ].filter((l) => l !== null);

  const pendingLines = pending.map((m) => renderLine(m, now)).filter(Boolean);
  const msgBlock = [
    "## 5. Mensagem recebida",
    pendingLines.length ? pendingLines.join("\n") : "(nenhuma mensagem nova do cliente — responda ao evento do sistema acima, se fizer sentido)",
  ].join("\n");

  const contextText = `${ctxLines.join("\n")}\n\n${msgBlock}`;
  const content = [];
  if (mediaReadable !== false) {
    for (const m of mediaList) {
      content.push(m.kind === "document"
        ? { type: "document", source: { type: "base64", media_type: m.mimeType || "application/pdf", data: m.base64 } }
        : { type: "image", source: { type: "base64", media_type: m.mimeType || "image/jpeg", data: m.base64 } });
    }
  }
  content.push({ type: "text", text: contextText });

  const pendingText = pending.map(textOf).filter(Boolean).join("\n");
  const clientText = cycle.filter((m) => m.role === "user").map(textOf).join("\n");
  const clientLiterals = mergeLiterals(extractLiterals(clientText));
  return {
    content, contextText, pendingText, clientLiterals, pendingCount: pending.length,
    temporal: { specialToday: temporal.special, confirmedToday: Boolean(temporal.today.exception?.aberto), isHolidayToday: temporal.isHolidayToday, today: temporal.nowParts.iso },
  };
}
