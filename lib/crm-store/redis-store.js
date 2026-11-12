import { shadowEntityRevisionKey } from "../crm-shadow-write/revision.js";

export class RedisCrmStore {
  constructor(redis) {
    this.redis = redis;
  }

  async scan(pattern, count = 200) {
    let cursor = "0";
    const keys = [];
    do {
      const [next, batch] = await this.redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        count
      );
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    return [...new Set(keys)].sort();
  }

  async readJson(key) {
    const raw = await this.redis.get(key);
    if (raw == null) return { key, exists: false, value: null, error: null };
    try {
      return { key, exists: true, value: JSON.parse(raw), error: null };
    } catch (error) {
      return { key, exists: true, value: null, error: error.message };
    }
  }

  async contactEntries() {
    const keys = await this.scan("sartec:contact:*");
    return Promise.all(keys.map((key) => this.readJson(key)));
  }

  async sessionEntries() {
    const keys = (await this.scan("sartec:*")).filter((key) => /^sartec:\d{10,15}$/.test(key));
    return Promise.all(keys.map((key) => this.readJson(key)));
  }

  async pipelineOrderEntry() {
    return this.readJson("sartec:pipelineOrder");
  }

  async feedbackEntries() {
    const keys = (await this.scan("sartec:feedback:*")).filter((key) => key !== "sartec:feedback:due");
    return Promise.all(keys.map((key) => this.readJson(key)));
  }

  // ZSET sartec:feedback:due: score = scheduledAt (ms epoch), membro = resolutionId.
  async feedbackDueEntries() {
    const flat = await this.redis.zrange("sartec:feedback:due", 0, -1, "WITHSCORES");
    const pairs = [];
    for (let index = 0; index < flat.length; index += 2) {
      pairs.push({ resolutionId: flat[index], dueAtMs: Number(flat[index + 1]) });
    }
    return pairs;
  }

  // As duas únicas chaves sartec:settings:* conhecidas hoje (ver auditoria
  // Gate A). Uma settings key nova precisaria ser adicionada aqui — não há
  // como descobri-las por SCAN sem risco de capturar algo fora do escopo de
  // "configuração operacional" (o namespace sartec:settings:* não tem outro
  // padrão de sufixo garantido).
  async settingsEntries() {
    const knownKeys = ["pjLunchMode", "quickMessages"];
    const entries = await Promise.all(
      knownKeys.map((shortKey) => this.readJson(`sartec:settings:${shortKey}`))
    );
    return entries
      .filter((entry) => entry.exists && !entry.error)
      .map((entry) => ({ key: entry.key.slice("sartec:settings:".length), value: entry.value }));
  }

  async entityRevision(entityType, entityKey) {
    const raw = await this.redis.get(shadowEntityRevisionKey(entityType, entityKey));
    const revision = Number(raw);
    return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
  }
}
