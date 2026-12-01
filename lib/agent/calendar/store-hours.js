// Horário da Sartec e contexto temporal do agente (fuso America/Sao_Paulo).
//
// O backend informa ao modelo data, hora, dia da semana, horário padrão
// aplicável, feriados conhecidos (holidays-sjc.js) e exceções cadastradas.
// Distinção obrigatória:
//   • horário PREVISTO  — o horário padrão do dia da semana; vale como previsão;
//   • horário CONFIRMADO — só quando há exceção cadastrada para a data
//     (sartec:settings:storeHoursExceptions — sem interface nesta rodada).
// Feriado ou ponto facultativo sem exceção cadastrada: funcionamento NÃO
// confirmado — o agente orienta confirmar com a equipe (não presume fechado).
import { lookupDate, TYPE_LABEL, isHolidayType, HOLIDAY_YEARS } from "./holidays-sjc.js";

export const STORE_TZ = "America/Sao_Paulo";
// 0 = domingo … 6 = sábado
export const STANDARD_HOURS = Object.freeze({
  0: null,
  1: { open: "08:30", close: "18:30" },
  2: { open: "08:30", close: "18:30" },
  3: { open: "08:30", close: "18:30" },
  4: { open: "08:30", close: "18:30" },
  5: { open: "08:30", close: "18:30" },
  6: { open: "09:00", close: "14:00" },
});
export const WEEKDAYS = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
export const EXCEPTIONS_SETTING_KEY = "sartec:settings:storeHoursExceptions";

/** "08:30" → "8h30"; "09:00" → "9h" (mesmo formato dos fatos oficiais). */
export function fmtHour(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`;
}
const minutesOf = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

/** Partes locais de um instante no fuso da loja. */
export function localParts(now = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: STORE_TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  const iso = `${p.year}-${p.month}-${p.day}`;
  const weekday = new Date(`${iso}T12:00:00Z`).getUTCDay();
  return { iso, br: `${p.day}/${p.month}/${p.year}`, time: `${p.hour}:${p.minute}`, weekday, weekdayName: WEEKDAYS[weekday] };
}

function addDaysIso(iso, n) {
  const t = new Date(`${iso}T12:00:00Z`).getTime() + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}
const brOf = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** Exceções cadastradas: { "AAAA-MM-DD": { aberto: bool, abre?: "HH:MM", fecha?: "HH:MM", nota? } } */
export function normalizeExceptions(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [date, v] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !v || typeof v !== "object") continue;
    const aberto = v.aberto === true;
    if (aberto && !(/^\d{2}:\d{2}$/.test(v.abre || "") && /^\d{2}:\d{2}$/.test(v.fecha || ""))) continue;
    out[date] = { aberto, abre: aberto ? v.abre : null, fecha: aberto ? v.fecha : null, nota: typeof v.nota === "string" ? v.nota.slice(0, 120) : "" };
  }
  return out;
}

/**
 * Situação de um dia: { iso, weekdayName, standard, holidays[], exception|null,
 *   confirmed: bool, outOfBase: bool }
 */
export function dayInfo(iso, exceptions = {}) {
  const weekday = new Date(`${iso}T12:00:00Z`).getUTCDay();
  const entries = lookupDate(iso);
  return {
    iso, weekday, weekdayName: WEEKDAYS[weekday],
    standard: STANDARD_HOURS[weekday],
    holidays: entries || [],
    outOfBase: entries === null,
    exception: exceptions[iso] || null,
    confirmed: Boolean(exceptions[iso]),
  };
}

function hoursText(d) {
  if (d.exception) {
    return d.exception.aberto
      ? `horário CONFIRMADO pela equipe: ${fmtHour(d.exception.abre)} às ${fmtHour(d.exception.fecha)}${d.exception.nota ? ` (${d.exception.nota})` : ""}`
      : `CONFIRMADO pela equipe: loja fechada${d.exception.nota ? ` (${d.exception.nota})` : ""}`;
  }
  const special = d.holidays.filter((h) => h.type !== "data_comemorativa");
  const std = d.standard ? `${fmtHour(d.standard.open)} às ${fmtHour(d.standard.close)}` : "fechado (domingo)";
  if (special.length) {
    return `${special.map((h) => `${h.name} — ${TYPE_LABEL[h.type]}`).join("; ")}. Funcionamento NÃO confirmado para esta data ` +
      `(horário padrão do dia da semana seria ${std}; a equipe precisa confirmar)`;
  }
  return `horário padrão previsto: ${std}`;
}

/**
 * Linhas do contexto temporal para o prompt (seção 4) + dados estruturados.
 * → { lines: string[], today, nowParts }
 */
export function buildTemporalContext(now = new Date(), { exceptions = {}, days = 14 } = {}) {
  const exc = normalizeExceptions(exceptions);
  const p = localParts(now);
  const today = dayInfo(p.iso, exc);
  const lines = [];
  lines.push(`Agora: ${p.weekdayName}, ${p.br}, ${p.time} (fuso ${STORE_TZ}, horário de Brasília).`);
  lines.push(`Hoje (${p.br}): ${hoursText(today)}.`);

  // Previsão para "agora" — só pelo horário padrão e só em dia comum.
  const special = today.holidays.some((h) => h.type !== "data_comemorativa");
  if (today.exception?.aberto) {
    const n = minutesOf(p.time);
    lines.push(`Pelo horário confirmado de hoje, a loja ${n >= minutesOf(today.exception.abre) && n < minutesOf(today.exception.fecha) ? "está dentro" : "está fora"} do horário de funcionamento agora.`);
  } else if (!today.exception && !special && today.standard) {
    const n = minutesOf(p.time);
    const inside = n >= minutesOf(today.standard.open) && n < minutesOf(today.standard.close);
    lines.push(`Pelo horário padrão (previsão, não confirmação), agora estaria ${inside ? "dentro" : "fora"} do horário de funcionamento.`);
  }

  const notable = [];
  for (let i = 1; i <= days; i++) {
    const iso = addDaysIso(p.iso, i);
    const d = dayInfo(iso, exc);
    const label = i === 1 ? `amanhã (${d.weekdayName}, ${brOf(iso)})` : `${d.weekdayName}, ${brOf(iso)}`;
    if (i === 1) { notable.push(`${label}: ${hoursText(d)}`); continue; }
    if (d.exception || d.holidays.length) notable.push(`${label}: ${hoursText(d)}`);
  }
  if (notable.length) lines.push(`Próximos ${days} dias (só dias com algo a observar, além de amanhã):\n${notable.map((l) => `  - ${l}`).join("\n")}`);
  if (today.outOfBase) lines.push(`Atenção: a base de feriados cobre só ${HOLIDAY_YEARS.join(", ")}; para outras datas não há informação de feriados.`);
  const excList = Object.keys(exc);
  lines.push(excList.length ? `Exceções de funcionamento cadastradas: ${excList.map(brOf).join(", ")}.` : "Exceções de funcionamento cadastradas: nenhuma.");
  return { lines, today, nowParts: p, special, isHolidayToday: today.holidays.some((h) => isHolidayType(h.type)) };
}

/** Texto do horário padrão (fato oficial), derivado da mesma tabela. */
export function standardHoursText() {
  const wk = STANDARD_HOURS[1], sat = STANDARD_HOURS[6];
  return `Horário padrão: segunda a sexta das ${fmtHour(wk.open)} às ${fmtHour(wk.close)}; sábado das ${fmtHour(sat.open)} às ${fmtHour(sat.close)}; domingo fechado. ` +
    "Em feriados, pontos facultativos e datas especiais o funcionamento pode mudar e só vale quando confirmado pela equipe.";
}
