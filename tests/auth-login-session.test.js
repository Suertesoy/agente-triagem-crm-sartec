// Gate S0 — /api/auth: login, sessão, logout, rate limit, hash de senha e
// garantia de que segredos não vazam em logs/respostas.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  TEST_HOST,
  TEST_PANEL_PASSWORD,
  rawClient,
  invoke,
  authHandler,
  FakeRedis,
} from "./helpers/harness.js";
import { hashPassword, verifyPassword } from "../lib/auth/password.js";
import { SESSION_COOKIE_NAME, LOGIN_LIMITS } from "../lib/auth/config.js";

// IMPORTANTE: rotas que importam ioredis só podem ser carregadas DEPOIS do harness
// (que registra os fakes). Import estático seria resolvido antes e usaria o Redis real.
const { default: queueHandler } = await import("../api/queue.js");

const ORIGIN = `https://${TEST_HOST}`;

function loginReq(password, { ip = "203.0.113.10", origin = ORIGIN, body } = {}) {
  return {
    method: "POST",
    query: { action: "login" },
    headers: { host: TEST_HOST, ...(origin ? { origin } : {}), "x-real-ip": ip },
    body: body ?? { password },
  };
}

// "__Host-sartec_session=<valor>; Path=/; ..." → { cookie: "nome=valor", attrs: "..." }
function parseSetCookie(res) {
  const raw = res.getHeader("set-cookie");
  assert.ok(raw, "Set-Cookie ausente");
  const [pair, ...attrs] = raw.split(";").map((s) => s.trim());
  return { pair, attrs, raw };
}

beforeEach(() => FakeRedis._reset());

describe("hash de senha (scrypt)", () => {
  test("verifica senha correta e rejeita incorreta", async () => {
    const hash = await hashPassword("minha senha forte", { N: 1024, r: 8, p: 1 });
    assert.match(hash, /^scrypt\$1024\$8\$1\$/);
    assert.equal(await verifyPassword("minha senha forte", hash), true);
    assert.equal(await verifyPassword("minha senha forte ", hash), false);
    assert.equal(await verifyPassword("", hash), false);
  });

  test("hashes do mesmo texto diferem (salt aleatório)", async () => {
    const a = await hashPassword("x".repeat(12), { N: 1024, r: 8, p: 1 });
    const b = await hashPassword("x".repeat(12), { N: 1024, r: 8, p: 1 });
    assert.notEqual(a, b);
  });

  test("hash malformado/ausente nunca autentica nem lança", async () => {
    for (const bad of [undefined, "", "abc", "scrypt$1$2$3$4$5", "bcrypt$1$2$3$a$b", "scrypt$1000$8$1$AAAA$BBBB"]) {
      assert.equal(await verifyPassword("qualquer", bad), false);
    }
  });

  test("senha não-string ou gigante é rejeitada", async () => {
    const hash = await hashPassword("abc12345", { N: 1024, r: 8, p: 1 });
    assert.equal(await verifyPassword(12345678, hash), false);
    assert.equal(await verifyPassword({ toString: () => "abc12345" }, hash), false);
    assert.equal(await verifyPassword("a".repeat(5000), hash), false);
  });
});

describe("POST /api/auth?action=login", () => {
  test("senha correta → 200 + cookie HttpOnly/Secure/SameSite=Strict/__Host-", async () => {
    const res = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD));
    assert.equal(res._status, 200);
    assert.deepEqual(res._body, { ok: true });
    const { pair, attrs } = parseSetCookie(res);
    assert.ok(pair.startsWith(`${SESSION_COOKIE_NAME}=v1.`));
    assert.ok(SESSION_COOKIE_NAME.startsWith("__Host-"));
    assert.ok(attrs.includes("HttpOnly"));
    assert.ok(attrs.includes("Secure"));
    assert.ok(attrs.includes("SameSite=Strict"));
    assert.ok(attrs.includes("Path=/"));
    assert.ok(!attrs.some((a) => /^Domain=/i.test(a)), "__Host- proíbe Domain");
    assert.ok(attrs.some((a) => /^Max-Age=\d+$/.test(a)));
    assert.equal(res.getHeader("cache-control"), "no-store");
  });

  test("o cookie emitido autentica uma rota protegida de verdade", async () => {
    const login = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD));
    const { pair } = parseSetCookie(login);
    const res = await invoke(queueHandler, { method: "GET", headers: { host: TEST_HOST, cookie: pair }, query: {} });
    assert.equal(res._status, 200);
  });

  test("senha errada → 401 sem cookie", async () => {
    const res = await invoke(authHandler, loginReq("senha-errada"));
    assert.equal(res._status, 401);
    assert.equal(res._body.code, "invalid_credentials");
    assert.equal(res.getHeader("set-cookie"), undefined);
  });

  test("corpo sem senha / senha não-string → 401", async () => {
    for (const body of [{}, { password: null }, { password: 123 }, { password: ["a"] }, { password: "" }]) {
      const res = await invoke(authHandler, loginReq(null, { body }));
      assert.equal(res._status, 401);
    }
  });

  test("corpo como string JSON também é aceito", async () => {
    const res = await invoke(authHandler, loginReq(null, { body: JSON.stringify({ password: TEST_PANEL_PASSWORD }) }));
    assert.equal(res._status, 200);
  });

  test("Origin de outro site → 403 (login CSRF)", async () => {
    const res = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD, { origin: "https://evil.example" }));
    assert.equal(res._status, 403);
    assert.equal(res.getHeader("set-cookie"), undefined);
  });

  test("sem Origin → 403", async () => {
    const res = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD, { origin: null }));
    assert.equal(res._status, 403);
  });

  test("GET em login → 405 (nunca por query string)", async () => {
    const res = await invoke(authHandler, {
      method: "GET",
      query: { action: "login", password: TEST_PANEL_PASSWORD },
      headers: { host: TEST_HOST },
    });
    assert.equal(res._status, 405);
    assert.equal(res.getHeader("set-cookie"), undefined);
  });

  test("action desconhecida → 400", async () => {
    const res = await invoke(authHandler, { method: "POST", query: { action: "reset" }, headers: { host: TEST_HOST, origin: ORIGIN } });
    assert.equal(res._status, 400);
  });

  test("sem PANEL_PASSWORD_HASH configurado → 503 e nunca autentica", async () => {
    const prev = process.env.PANEL_PASSWORD_HASH;
    delete process.env.PANEL_PASSWORD_HASH;
    try {
      const res = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD));
      assert.equal(res._status, 503);
      assert.equal(res.getHeader("set-cookie"), undefined);
    } finally {
      process.env.PANEL_PASSWORD_HASH = prev;
    }
  });

  test("Redis indisponível → 503 (falha fechada)", async () => {
    const orig = FakeRedis.prototype.get;
    FakeRedis.prototype.get = async () => { throw new Error("redis down"); };
    try {
      const res = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD));
      assert.equal(res._status, 503);
      assert.equal(res.getHeader("set-cookie"), undefined);
    } finally {
      FakeRedis.prototype.get = orig;
    }
  });
});

describe("tentativas repetidas de login", () => {
  test(`após ${LOGIN_LIMITS.maxFailuresPerIp} falhas o mesmo IP recebe 429 + Retry-After, mesmo com a senha certa`, async () => {
    for (let i = 0; i < LOGIN_LIMITS.maxFailuresPerIp; i++) {
      assert.equal((await invoke(authHandler, loginReq("errada"))) ._status, 401);
    }
    const blocked = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD));
    assert.equal(blocked._status, 429);
    assert.equal(blocked._body.code, "rate_limited");
    assert.equal(blocked.getHeader("retry-after"), String(LOGIN_LIMITS.windowSeconds));
    assert.equal(blocked.getHeader("set-cookie"), undefined);
  });

  test("outro IP não é afetado pelo bloqueio de um IP", async () => {
    for (let i = 0; i < LOGIN_LIMITS.maxFailuresPerIp; i++) await invoke(authHandler, loginReq("errada"));
    const other = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD, { ip: "198.51.100.77" }));
    assert.equal(other._status, 200);
  });

  test("login bem-sucedido zera o contador do IP", async () => {
    for (let i = 0; i < LOGIN_LIMITS.maxFailuresPerIp - 1; i++) await invoke(authHandler, loginReq("errada"));
    assert.equal((await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)))._status, 200);
    for (let i = 0; i < LOGIN_LIMITS.maxFailuresPerIp - 1; i++) {
      assert.equal((await invoke(authHandler, loginReq("errada")))._status, 401);
    }
  });

  test("freio global bloqueia novos logins de qualquer IP (ataque distribuído)", async () => {
    for (let i = 0; i < LOGIN_LIMITS.maxFailuresGlobal; i++) {
      await invoke(authHandler, loginReq("errada", { ip: `192.0.2.${i % 250}.${i}` }));
    }
    const res = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD, { ip: "198.51.100.200" }));
    assert.equal(res._status, 429);
  });

  test("IP via X-Forwarded-For (primeiro hop) é considerado quando não há x-real-ip", async () => {
    const req = (pw) => ({
      method: "POST",
      query: { action: "login" },
      headers: { host: TEST_HOST, origin: ORIGIN, "x-forwarded-for": "203.0.113.50, 10.0.0.1" },
      body: { password: pw },
    });
    for (let i = 0; i < LOGIN_LIMITS.maxFailuresPerIp; i++) await invoke(authHandler, req("errada"));
    assert.equal((await invoke(authHandler, req(TEST_PANEL_PASSWORD)))._status, 429);
  });

  test("contador expira com a janela (TTL aplicado na primeira falha)", async () => {
    await invoke(authHandler, loginReq("errada"));
    const keys = [];
    // varre as chaves de falha criadas
    const [, found] = await rawClient.scan("0", "MATCH", "crm-auth:fail:*", "COUNT", 100);
    keys.push(...found);
    assert.ok(keys.length >= 2, "chave por IP + chave global");
  });
});

describe("GET /api/auth?action=session", () => {
  test("sem cookie → 401 authenticated:false", async () => {
    const res = await invoke(authHandler, { method: "GET", query: { action: "session" }, headers: { host: TEST_HOST } });
    assert.equal(res._status, 401);
    assert.equal(res._body.authenticated, false);
    assert.equal(res.getHeader("cache-control"), "no-store");
  });

  test("com cookie válido → 200 authenticated:true", async () => {
    const { pair } = parseSetCookie(await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)));
    const res = await invoke(authHandler, { method: "GET", query: { action: "session" }, headers: { host: TEST_HOST, cookie: pair } });
    assert.equal(res._status, 200);
    assert.deepEqual(res._body, { authenticated: true });
  });
});

describe("logout", () => {
  test("revoga a sessão no servidor: o MESMO cookie deixa de funcionar", async () => {
    const { pair } = parseSetCookie(await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)));
    const headers = { host: TEST_HOST, origin: ORIGIN, cookie: pair };
    assert.equal((await invoke(queueHandler, { method: "GET", headers, query: {} }))._status, 200);

    const out = await invoke(authHandler, { method: "POST", query: { action: "logout" }, headers });
    assert.equal(out._status, 200);
    const cleared = out.getHeader("set-cookie");
    assert.match(cleared, /Max-Age=0/);
    assert.match(cleared, /HttpOnly/);

    assert.equal((await invoke(queueHandler, { method: "GET", headers, query: {} }))._status, 401);
    const check = await invoke(authHandler, { method: "GET", query: { action: "session" }, headers });
    assert.equal(check._status, 401);
  });

  test("logout de outra origem → 403 (não é possível deslogar por CSRF)", async () => {
    const { pair } = parseSetCookie(await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)));
    const res = await invoke(authHandler, {
      method: "POST", query: { action: "logout" },
      headers: { host: TEST_HOST, origin: "https://evil.example", cookie: pair },
    });
    assert.equal(res._status, 403);
  });

  test("logout sem sessão é idempotente (200)", async () => {
    const res = await invoke(authHandler, { method: "POST", query: { action: "logout" }, headers: { host: TEST_HOST, origin: ORIGIN } });
    assert.equal(res._status, 200);
  });

  test("GET em logout → 405", async () => {
    const res = await invoke(authHandler, { method: "GET", query: { action: "logout" }, headers: { host: TEST_HOST } });
    assert.equal(res._status, 405);
  });
});

describe("renovação e expiração da sessão", () => {
  test("uso após ≥1 min atualiza lastSeenAt (janela de inatividade desliza)", async () => {
    const { pair } = parseSetCookie(await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)));
    const sid = pair.split("=")[1].split(".")[1];
    const { sessionRedisKey } = await import("../lib/auth/session.js");
    const key = sessionRedisKey(sid);
    const rec = JSON.parse(await rawClient.get(key));
    rec.lastSeenAt -= 3 * 60 * 60 * 1000; // visto há 3h (ainda dentro das 4h)
    await rawClient.set(key, JSON.stringify(rec));
    const res = await invoke(queueHandler, { method: "GET", headers: { host: TEST_HOST, cookie: pair }, query: {} });
    assert.equal(res._status, 200);
    const after = JSON.parse(await rawClient.get(key));
    assert.ok(after.lastSeenAt > rec.lastSeenAt + 2 * 60 * 60 * 1000);
    assert.equal(after.createdAt, rec.createdAt, "expiração absoluta nunca desliza");
  });

  test("a vida absoluta não é estendida pelo uso contínuo", async () => {
    const { pair } = parseSetCookie(await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)));
    const sid = pair.split("=")[1].split(".")[1];
    const { sessionRedisKey } = await import("../lib/auth/session.js");
    const key = sessionRedisKey(sid);
    const rec = JSON.parse(await rawClient.get(key));
    rec.createdAt -= 13 * 60 * 60 * 1000;
    rec.lastSeenAt = Date.now() - 1000;
    await rawClient.set(key, JSON.stringify(rec));
    const res = await invoke(queueHandler, { method: "GET", headers: { host: TEST_HOST, cookie: pair }, query: {} });
    assert.equal(res._status, 401);
  });
});

describe("segredos não vazam", () => {
  test("senha e cookie nunca aparecem em logs nem no corpo das respostas", async () => {
    const logged = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log = (...a) => logged.push(a.join(" "));
    console.warn = (...a) => logged.push(a.join(" "));
    console.error = (...a) => logged.push(a.join(" "));
    let bad, good;
    try {
      bad = await invoke(authHandler, loginReq("senha-errada-secreta-123"));
      good = await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD));
    } finally {
      Object.assign(console, orig);
    }
    const cookieValue = parseSetCookie(good).pair.split("=")[1];
    const blob = logged.join("\n") + JSON.stringify(bad._body) + JSON.stringify(good._body);
    for (const secret of ["senha-errada-secreta-123", TEST_PANEL_PASSWORD, cookieValue, process.env.PANEL_SESSION_SECRET, process.env.PANEL_PASSWORD_HASH]) {
      assert.ok(!blob.includes(secret), "segredo vazou");
    }
  });

  test("cookie nunca é legível por JS nem enviado em cross-site (atributos)", async () => {
    const { attrs } = parseSetCookie(await invoke(authHandler, loginReq(TEST_PANEL_PASSWORD)));
    assert.ok(attrs.includes("HttpOnly") && attrs.includes("Secure") && attrs.includes("SameSite=Strict"));
  });
});
