import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyMetaSendResult } from "../lib/post-sale/review-request.js";
import { diagnoseReviewTemplate } from "../lib/post-sale/meta-diagnose.js";

const TOKEN = "EAAG-segredo-de-teste-123";

test("132001: subcódigo, error_data.details e fbtrace_id são preservados", () => {
  const r = classifyMetaSendResult({
    ok: false, status: 404,
    body: { error: { code: 132001, error_subcode: 2494073, title: "Template name does not exist in the translation",
      message: "(#132001) Template name does not exist in the translation", fbtrace_id: "AbCdEf123",
      error_data: { messaging_product: "whatsapp", details: "template name (x) does not exist in pt_BR" } } },
  });
  const masked = classifyMetaSendResult({
    ok: false, status: 400, body: { error: { code: 131026, error_data: { details: "recipient 5512999994294 unavailable" } } },
  });
  assert.equal(r.outcome, "failed");
  assert.equal(r.error.category, "template");
  assert.equal(r.error.subcode, 2494073);
  assert.equal(r.error.details, "template name (x) does not exist in pt_BR");
  assert.equal(r.error.fbtraceId, "AbCdEf123");
  assert.equal(r.error.httpStatus, 404);
  assert.equal(masked.error.details, "recipient [n] unavailable", "telefone mascarado no registro permanente");
});

test("diagnose: só GETs, associação número×WABA×template e token nunca aparece", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts?.method || "GET" });
    const u = new URL(url);
    const p = u.pathname.replace("/v19.0/", "");
    const json = (o) => ({ json: async () => o });
    if (p === "debug_token") return json({ data: { is_valid: true, type: "SYSTEM_USER", app_id: "1", scopes: ["whatsapp_business_messaging"],
      granular_scopes: [{ scope: "whatsapp_business_messaging", target_ids: ["111", "222"] }] } });
    if (p === "999004294") return json({ id: "999004294", display_phone_number: "+55 12 99999-4294", verified_name: "Sartec" });
    if (p === "1446775017125412") return json({ error: { code: 100, error_subcode: 33, message: "Unsupported get request", fbtrace_id: "T1" } });
    if (p === "111") return json({ id: "111", name: "WABA A" });
    if (p === "222") return json({ id: "222", name: "WABA B" });
    if (p === "111/phone_numbers") return json({ data: [{ id: "999004294" }] });
    if (p === "222/phone_numbers") return json({ data: [] });
    if (p.endsWith("/message_templates")) {
      const name = u.searchParams.get("name");
      if (p.startsWith("111") && name === "retomar_atendimento_v1") return json({ data: [{ id: "5", name, language: "pt_BR", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "Olá {{1}}" }] }] });
      if (p.startsWith("222") && name === "sartec_avaliacao_google_v1") return json({ data: [{ id: "1446775017125412", name, language: "pt_BR", status: "APPROVED", category: "MARKETING", components: [{ type: "BUTTONS", buttons: [{ type: "URL", url: "https://g.page/r/x" }] }] }] });
      return json({ data: [] });
    }
    return json({ error: { code: 100, message: "?" } });
  };
  const report = await diagnoseReviewTemplate({
    env: { WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: "999004294", TEMPLATE_GOOGLE_REVIEW_NAME: "sartec_avaliacao_google_v1 " },
    config: { templateName: "sartec_avaliacao_google_v1", languageCode: "pt_BR" },
    templateId: "1446775017125412",
    fetchImpl,
  });
  const text = JSON.stringify(report);
  assert.ok(!text.includes(TOKEN), "token não pode aparecer no relatório");
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.equal(report.effective.templateName.json, '"sartec_avaliacao_google_v1"');
  const hidden = await diagnoseReviewTemplate({ env: {}, config: { templateName: "x​", languageCode: "pt_BR" } });
  assert.match(hidden.effective.templateName.codepoints, / 200b$/, "caractere invisível exposto");
  assert.deepEqual(report.phoneNumber, { idSuffix: "4294", displaySuffix: "4294", verifiedName: "Sartec" });
  assert.ok(!text.includes("99999"), "número completo não aparece");
  assert.equal(report.templateById.error.code, 100);
  const [a, b] = report.wabas;
  assert.equal(a.containsPhoneNumberId, true);
  assert.deepEqual(a.reviewTemplate, []);
  assert.equal(a.resumeTemplate[0].language, "pt_BR");
  assert.equal(b.containsPhoneNumberId, false);
  assert.equal(b.reviewTemplate[0].id, "1446775017125412");
  assert.equal(b.reviewTemplate[0].components[0].buttons[0].urlDynamic, false);
});

test("rota: diagnose exige reautenticação antes de consultar e não aceita escopo do corpo", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../api/post-sale.js", import.meta.url), "utf8");
  const block = src.slice(src.indexOf('if (action === "diagnose")'), src.indexOf("const phone = "));
  assert.ok(block.indexOf("verifyPassword(") > 0 && block.indexOf("verifyPassword(") < block.indexOf("diagnoseReviewTemplate("));
  assert.match(block, /checkLoginAllowed\(/);
  assert.match(block, /templateId: SARTEC_REVIEW_TEMPLATE_ID/);
  assert.doesNotMatch(block, /body\.templateId|body\.(path|fields|url|waba)/);
  assert.match(src, /export default withAuth\(handler\)/);
});
