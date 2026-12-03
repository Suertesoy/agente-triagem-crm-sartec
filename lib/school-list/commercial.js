// Regras COMERCIAIS da lista escolar — separadas da extração fiel (lib/school-list/extraction.js).
//
// A extração devolve tudo o que está escrito na lista original. Este módulo decide, em CÓDIGO, o que entra na
// cotação ativa, o que fica fora (e por quê) e o que depende de confirmação do cliente. Nada aqui altera o que foi
// lido: o item fora da cotação continua identificado (produto, quantidade, categoria, origem).
//
//   cotacao      → entra na cotação (e nos totais);
//   foraDaCotacao→ identificado, mas fora da cotação: { item, motivo }
//                  motivo: "riscado_a_pedido" (cliente pediu para ignorar os riscados)
//                          "politica_comercial" (categoria configurada como fora da cotação, ex.: mochila/estojo)
//   aConfirmar   → precisa de confirmação com o cliente: { item, motivo }
//                  motivo: "riscado_sem_instrucao" | "leitura_incerta" | "ambiguidade"
//
// POLÍTICA COMERCIAL (confirmada em 03/12/2026): mochilas e estojos ficam FORA da cotação AUTOMÁTICA de listas escolares.
// Eles continuam identificados na leitura (quantidade, descrição original, categoria) com o motivo "politica_comercial".
// Vale só para itens lidos de uma lista escolar (este módulo só roda na extração de listas): um pedido DIRETO de mochila ou
// estojo feito pelo cliente, fora desse contexto, não passa por aqui e não é afetado.
// Configurável SEM deploy: SCHOOL_LIST_EXCLUDE_CATEGORIES="mochila,estojo" (padrão); definida como vazia ("") desliga a exclusão.
// Os materiais descritos DENTRO de um estojo/conjunto continuam identificados individualmente e seguem na cotação.
import { ITEM_CATEGORIES } from "./extraction.js";

export const DEFAULT_EXCLUDED_CATEGORIES = Object.freeze(["mochila", "estojo"]);

export function getCommercialPolicy(env = process.env) {
  if (env.SCHOOL_LIST_EXCLUDE_CATEGORIES === undefined) return { categoriasForaDaCotacao: [...DEFAULT_EXCLUDED_CATEGORIES] };
  const cats = String(env.SCHOOL_LIST_EXCLUDE_CATEGORIES).split(",").map((s) => s.trim().toLowerCase()).filter((c) => ITEM_CATEGORIES.includes(c));
  return { categoriasForaDaCotacao: cats };
}

export function applyCommercialPolicy(extraction, policy = getCommercialPolicy()) {
  const cotacao = [];
  const foraDaCotacao = [];
  const aConfirmar = [];
  for (const it of extraction.items) {
    if (it.situacao === "riscado") {
      if (extraction.ignorarRiscados) foraDaCotacao.push({ item: it, motivo: "riscado_a_pedido" });
      else aConfirmar.push({ item: it, motivo: "riscado_sem_instrucao" });
      continue;
    }
    if (it.situacao === "incerto") { aConfirmar.push({ item: it, motivo: "leitura_incerta" }); continue; }
    if (policy.categoriasForaDaCotacao.includes(it.categoria)) { foraDaCotacao.push({ item: it, motivo: "politica_comercial" }); continue; }
    cotacao.push(it);
    if (it.duvida) aConfirmar.push({ item: it, motivo: "ambiguidade" });
  }
  return { cotacao, foraDaCotacao, aConfirmar };
}

/** Compatível com a versão anterior: ativos / excluidos (riscado a pedido ou política) / aConfirmar (itens). */
export function classifyItems(extraction, policy = getCommercialPolicy()) {
  const r = applyCommercialPolicy(extraction, policy);
  return { ativos: r.cotacao, excluidos: r.foraDaCotacao.map((x) => x.item), aConfirmar: r.aConfirmar.filter((x) => x.motivo !== "ambiguidade").map((x) => x.item) };
}
