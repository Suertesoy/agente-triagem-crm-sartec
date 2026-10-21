// Validação da assinatura X-Hub-Signature-256 dos webhooks da Meta.
//
// A assinatura é HMAC-SHA256 do corpo EXATO enviado pela Meta, com o App
// Secret como chave. Por isso o handler precisa dos bytes originais: a rota
// do webhook desliga o bodyParser da Vercel (config.api.bodyParser=false) e
// lê o stream cru aqui, antes de qualquer JSON.parse.
import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export class RawBodyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Bytes originais do corpo. Aceita req.rawBody (Buffer) ou lê o stream.
// Lança RawBodyError("unavailable") se o corpo já foi consumido/parseado.
export async function readRawBody(req, limit = MAX_BODY_BYTES) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req[Symbol.asyncIterator] !== "function" || req.readableEnded) {
    throw new RawBodyError("unavailable", "corpo cru indisponível (bodyParser ativo?)");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new RawBodyError("too_large", "corpo excede o limite");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

// true somente se header = "sha256=<hex>" e bate com HMAC(appSecret, rawBody).
export function verifyMetaSignature(rawBody, headerValue, appSecret) {
  if (!appSecret || !Buffer.isBuffer(rawBody)) return false;
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof header !== "string") return false;
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!match) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[1], "hex"));
}
