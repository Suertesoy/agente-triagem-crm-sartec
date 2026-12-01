// Base LOCAL e VERSIONADA de feriados aplicáveis à Sartec Papelaria
// (São José dos Campos/SP). Sem consulta externa em tempo real: alterar esta
// base exige commit (e revisão). Feriado NÃO significa loja fechada — o
// funcionamento em feriados só vale quando confirmado (ver store-hours.js).
//
// Tipos:
//   feriado_nacional | feriado_estadual | feriado_municipal
//   ponto_facultativo   — expediente da administração pública; não obriga o comércio
//   data_comemorativa   — sem efeito legal sobre funcionamento
//
// Fontes (consultadas em 01/12/2026):
//   [L662]   Lei federal 662/1949, redação da Lei 10.607/2002 — 1/1, 21/4, 1/5, 7/9, 2/11, 15/11, 25/12
//   [L6802]  Lei federal 6.802/1980 — 12/10 (Nossa Senhora Aparecida)
//   [L14759] Lei federal 14.759/2023 — 20/11 (Dia Nacional de Zumbi e da Consciência Negra)
//   [LSP9497] Lei estadual SP 9.497/1997 — 9/7 (Data Magna do Estado de São Paulo)
//   [LSJC1324] Lei municipal SJC 1.324/1967 — Sexta-feira Santa, Corpus Christi, 27/7 (fundação da cidade), 2/11
//   [LSJC8821] Lei municipal SJC 8.821/2012 — 19/3 (São José, padroeiro)
//   [CIRC2026] Prefeitura de SJC, Circular 006-SGAF/2025, Diário do Município (03/10/2025),
//              https://diariodomunicipio.sjc.sp.gov.br/portal/edicoes/download/2535 — calendário de 2026
//              (feriados e pontos facultativos da administração municipal)
//
// Anos contemplados: 2026, 2027 e 2028 para feriados definidos em lei (datas
// fixas e móveis calculadas pela Páscoa). Pontos facultativos: só 2026 (o
// calendário municipal de 2027 ainda não havia sido publicado na consulta).

export const HOLIDAY_BASE_VERSION = "2026-12-01";
export const HOLIDAY_YEARS = Object.freeze([2026, 2027, 2028]);
export const HOLIDAY_SOURCES = Object.freeze({
  L662: "Lei federal 662/1949 (redação da Lei 10.607/2002)",
  L6802: "Lei federal 6.802/1980",
  L14759: "Lei federal 14.759/2023",
  LSP9497: "Lei estadual SP 9.497/1997",
  LSJC1324: "Lei municipal de São José dos Campos 1.324/1967",
  LSJC8821: "Lei municipal de São José dos Campos 8.821/2012",
  CIRC2026: "Prefeitura de São José dos Campos — Circular 006-SGAF/2025 (Diário do Município de 03/10/2025)",
});

const FIXED = [
  ["01-01", "Confraternização Universal", "feriado_nacional", "L662"],
  ["03-19", "Dia de São José, padroeiro da cidade", "feriado_municipal", "LSJC8821"],
  ["04-21", "Tiradentes", "feriado_nacional", "L662"],
  ["05-01", "Dia do Trabalho", "feriado_nacional", "L662"],
  ["07-09", "Data Magna do Estado de São Paulo (Revolução Constitucionalista)", "feriado_estadual", "LSP9497"],
  ["07-27", "Aniversário de São José dos Campos", "feriado_municipal", "LSJC1324"],
  ["09-07", "Independência do Brasil", "feriado_nacional", "L662"],
  ["10-12", "Nossa Senhora Aparecida", "feriado_nacional", "L6802"],
  ["11-02", "Finados", "feriado_nacional", "L662"],
  ["11-15", "Proclamação da República", "feriado_nacional", "L662"],
  ["11-20", "Dia Nacional de Zumbi e da Consciência Negra", "feriado_nacional", "L14759"],
  ["12-25", "Natal", "feriado_nacional", "L662"],
];

// Datas comemorativas relevantes para papelaria (sem efeito sobre funcionamento).
const COMMEMORATIVE_FIXED = [
  ["10-15", "Dia do Professor"],
];

// Pontos facultativos publicados oficialmente (por ano).
const OPTIONAL_BY_YEAR = {
  2026: [
    ["02-17", "Carnaval", "CIRC2026"],
    ["10-30", "Dia do Servidor Público (transferido)", "CIRC2026"],
    ["12-24", "Véspera de Natal", "CIRC2026"],
    ["12-31", "Véspera de Ano-Novo", "CIRC2026"],
  ],
};

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher, calendário gregoriano). */
export function easterSunday(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return { year, month, day };
}

const pad = (n) => String(n).padStart(2, "0");
function shift({ year, month, day }, days) {
  const t = new Date(Date.UTC(year, month - 1, day) + days * 86400000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
function nthSunday(year, month, n) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((7 - first) % 7) + (n - 1) * 7;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** Lista do ano: [{ date: "AAAA-MM-DD", name, type, source }], ordenada. */
export function holidaysFor(year) {
  if (!HOLIDAY_YEARS.includes(year)) return null; // fora da base: não presumir nada
  const easter = easterSunday(year);
  const out = [];
  for (const [md, name, type, source] of FIXED) out.push({ date: `${year}-${md}`, name, type, source });
  out.push({ date: shift(easter, -2), name: "Sexta-feira Santa (Paixão de Cristo)", type: "feriado_municipal", source: "LSJC1324" });
  out.push({ date: shift(easter, 60), name: "Corpus Christi", type: "feriado_municipal", source: "LSJC1324" });
  for (const [md, name, source] of OPTIONAL_BY_YEAR[year] || []) out.push({ date: `${year}-${md}`, name, type: "ponto_facultativo", source });
  for (const [md, name] of COMMEMORATIVE_FIXED) out.push({ date: `${year}-${md}`, name, type: "data_comemorativa", source: null });
  out.push({ date: nthSunday(year, 5, 2), name: "Dia das Mães", type: "data_comemorativa", source: null });
  out.push({ date: nthSunday(year, 8, 2), name: "Dia dos Pais", type: "data_comemorativa", source: null });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export const TYPE_LABEL = Object.freeze({
  feriado_nacional: "feriado nacional",
  feriado_estadual: "feriado estadual (SP)",
  feriado_municipal: "feriado municipal (São José dos Campos)",
  ponto_facultativo: "ponto facultativo (não é feriado; não obriga o comércio)",
  data_comemorativa: "data comemorativa (não é feriado)",
});

export function isHolidayType(type) {
  return type === "feriado_nacional" || type === "feriado_estadual" || type === "feriado_municipal";
}

/** Entradas de uma data "AAAA-MM-DD" (vazio se não há nada; null se o ano está fora da base). */
export function lookupDate(isoDate) {
  const list = holidaysFor(Number(isoDate.slice(0, 4)));
  if (!list) return null;
  return list.filter((h) => h.date === isoDate);
}
