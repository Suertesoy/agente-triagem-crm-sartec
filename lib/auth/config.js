// Configuração da autenticação do painel — tudo vem de variáveis de ambiente.
// Nenhum valor secreto é logado nem tem default: ausência => falha fechada.

export const SESSION_COOKIE_NAME = "__Host-sartec_session";

const MIN_SECRET_LENGTH = 32;

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getSessionSecret() {
  const secret = process.env.PANEL_SESSION_SECRET;
  return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

export function getPasswordHash() {
  const hash = process.env.PANEL_PASSWORD_HASH;
  return typeof hash === "string" && hash.length > 0 ? hash : null;
}

export function isAuthConfigured() {
  return Boolean(getSessionSecret() && getPasswordHash());
}

// Vida máxima absoluta da sessão (ms). Default 12h (um turno de atendimento).
export function getSessionAbsoluteTtlMs() {
  return positiveNumber(process.env.PANEL_SESSION_TTL_HOURS, 12) * 60 * 60 * 1000;
}

// Inatividade máxima (ms). Default 4h sem nenhuma requisição autenticada.
export function getSessionIdleTtlMs() {
  return positiveNumber(process.env.PANEL_SESSION_IDLE_MINUTES, 240) * 60 * 1000;
}

// Origens extras aceitas em requisições que alteram dados (ex.: domínio
// customizado). A origem do próprio host da requisição é sempre aceita.
export function getExtraAllowedOrigins() {
  return String(process.env.PANEL_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
}

export const LOGIN_LIMITS = {
  windowSeconds: 15 * 60,
  maxFailuresPerIp: 5,
  maxFailuresGlobal: 60,
};
