// Relógio operacional da Sartec: São Paulo (America/Sao_Paulo).
// A virada do dia operacional NÃO é a do UTC (que ocorre às 21h em SP).
const TZ = "America/Sao_Paulo";

const dateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// "YYYY-MM-DD" no fuso de São Paulo.
export function saoPauloDateKey(date = new Date()) {
  return dateFmt.format(date);
}

export function sameSaoPauloDay(a, b) {
  const da = new Date(a);
  const db = new Date(b);
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return false;
  return saoPauloDateKey(da) === saoPauloDateKey(db);
}
