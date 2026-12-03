// ============================================================
// Sartec Papelaria — Fila de atendimento humano
// GET /api/queue
// Retorna: aguardando_humano + resolvido + triagem_incompleta + em_triagem
//
// SOMENTE LEITURA: este GET nunca grava no Redis. A marcação persistida de
// "triagem_incompleta" é feita pelo cron (api/agent-burst-sweep.js), por baixo
// do lock da sessão; aqui ela é apenas DERIVADA para exibição. (Antes o GET
// regravava sessões inteiras do snapshot do MGET, sem lock, podendo sobrescrever
// uma mensagem que chegasse entre a leitura e a escrita.)
// ============================================================

import { listInboxAlerts } from "../lib/inbox.js";
import Redis from "ioredis";
import { withAuth } from "../lib/auth/guard.js";
import { HANDOFF_REASON_LABELS } from "../lib/agent/handoff.js";
import { resolveCardColor } from "../lib/agent/card-color.js";
import { cycleItems, formatItem } from "../lib/agent/briefing.js";
import { getReviewConfig, configBlockReason, derivePostSaleView } from "../lib/post-sale/review-request.js";
import { panelOf } from "../lib/panel.js";
import { deriveTemplateFailure } from "../lib/template-delivery.js";

let redisClient = null;

function getRedis() {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL, {
      connectTimeout: 5000,
      maxRetriesPerRequest: 2,
    });
    redisClient.on("error", (err) => console.error("[Redis/queue] ❌", err.message));
  }
  return redisClient;
}

const INATIVO_MS  = 5 * 60 * 1000;   // 5min sem atividade — triagem sem resposta vira "Solicitação incompleta"
const SWEEP_STALE_S = 180;           // sweep sem batimento há mais que isto = cron parado

// ── Gera resumo operacional derivado do histórico (sem chamar IA) ────────────
const _QUEUE_USELESS = /^(olá?|ola|oi+|hey|hi|bom\s+dia|boa\s+tarde|boa\s+noite|jurídica|juridica|pessoa\s+jurídica|pessoa\s+juridica|ainda\s+não|ainda\s+nao|só|so|somente\s+isso|ok|obrigad|valeu|sim|não|nao|pode|certo|entendi|por\s+favor)[\s!.,?]*$/i;
const _QUEUE_PROD    = /quadro\s+branco|caneta(?:\s+(?:para|p)\s+quadro)?|agenda|caderno|mochila|estojo|lápis|lapis|borracha|apontador|papel\s+sulfite|sulfite|impressão|impressao|xerox|pilot|bic|resma|bloco/i;
const _QUEUE_QTY     = /\d+\s*(?:unidades?|un\.?|pcs?|peças?|pecas?)/i;
const _QUEUE_MEAS    = /\d+\s*[x×]\s*\d+|\d+\s*m\s*[x×]\s*\d+/i;
const _QUEUE_NOCAD   = /ainda\s+não|ainda\s+nao|não\s+(?:tenho|temos)\s+cadastro|nao\s+(?:tenho|temos)\s+cadastro|só\s+orçamento|so\s+orcamento|sem\s+cadastro/i;

// A fila não precisa do detalhe por arquivo/rastreio (só a conversa aberta): mantém contagens e listas curtas.
function slimSchoolList(sl) {
  if (!sl) return null;
  const { byFile, extraction, ...rest } = sl;
  return extraction ? { ...rest, extraction: { status: extraction.status, counts: extraction.counts } } : rest;
}

// ── Resumo combinando contexto escolar + itens transcritos (session.schoolList) ──
function buildSchoolListOperationalText(session) {
  const sl = session.schoolList;
  if (!sl) return null;

  const parts = [];
  if (sl.studentName) parts.push(sl.studentName);
  if (sl.school)       parts.push(sl.school);
  if (sl.grade)         parts.push(sl.grade);

  const itemCount  = sl.items?.length || 0;
  const itemsLabel = itemCount > 0 ? `${itemCount} ${itemCount === 1 ? "item" : "itens"}` : null;

  if (parts.length > 0 && itemsLabel) return `Lista escolar — ${parts.join(" · ")} · ${itemsLabel}`;
  if (parts.length > 0)               return `Lista escolar — ${parts.join(" · ")} (itens não identificados)`;
  if (itemsLabel)                     return `Lista escolar — ${itemsLabel} identificados`;
  return null;
}

function buildOperationalSummary(session) {
  // Lista escolar: combina contexto (aluno/escola/série) + quantidade de itens —
  // sempre recalculado a partir de schoolList, nunca trava num cardTitle antigo.
  if (session.demandType === "lista") {
    const slSummary = buildSchoolListOperationalText(session);
    if (slSummary) return slSummary;
  }

  if (session.cardTitle && session.cardTitle.trim().length > 5) return session.cardTitle.trim();

  const history = session.history || [];
  const isPJ = session.clientType === "pj" || session.demandType === "cotacao_pj";

  const userMsgs = history
    .filter((m) => m.role === "user" && typeof m.content === "string")
    .map((m) => m.content.trim())
    .filter((m) => m.length > 8 && !_QUEUE_USELESS.test(m));

  if (!userMsgs.length) return null;

  const allText  = userMsgs.join(" ");
  const notCad   = isPJ && _QUEUE_NOCAD.test(allText);

  // Prefere mensagem com produto ou quantidade; senão usa a mais longa
  const bestMsg = [...userMsgs]
    .filter((m) => _QUEUE_PROD.test(m) || _QUEUE_QTY.test(m) || m.length > 20)
    .sort((a, b) => b.length - a.length)[0] || userMsgs[userMsgs.length - 1];

  const cleaned = bestMsg
    .replace(/^(quero|queria|gostaria\s+de|preciso\s+de|vim\s+pedir|olá?|oi|bom\s+dia|boa\s+tarde|boa\s+noite)[,!.\s]*/gi, "")
    .replace(/\s+/g, " ").trim();

  let summary = cleaned.substring(0, 60).trim();

  const measMatch = allText.match(_QUEUE_MEAS);
  if (measMatch && !summary.includes(measMatch[0])) summary += " " + measMatch[0];

  // V2.1: sem prefixo "urgente" — nada de destaque automático por urgência.
  const cadCtx = notCad   ? " · empresa não cadastrada" : "";
  const prefix  = isPJ ? "Cotação PJ " : "";

  return `${prefix}${summary}${cadCtx}`.trim().substring(0, 120) || null;
}

// ── Detalhes complementares (contexto + itens de pedido) ────────────────────
function buildOperationalDetails(session) {
  // V2.1.1: com briefing da IA no ciclo, o card usa os itens organizados por ela
  // (sem deduzir itens, prazo ou setor por palavras soltas).
  const structured = cycleItems(session);
  if (structured.length) {
    return { context: [], items: structured.filter((i) => i.situacao !== "cancelado").map((i) => formatItem(i)) };
  }
  // Lista escolar: aluno/observações + itens completos da lista (sem limitar a
  // 4 — o painel decide como truncar visualmente no card fechado). Escola/série
  // já têm linha dedicada no card expandido (c.escola/c.serie), não repete aqui.
  if (session.demandType === "lista" && session.schoolList) {
    const sl = session.schoolList;
    const context = [];
    if (sl.studentName) context.push(`Aluno: ${sl.studentName}`);
    if (sl.notes)         context.push(`Observações da lista: ${sl.notes}`);
    if (sl.confidence === "low" || sl.confidence === "medium") {
      context.push("Leitura automática incompleta — conferir arquivo original antes de separar.");
    }
    return { context, items: sl.items || [] };
  }

  const history = session.history || [];
  const isPJ = session.clientType === "pj" || session.demandType === "cotacao_pj";

  const userMsgs = history
    .filter((m) => m.role === "user" && typeof m.content === "string")
    .map((m) => m.content.trim())
    .filter((m) => m.length > 5 && !_QUEUE_USELESS.test(m));

  if (!userMsgs.length) return { context: [], items: [] };

  const allText = userMsgs.join(" ");
  const context = [];

  if (isPJ && _QUEUE_NOCAD.test(allText))   context.push("Empresa não cadastrada");
  // V2.1: sem alerta automático de urgência no card ("Pedido urgente" saiu).
  if (/quando.*entrega|prazo.*entrega|quando.*consegue|quando.*fica.*pronto|prazo\s+de\s+entrega/i.test(allText)) {
    context.push("Cliente quer prazo de entrega");
  }

  // Mensagens com produto, quantidade ou medida — como itens do pedido
  const items = userMsgs
    .filter((m) => _QUEUE_PROD.test(m) || _QUEUE_QTY.test(m) || _QUEUE_MEAS.test(m))
    .map((m) => m
      .replace(/^(quero|queria|gostaria\s+de|preciso\s+de|vim\s+pedir)[,!\s]+/gi, "")
      .replace(/\s+/g, " ").trim()
    )
    .filter((m) => m.length > 5)
    .slice(0, 4);

  return { context, items };
}

// Janela de 24h
function computeWindowInfo(session) {
  const now        = Date.now();
  const lastUserAt = session.lastUserMessageAt
    ? new Date(session.lastUserMessageAt).getTime() : null;
  const expiresAt  = session.windowExpiresAt
    ? new Date(session.windowExpiresAt).getTime()  : null;

  if (!lastUserAt) return { lastUserMessageAt: null, windowExpiresAt: null,
    conversationWindowStatus: "closed", windowRemainingMs: 0 };

  if (expiresAt && now < expiresAt) return {
    lastUserMessageAt: session.lastUserMessageAt, windowExpiresAt: session.windowExpiresAt,
    conversationWindowStatus: "open", windowRemainingMs: expiresAt - now };

  if (session.templateSentAt) {
    const templateAt = new Date(session.templateSentAt).getTime();
    if (templateAt > lastUserAt) return {
      lastUserMessageAt: session.lastUserMessageAt, windowExpiresAt: session.windowExpiresAt,
      conversationWindowStatus: "waiting_template_reply", windowRemainingMs: 0 };
  }

  return { lastUserMessageAt: session.lastUserMessageAt, windowExpiresAt: session.windowExpiresAt,
    conversationWindowStatus: "closed", windowRemainingMs: 0 };
}

// Batimento do cron do burst: o painel avisa quando ele para (ficou 47 dias parado sem ninguém ver).
async function readSweepHealth(redis, now) {
  const unknown = { lastSweepAt: null, ageSeconds: null, stale: true };
  try {
    const rawBeat = await redis.get("crm-health:lastSweep");
    if (!rawBeat) return unknown;
    const beat = JSON.parse(rawBeat);
    const ageSeconds = Math.max(0, Math.round((now - beat.at) / 1000));
    return { lastSweepAt: new Date(beat.at).toISOString(), ageSeconds, stale: ageSeconds > SWEEP_STALE_S };
  } catch {
    return unknown;
  }
}

// Selos exibidos no card: motivo do encaminhamento e retorno de cliente.
function buildTags(session) {
  const tags = [];
  // V2.1: sem destaque automático por urgência — o motivo "urgencia" e a
  // prioridade alta continuam gravados (dados/ordenação), mas não viram selo.
  const reasonLabel = session.handoffReason === "urgencia" ? "" : (HANDOFF_REASON_LABELS[session.handoffReason] || "");
  if (reasonLabel) tags.push(reasonLabel);
  if (session.returning) tags.push("Retorno");
  return tags;
}

async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const redis = getRedis();

    // SCAN — evita KEYS bloqueante
    let cursor = "0";
    const allKeys = [];
    do {
      const [nextCursor, found] = await redis.scan(
        cursor, "MATCH", "sartec:*", "COUNT", 200
      );
      cursor = nextCursor;
      allKeys.push(...found.filter((k) =>
        !k.includes(":archive:") &&
        !k.includes(":contact:") &&
        !k.includes(":feedback:") &&
        k !== "sartec:pipelineOrder"
      ));
    } while (cursor !== "0");

    if (!allKeys.length) return res.status(200).json({ conversations: [], sweepHealth: await readSweepHealth(redis, Date.now()) });

    const values = await redis.mget(...allKeys);

    const conversations = [];

    const now = Date.now();
    const nowDate = new Date(now);
    const reviewConfig = getReviewConfig();
    const postSaleConfig = {
      uiVisible: reviewConfig.uiVisible,
      sendEnabled: !configBlockReason(reviewConfig),
      cooldownDays: reviewConfig.cooldownDays,
    };

    for (let i = 0; i < allKeys.length; i++) {
      if (!values[i]) continue;

      let session;
      try { session = JSON.parse(values[i]); } catch { continue; }
      if (!session.history?.length) continue;

      const phone      = allKeys[i].replace("sartec:", "");
      const status     = session.status || "ativo";

      // ── Estado de exibição (derivado, nunca gravado aqui) ──
      //  • triagem_incompleta: ativa, sem handoff, parada há > 5min (o cron persiste a marcação);
      //  • em_triagem: triagem em andamento já com pedido do cliente — visível no Kanban.
      let finalStatus = status;
      if (status === "ativo" && !session.handoffDone && !session.outOfScopeOnly) {
        const lastAct = session.lastActivityAt
          ? new Date(session.lastActivityAt).getTime()
          : null;
        if (lastAct && (now - lastAct) > INATIVO_MS) finalStatus = "triagem_incompleta";
        else if (session.triageVisible) finalStatus = "em_triagem";
      }

      // Inclui no pipeline: handoff pendente, resolvidos e triagem (em andamento ou incompleta)
      if (
        finalStatus !== "aguardando_humano" &&
        finalStatus !== "resolvido" &&
        finalStatus !== "triagem_incompleta" &&
        finalStatus !== "em_triagem"
      ) continue;

      const lastUserMsg = [...(session.history || [])]
        .reverse()
        .find((m) => m.role === "user");
      let lastMessage =
        typeof lastUserMsg?.content === "string"
          ? lastUserMsg.content
          : "[mídia]";
      if (lastMessage === "[áudio]") lastMessage = "Áudio recebido";
      if (!lastMessage && lastUserMsg?.mediaType === "image")    lastMessage = "Imagem";
      if (!lastMessage && lastUserMsg?.mediaType === "document") lastMessage = "Documento";

      // Kanban distribui pelo PAINEL operacional (toggle); o perfil comercial vai em profileType.
      const clientType = panelOf(session);

      // Mapear "cadastro" (coluna removida) para "novo" sem alterar Redis
      let pipelineStatus = session.pipelineStatus || "novo";
      if (clientType === "pj" && pipelineStatus === "cadastro") pipelineStatus = "novo";

      conversations.push({
        phone,
        clientName:          session.clientName     || "—",
        demandType:          session.demandType      || "outro",
        clientType,
        panelType:   clientType,
        profileType: session.clientType || null,
        pipelineStatus,
        status:              finalStatus,
        handoffAt:      session.handoffAt       || null,
        resolvedAt:     session.resolvedAt      || null,
        handoffReason:       session.handoffReason   || null,
        handoffPriority:     session.handoffPriority || null,
        agentSummary:        session.agentSummary    || null,
        returning:           Boolean(session.returning),
        triageStartedAt:     session.triageStartedAt || null,
        tags:                buildTags(session),
        cardTitle:           session.cardTitle       || "",
        operationalSummary:  buildOperationalSummary(session),
        operationalDetails:  buildOperationalDetails(session),
        lastMessage:         lastMessage.substring(0, 200),
        // Chave estável da última mensagem inbound do cliente (metaMessageId) —
        // usada pelo painel para decidir notificação sem depender de messageCount.
        // lastUserMessageAt (já exposto via computeWindowInfo) serve de fallback.
        lastUserMsgId:       lastUserMsg?.metaMessageId || null,
        messageCount:   (session.history || []).length,
        // V2.1: cor do card decidida no servidor (IA no encaminhamento → etapa
        // após movimentação humana). Igual para todos os atendentes e no reload.
        cardColor:      resolveCardColor({ ...session, status: finalStatus, pipelineStatus, clientType }),
        dataLimite:     session.dataLimite      || null,
        formaEntrega:   session.formaEntrega    || null,
        endereco:       session.endereco        || null,
        observacoes:    session.observacoes     || null,
        escola:            session.escola             || null,
        serie:             session.serie              || null,
        schoolList:        slimSchoolList(session.schoolList),
        activeAttendant:           session.activeAttendant           || null,
        activeAttendantAt:         session.activeAttendantAt         || null,
        lastTemplateType:           session.lastTemplateType           || null,
        lastTemplateDeliveryStatus: session.lastTemplateDeliveryStatus || null,
        lastTemplateStatusAt:       session.lastTemplateStatusAt       || null,
        lastTemplateError:          session.lastTemplateError          || null,
        // Pendência operacional derivada (o status histórico acima segue intacto)
        ...deriveTemplateFailure(session),
        // Pós-venda manual — derivado do espelho na sessão (sem leitura extra no Redis)
        postSale:                   postSaleConfig.uiVisible ? derivePostSaleView(session, { now: nowDate, config: reviewConfig }) : null,
        ...computeWindowInfo(session),
      });
    }

    // Mais antigos aparecem primeiro dentro de cada coluna
    conversations.sort((a, b) => {
      if (!a.handoffAt) return 1;
      if (!b.handoffAt) return -1;
      return new Date(a.handoffAt) - new Date(b.handoffAt);
    });

    let pipelineOrder = {};
    try {
      const rawOrder = await redis.get("sartec:pipelineOrder");
      if (rawOrder) pipelineOrder = JSON.parse(rawOrder);
    } catch {}

    // Pendências de PROCESSAMENTO de mensagens recebidas (A1) — separado de falha de entrega de template.
    let inboxAlerts = [];
    try { inboxAlerts = await listInboxAlerts(redis, { now }); } catch { /* sem o aviso, o resto da fila segue */ }
    return res.status(200).json({ conversations, pipelineOrder, postSaleConfig, sweepHealth: await readSweepHealth(redis, now), inboxAlerts });
  } catch (err) {
    console.error("[queue] ❌", err.message);
    return res.status(500).json({ error: "Erro ao carregar fila", detail: err.message });
  }
}

// Rota administrativa do CRM: exige sessão válida (ver lib/auth/guard.js).
export default withAuth(handler);
