// Diagnóstico TEMPORÁRIO e somente leitura do erro 132001 (template x idioma x WABA).
// Usa a credencial já configurada no servidor sem devolvê-la: só faz GETs na
// Graph API e responde com IDs, nomes, idiomas, status e tipos de componente.
// Não envia mensagem, não grava nada e não expõe token. Remover após o diagnóstico.

const GRAPH = "https://graph.facebook.com/v19.0";
// Único template consultado por ID (sartec_avaliacao_google_v1). Fixo no servidor.
export const SARTEC_REVIEW_TEMPLATE_ID = "1446775017125412";

const codepoints = (v) => [...String(v ?? "")].map((c) => c.codePointAt(0).toString(16)).join(" ");
const describe = (v) => ({ json: JSON.stringify(v ?? null), length: v == null ? null : String(v).length, codepoints: codepoints(v) });

function summarizeTemplate(t) {
  return {
    id: t.id ?? null,
    name: t.name ?? null,
    language: t.language ?? null,
    status: t.status ?? null,
    category: t.category ?? null,
    components: (t.components || []).map((c) => ({
      type: c.type,
      format: c.format || null,
      hasVariables: /\{\{\s*\w+\s*\}\}/.test(c.text || ""),
      buttons: (c.buttons || []).map((b) => ({ type: b.type, urlDynamic: b.url ? /\{\{/.test(b.url) : null })),
    })),
  };
}

export async function diagnoseReviewTemplate({ env = process.env, config, templateId = null, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const token = env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = String(env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const out = {
    effective: {
      templateName: describe(config.templateName),
      languageCode: describe(config.languageCode),
      envNameSet: env.TEMPLATE_GOOGLE_REVIEW_NAME != null,
      envLanguageSet: env.TEMPLATE_LANGUAGE_CODE != null,
      phoneNumberIdSuffix: phoneId ? phoneId.slice(-4) : null,
      deployment: env.VERCEL_DEPLOYMENT_ID || null,
      commit: env.VERCEL_GIT_COMMIT_SHA || null,
    },
  };
  if (!token || !phoneId) return { ...out, error: "whatsapp_not_configured" };

  const get = async (path, params = {}) => {
    const u = new URL(`${GRAPH}/${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    try {
      const r = await fetchImpl(u.toString(), { headers: { Authorization: `Bearer ${token}` } });
      const j = await r.json().catch(() => ({}));
      if (j?.error) {
        return { error: { code: j.error.code ?? null, subcode: j.error.error_subcode ?? null, message: String(j.error.message || "").slice(0, 200), fbtraceId: j.error.fbtrace_id || null } };
      }
      return j;
    } catch (err) {
      return { error: { code: "network", message: err.name } };
    }
  };

  const dbg = await get("debug_token", { input_token: token });
  const d = dbg.data || {};
  out.token = dbg.error
    ? { error: dbg.error }
    : {
        valid: d.is_valid ?? null, type: d.type ?? null,
        expiresAt: d.expires_at ? new Date(d.expires_at * 1000).toISOString() : "never",
      };

  const ph = await get(phoneId, { fields: "id,display_phone_number,verified_name" });
  out.phoneNumber = ph.error ? { error: ph.error } : {
    idSuffix: String(ph.id || "").slice(-4),
    displaySuffix: String(ph.display_phone_number || "").replace(/\D/g, "").slice(-4),
    verifiedName: ph.verified_name ?? null,
  };

  if (templateId) {
    const t = await get(String(templateId), { fields: "id,name,language,status,category,components" });
    out.templateById = t.error ? { error: t.error } : summarizeTemplate(t);
  }

  const wabaIds = new Set();
  for (const g of d.granular_scopes || []) {
    if (/whatsapp_business/.test(g.scope)) for (const id of g.target_ids || []) wabaIds.add(String(id));
  }
  out.wabas = [];
  for (const w of wabaIds) {
    const info = await get(w, { fields: "id,name" });
    const nums = await get(`${w}/phone_numbers`, { fields: "id" });
    const lookup = async (name) => {
      const r = await get(`${w}/message_templates`, { name, fields: "id,name,language,status,category,components", limit: "50" });
      return r.error ? { error: r.error } : (r.data || []).filter((x) => x.name === name).map(summarizeTemplate);
    };
    out.wabas.push({
      id: w,
      name: info.name ?? null,
      error: info.error || null,
      containsPhoneNumberId: nums.error ? { error: nums.error } : (nums.data || []).some((n) => String(n.id) === phoneId),
      reviewTemplate: await lookup(config.templateName),
      resumeTemplate: await lookup(String(env.TEMPLATE_ATTENDANCE_RESUME_NAME || "retomar_atendimento_v1").trim()),
    });
  }
  return out;
}
