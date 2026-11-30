#!/usr/bin/env node
// Planejador OFFLINE e somente leitura: snapshot do Redis (--full-dump) → plano da migração (contagens, checksum, duplicidades).
// Não conecta em Redis nem em Supabase e não escreve nada além dos arquivos pedidos em --out. O relatório NÃO contém telefones,
// nomes ou conteúdo de mensagens.
//
//   node scripts/plan-snapshot-sync.js --snapshot=<pasta do full-dump> [--out=<pasta privada fora do repo>]
//
// Com --out também gera `compare-supabase.sql`: consulta SOMENTE LEITURA (rodar no Supabase) que classifica cada sessão do
// snapshot contra o banco usando os 8 últimos dígitos do telefone + contagem de mensagens + status — sem expor conteúdo.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SnapshotCrmStore } from "../lib/crm-store/snapshot-store.js";
import { buildPlan } from "./migrate-redis-to-supabase.js";

const STATUS_CODE = { resolvido: "r", aguardando_humano: "a", triagem_incompleta: "t" };

export function buildCompareSql(sessionEntries) {
  const seen = new Set();
  const rows = [];
  for (const entry of sessionEntries) {
    if (entry.error || !entry.value) continue;
    const tail = entry.key.replace(/\D/g, "").slice(-8);
    if (!tail || seen.has(tail)) continue; // sufixo ambíguo é omitido (aparece como "sessões sem linha" no relatório)
    seen.add(tail);
    const history = Array.isArray(entry.value.history) ? entry.value.history : [];
    rows.push(`(${Number(tail)},${history.length},'${STATUS_CODE[entry.value.status] || "x"}')`);
  }
  return `-- SOMENTE LEITURA. Classifica as sessões do snapshot contra o Supabase (telefone = 8 últimos dígitos).
with r(h,n,st) as (values ${rows.join(",")}),
cu as (select right(regexp_replace(phone,'\\D','','g'),8)::bigint h, id from crm_customers),
cv as (select c.id, cu.h, case c.status when 'resolvido' then 'r' when 'aguardando_humano' then 'a' when 'triagem_incompleta' then 't' else 'x' end st
       from crm_conversations c join cu on cu.id=c.customer_id),
ms as (select conversation_id, count(*) n from crm_messages group by 1)
select case when cv.id is null then 'sem_conversa_supabase' when coalesce(ms.n,0)<r.n then 'supabase_menos_msgs'
            when coalesce(ms.n,0)=r.n then 'msgs_iguais' else 'supabase_mais_msgs' end as msgs,
       case when cv.id is null then null when cv.st=r.st then 'status_igual' else 'redis:'||r.st||' sb:'||cv.st end as st,
       count(*) sessoes, sum(r.n) redis_msgs, sum(coalesce(ms.n,0)) sb_msgs, sum(greatest(r.n-coalesce(ms.n,0),0)) faltam_no_sb
from r left join cv on cv.h=r.h left join ms on ms.conversation_id=cv.id group by 1,2 order by 3 desc;
`;
}

export function summarizePlan(plan, store) {
  const { report } = plan;
  const dated = plan.messages.map((m) => Date.parse(m.created_at)).filter(Number.isFinite);
  const now = Date.now();
  const older = (days) => dated.filter((t) => now - t > days * 864e5).length;
  return {
    mode: "OFFLINE_SNAPSHOT_DRY_RUN",
    counters: report.counters,
    checksum: report.checksum,
    messagesWithoutMetaId: plan.messages.filter((m) => !m.meta_message_id).length,
    oldestMessage: dated.length ? new Date(Math.min(...dated)).toISOString() : null,
    newestMessage: dated.length ? new Date(Math.max(...dated)).toISOString() : null,
    messagesOlderThanDays: { 60: older(60), 80: older(80), 90: older(90) },
    sessionsInSnapshot: store.sessions.length,
  };
}

function parseArgs(argv) {
  const args = {};
  for (const raw of argv) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(raw);
    if (match) args[match[1]] = match[2] ?? true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.snapshot || args.snapshot === true) {
    console.error("uso: node scripts/plan-snapshot-sync.js --snapshot=<pasta> [--out=<pasta privada>]");
    process.exit(2);
  }
  const store = new SnapshotCrmStore(path.resolve(args.snapshot));
  const plan = await buildPlan(store);
  const summary = summarizePlan(plan, store);
  console.log(JSON.stringify(summary, null, 2));
  if (args.out && args.out !== true) {
    const out = path.resolve(args.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "compare-supabase.sql"), buildCompareSql(await store.sessionEntries()));
    console.error(`compare-supabase.sql gravado em ${out} (contém sufixos de telefone: manter privado)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`falha: ${error.message}`); process.exit(1); });
}
