// Cliente Redis próprio da camada de autenticação (mesmo padrão dos handlers:
// ioredis singleton por instância serverless, via REDIS_URL).
import Redis from "ioredis";

let client = null;

export function getAuthRedis() {
  if (!client) {
    client = new Redis(process.env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      connectTimeout: 5000,
      lazyConnect: false,
    });
    client.on("error", (err) => console.error("[Redis/auth] ❌", err.message));
  }
  return client;
}
