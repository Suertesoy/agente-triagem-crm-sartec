// Hook de módulos do laboratório do agente V2.
// Redis e armazenamento de mídia → versões em memória (dos testes). A Anthropic
// continua REAL, exceto no modo de ensaio (LAB_FAKE_MODEL=true), que usa um
// modelo falso local para validar o encanamento sem custo.
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPERS = path.resolve(HERE, "..", "..", "tests", "helpers");
const fake = (f) => ({ url: pathToFileURL(path.join(HELPERS, f)).href, shortCircuit: true });

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "ioredis") return fake("fake-ioredis.js");
  if (specifier === "@aws-sdk/client-s3") return fake("fake-s3.js");
  if (specifier === "@aws-sdk/s3-request-presigner") return fake("fake-s3-presigner.js");
  if (specifier === "@anthropic-ai/sdk" && process.env.LAB_FAKE_MODEL === "true") {
    return { url: pathToFileURL(path.join(HERE, "fake-model.mjs")).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
