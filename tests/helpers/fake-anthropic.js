// Fake of @anthropic-ai/sdk — records every call so tests can assert whether
// the Anthropic API was reached, without any real network call.
//
// Por padrão devolve sempre o mesmo texto (caminho legado de texto livre).
// Testes do agente estruturado instalam um "responder" com setResponder(fn):
// fn(params) devolve a resposta da API (ou lança, para simular falha) e pode
// usar toolDecision() para devolver a decisão estruturada (tool_use).
export let callCount = 0;
export const calls = [];

let responder = null;

export function resetAnthropicSpy() {
  callCount = 0;
  calls.length = 0;
  responder = null;
}

export function setResponder(fn) {
  responder = fn;
}

const DEFAULT_RESPONSE = () => ({
  content: [{ type: "text", text: "Perfeito, informação registrada. Em que posso te ajudar?" }],
  usage: { input_tokens: 10, output_tokens: 10 },
});

export function textResponse(text) {
  return { content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 10 } };
}

// Resposta no formato da ferramenta registrar_decisao (tool_choice forçado).
export function toolDecision(input) {
  return {
    content: [{ type: "tool_use", id: "toolu_test", name: "registrar_decisao", input }],
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}

export default class Anthropic {
  constructor(_opts) {}

  get messages() {
    return {
      create: async (params) => {
        callCount++;
        calls.push(params);
        if (responder) return await responder(params);
        return DEFAULT_RESPONSE();
      },
    };
  }
}
