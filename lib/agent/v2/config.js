// Configuração do agente conversacional V2.
//
//   AGENT_CONVERSATIONAL_V2=true   liga a nova arquitetura (padrão: desligada →
//                                  comportamento anterior, rollback sem deploy)
//   AGENT_V2_MODEL                 claude-haiku-5-5 | claude-sonnet-5-5
//   AGENT_V2_EFFORT                low | medium | high (padrão low: conversa curta)
//   AGENT_V2_TRACE_CONTEXT=true    grava o contexto completo enviado ao modelo no
//                                  trace (simulador/diagnóstico; desligado em produção)

export const V2_MODELS = Object.freeze(["claude-haiku-5-5", "claude-sonnet-5-5"]);
export const DEFAULT_V2_MODEL = "claude-haiku-5-5"; // V2.1: escolha registrada pelo responsável (Haiku 5.5)
const EFFORTS = new Set(["low", "medium", "high"]);

export function isConversationalV2Enabled(env = process.env) {
  return String(env.AGENT_CONVERSATIONAL_V2 || "").trim().toLowerCase() === "true";
}

export function getV2Model(env = process.env) {
  const m = String(env.AGENT_V2_MODEL || "").trim();
  return V2_MODELS.includes(m) ? m : DEFAULT_V2_MODEL;
}

export function getV2Effort(env = process.env) {
  const e = String(env.AGENT_V2_EFFORT || "").trim().toLowerCase();
  return EFFORTS.has(e) ? e : "low";
}

export function traceContextEnabled(env = process.env) {
  return String(env.AGENT_V2_TRACE_CONTEXT || "").trim().toLowerCase() === "true";
}

// Preços por milhão de tokens (US$), tabela de referência da documentação
// Anthropic consultada em 30/11/2026 — conferir no Console antes de decidir.
// cacheWrite = escrita de cache de 5 min (1,25× entrada); cacheRead = leitura.
export const MODEL_PRICES = Object.freeze({
  "claude-haiku-5-5":         { input: 0.10, output: 0.50, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-sonnet-5-5":        { input: 2.00, output: 10.00, cacheWrite: 2.50, cacheRead: 0.10 },
  "claude-haiku-4-5-20251001": { input: 1.00, output: 5.00, cacheWrite: 1.25, cacheRead: 0.10 },
});

/** Custo de uma chamada a partir de response.usage (US$). Tokens de raciocínio vêm em output_tokens. */
export function costOf(model, usage = {}) {
  const p = MODEL_PRICES[model];
  if (!p) return null;
  const m = 1e6;
  return (
    (usage.input_tokens || 0) * p.input / m +
    (usage.output_tokens || 0) * p.output / m +
    (usage.cache_creation_input_tokens || 0) * p.cacheWrite / m +
    (usage.cache_read_input_tokens || 0) * p.cacheRead / m
  );
}
