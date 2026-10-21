// Hash de senha com scrypt (node:crypto — sem dependências).
// Formato armazenado: scrypt$N$r$p$<salt b64url>$<hash b64url>
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const KEY_LEN = 32;
const DEFAULTS = { N: 32768, r: 8, p: 1 };
const MAX_N = 1 << 18;

function scryptAsync(password, salt, keylen, opts) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { ...opts, maxmem: 256 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

export async function hashPassword(password, params = DEFAULTS) {
  const { N, r, p } = params;
  const salt = randomBytes(16);
  const key = await scryptAsync(String(password), salt, KEY_LEN, { N, r, p });
  return ["scrypt", N, r, p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

function parseStoredHash(stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [, N, r, p, salt, hash] = parts;
  const params = { N: Number(N), r: Number(r), p: Number(p) };
  if (![params.N, params.r, params.p].every(Number.isInteger)) return null;
  if (params.N < 2 || params.N > MAX_N || (params.N & (params.N - 1)) !== 0) return null;
  const saltBuf = Buffer.from(salt, "base64url");
  const hashBuf = Buffer.from(hash, "base64url");
  if (saltBuf.length < 8 || hashBuf.length < 16) return null;
  return { params, saltBuf, hashBuf };
}

// Retorna false (nunca lança) para hash malformado ou senha errada.
export async function verifyPassword(password, stored) {
  const parsed = parseStoredHash(stored);
  if (!parsed || typeof password !== "string" || password.length === 0 || password.length > 1024) {
    return false;
  }
  try {
    const key = await scryptAsync(password, parsed.saltBuf, parsed.hashBuf.length, parsed.params);
    return timingSafeEqual(key, parsed.hashBuf);
  } catch {
    return false;
  }
}
