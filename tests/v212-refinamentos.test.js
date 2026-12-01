// V2.1.2 — refinamentos operacionais (volta às aulas). Dados SINTÉTICOS.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { STATIC_SYSTEM_PROMPT, PROMPT_VERSION } from "../lib/agent/v2/prompt.js";

describe("abertura da conversa (prompt V2)", () => {
  test("versão do prompt registrada", () => {
    assert.equal(PROMPT_VERSION, "v2.1.2");
  });

  test("abertura curta, sem enumerar possibilidades, sem repetir a pergunta quando o pedido já veio", () => {
    const p = STATIC_SYSTEM_PROMPT;
    assert.match(p, /Abertura da conversa/);
    assert.match(p, /pergunta curta e natural/);
    assert.match(p, /não liste o que a pessoa pode mandar/);
    assert.match(p, /não pergunte de novo como pode ajudar/);
    assert.match(p, /Cliente recorrente segue a mesma regra/);
  });

  test("o prompt continua estático (sem data/hora), para o cache das instruções", () => {
    assert.doesNotMatch(STATIC_SYSTEM_PROMPT, /\b20\d\d-\d\d-\d\d\b/);
  });
});
