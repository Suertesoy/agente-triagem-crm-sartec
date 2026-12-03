// ============================================================
// Agregação/debounce de turno PF pré-handoff (burst).
//
// Problema: o webhook da Meta precisa responder rápido — não dá para segurar
// a função serverless esperando 60s (quiet period) nem depender de
// setTimeout/setInterval em memória (a função pode ser reciclada a qualquer
// momento). Este módulo só guarda o ESTADO do turno em Redis; quem decide
// "está na hora de responder" é o sweep (api/agent-burst-sweep.js), disparado
// por um Vercel Cron Job de 1 em 1 minuto — a menor solução confiável que não
// exige nenhuma infraestrutura nova (Cron Jobs já faz parte do plano Vercel
// Pro deste projeto).
//
// Cada mensagem do cliente que precisa esperar o turno chama scheduleBurst(),
// que grava/atualiza um registro por telefone com:
//   generation     — incrementa a cada mensagem (observabilidade/testes)
//   firstMessageAt — início do turno (base do hard cap)
//   lastMessageAt  — última mensagem (base do quiet period)
//   dueAt          — min(lastMessageAt + quietMs, firstMessageAt + maxMs)
//
// O sweep só processa um telefone quando dueAt já passou, e sempre relê o
// registro por baixo do lock de sessão (lib/redis-lock.js) antes de consumir
// — se uma mensagem nova chegou entre o scan e o lock, dueAt já foi
// empurrado para frente e o sweep desiste (a próxima passada do cron cuida).
// Isso evita a resposta duplicada A / A+B / A+B+C descrita no pedido.
// ============================================================

const BURST_KEY_PREFIX = "sartec:burst:";
const BURST_PENDING_SET = "sartec:burst:pending";

export function getBurstConfig() {
  const quietMs = Number(process.env.AGENT_BURST_QUIET_MS);
  const maxMs = Number(process.env.AGENT_BURST_MAX_MS);
  return {
    // V2.1.2: 15s de silêncio contados da ÚLTIMA mensagem (antes 60s, ou 20s para
    // texto substantivo/mídia) e teto de 90s desde a primeira (antes 180s). Com o
    // cron de 1 min em 2 passadas (0s e 30s), a resposta sai entre ~15s e ~45s
    // depois da última mensagem.
    quietMs: Number.isFinite(quietMs) && quietMs > 0 ? quietMs : 15000,
    maxMs: Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 90000,
  };
}

// Silêncio reduzido quando a mensagem já é um pedido completo (texto
// substantivo ou mídia): o cliente não precisa esperar o quiet period inteiro.
export function getFastQuietMs() {
  const v = Number(process.env.AGENT_BURST_FAST_QUIET_MS);
  return Number.isFinite(v) && v > 0 ? v : 20000;
}

// A2 — PJ: agrupamento curto (~3 s, renovado a cada fragmento) com teto de espera. O fechamento NÃO depende
// do cron (1 min): a própria invocação que recebeu a última mensagem espera o prazo e fecha o turno
// (api/webhook.js closeBurstInline); o cron é só a rede de segurança.
export function getPjBurstConfig() {
  const q = Number(process.env.AGENT_BURST_PJ_QUIET_MS);
  const m = Number(process.env.AGENT_BURST_PJ_MAX_MS);
  return {
    quietMs: Number.isFinite(q) && q >= 0 ? q : 3000,
    maxMs: Number.isFinite(m) && m > 0 ? m : 20000,
  };
}

// Quanto o registro sobrevive depois do hard cap. Antes eram só 120s: se o cron
// ficasse parado alguns minutos, o turno expirava em silêncio e o cliente nunca
// era atendido. Com 1h, um sweep atrasado ainda enxerga o turno e o encaminha
// para um humano (ver api/agent-burst-sweep.js).
export const BURST_RECORD_GRACE_SECONDS = 60 * 60;

export function burstKey(phone) {
  return `${BURST_KEY_PREFIX}${phone}`;
}

/**
 * Registra (ou estende) o turno pendente do telefone. Cada chamada reinicia
 * o quiet period a partir de agora, sem nunca ultrapassar o hard cap contado
 * da primeira mensagem do turno.
 */
export async function scheduleBurst(redis, phone, now = Date.now(), { fast = false, postHandoff = false, pj = false, immediate = false, events = null } = {}) {
  const cfg = getBurstConfig();
  const pjCfg = getPjBurstConfig();
  const isPj = pj || false;
  let quietMs = fast ? Math.min(cfg.quietMs, getFastQuietMs()) : cfg.quietMs;
  if (isPj) quietMs = Math.min(quietMs, pjCfg.quietMs);
  const maxMs = isPj ? Math.min(cfg.maxMs, pjCfg.maxMs) : cfg.maxMs;
  const key = burstKey(phone);
  const raw = await redis.get(key);
  const prev = raw ? JSON.parse(raw) : null;

  const firstMessageAt = prev?.firstMessageAt || now;
  const generation = (prev?.generation || 0) + 1;
  // immediate: gatilho que pula a espera (pedido de humano, reclamação, urgência, ação do sistema).
  const dueAt = immediate ? now : Math.min(now + quietMs, firstMessageAt + maxMs);

  const record = { phone, generation, firstMessageAt, lastMessageAt: now, dueAt };
  // V2: turno agrupado de uma conversa já encaminhada (aguardando a equipe).
  if (postHandoff || prev?.postHandoff) record.postHandoff = true;
  if (isPj || prev?.pj) record.pj = true;
  if (prev?.attempts) record.attempts = prev.attempts; // falhas do LLM neste turno sobrevivem a novas mensagens
  // Ações do sistema já executadas neste turno (o modelo escreve a resposta sabendo delas).
  const mergedEvents = [...(prev?.events || []), ...(events || [])].filter((e, i, a) => a.indexOf(e) === i).slice(-6);
  if (mergedEvents.length) record.events = mergedEvents;
  const ttlSeconds = Math.ceil(maxMs / 1000) + BURST_RECORD_GRACE_SECONDS;
  await redis.set(key, JSON.stringify(record), "EX", ttlSeconds);
  await redis.sadd(BURST_PENDING_SET, phone);
  return record;
}

/**
 * Mídia (foto, PDF, áudio) começou a chegar: se há turno pendente, empurra o
 * prazo como uma mensagem nova (e muda a geração, o que invalida um fechamento
 * em andamento). Assim o sweep não responde enquanto o arquivo ainda está sendo
 * baixado/transcrito. Sem turno pendente, não cria nada. Chamar sob o lock.
 */
export async function extendBurstForIncomingMedia(redis, phone, now = Date.now()) {
  const key = burstKey(phone);
  const raw = await redis.get(key);
  if (!raw) return null;
  const rec = JSON.parse(raw);
  const { quietMs: _q, maxMs: _m } = getBurstConfig();
  const _pj = rec.pj ? getPjBurstConfig() : null;
  const quietMs = _pj ? Math.min(_q, _pj.quietMs) : _q;
  const maxMs = _pj ? Math.min(_m, _pj.maxMs) : _m;
  rec.generation = (rec.generation || 0) + 1;
  rec.lastMessageAt = now;
  rec.dueAt = Math.max(rec.dueAt || 0, Math.min(now + quietMs, rec.firstMessageAt + maxMs));
  rec.mediaInFlightAt = now;
  await redis.set(key, JSON.stringify(rec), "EX", Math.ceil(maxMs / 1000) + BURST_RECORD_GRACE_SECONDS);
  return rec;
}

export async function getBurstRecord(redis, phone) {
  const raw = await redis.get(burstKey(phone));
  return raw ? JSON.parse(raw) : null;
}

export async function clearBurst(redis, phone) {
  await redis.del(burstKey(phone));
  await redis.srem(BURST_PENDING_SET, phone);
}

export async function getPendingBurstPhones(redis) {
  return redis.smembers(BURST_PENDING_SET);
}

// Registra uma falha de geração de resposta neste turno; devolve o total.
export async function recordBurstAttempt(redis, phone) {
  const key = burstKey(phone);
  const raw = await redis.get(key);
  if (!raw) return 0;
  const rec = JSON.parse(raw);
  rec.attempts = (rec.attempts || 0) + 1;
  const ttlSeconds = Math.ceil(getBurstConfig().maxMs / 1000) + BURST_RECORD_GRACE_SECONDS;
  await redis.set(key, JSON.stringify(rec), "EX", ttlSeconds);
  return rec.attempts;
}

// Remove do conjunto pendente um telefone cujo registro não existe mais
// (expirou ou foi consumido). Chamar POR BAIXO do lock da sessão: o
// scheduleBurst do webhook também roda sob esse lock, então não há corrida
// entre "registro ausente" e "registro recriado por mensagem nova".
export async function removeOrphanPending(redis, phone) {
  if (await redis.get(burstKey(phone))) return false; // não é órfão
  await redis.srem(BURST_PENDING_SET, phone);
  return true;
}
