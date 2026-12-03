// Extração FIEL de listas escolares (B2): separada da decisão conversacional e das regras comerciais.
//
// Entrada: arquivos (imagens/PDF) e/ou texto + o texto do cliente (legendas e instruções).
// Saída: itens exatamente como estão na lista original — com posição, situação (ativo | riscado | incerto),
// grupo (conjunto/estojo a que pertencem), categoria, dúvida, instruções do cliente e rastreabilidade
// (arquivo/ordem) — e um status HONESTO: "completa" só quando tudo terminou normalmente e sem lacunas.
// As REGRAS COMERCIAIS (o que entra na cotação) NÃO ficam aqui: ver lib/school-list/commercial.js.
//
// Garantias:
//   - chamada com tool_choice forçado, VALIDADA (stop_reason, estrutura completa);
//   - ≤ ITEMS_PER_CALL itens por chamada; o que passar disso (ou outras páginas) vem por CONTINUAÇÃO ancorada na
//     POSIÇÃO do item — a saída nunca precisa estourar o limite de tokens;
//   - posições dão deduplicação EXATA (produtos repetidos legitimamente em páginas diferentes não se perdem) e
//     detecção de LACUNA (item omitido ⇒ extração incompleta, nunca "finalizada");
//   - mais de 5 arquivos: processados em LOTES, na ordem; nenhum é descartado (os além do limite de leitura
//     seguem vinculados à conversa e ficam sinalizados como não lidos);
//   - fidelidade: sem conversão de unidades, sem agrupar, sem inventar marca/modelo/tamanho/quantidade/equivalência.
// Módulo sem Redis/WhatsApp: o cliente da API entra por parâmetro (testável sem rede).
import { costOf } from "../agent/v2/config.js";
import { remainingMs } from "../deadline.js";

export const LIST_TOOL_NAME = "registrar_lista";
export const ITEM_SITUATIONS = ["ativo", "riscado", "incerto"];
export const ITEM_CATEGORIES = ["material", "mochila", "estojo", "conjunto"];

export const LIST_LIMITS = Object.freeze({
  itemsPerCall: 40,         // itens por chamada (saída ≈ 1.000–1.800 tokens)
  maxContinuations: 5,      // até 6 chamadas por arquivo → ~240 itens por arquivo
  maxTokensPerCall: 4000,
  filesPerBatch: 5,         // arquivos lidos em paralelo; lotes são sequenciais e ordenados
  maxTotalFiles: 20,        // acima disso: lidos os 20 primeiros; os demais ficam sinalizados (não descartados)
  maxTotalMs: 50_000,       // orçamento de tempo da extração inteira
  maxCostUsd: 0.12,         // teto de custo por extração
  requestTimeoutMs: 30_000,
});

export const DEFAULT_LIST_MODEL = "claude-haiku-4-5-20251001"; // o mesmo modelo do extrator anterior
export const getListModel = (env = process.env) => String(env.SCHOOL_LIST_MODEL || "").trim() || DEFAULT_LIST_MODEL;

export const LIST_TOOL = {
  name: LIST_TOOL_NAME,
  description: "Registra a leitura FIEL da lista escolar (um arquivo ou texto). Chame SEMPRE esta ferramenta, uma vez.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      aluno: { type: "string", description: "Nome do aluno, só se legível; vazio se não houver." },
      escola: { type: "string", description: "Escola, só se legível; vazio se não houver." },
      serie: { type: "string", description: "Ano/série, só se legível; vazio se não houver." },
      itens: {
        type: "array",
        description: `Itens NA ORDEM em que aparecem, no máximo ${LIST_LIMITS.itemsPerCall} nesta chamada. Inclua TAMBÉM os riscados/tachados (situacao=riscado).`,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            posicao: { type: "integer", description: "Posição do item na lista deste arquivo (1, 2, 3… contínua, sem pular; em continuações segue a contagem anterior)." },
            produto: { type: "string", description: "Nome do produto COMO ESCRITO (sem trocar por outro, sem unificar sinônimos — ex.: \"sulfitão\" NÃO é \"sulfite\")." },
            quantidade: { type: "string", description: "Quantidade e unidade COMO ESCRITAS (ex.: \"2\", \"1 pacote\", \"500 folhas\"); vazio se não houver. Nunca converter." },
            caracteristicas: { type: "string", description: "Cor, tamanho, marca, material, especificação ESCRITOS; vazio se não houver. Nunca inventar." },
            situacao: { type: "string", enum: ITEM_SITUATIONS, description: "ativo = normal. riscado = traço por cima, tachado, X ou anotado como desnecessário. incerto = parece marcado mas você não tem certeza." },
            observacao: { type: "string", description: "Para riscado/incerto: o que você viu. Vazio nos demais." },
            grupo: { type: "string", description: "Se o item é um material CONTIDO num conjunto/estojo/kit descrito na lista, o nome desse conjunto (ex.: \"Estojo completo\"); vazio se avulso." },
            categoria: { type: "string", enum: ITEM_CATEGORIES, description: "mochila e estojo quando o item É uma mochila/estojo; conjunto quando é um kit/conjunto descrito em bloco; material nos demais." },
            duvida: { type: "string", description: "Ambiguidade que a equipe deve confirmar (nome ilegível, quantidade duvidosa, termo que pode ter mais de um sentido); vazio se não houver." },
          },
          required: ["posicao", "produto", "quantidade", "caracteristicas", "situacao", "observacao", "grupo", "categoria", "duvida"],
        },
      },
      continua: { type: "boolean", description: "true se AINDA HÁ itens depois do último que você registrou (lista maior que o limite desta chamada ou continua em outra página)." },
      ultimo_item: { type: "string", description: "Texto do último item registrado. Vazio se continua=false." },
      instrucoes_do_cliente: { type: "array", items: { type: "string" }, description: "Instruções que o CLIENTE escreveu no texto/legenda sobre a lista (curtas, sem inventar). Vazio se não houver." },
      cliente_pediu_ignorar_riscados: { type: "boolean", description: "true SOMENTE se o cliente disse expressamente que itens riscados/tachados não devem entrar no orçamento." },
      legibilidade: { type: "string", enum: ["boa", "media", "ruim"], description: "Quão legível está o arquivo." },
      observacoes: { type: "string", description: "Dúvidas visuais gerais para a equipe; vazio se não houver." },
    },
    required: ["aluno", "escola", "serie", "itens", "continua", "ultimo_item", "instrucoes_do_cliente", "cliente_pediu_ignorar_riscados", "legibilidade", "observacoes"],
  },
};

export const LIST_SYSTEM_PROMPT =
  "Você faz a LEITURA FIEL de listas escolares (fotos, PDF ou texto) para uso INTERNO de um CRM de papelaria. Não fala com o cliente " +
  "e NÃO decide cotação. Responda SOMENTE chamando a ferramenta registrar_lista.\n" +
  "Regras de fidelidade (nunca as quebre):\n" +
  "1. Transcreva cada item como está escrito. NÃO altere quantidade nem unidade pedidas. NÃO converta unidades (ex.: um pacote/resma de 500 folhas continua " +
  "\"500 folhas\" — não vira pacotes de 100). NÃO agrupe nem separe pacotes por conta própria.\n" +
  "2. NÃO trate nomes parecidos como sinônimos: \"sulfitão\" é diferente de \"sulfite\"; registre o termo escrito e, se houver risco de confusão, preencha duvida.\n" +
  "3. Conjuntos, kits, estojos ou descrições agrupadas (\"estojo completo com lápis, borracha, régua\"): registre o próprio conjunto (categoria conjunto/estojo) E, " +
  "individualmente, cada material descrito dentro dele (campo grupo = nome do conjunto). Mochilas e estojos sempre com categoria mochila/estojo. " +
  "Se não estiver claro se o conjunto é INDIVISÍVEL (pedido/vendido como unidade) ou se os materiais devem ser cotados separadamente, preencha duvida no conjunto (vira pendência de confirmação).\n" +
  "4. NÃO invente marcas, modelos, tamanhos, quantidades, cores nem equivalências. O que não estiver legível/escrito fica vazio; ambiguidade vai em duvida.\n" +
  "5. Itens riscados, tachados, com traço por cima, marcados com X ou anotados como desnecessários: registre com situacao=riscado — nunca os omita. " +
  "Se não tiver certeza de que está riscado, situacao=incerto e explique em observacao.\n" +
  "6. Copie em instrucoes_do_cliente o que o CLIENTE escreveu sobre a lista. Marque cliente_pediu_ignorar_riscados=true só se ele disser expressamente que os " +
  "riscados não devem entrar no orçamento.\n" +
  "7. Nome de criança, escola e série NÃO são itens de compra.\n" +
  `8. Numere os itens em posicao (1, 2, 3… contínua e sem pular). Registre no máximo ${LIST_LIMITS.itemsPerCall} por chamada; se houver mais, continua=true e ` +
  "ultimo_item = texto do último registrado. Quando pedirem para continuar a partir de uma posição, registre SOMENTE os itens dessa posição em diante, " +
  "mantendo a numeração.";

// ── validação ────────────────────────────────────────────────────────────
const isStr = (v) => typeof v === "string";
const isBool = (v) => typeof v === "boolean";
const ITEM_STR = ["produto", "quantidade", "caracteristicas", "situacao", "observacao", "grupo", "categoria", "duvida"];

/** → { ok, reason: null|"max_tokens"|"refusal"|"sem_ferramenta"|"campos_ausentes"|"valores_invalidos", missing, invalid, input } */
export function validateListResponse(response) {
  const stopReason = response?.stop_reason || null;
  const base = { ok: false, reason: null, stopReason, missing: [], invalid: [] };
  if (stopReason === "max_tokens") return { ...base, reason: "max_tokens" };
  if (stopReason === "refusal") return { ...base, reason: "refusal" };
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const block = blocks.find((b) => b?.type === "tool_use" && b?.name === LIST_TOOL_NAME);
  const input = block?.input;
  if (!input || typeof input !== "object") return { ...base, reason: "sem_ferramenta" };
  const missing = [];
  const invalid = [];
  for (const k of LIST_TOOL.input_schema.required) if (!(k in input)) missing.push(k);
  for (const k of ["aluno", "escola", "serie", "ultimo_item", "observacoes"]) if (k in input && !isStr(input[k])) invalid.push(k);
  for (const k of ["continua", "cliente_pediu_ignorar_riscados"]) if (k in input && !isBool(input[k])) invalid.push(k);
  if ("legibilidade" in input && !["boa", "media", "ruim"].includes(input.legibilidade)) invalid.push("legibilidade");
  if ("instrucoes_do_cliente" in input && (!Array.isArray(input.instrucoes_do_cliente) || input.instrucoes_do_cliente.some((x) => !isStr(x)))) invalid.push("instrucoes_do_cliente");
  if ("itens" in input) {
    if (!Array.isArray(input.itens)) invalid.push("itens");
    else input.itens.forEach((it, i) => {
      if (!it || typeof it !== "object") { invalid.push(`itens[${i}]`); return; }
      for (const k of ["posicao", ...ITEM_STR]) if (!(k in it)) missing.push(`itens[${i}].${k}`);
      for (const k of ITEM_STR) if (k in it && !isStr(it[k])) invalid.push(`itens[${i}].${k}`);
      if ("posicao" in it && !(Number.isInteger(it.posicao) && it.posicao >= 1)) invalid.push(`itens[${i}].posicao`);
      if (isStr(it.situacao) && !ITEM_SITUATIONS.includes(it.situacao)) invalid.push(`itens[${i}].situacao`);
      if (isStr(it.categoria) && !ITEM_CATEGORIES.includes(it.categoria)) invalid.push(`itens[${i}].categoria`);
      if (isStr(it.produto) && !it.produto.trim()) invalid.push(`itens[${i}].produto`);
    });
  }
  if (missing.length) return { ...base, reason: "campos_ausentes", missing: missing.slice(0, 10), invalid: invalid.slice(0, 10) };
  if (invalid.length) return { ...base, reason: "valores_invalidos", invalid: invalid.slice(0, 10) };
  return { ...base, ok: true, input };
}

// ── instrução do cliente sobre itens riscados (determinística: não depende só do modelo) ───
const STRUCK = "risc\\w*|tach\\w*|cortad\\w*";
const IGNORE = "n[ãa]o\\s+(?:precisa|precisam|entra|entram|quero|queremos|vale|valem|considerar|incluir|colocar|cotar|orçar|orcar)|desconsider\\w*|ignor\\w*|sem\\s+(?:precisar|incluir)|pode(?:m)?\\s+(?:ignorar|desconsiderar|tirar)|tire(?:m)?|retire(?:m)?|exclu\\w*";
const RE_A = new RegExp(`(?:${STRUCK})[^.!?\\n]{0,80}(?:${IGNORE})`, "i");
const RE_B = new RegExp(`(?:${IGNORE})[^.!?\\n]{0,80}(?:${STRUCK})`, "i");
/** O texto do cliente pede para NÃO considerar os itens riscados? ("itens riscados não precisam ser considerados") */
export function detectIgnoreStruckInstruction(text) {
  const t = String(text || "");
  return RE_A.test(t) || RE_B.test(t);
}

// ── utilidades ───────────────────────────────────────────────────────────
const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

/** Formato legado de texto do item (session.schoolList.items): "2x Caderno 10 matérias (azul)". */
export function itemToText(it) {
  const q = String(it.quantidade || "").trim();
  const qty = q ? (/^\d+$/.test(q) ? `${q}x ` : `${q} `) : "";
  const grp = it.grupo ? ` [em: ${it.grupo}]` : "";
  return `${qty}${it.produto}${it.caracteristicas ? ` (${it.caracteristicas})` : ""}${grp}`.trim();
}

function buildCallContent(file, { userText, previousSchoolList, afterPosition, anchor, fileIndex, fileCount }) {
  const content = [];
  if (file.text === undefined) {
    content.push({
      type: file.mimeType === "application/pdf" ? "document" : "image",
      source: { type: "base64", media_type: file.mimeType, data: file.base64 },
    });
  }
  let text = file.text === undefined ? `Arquivo ${fileIndex + 1} de ${fileCount}.` : "A lista está no próprio TEXTO do cliente (abaixo).";
  if (previousSchoolList?.school || previousSchoolList?.grade || previousSchoolList?.studentName) {
    text += `\nJá conhecido nesta conversa (complemente só se houver dado novo): ${JSON.stringify({ aluno: previousSchoolList.studentName || "", escola: previousSchoolList.school || "", serie: previousSchoolList.grade || "" })}`;
  }
  if (userText) text += `\n\nTexto do cliente (legendas/mensagens deste pedido):\n${userText}`;
  if (afterPosition > 0) text += `\n\nCONTINUAÇÃO: registre SOMENTE os itens a partir da posição ${afterPosition + 1} (depois do item "${anchor}"), mantendo a numeração. Não repita os anteriores.`;
  else text += `\n\nRegistre os itens desde o início (posição 1).`;
  content.push({ type: "text", text });
  return content;
}

/** Lê UM arquivo/texto (com continuações). */
async function extractOneFile({ client, model, file, fileIndex, fileCount, userText, previousSchoolList, budget, now, limits }) {
  const out = { fileIndex, status: "completa", items: [], header: { aluno: "", escola: "", serie: "" }, instrucoes: [], ignorarRiscados: false,
    legibilidade: "boa", observacoes: [], calls: [], continuations: 0, issues: [] };
  let afterPosition = 0;
  let anchor = "";
  for (let pass = 0; pass <= limits.maxContinuations; pass += 1) {
    if (budget.exceeded(now()) || remainingMs() < 8_000) { out.status = out.items.length ? "incompleta" : "falhou"; out.issues.push(remainingMs() < 8_000 ? "prazo_da_invocacao" : "orcamento_esgotado"); break; }
    const started = now();
    let response;
    try {
      response = await client.messages.create({
        model,
        max_tokens: limits.maxTokensPerCall,
        system: LIST_SYSTEM_PROMPT,
        tools: [LIST_TOOL],
        tool_choice: { type: "tool", name: LIST_TOOL_NAME },
        messages: [{ role: "user", content: buildCallContent(file, { userText, previousSchoolList, afterPosition, anchor, fileIndex, fileCount }) }],
      }, { timeout: Math.min(limits.requestTimeoutMs, remainingMs() - 2000), maxRetries: remainingMs() > 30_000 ? 1 : 0 });
    } catch (err) {
      out.status = out.items.length ? "incompleta" : "falhou";
      out.issues.push(`api:${clip(err.message, 80)}`);
      break;
    }
    const usage = response?.usage || {};
    const cost = costOf(model, usage) || 0;
    budget.add(cost);
    const v = validateListResponse(response);
    out.calls.push({ pass, latencyMs: now() - started, usage, cost, stopReason: v.stopReason, valid: v.ok, reason: v.reason || undefined, missing: v.missing?.length ? v.missing : undefined });
    if (!v.ok) {
      // Cortada/inválida: NUNCA vira lista completa. Mantém só o que chegou inteiro em chamadas anteriores.
      out.status = out.items.length ? "incompleta" : "falhou";
      out.issues.push(`resposta_${v.reason}`);
      break;
    }
    const input = v.input;
    if (pass === 0) out.header = { aluno: clip(input.aluno, 80), escola: clip(input.escola, 100), serie: clip(input.serie, 40) };
    else for (const k of ["aluno", "escola", "serie"]) if (!out.header[k] && input[k]) out.header[k] = clip(input[k], 100);
    for (const x of input.instrucoes_do_cliente) if (clip(x, 200) && !out.instrucoes.includes(clip(x, 200))) out.instrucoes.push(clip(x, 200));
    out.ignorarRiscados = out.ignorarRiscados || input.cliente_pediu_ignorar_riscados;
    if (input.legibilidade === "ruim") out.legibilidade = "ruim"; else if (input.legibilidade === "media" && out.legibilidade === "boa") out.legibilidade = "media";
    if (input.observacoes) out.observacoes.push(clip(input.observacoes, 200));

    // Deduplicação EXATA por posição (sobreposição da continuação) + detecção de LACUNA e de ordem inválida.
    const before = out.items.length;
    let expected = afterPosition + 1;
    let broken = false;
    for (const raw of input.itens) {
      if (raw.posicao <= afterPosition) continue; // repetição de item já registrado (sobreposição)
      if (raw.posicao < expected) { out.issues.push("posicoes_fora_de_ordem"); broken = true; continue; }
      if (raw.posicao > expected) { out.issues.push(`lacuna_posicao_${expected}_a_${raw.posicao - 1}`); broken = true; }
      out.items.push({ posicao: raw.posicao, produto: clip(raw.produto, 100), quantidade: clip(raw.quantidade, 40), caracteristicas: clip(raw.caracteristicas, 140),
        situacao: raw.situacao, observacao: clip(raw.observacao, 140), grupo: clip(raw.grupo, 80), categoria: raw.categoria, duvida: clip(raw.duvida, 140) });
      expected = raw.posicao + 1;
    }
    if (broken) out.status = "incompleta";
    afterPosition = out.items.length ? out.items[out.items.length - 1].posicao : afterPosition;
    if (!input.continua) break;
    const newAnchor = clip(input.ultimo_item, 120) || (out.items.at(-1)?.produto || "");
    if (out.items.length === before || !newAnchor) { out.status = "incompleta"; out.issues.push("continuacao_sem_progresso"); break; }
    if (pass === limits.maxContinuations) { out.status = "incompleta"; out.issues.push("continuacoes_esgotadas"); break; }
    anchor = newAnchor;
    out.continuations += 1;
  }
  return out;
}

/**
 * Extrai e consolida as listas de todos os arquivos (em lotes) e/ou do texto.
 * files: [{ mimeType, base64 } | { text }]  (nesta ordem — a ordem de chegada é preservada)
 * → { status: "completa"|"incompleta"|"falhou"|"sem_arquivos", items: [{...fiel, fonte:{arquivo,ordem}}], header, instrucoes,
 *     ignorarRiscados, files: [{index,status,items,continuations,legibilidade,issues,observacoes}],
 *     naoLidos: [índices (1-based) acima do limite — seguem vinculados à conversa], batches, calls, cost, issues }
 */
export async function extractSchoolLists({ client, model = getListModel(), files = [], userText = "", previousSchoolList = null, now = () => Date.now(), limits = LIST_LIMITS }) {
  const usable = files.filter((f) => f && (f.text !== undefined ? String(f.text).trim() : f.base64));
  const toRead = usable.slice(0, limits.maxTotalFiles);
  const naoLidos = usable.slice(limits.maxTotalFiles).map((_, i) => limits.maxTotalFiles + i + 1);
  if (!toRead.length) return { status: "sem_arquivos", items: [], header: { aluno: "", escola: "", serie: "" }, instrucoes: [], ignorarRiscados: false, files: [], naoLidos: [], batches: 0, calls: [], cost: 0, issues: [] };
  const startedAt = now();
  let spent = 0;
  const budget = { add: (c) => { spent += c; }, exceeded: (t) => spent >= limits.maxCostUsd || t - startedAt >= limits.maxTotalMs };
  const results = [];
  let batches = 0;
  for (let i = 0; i < toRead.length; i += limits.filesPerBatch) {
    batches += 1;
    const slice = toRead.slice(i, i + limits.filesPerBatch);
    // Dentro do lote em paralelo; entre lotes em sequência (ordem e orçamento preservados).
    results.push(...await Promise.all(slice.map((file, j) => extractOneFile({ client, model, file, fileIndex: i + j, fileCount: toRead.length, userText, previousSchoolList, budget, now, limits }))));
  }

  const items = [];
  const header = { aluno: "", escola: "", serie: "" };
  const instrucoes = [];
  let ignorarRiscados = false;
  for (const r of results) {
    for (const k of Object.keys(header)) if (!header[k] && r.header[k]) header[k] = r.header[k];
    r.items.forEach((it) => items.push({ ...it, fonte: { arquivo: r.fileIndex + 1, ordem: it.posicao } }));
    for (const x of r.instrucoes) if (!instrucoes.includes(x)) instrucoes.push(x);
    ignorarRiscados = ignorarRiscados || r.ignorarRiscados;
  }
  const statuses = results.map((r) => r.status);
  let status = statuses.every((s) => s === "completa") ? "completa"
    : (items.length ? "incompleta" : "falhou");
  if (naoLidos.length && status === "completa") status = "incompleta"; // arquivos além do limite de leitura: nunca "completa"
  const issues = results.flatMap((r) => r.issues);
  if (naoLidos.length) issues.push(`arquivos_nao_lidos:${naoLidos.join(",")}`);
  return {
    status, items, header, instrucoes,
    ignorarRiscados: ignorarRiscados || detectIgnoreStruckInstruction(userText),
    files: results.map((r) => ({ index: r.fileIndex + 1, status: r.status, items: r.items.length, continuations: r.continuations, legibilidade: r.legibilidade, issues: r.issues, observacoes: r.observacoes })),
    naoLidos, batches,
    calls: results.flatMap((r) => r.calls.map((c) => ({ file: r.fileIndex + 1, ...c }))),
    cost: spent, issues,
  };
}
