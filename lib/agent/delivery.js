// Política OFICIAL de entrega da Sartec (válida para São José dos Campos).
// Cálculo determinístico em CENTAVOS — nada de ponto flutuante nos limites:
//
//   subtotal < R$ 50,00                  → frete R$ 10,00
//   R$ 50,00 ≤ subtotal < R$ 100,00      → frete R$ 5,00
//   subtotal ≥ R$ 100,00                 → frete grátis
//   fora de São José dos Campos          → a equipe avalia (sem valor)
//
// Não existe aqui prazo, horário nem taxa extra: o que não está na política
// não é informado pelo agente.

export const DELIVERY_CITY = "São José dos Campos";
export const DELIVERY_TIERS_CENTS = Object.freeze([
  Object.freeze({ minCents: 0, maxCentsExclusive: 5000, feeCents: 1000 }),
  Object.freeze({ minCents: 5000, maxCentsExclusive: 10000, feeCents: 500 }),
  Object.freeze({ minCents: 10000, maxCentsExclusive: Infinity, feeCents: 0 }),
]);

/** "R$ 1.234,56" | "49,99" | "50" → centavos (inteiro) ou null. */
export function parseBRLToCents(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : null;
  const m = String(value || "").match(/(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?/);
  if (!m) return null;
  const reais = Number(m[1].replace(/\./g, ""));
  const cents = m[2] ? Number(m[2].padEnd(2, "0")) : 0;
  return reais * 100 + cents;
}

export function formatCents(cents) {
  const reais = Math.floor(cents / 100);
  const c = String(cents % 100).padStart(2, "0");
  return `R$ ${reais.toLocaleString("pt-BR")},${c}`;
}

/**
 * Frete de uma compra.
 *  subtotalCents — inteiro em centavos
 *  inSJC         — true (SJC), false (fora) ou null (não informado)
 * → { feeCents|null, free, rule, needsTeam }
 */
export function deliveryFeeCents(subtotalCents, { inSJC = true } = {}) {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) throw new TypeError("subtotal em centavos (inteiro ≥ 0)");
  if (inSJC === false) return { feeCents: null, free: false, rule: "fora_de_sjc", needsTeam: true };
  const tier = DELIVERY_TIERS_CENTS.find((t) => subtotalCents >= t.minCents && subtotalCents < t.maxCentsExclusive);
  return {
    feeCents: tier.feeCents,
    free: tier.feeCents === 0,
    rule: tier.feeCents === 1000 ? "abaixo_de_50" : tier.feeCents === 500 ? "de_50_a_99_99" : "a_partir_de_100",
    needsTeam: false,
  };
}

/** Texto oficial (mesma fonte para o prompt V2, o validador e as respostas aprovadas V1). */
export const DELIVERY_POLICY_TEXT =
  "Entrega em São José dos Campos: compras abaixo de R$ 50,00 pagam frete de R$ 10,00; " +
  "compras a partir de R$ 50,00 e abaixo de R$ 100,00 pagam frete de R$ 5,00; " +
  "compras a partir de R$ 100,00 têm frete grátis. Fora de São José dos Campos a equipe avalia a entrega. " +
  "Endereço, prazo e horário de uma entrega específica são combinados com a equipe.";

/**
 * Valores de compra citados pelo cliente → linhas de cálculo para o contexto do
 * agente (o modelo não faz a conta; o código faz).
 */
export function deliveryHintsFromText(text, { max = 3 } = {}) {
  const t = String(text || "");
  if (!/\b(?:frete|entrega|entregar|entregam|taxa)\b/i.test(t)) return [];
  const amounts = [...t.matchAll(/R\$\s?\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\b\d{1,5},\d{2}\b|\b\d{2,5}\s?(?:reais|conto)\b/gi)]
    .map((m) => parseBRLToCents(m[0])).filter((c) => c != null);
  const out = [];
  for (const c of [...new Set(amounts)].slice(0, max)) {
    const r = deliveryFeeCents(c);
    out.push(`compra de ${formatCents(c)} em São José dos Campos → ${r.free ? "frete grátis" : `frete de ${formatCents(r.feeCents)}`}`);
  }
  return out;
}
