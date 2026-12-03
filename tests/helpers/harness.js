// Shared integration-test harness for api/webhook.js and api/queue.js.
//
// Loads the real handlers through the real Vercel-style entry point
// (default-exported (req, res) => ...), but redirects "ioredis" and
// "@anthropic-ai/sdk" to in-memory fakes via a module customization hook —
// no real Redis, no real Anthropic call, no real network I/O for the WhatsApp
// Graph API (global.fetch is spied on here too).
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Testes nunca devem herdar credenciais (nem valores vazios) do ambiente host.
process.env.WHATSAPP_VERIFY_TOKEN    = "test-verify-token";
process.env.WHATSAPP_ACCESS_TOKEN    = "test-access-token";
process.env.WHATSAPP_PHONE_NUMBER_ID = "1234567890";
process.env.DENISE_WHATSAPP_PHONE    = "5511999990009"; // fictício: o destino real vem da variável da Vercel
process.env.ANTHROPIC_API_KEY        = "test-key";
process.env.REDIS_URL                = "redis://fake";
process.env.R2_DISABLED              = "true"; // evita chamadas reais ao S3/R2 nos testes de mídia
// Gate S0 — segredos FALSOS, só para os testes.
process.env.META_APP_SECRET          = "test-meta-app-secret";
process.env.CRON_SECRET              = "test-cron-secret-0123456789";
process.env.PANEL_SESSION_SECRET     = "test-session-secret-0123456789-abcdefghij";

register(pathToFileURL(path.join(HERE, "hooks.js")).href, import.meta.url);

import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
const { hashPassword } = await import(pathToFileURL(path.join(HERE, "..", "..", "lib", "auth", "password.js")).href);
const { createSession } = await import(pathToFileURL(path.join(HERE, "..", "..", "lib", "auth", "session.js")).href);
const { SESSION_COOKIE_NAME } = await import(pathToFileURL(path.join(HERE, "..", "..", "lib", "auth", "config.js")).href);

export const TEST_PANEL_PASSWORD = "test-panel-password";
export const TEST_HOST = "crm.test";
process.env.PANEL_PASSWORD_HASH = await hashPassword(TEST_PANEL_PASSWORD, { N: 1024, r: 8, p: 1 });

const REPO_ROOT          = path.resolve(HERE, "..", "..");
const WEBHOOK_URL        = pathToFileURL(path.join(REPO_ROOT, "api", "webhook.js")).href;
const QUEUE_URL          = pathToFileURL(path.join(REPO_ROOT, "api", "queue.js")).href;
const RESOLVE_URL        = pathToFileURL(path.join(REPO_ROOT, "api", "resolve.js")).href;
const SEND_URL           = pathToFileURL(path.join(REPO_ROOT, "api", "send.js")).href;
const SEND_TEMPLATE_URL  = pathToFileURL(path.join(REPO_ROOT, "api", "send-template.js")).href;
const METRICS_URL        = pathToFileURL(path.join(REPO_ROOT, "api", "metrics.js")).href;
const CONVERSATIONS_URL  = pathToFileURL(path.join(REPO_ROOT, "api", "conversations.js")).href;
const FORWARD_MEDIA_URL  = pathToFileURL(path.join(REPO_ROOT, "api", "forward-media.js")).href;
const BURST_SWEEP_URL    = pathToFileURL(path.join(REPO_ROOT, "api", "agent-burst-sweep.js")).href;
const AUTH_URL           = pathToFileURL(path.join(REPO_ROOT, "api", "auth.js")).href;

export const { default: handler }             = await import(WEBHOOK_URL);
export const { default: queueHandler }        = await import(QUEUE_URL);
export const { default: resolveHandler }      = await import(RESOLVE_URL);
export const { default: sendHandler }         = await import(SEND_URL);
export const { default: sendTemplateHandler } = await import(SEND_TEMPLATE_URL);
export const { default: metricsHandler }      = await import(METRICS_URL);
export const { default: conversationsHandler } = await import(CONVERSATIONS_URL);
export const { default: forwardMediaHandler } = await import(FORWARD_MEDIA_URL);
export const { default: burstSweepHandler }   = await import(BURST_SWEEP_URL);
export const { default: authHandler }         = await import(AUTH_URL);
export const REPO = REPO_ROOT;
export const FakeRedis                 = (await import(pathToFileURL(path.join(HERE, "fake-ioredis.js")).href)).default;
export const anthropicSpy              = await import(pathToFileURL(path.join(HERE, "fake-anthropic.js")).href);
export const { S3Client: FakeS3Client } = await import(pathToFileURL(path.join(HERE, "fake-s3.js")).href);

export const rawClient = new FakeRedis();

// Sessão administrativa válida (registrada no Redis fake) — usada por todas as
// chamadas às rotas protegidas do CRM nos testes de regressão.
export async function newAuthHeaders() {
  const { cookieValue } = await createSession(rawClient);
  return {
    cookie: `${SESSION_COOKIE_NAME}=${cookieValue}`,
    host: TEST_HOST,
    origin: `https://${TEST_HOST}`,
  };
}

// Assinatura Meta (X-Hub-Signature-256) sobre os bytes exatos do corpo.
export function metaSignature(rawBuffer, secret = process.env.META_APP_SECRET) {
  return "sha256=" + createHmac("sha256", secret).update(rawBuffer).digest("hex");
}

// Requisição de webhook como a Vercel entrega com bodyParser desligado:
// um stream com os bytes crus + headers. Assina automaticamente salvo
// signature: null (sem header) ou uma string explícita.
export function webhookReq(bodyOrRaw, { signature, headers = {}, method = "POST" } = {}) {
  const raw = Buffer.isBuffer(bodyOrRaw)
    ? bodyOrRaw
    : Buffer.from(typeof bodyOrRaw === "string" ? bodyOrRaw : JSON.stringify(bodyOrRaw), "utf8");
  const req = Readable.from([raw]);
  req.method = method;
  req.query = {};
  req.headers = { "content-type": "application/json", ...headers };
  if (signature !== null) req.headers["x-hub-signature-256"] = signature ?? metaSignature(raw);
  return req;
}

const FAKE_MEDIA_URL = "https://fake-media.local/download";

let fetchCalls = [];

globalThis.fetch = async (url, opts) => {
  fetchCalls.push({ url: String(url), opts });

  // Envio de mensagem ao cliente (Graph API ".../messages")
  if (String(url).includes("graph.facebook.com") && String(url).includes("/messages")) {
    return { ok: true, json: async () => ({ messages: [{ id: "wamid_out_" + fetchCalls.length }] }) };
  }
  // Upload de mídia do atendente para a Meta (Graph API ".../media", api/send.js e api/forward-media.js)
  if (String(url).includes("graph.facebook.com") && String(url).endsWith("/media")) {
    return { ok: true, json: async () => ({ id: "media_upload_" + fetchCalls.length }) };
  }
  // Lookup de metadados de mídia recebida (Graph API "/v19.0/{mediaId}", api/webhook.js)
  if (String(url).includes("graph.facebook.com") && !String(url).includes("/messages")) {
    return { ok: true, json: async () => ({ url: FAKE_MEDIA_URL, mime_type: "audio/ogg" }) };
  }
  // Download do arquivo de mídia em si
  if (String(url) === FAKE_MEDIA_URL) {
    return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
  }
  // Qualquer outra chamada (ex.: transcrição OpenAI) — resposta genérica de sucesso
  return { ok: true, json: async () => ({}), text: async () => "" };
};

export function getFetchCalls() {
  return fetchCalls;
}
export function resetFetchCalls() {
  fetchCalls = [];
}

// Extrai o texto (`text.body`) enviado ao WhatsApp na chamada de índice `idx`.
export function sentText(calls, idx = 0) {
  try { return JSON.parse(calls[idx].opts.body).text.body; } catch { return null; }
}
// Todos os textos enviados nas chamadas fornecidas, na ordem.
export function sentTexts(calls) {
  return calls.map((_, i) => sentText(calls, i)).filter((t) => t !== null);
}

function fakeRes() {
  return {
    _status: null,
    _body: null,
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
    send(body) { this._body = body; return this; },
  };
}

export function textWebhookBody(phone, text, { msgId = "wamid_" + Math.random().toString(36).slice(2), name = "Cliente Teste" } = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: phone, profile: { name } }],
          messages: [{ from: phone, id: msgId, type: "text", text: { body: text } }],
        },
      }],
    }],
  };
}

// Simula o webhook de clique em Quick Reply de template ("message.type === 'button'"),
// no formato oficial da Cloud API (button.text / button.payload / context.id).
export function buttonWebhookBody(phone, {
  msgId       = "wamid_" + Math.random().toString(36).slice(2),
  name        = "Cliente Teste",
  buttonText  = "Continuar",
  buttonPayload = "attendance_resume_continue",
  contextId   = null,
} = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: phone, profile: { name } }],
          messages: [{
            from: phone,
            id: msgId,
            type: "button",
            ...(contextId ? { context: { from: "15550000000", id: contextId } } : {}),
            button: { text: buttonText, payload: buttonPayload },
          }],
        },
      }],
    }],
  };
}

// Simula o clique num Reply Button PF/PJ (mensagem interativa da Cloud API,
// NÃO um template Quick Reply). Formato oficial: message.type === "interactive",
// message.interactive.type === "button_reply", .button_reply.{id,title}.
export function interactiveButtonWebhookBody(phone, {
  msgId  = "wamid_" + Math.random().toString(36).slice(2),
  name   = "Cliente Teste",
  id     = "client_type_pf",
  title  = id === "client_type_pj" ? "Pessoa jurídica" : "Pessoa física",
} = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: phone, profile: { name } }],
          messages: [{
            from: phone,
            id: msgId,
            type: "interactive",
            interactive: { type: "button_reply", button_reply: { id, title } },
          }],
        },
      }],
    }],
  };
}

export function audioWebhookBody(phone, { msgId = "wamid_" + Math.random().toString(36).slice(2), name = "Cliente Teste", mediaId = "media_" + Math.random().toString(36).slice(2) } = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: phone, profile: { name } }],
          messages: [{ from: phone, id: msgId, type: "audio", audio: { id: mediaId } }],
        },
      }],
    }],
  };
}

export function imageWebhookBody(phone, {
  msgId   = "wamid_" + Math.random().toString(36).slice(2),
  name    = "Cliente Teste",
  mediaId = "media_" + Math.random().toString(36).slice(2),
  caption = "",
} = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: phone, profile: { name } }],
          messages: [{ from: phone, id: msgId, type: "image", image: { id: mediaId, caption } }],
        },
      }],
    }],
  };
}

export function documentWebhookBody(phone, {
  msgId    = "wamid_" + Math.random().toString(36).slice(2),
  name     = "Cliente Teste",
  mediaId  = "media_" + Math.random().toString(36).slice(2),
  filename = "arquivo.docx",
  mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: phone, profile: { name } }],
          messages: [{ from: phone, id: msgId, type: "document", document: { id: mediaId, filename, mime_type: mimeType } }],
        },
      }],
    }],
  };
}

// Envia uma mensagem de texto simulada pelo handler real do webhook.
// Retorna { res, calls } — calls são só as chamadas de fetch feitas DURANTE
// esta invocação (para checar duplicidade de envio sem ruído de chamadas anteriores).
export async function sendText(phone, text, opts) {
  resetFetchCalls();
  const req = webhookReq(textWebhookBody(phone, text, opts));
  const res = fakeRes();
  await handler(req, res);
  return { res, calls: getFetchCalls() };
}

// Envia uma mensagem de áudio simulada pelo handler real do webhook.
export async function sendAudio(phone, opts) {
  resetFetchCalls();
  const req = webhookReq(audioWebhookBody(phone, opts));
  const res = fakeRes();
  await handler(req, res);
  return { res, calls: getFetchCalls() };
}

// Envia um clique de Quick Reply simulado pelo handler real do webhook.
export async function sendButton(phone, opts) {
  resetFetchCalls();
  const req = webhookReq(buttonWebhookBody(phone, opts));
  const res = fakeRes();
  await handler(req, res);
  return { res, calls: getFetchCalls() };
}

// Envia um clique em Reply Button PF/PJ simulado pelo handler real do webhook.
export async function sendInteractiveButton(phone, opts) {
  resetFetchCalls();
  const req = webhookReq(interactiveButtonWebhookBody(phone, opts));
  const res = fakeRes();
  await handler(req, res);
  return { res, calls: getFetchCalls() };
}

// Dispara o sweep de burst (equivalente a uma execução do Vercel Cron Job).
export async function callBurstSweep() {
  resetFetchCalls();
  const req = { method: "GET", headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } };
  const res = fakeRes();
  await burstSweepHandler(req, res);
  return { res, calls: getFetchCalls() };
}

// Chama o handler real de api/send-template.js.
export async function callSendTemplate(body) {
  resetFetchCalls();
  const req = { method: "POST", headers: await newAuthHeaders(), body };
  const res = fakeRes();
  await sendTemplateHandler(req, res);
  return { res, calls: getFetchCalls() };
}

export async function callQueue() {
  const req = { method: "GET", headers: await newAuthHeaders() };
  const res = fakeRes();
  await queueHandler(req, res);
  return res._body;
}

// Chama o handler real de api/resolve.js.
export async function callResolve(phone) {
  const req = { method: "POST", headers: await newAuthHeaders(), body: { phone } };
  const res = fakeRes();
  await resolveHandler(req, res);
  return res._body;
}

// Chama o handler real de api/conversations.js.
export async function callConversations(query = {}) {
  const req = { method: "GET", headers: await newAuthHeaders(), query };
  const res = fakeRes();
  await conversationsHandler(req, res);
  return res._body;
}

// Chama o handler real de api/send.js (envio humano de texto/imagem/documento/áudio).
export async function callSend(body) {
  resetFetchCalls();
  const req = { method: "POST", headers: await newAuthHeaders(), body };
  const res = fakeRes();
  await sendHandler(req, res);
  return { res, calls: getFetchCalls() };
}

// Chama o handler real de api/metrics.js. query aceita period/customerType/attendant/category.
export async function callMetrics(query = {}) {
  const req = { method: "GET", headers: await newAuthHeaders(), query };
  const res = fakeRes();
  await metricsHandler(req, res);
  return res._body;
}

// Chama o handler real de api/forward-media.js (encaminhamento interno para Denise).
export async function callForwardMedia(body) {
  resetFetchCalls();
  const req = { method: "POST", headers: await newAuthHeaders(), body };
  const res = fakeRes();
  await forwardMediaHandler(req, res);
  return { res, calls: getFetchCalls() };
}

export async function getSession(phone) {
  const raw = await rawClient.get(`sartec:${phone}`);
  return raw ? JSON.parse(raw) : null;
}

export async function getContact(phone) {
  const raw = await rawClient.get(`sartec:contact:${phone}`);
  return raw ? JSON.parse(raw) : null;
}

// Aplica um patch direto numa sessão existente (ou nova) sem passar pelo
// webhook — usado para preparar estados prévios (ex.: "resolvido", "pj já
// triado com handoffDone=true") antes de simular a próxima mensagem real.
export async function forceSetSession(phone, patchFn) {
  const existingRaw = await rawClient.get(`sartec:${phone}`);
  const session = existingRaw ? JSON.parse(existingRaw) : {};
  patchFn(session);
  await rawClient.set(`sartec:${phone}`, JSON.stringify(session));
}

export async function setPjLunchMode(enabled) {
  await rawClient.set("sartec:settings:pjLunchMode", JSON.stringify({
    enabled,
    updatedAt: new Date().toISOString(),
  }));
}

export const EXPECTED_CATALOG_REPLY =
  "Recebemos sua solicitação de orçamento pelo site. Vou encaminhar sua lista diretamente para a equipe responsável.";
export const EXPECTED_LUNCH_REPLY =
  "Nossa equipe de atendimento por este canal está em horário de almoço, mas a papelaria continua funcionando normalmente.\n\n" +
  "Caso precise de atendimento imediato, você pode ligar para o nosso balcão pelo telefone (12) 3934-1666.";
export const POST_HANDOFF_DEFAULT_REPLY = "Nossa equipe já está ciente e vai te atender em breve 🤝";

export const PF_CATALOG_MSG = (list = "2x Caderno universitário 10 matérias\n1x Estojo escolar") =>
  `[SITE_CATALOGO_ORCAMENTO]\n[TIPO_CLIENTE:PF]\n\nOlá, montei uma lista de produtos pelo site da Sartec e gostaria de solicitar um orçamento.\n\n${list}`;

export const PJ_CATALOG_MSG = (list = "10x Resma A4\n5x Papel contact 0,5m") =>
  `[SITE_CATALOGO_ORCAMENTO]\n[TIPO_CLIENTE:PJ]\n\nOlá, montei uma lista de produtos pelo site da Sartec e gostaria de solicitar um orçamento.\n\n${list}`;

export const SCHOOL_LIST_MSG =
  "[SITE_LISTA_ESCOLAR]\n*Lista 1 - João*\n*Escola:* Colégio X\n*Ano/Série:* 5º ano\n*Itens que quero comprar:*\n2x Caderno\n1x Estojo";

// Resposta fake completa (status/json/send/setHeader) para os testes de segurança.
export function makeRes() {
  return {
    _status: null,
    _body: null,
    _headers: {},
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
    send(body) { this._body = body; return this; },
    setHeader(name, value) { this._headers[String(name).toLowerCase()] = value; return this; },
    getHeader(name) { return this._headers[String(name).toLowerCase()]; },
  };
}

// Invoca qualquer handler com um req arbitrário e devolve a resposta fake.
export async function invoke(fn, req) {
  const res = makeRes();
  await fn(req, res);
  return res;
}

// Entrega qualquer payload de webhook (assinado) ao handler real.
// Retorna { res, calls } — calls = só as chamadas de fetch desta invocação.
export async function postWebhook(body, opts) {
  resetFetchCalls();
  const res = makeRes();
  await handler(webhookReq(body, opts), res);
  return { res, calls: getFetchCalls() };
}

// Mensagens enviadas ao cliente (Graph API /messages) nas chamadas dadas, já parseadas.
export function outboundMessages(calls) {
  return calls
    .filter((c) => String(c.url).includes("/messages"))
    .map((c) => { try { return JSON.parse(c.opts.body); } catch { return null; } })
    .filter(Boolean);
}
