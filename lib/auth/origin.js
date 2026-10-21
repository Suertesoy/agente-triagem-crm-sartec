// Proteção CSRF para requisições que alteram dados.
//
// Camadas: cookie SameSite=Strict + verificação do cabeçalho Origin (ou
// Sec-Fetch-Site quando o navegador não envia Origin). Navegadores sempre
// enviam Origin em POST/PUT/DELETE via fetch; ausência de Origin E de
// Sec-Fetch-Site same-origin => rejeita.
import { getExtraAllowedOrigins } from "./config.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function headerValue(req, name) {
  const h = req.headers || {};
  const v = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

function isLocalHost(host) {
  const hostname = host.replace(/:\d+$/, "");
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function isSafeMethod(method) {
  return SAFE_METHODS.has(String(method || "").toUpperCase());
}

export function isOriginAllowed(req) {
  if (isSafeMethod(req.method)) return true;

  const origin = String(headerValue(req, "origin") || "").trim().toLowerCase();
  if (origin) {
    if (origin === "null") return false;
    const host = String(headerValue(req, "host") || headerValue(req, "x-forwarded-host") || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    const allowed = new Set(getExtraAllowedOrigins());
    if (host) {
      allowed.add(`https://${host}`);
      if (isLocalHost(host)) allowed.add(`http://${host}`);
    }
    return allowed.has(origin);
  }

  return String(headerValue(req, "sec-fetch-site") || "").toLowerCase() === "same-origin";
}
