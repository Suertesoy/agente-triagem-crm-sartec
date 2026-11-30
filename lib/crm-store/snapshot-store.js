// Fonte OFFLINE para o planejador da migração: lê o despejo completo gerado por scripts/export-open-conversations.js
// (--full-dump: sessions-*.ndjson, contacts-*.ndjson, extras-*.ndjson; cada linha = { key, value }). Mesma interface de leitura
// do RedisCrmStore, então buildPlan() roda sobre o snapshot sem nenhuma conexão com Redis ou Supabase. Somente leitura.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

function newestFile(dir, prefix) {
  const files = readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(".ndjson")).sort();
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

function readEntries(file) {
  if (!file) return [];
  const text = readFileSync(file, "utf8");
  return text.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed.key !== "string") return { key: `invalid-line:${index}`, exists: true, value: null, error: "linha sem key" };
      if (typeof parsed.value === "string") {
        try { return { key: parsed.key, exists: true, value: JSON.parse(parsed.value), error: null }; }
        catch { return { key: parsed.key, exists: true, value: null, error: "valor ilegível" }; }
      }
      return { key: parsed.key, exists: true, value: parsed.value ?? null, error: null };
    } catch {
      return { key: `invalid-line:${index}`, exists: true, value: null, error: "JSON inválido" };
    }
  });
}

export class SnapshotCrmStore {
  constructor(dir) {
    this.dir = dir;
    this.sessions = readEntries(newestFile(dir, "sessions-"));
    this.contacts = readEntries(newestFile(dir, "contacts-"));
    this.extras = readEntries(newestFile(dir, "extras-"));
  }

  async contactEntries() { return this.contacts.filter((e) => /^sartec:contact:\d{10,15}$/.test(e.key) || e.error); }
  async sessionEntries() { return this.sessions.filter((e) => /^sartec:\d{10,15}$/.test(e.key) || e.error); }
  async pipelineOrderEntry() {
    return this.extras.find((e) => e.key === "sartec:pipelineOrder") || { key: "sartec:pipelineOrder", exists: false, value: null, error: null };
  }
  async feedbackEntries() {
    return this.extras.filter((e) => e.key.startsWith("sartec:feedback:") && e.key !== "sartec:feedback:due");
  }
  async settingsEntries() {
    return this.extras
      .filter((e) => e.key.startsWith("sartec:settings:") && !e.error)
      .map((e) => ({ key: e.key.slice("sartec:settings:".length), value: e.value }));
  }
  async entityRevision() { return 0; } // snapshot não carrega revisões de shadow
}
