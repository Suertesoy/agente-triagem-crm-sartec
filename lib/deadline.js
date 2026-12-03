// Orçamento de tempo POR INVOCAÇÃO (a função da Vercel tem maxDuration 60 s: api/webhook.js e api/agent-burst-sweep.js).
// Tudo o que é lento (debounce, chamadas ao modelo, retries, extração de lista) consulta o mesmo prazo, em vez de cada
// parte ter um limite próprio que, somados, passam de 60 s. Ao esgotar, NADA é aplicado nem enviado: o turno continua
// pendente e o cron o refaz (sem perda e sem resposta duplicada).
import { AsyncLocalStorage } from "node:async_hooks";

export const INVOCATION_BUDGET_MS = Number(process.env.INVOCATION_BUDGET_MS) || 52_000; // 60 s − margem de gravação/envio
const storage = new AsyncLocalStorage();

export class DeadlineExceededError extends Error {
  constructor(what = "") {
    super(`prazo da invocação esgotado${what ? ` (${what})` : ""}`);
    this.name = "DeadlineExceededError";
    this.code = "DEADLINE_EXCEEDED";
  }
}

/** Executa fn com um prazo (ms a partir de agora). Aninhar mantém o prazo MAIS CURTO. */
export function runWithDeadline(ms, fn) {
  const current = storage.getStore();
  const at = Math.min(Date.now() + ms, current?.at ?? Infinity);
  return storage.run({ at }, fn);
}

/** ms restantes (Infinity fora de uma invocação com prazo — ex.: testes unitários). */
export function remainingMs() {
  const s = storage.getStore();
  return s ? s.at - Date.now() : Infinity;
}

/** Lança se restar menos que minMs. */
export function assertTimeLeft(minMs, what) {
  if (remainingMs() < minMs) throw new DeadlineExceededError(what);
}
