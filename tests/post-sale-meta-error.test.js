import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyMetaSendResult } from "../lib/post-sale/review-request.js";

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
