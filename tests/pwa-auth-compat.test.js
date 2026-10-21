// Gate S0 — compatibilidade do PWA com a autenticação no servidor:
// Service Worker não toca em /api/*, login.html sem segredo embutido, e o
// comportamento do frontend diante de 401 (sem loops, sem perder o que o
// atendente digitou, sem mostrar dado antigo como atual).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const ORIGIN = "https://crm.test";

// ── Service Worker ─────────────────────────────────────────────────────────
function loadServiceWorker() {
  const listeners = {};
  const cachesAdded = [];
  const deleted = [];
  const store = new Map();
  const cacheObj = {
    addAll: async (urls) => { cachesAdded.push(...urls); },
    put: async (req, res) => { store.set(req.url, res); },
  };
  const sandbox = {
    self: {
      addEventListener: (type, fn) => { listeners[type] = fn; },
      location: { origin: ORIGIN },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async () => cacheObj,
      keys: async () => ["sartec-crm-shell-v1", "sartec-crm-shell-v2", "outro-app"],
      delete: async (k) => { deleted.push(k); return true; },
      match: async () => undefined,
    },
    fetch: async () => ({ clone() { return this; } }),
    URL,
    Promise,
  };
  vm.runInNewContext(read("painel/sw.js"), sandbox);
  return { listeners, cachesAdded, deleted, sandbox };
}

function fireFetch(sw, url, { method = "GET" } = {}) {
  let responded = false;
  sw.listeners.fetch({ request: { method, url }, respondWith: () => { responded = true; } });
  return responded;
}

describe("Service Worker", () => {
  test("/api/* nunca é interceptado nem cacheado (qualquer rota, incluindo autenticação)", () => {
    const sw = loadServiceWorker();
    for (const p of [
      "/api/queue", "/api/conversations?phone=1", "/api/conversation?phone=%2B55",
      "/api/contacts", "/api/metrics", "/api/auth?action=session", "/api/auth?action=login",
      "/api/send", "/api/quick-messages", "/api/resolve", "/api/update-card",
    ]) {
      assert.equal(fireFetch(sw, ORIGIN + p), false, `SW interceptou ${p}`);
    }
  });

  test("POST/PUT nunca passam pelo SW", () => {
    const sw = loadServiceWorker();
    assert.equal(fireFetch(sw, ORIGIN + "/painel/index.html", { method: "POST" }), false);
    assert.equal(fireFetch(sw, ORIGIN + "/api/send", { method: "PUT" }), false);
  });

  test("origem externa (R2/terceiros) não é interceptada", () => {
    assert.equal(fireFetch(loadServiceWorker(), "https://cdn.exemplo.com/painel/index.html"), false);
  });

  test("o app shell continua sendo atendido (PWA instalável)", () => {
    const sw = loadServiceWorker();
    assert.equal(fireFetch(sw, ORIGIN + "/painel/index.html"), true);
    assert.equal(fireFetch(sw, ORIGIN + "/painel/login.html"), true);
    assert.equal(fireFetch(sw, ORIGIN + "/painel/manifest.json"), true);
  });

  test("lista de pré-cache não inclui nenhuma rota /api", async () => {
    const sw = loadServiceWorker();
    await new Promise((resolve) => sw.listeners.install({ waitUntil: (p) => p.then(resolve) }));
    assert.ok(sw.cachesAdded.length > 0);
    assert.ok(sw.cachesAdded.every((u) => !u.startsWith("/api/")));
  });

  test("versão do cache foi trocada: o activate apaga o cache v1 (login.html legado com senha)", async () => {
    const sw = loadServiceWorker();
    await new Promise((resolve) => sw.listeners.activate({ waitUntil: (p) => p.then(resolve) }));
    assert.ok(sw.deleted.includes("sartec-crm-shell-v1"));
    assert.ok(!sw.deleted.includes("sartec-crm-shell-v2"));
  });
});

// ── Arquivos estáticos ──────────────────────────────────────────────────────
describe("sem segredo nem autenticação de fachada no frontend", () => {
  const files = ["painel/login.html", "painel/index.html", "painel/sw.js", "painel/manifest.json"];

  test("nenhuma senha embutida e nenhum sessionStorage 'sartec_auth'", () => {
    for (const f of files) {
      const src = read(f);
      assert.doesNotMatch(src, /PANEL_PASSWORD\s*=/, `${f}: senha embutida`);
      assert.doesNotMatch(src, /sessionStorage\.(get|set)Item\(\s*["']sartec_auth["']/, `${f}: auth de fachada`);
      assert.doesNotMatch(src, /(pwd|password|senha)\s*===?\s*["'][^"']+["']/i, `${f}: comparação de senha literal`);
    }
  });

  test("login.html autentica via /api/auth e não guarda nada de autenticação no navegador", () => {
    const src = read("painel/login.html");
    assert.match(src, /\/api\/auth\?action=login/);
    assert.match(src, /\/api\/auth\?action=session/);
    assert.doesNotMatch(src, /sessionStorage|localStorage\.setItem/);
  });

  test("index.html valida a sessão no servidor e faz logout via /api/auth", () => {
    const src = read("painel/index.html");
    assert.match(src, /\/api\/auth\?action=session/);
    assert.match(src, /\/api\/auth\?action=logout/);
  });

  test("nenhum arquivo versionado de código/painel contém segredo com cara de credencial", () => {
    const roots = ["api", "lib", "painel", "scripts", "vercel.json", ".env.example"];
    const re = /(sk-[A-Za-z0-9]{20,}|EAA[A-Za-z0-9]{40,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
    const walk = (p) => {
      const abs = path.join(REPO, p);
      if (!fs.existsSync(abs)) return [];
      if (fs.statSync(abs).isFile()) return [p];
      return fs.readdirSync(abs).flatMap((n) => walk(path.join(p, n)));
    };
    for (const f of roots.flatMap(walk)) {
      if (/\.(png|jpg|ico|webp|mp4|base64)$/i.test(f)) continue;
      assert.doesNotMatch(fs.readFileSync(path.join(REPO, f), "utf8"), re, `${f}: possível segredo`);
    }
  });
});

// ── Comportamento do frontend diante de 401 ─────────────────────────────────
function extractGuardSource() {
  const html = read("painel/index.html");
  const start = html.indexOf("(function installAuthGuard() {");
  const end = html.indexOf("})();", start);
  assert.ok(start > 0 && end > start, "installAuthGuard não encontrado em index.html");
  return html.slice(start, end + "})();".length);
}

function jsonRes(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body, clone() { return jsonRes(status, body); } };
}

// Monta o ambiente mínimo de navegador e executa o guard do index.html.
function bootGuard({ api, onLogin, initialSession = jsonRes(200, { authenticated: true }) }) {
  const calls = [];
  const replaced = [];
  const overlays = [];
  const nativeFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.href || input.url;
    calls.push({ url, method: init?.method || "GET" });
    if (url.startsWith("/api/auth?action=session")) return initialSession;
    if (url.startsWith("/api/auth?action=login")) return onLogin(JSON.parse(init.body).password);
    return api(url, init);
  };
  const window = { fetch: nativeFetch };
  const location = { origin: ORIGIN, href: ORIGIN + "/painel/index.html", replace: (u) => replaced.push(u) };
  const document = {
    body: { appendChild: (el) => overlays.push(el) },
    createElement: () => {
      const els = {
        form: { addEventListener: (_t, fn) => { els.submit = fn; } },
        input: { value: "", focus() {} },
        ".sx-err": { textContent: "" },
        button: { disabled: false },
      };
      const el = {
        style: {}, els, removed: false,
        setAttribute() {}, remove() { el.removed = true; },
        set innerHTML(_v) {},
        querySelector: (sel) => els[sel],
      };
      return el;
    },
  };
  vm.runInNewContext(extractGuardSource(), { window, document, location, URL, console, Promise });
  return { window, calls, replaced, overlays, nativeFetch };
}

const flush = () => new Promise((r) => setTimeout(r, 5));
const UNAUTH = () => jsonRes(401, { code: "unauthenticated", error: "Não autenticado" });

async function submitPassword(overlay, password) {
  overlay.els.input.value = password;
  await overlay.els.submit({ preventDefault() {} });
}

describe("frontend: tratamento de 401", () => {
  test("ao abrir sem sessão, o painel vai para o login", async () => {
    const env = bootGuard({ api: () => jsonRes(200, {}), onLogin: () => jsonRes(200, {}), initialSession: jsonRes(401, { authenticated: false }) });
    await flush();
    assert.deepEqual(env.replaced, ["login.html"]);
  });

  test("com sessão válida ao abrir, não redireciona", async () => {
    const env = bootGuard({ api: () => jsonRes(200, {}), onLogin: () => jsonRes(200, {}) });
    await flush();
    assert.deepEqual(env.replaced, []);
  });

  test("401 numa página nunca autenticada → login, sem overlay e sem retry (sem loop)", async () => {
    const env = bootGuard({ api: () => UNAUTH(), onLogin: () => jsonRes(200, {}), initialSession: jsonRes(503, {}) });
    const res = await env.window.fetch("/api/queue");
    assert.equal(res.status, 401);
    assert.deepEqual(env.replaced, ["login.html"]);
    assert.equal(env.overlays.length, 0);
    assert.equal(env.calls.filter((c) => c.url === "/api/queue").length, 1);
  });

  test("aba suspensa: 401 com página já autenticada abre aviso SEM recarregar; após login repete a chamada UMA vez", async () => {
    let expired = true;
    const env = bootGuard({
      api: () => (expired ? UNAUTH() : jsonRes(200, { ok: true })),
      onLogin: (pw) => { if (pw !== "ok") return jsonRes(401, { code: "invalid_credentials" }); expired = false; return jsonRes(200, { ok: true }); },
    });
    await flush(); // sessão inicial OK → everAuthed
    const pending = env.window.fetch("/api/send", { method: "POST", body: JSON.stringify({ to: "1", message: "rascunho não enviado" }) });
    await flush();
    assert.equal(env.overlays.length, 1, "aviso de sessão expirada exibido");
    assert.deepEqual(env.replaced, [], "a página não é recarregada (rascunho do composer preservado)");

    // senha errada: continua pendente, mostra erro
    await submitPassword(env.overlays[0], "errada");
    assert.equal(env.overlays[0].els[".sx-err"].textContent, "Senha incorreta.");
    assert.equal(env.overlays[0].removed, false);

    await submitPassword(env.overlays[0], "ok");
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(env.overlays[0].removed, true);
    const sendCalls = env.calls.filter((c) => c.url === "/api/send");
    assert.equal(sendCalls.length, 2, "tentativa original (401, não processada) + 1 repetição");
  });

  test("várias chamadas expiradas ao mesmo tempo compartilham UM único aviso", async () => {
    let expired = true;
    const env = bootGuard({
      api: () => (expired ? UNAUTH() : jsonRes(200, {})),
      onLogin: () => { expired = false; return jsonRes(200, {}); },
    });
    await flush();
    const all = Promise.all([env.window.fetch("/api/queue"), env.window.fetch("/api/conversations"), env.window.fetch("/api/metrics")]);
    await flush();
    assert.equal(env.overlays.length, 1);
    await submitPassword(env.overlays[0], "ok");
    const results = await all;
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  });

  test("se a repetição também der 401 devolve o 401 (sem loop infinito)", async () => {
    const env = bootGuard({ api: () => UNAUTH(), onLogin: () => jsonRes(200, {}) });
    await flush();
    const pending = env.window.fetch("/api/queue");
    await flush();
    await submitPassword(env.overlays[0], "ok");
    const res = await pending;
    assert.equal(res.status, 401);
    assert.equal(env.calls.filter((c) => c.url === "/api/queue").length, 2);
    assert.deepEqual(env.replaced, []);
  });

  test("rate limit no relogin mostra mensagem e mantém o aviso aberto", async () => {
    const env = bootGuard({ api: () => UNAUTH(), onLogin: () => jsonRes(429, { code: "rate_limited" }) });
    await flush();
    env.window.fetch("/api/queue");
    await flush();
    await submitPassword(env.overlays[0], "x");
    assert.match(env.overlays[0].els[".sx-err"].textContent, /Muitas tentativas/);
    assert.equal(env.overlays[0].removed, false);
  });

  test("401 que não é de autenticação (outro código) é repassado intacto", async () => {
    const env = bootGuard({ api: () => jsonRes(401, { code: "outra_coisa" }), onLogin: () => jsonRes(200, {}) });
    await flush();
    const res = await env.window.fetch("/api/queue");
    assert.equal(res.status, 401);
    assert.equal(env.overlays.length, 0);
    assert.deepEqual(env.replaced, []);
  });

  test("respostas normais e erros 5xx passam sem interferência", async () => {
    const env = bootGuard({ api: (u) => (u === "/api/queue" ? jsonRes(200, { a: 1 }) : jsonRes(500, {})), onLogin: () => jsonRes(200, {}) });
    await flush();
    assert.equal((await env.window.fetch("/api/queue")).status, 200);
    assert.equal((await env.window.fetch("/api/resolve", { method: "POST" })).status, 500);
    assert.equal(env.overlays.length, 0);
  });

  test("/api/auth e origens externas não são interceptados", async () => {
    const env = bootGuard({ api: (u) => (u.startsWith("https://r2.example") ? jsonRes(200, {}) : UNAUTH()), onLogin: () => jsonRes(401, { code: "invalid_credentials" }) });
    await flush();
    const login = await env.window.fetch("/api/auth?action=login", { method: "POST", body: JSON.stringify({ password: "x" }) });
    assert.equal(login.status, 401);
    const ext = await env.window.fetch("https://r2.example/midia.ogg");
    assert.equal(ext.status, 200);
    assert.equal(env.overlays.length, 0);
    assert.deepEqual(env.replaced, []);
  });
});
