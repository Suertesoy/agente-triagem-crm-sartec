// Gate D / P2 — guardas do pacote de produção.
//  - api/*.js só pode importar as DUAS facades leves do dual-write (persist-session e maintenance); nenhuma ferramenta
//    (migrador, reconciliador, catch-up, outbox runner), Supabase ou crm-store.
//  - api/*.js nunca referencia as flags SUPABASE_*: quem as lê é a lib, e o padrão (ausência) é desligado.
//  - O runner isolado do Gate F e o dedupe de wamid NÃO fazem parte desta branch (ficam na branch de migração).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripAllowedShadowImports } from "./helpers/shadow-import-allowlist.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const API_DIR = path.join(REPO_ROOT, "api");

async function apiFiles() {
  const entries = await readdir(API_DIR, { withFileTypes: true });
  return entries.filter((e) => e.isFile() && e.name.endsWith(".js")).map((e) => e.name);
}

test("nenhum api/*.js importa Supabase, shadow writer (além das 2 facades), migrador, reconciliador, catch-up ou outbox runner", async () => {
  const forbidden = /crm-shadow-write|crm-store|@supabase\/supabase-js|migrate-redis-to-supabase|reconcile-redis-supabase|crm-catchup|run-shadow-outbox/i;
  const files = await apiFiles();
  assert.ok(files.length > 0);
  for (const file of files) {
    const source = stripAllowedShadowImports(await readFile(path.join(API_DIR, file), "utf8"));
    assert.doesNotMatch(source, forbidden, file);
  }
});

test("nenhum api/*.js referencia SUPABASE_DUAL_WRITE ou SUPABASE_CRM_ENABLED (o dual-write só é decidido na lib; ausência = desligado)", async () => {
  for (const file of await apiFiles()) {
    const source = await readFile(path.join(API_DIR, file), "utf8");
    assert.doesNotMatch(source, /SUPABASE_DUAL_WRITE|SUPABASE_CRM_ENABLED/, file);
  }
});

test("o pacote não contém o runner isolado do Gate F nem o dedupe de wamid (artefatos da branch de migração)", async () => {
  assert.equal(existsSync(path.join(API_DIR, "gate-f-migrate-runner.js")), false);
  assert.equal(existsSync(path.join(REPO_ROOT, "lib", "inbound-dedupe.js")), false);
  const webhook = await readFile(path.join(API_DIR, "webhook.js"), "utf8");
  assert.doesNotMatch(webhook, /inbound-dedupe/);
});

test("o padrão sem nenhuma variável é dual-write desligado (flags ausentes, vazias ou inválidas)", async () => {
  const { getCrmShadowFlags } = await import("../lib/crm-shadow-write/flags.js");
  const quiet = { warn() {} };
  for (const env of [{}, { SUPABASE_CRM_ENABLED: "", SUPABASE_DUAL_WRITE: "" }, { SUPABASE_DUAL_WRITE: "true" }, { SUPABASE_CRM_ENABLED: "true" }, { SUPABASE_CRM_ENABLED: "talvez", SUPABASE_DUAL_WRITE: "sim" }]) {
    assert.equal(getCrmShadowFlags(env, quiet).dualWriteEnabled, false, JSON.stringify(env));
  }
});

test("scripts do dual-write vivem fora de api/ (nunca viram endpoint HTTP)", async () => {
  const files = await readdir(path.join(REPO_ROOT, "scripts"));
  for (const name of ["migrate-redis-to-supabase.js", "run-shadow-outbox.js", "shadow-hold.js"]) {
    assert.ok(files.includes(name), `${name} deveria existir em scripts/`);
  }
});
