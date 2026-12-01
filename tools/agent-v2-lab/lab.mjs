// Laboratório do agente conversacional V2 — base do simulador e da comparação.
//
// Usa o PIPELINE REAL de produção: api/webhook.js (mensagens assinadas como a
// Meta entrega), api/agent-burst-sweep.js (turno agrupado), api/send.js
// (resposta do atendente), api/resolve.js e api/active-attendant.js (posse).
// Só o que é externo é substituído: Redis em memória, WhatsApp interceptado
// (nada é enviado) e mídia desligada. A Anthropic é REAL (ANTHROPIC_API_KEY do
// ambiente local), salvo no modo de ensaio (LAB_FAKE_MODEL=true).
// Para a comparação lado a lado, o mesmo núcleo (lib/agent/v2/engine.js) roda o
// mesmo turno com o outro modelo sobre a sessão de ANTES do turno, sem gravar nada.
import { register } from "node:module";
import { createHmac, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const imp = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

let lab = null;

export async function createLab({ fakeModel = false } = {}) {
  if (lab) return lab;
  if (!fakeModel && !process.env.ANTHROPIC_API_KEY) {
    throw new Error("Defina ANTHROPIC_API_KEY no ambiente local (ou use o modo de ensaio, sem custo, com LAB_FAKE_MODEL=true).");
  }
  // Ambiente isolado: nenhuma credencial real de WhatsApp/Redis/Supabase é lida.
  for (const k of Object.keys(process.env)) if (/^(WHATSAPP|META|REDIS|KV_|UPSTASH|SUPABASE|R2_|PANEL_|CRON)/.test(k)) delete process.env[k];
  Object.assign(process.env, {
    LAB_FAKE_MODEL: fakeModel ? "true" : "false",
    WHATSAPP_VERIFY_TOKEN: "lab", WHATSAPP_ACCESS_TOKEN: "lab-token-sem-validade", WHATSAPP_PHONE_NUMBER_ID: "000000000000",
    REDIS_URL: "redis://memoria-local", R2_DISABLED: "true",
    META_APP_SECRET: randomBytes(16).toString("hex"), CRON_SECRET: randomBytes(16).toString("hex"),
    PANEL_SESSION_SECRET: randomBytes(32).toString("hex"),
    AGENT_CONVERSATIONAL_V2: "true", AGENT_V2_TRACE_CONTEXT: "true",
    AGENT_V2_MODEL: process.env.AGENT_V2_MODEL || "claude-sonnet-5-5",
    AGENT_BURST_QUIET_MS: "400", AGENT_BURST_FAST_QUIET_MS: "400", AGENT_BURST_MAX_MS: "1500",
  });
  if (fakeModel) process.env.ANTHROPIC_API_KEY = "lab-ensaio";
  register(pathToFileURL(path.join(HERE, "hooks.mjs")).href, import.meta.url);

  const FakeRedis = (await import(pathToFileURL(path.join(REPO, "tests", "helpers", "fake-ioredis.js")).href)).default;
  const { hashPassword } = await imp("lib/auth/password.js");
  process.env.PANEL_PASSWORD_HASH = await hashPassword("lab", { N: 1024, r: 8, p: 1 });
  const { createSession } = await imp("lib/auth/session.js");
  const { SESSION_COOKIE_NAME } = await imp("lib/auth/config.js");

  // WhatsApp interceptado: registra o que SAIRIA e responde como a Meta.
  const realFetch = globalThis.fetch;
  const outbox = [];
  let seq = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("graph.facebook.com")) {
      if (u.includes("/messages")) {
        const body = JSON.parse(opts.body || "{}");
        outbox.push({ to: body.to, at: new Date().toISOString(), body });
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.lab${++seq}` }] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (u.includes("api.anthropic.com")) return realFetch(url, opts);
    throw new Error(`[lab] rede bloqueada: ${u.replace(/\?.*/, "")}`);
  };

  const redis = new FakeRedis();
  const webhook = (await imp("api/webhook.js")).default;
  const sweep = (await imp("api/agent-burst-sweep.js")).default;
  const send = (await imp("api/send.js")).default;
  const resolve = (await imp("api/resolve.js")).default;
  const activeAttendant = (await imp("api/active-attendant.js")).default;
  const engine = await imp("lib/agent/v2/engine.js");
  const attendance = await imp("lib/agent/v2/attendance.js");
  const { getBurstRecord } = await imp("lib/agent-burst.js");
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const shadowClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const resStub = () => {
    const r = { statusCode: 200, body: null, headers: {} };
    Object.assign(r, {
      status(c) { r.statusCode = c; return r; }, json(b) { r.body = b; return r; }, send(b) { r.body = b; return r; },
      setHeader(k, v) { r.headers[k] = v; return r; }, getHeader(k) { return r.headers[k]; }, end() { return r; },
    });
    return r;
  };
  const authHeaders = async () => {
    const { cookieValue } = await createSession(redis);
    return { cookie: `${SESSION_COOKIE_NAME}=${cookieValue}`, host: "127.0.0.1", origin: "http://127.0.0.1" };
  };
  const callApi = async (handler, body, method = "POST") => {
    const res = resStub();
    await handler({ method, query: {}, body, headers: await authHeaders() }, res);
    return res;
  };
  const postWebhook = async (payload) => {
    const raw = Buffer.from(JSON.stringify(payload));
    const req = Readable.from([raw]);
    Object.assign(req, { method: "POST", query: {}, headers: {
      "content-type": "application/json",
      "x-hub-signature-256": "sha256=" + createHmac("sha256", process.env.META_APP_SECRET).update(raw).digest("hex"),
    } });
    await webhook(req, resStub());
  };
  const msg = (phone, name, m) => ({
    object: "whatsapp_business_account",
    entry: [{ id: "waba-lab", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { phone_number_id: process.env.WHATSAPP_PHONE_NUMBER_ID },
      contacts: [{ wa_id: phone, profile: { name } }],
      messages: [{ from: phone, id: `wamid.in${++seq}`, timestamp: String(Math.floor(Date.now() / 1000)), ...m }],
    } }] }],
  });

  const getSession = async (phone) => JSON.parse((await redis.get(`sartec:${phone}`)) || "null");
  const setSession = async (phone, s) => redis.set(`sartec:${phone}`, JSON.stringify(s));
  const getTraces = async (phone) => (await redis.lrange(`sartec:agentv2:trace:${phone}`, 0, -1)).map((x) => JSON.parse(x));
  const outFor = (phone, since) => outbox.slice(since).filter((o) => o.to === phone).map((o) =>
    o.body.type === "interactive" ? { kind: "botões", text: o.body.interactive?.body?.text, buttons: o.body.interactive?.action?.buttons?.map((b) => b.reply.title) } : { kind: "texto", text: o.body.text?.body });

  /** Fecha o turno agrupado, se houver (espera o período de silêncio e roda o cron real). */
  async function settleBurst(phone) {
    for (let i = 0; i < 20; i++) {
      const rec = await getBurstRecord(redis, phone);
      if (!rec) return;
      const wait = Math.max(0, rec.dueAt - Date.now()) + 30;
      await new Promise((r) => setTimeout(r, wait));
      const res = resStub();
      await sweep({ method: "GET", headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }, res);
    }
  }

  async function turn(phone, fn) {
    const sinceOut = outbox.length;
    const sinceTrace = (await getTraces(phone)).length;
    const before = await getSession(phone);
    await fn();
    await settleBurst(phone);
    const traces = await getTraces(phone);
    return { before, out: outFor(phone, sinceOut), traces: traces.slice(0, traces.length - sinceTrace).reverse(), session: await getSession(phone) };
  }

  lab = {
    redis, FakeRedis, engine, attendance, outbox,
    model: () => process.env.AGENT_V2_MODEL,
    setModel: (m) => { process.env.AGENT_V2_MODEL = m; },
    getSession, setSession, getTraces,
    reset: () => { FakeRedis._reset(); outbox.length = 0; },
    customer: (phone, text, name = "Cliente") => turn(phone, () => postWebhook(msg(phone, name, { type: "text", text: { body: text } }))),
    button: (phone, id, name = "Cliente") => turn(phone, () => postWebhook(msg(phone, name, {
      type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: id === "client_type_pj" ? "Pessoa jurídica" : "Pessoa física" } },
    }))),
    attendantOpens: (phone, name) => callApi(activeAttendant, { phone, attendant: { id: name.toLowerCase().replace(/\W+/g, "_"), name } }),
    attendantSays: (phone, name, text) => callApi(send, { to: phone, type: "text", message: text, attendantId: name.toLowerCase().replace(/\W+/g, "_"), attendantName: name }),
    attendantCloses: (phone, name) => callApi(activeAttendant, { action: "clear", phone, attendant: { id: name.toLowerCase().replace(/\W+/g, "_") } }),
    resolve: (phone) => callApi(resolve, { phone }),

    /**
     * Mesmo turno com OUTRO modelo, sobre a sessão de antes do turno, sem gravar
     * nada: decideTurn → applyPolicy → (ação simulada em memória) → finalizeReply.
     */
    async shadowTurn(beforeSession, modelId, { events = [] } = {}) {
      const now = new Date();
      const session = structuredClone(beforeSession);
      const att = attendance.deriveAttendanceState(session, now);
      const effort = process.env.AGENT_V2_EFFORT || "low";
      if (!attendance.publicReplyAllowed(att.state)) return { model: modelId, skipped: "atendente_conduzindo", replyText: null };
      const d = await engine.decideTurn({ client: shadowClient, model: modelId, effort, session, now, attendance: att, events });
      if (!d.decision) return { model: modelId, error: "sem decisão", calls: d.calls, usage: engine.summarizeCalls(d.calls) };
      const policy = engine.applyPolicy({ decision: d.decision, session, attendance: att, pendingText: d.context.pendingText, now });
      const handoffExecuted = policy.action.type === "handoff";
      const fin = await engine.finalizeReply({
        client: shadowClient, model: modelId, effort, context: d.context, decision: d.decision, policy,
        handoffExecuted, alreadyHandedOff: Boolean(session.handoffDone),
      });
      const calls = [...d.calls, ...fin.calls];
      return { model: modelId, decision: { ...d.decision, resposta: undefined }, action: policy.action, notes: policy.notes, replyText: fin.replyText, fallback: fin.fallback, guard: fin.guard, usage: engine.summarizeCalls(calls) };
    },
  };
  return lab;
}

export { REPO };
