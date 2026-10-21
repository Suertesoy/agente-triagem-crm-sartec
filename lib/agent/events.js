// Eventos estruturados das transições de atendimento.
//
// Dois destinos, ambos SEM texto de mensagem nem telefone em claro:
//  1. session.events — trilha curta por conversa, gravada NA MESMA escrita do
//     estado (nunca diverge dele) e visível ao painel;
//  2. uma linha de log JSON "[evt] {...}" (Vercel Logs), emitida só depois que
//     a escrita foi confirmada (flushEvents) — nunca para estado que não
//     persistiu.
//
// Identidade: só se registra quem agiu quando existe identidade autenticada
// confiável. Hoje o painel usa senha compartilhada, então as ações do painel
// levam actor {kind:"panel", auth:"shared_session", identified:false} e uma
// referência opaca da sessão de login (sessionRef) — nunca attendantId vindo
// do corpo da requisição, e nunca atribuição retroativa a eventos antigos.
import { createHash, randomBytes } from "node:crypto";

export const MAX_SESSION_EVENTS = 100;

// Referência opaca e estável do telefone, para correlacionar logs sem expor o número.
export function phoneRef(phone) {
  return createHash("sha256").update(String(phone)).digest("hex").slice(0, 10);
}

function shortId() {
  return randomBytes(6).toString("hex");
}

export function newCycleId() {
  return `cyc_${randomBytes(6).toString("hex")}`;
}

export const ACTORS = {
  client:  () => ({ kind: "client", auth: "meta_signature" }),
  agent:   () => ({ kind: "agent", auth: "system" }),
  system:  (auth = "system") => ({ kind: "system", auth }),
  cron:    () => ({ kind: "system", auth: "cron" }),
  // Ação vinda do painel. Sem identidade individual confiável ainda.
  panel:   (req) => ({
    kind: "panel",
    auth: "shared_session",
    identified: false,
    ...(req?.auth?.sessionRef ? { sessionRef: req.auth.sessionRef } : {}),
  }),
};

// Garante cycleId na sessão (sessões antigas ganham um ao serem tocadas; não
// há evento retroativo).
export function ensureCycle(session, now = new Date()) {
  if (!session.cycleId) {
    session.cycleId = newCycleId();
    // Sessão antiga (sem marcador de ciclo): usa a 1ª mensagem como início aproximado.
    session.cycleStartedAt = session.cycleStartedAt || session.history?.[0]?.createdAt || now.toISOString();
    session.cycleSeq = session.cycleSeq || 0;
  }
  return session.cycleId;
}

const pendingLogs = new WeakMap();

// Registra um evento na trilha da sessão e agenda o log. Retorna o evento.
export function recordEvent(session, type, fields = {}, now = new Date()) {
  ensureCycle(session, now);
  session.cycleSeq = (session.cycleSeq || 0) + 1;
  const event = {
    id: shortId(),
    ts: now.toISOString(),
    type,
    cycleId: session.cycleId,
    seq: session.cycleSeq,
    ...fields,
  };
  if (!Array.isArray(session.events)) session.events = [];
  session.events.push(event);
  if (session.events.length > MAX_SESSION_EVENTS) {
    session.events.splice(0, session.events.length - MAX_SESSION_EVENTS);
  }
  const list = pendingLogs.get(session) || [];
  list.push(event);
  pendingLogs.set(session, list);
  return event;
}

// Emite as linhas de log dos eventos pendentes (chamar APÓS a escrita confirmada).
export function flushEvents(phone, session) {
  const list = pendingLogs.get(session);
  if (!list?.length) return 0;
  pendingLogs.delete(session);
  const conv = phoneRef(phone);
  for (const e of list) {
    console.log("[evt] " + JSON.stringify({ evt: e.type, conv, ...e, type: undefined }));
  }
  return list.length;
}

// Descarta logs pendentes (a escrita falhou — esses eventos não aconteceram).
export function discardPendingEvents(session) {
  pendingLogs.delete(session);
}

// Log imediato para eventos que NÃO fazem parte de uma escrita de sessão
// (ex.: falha ao persistir). Mesmo formato, sem trilha.
export function logEventNow(phone, type, fields = {}) {
  console.log("[evt] " + JSON.stringify({ evt: type, conv: phoneRef(phone), ts: new Date().toISOString(), ...fields }));
}
