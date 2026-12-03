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
// Política configurável SEM deploy: SCHOOL_LIST_EXCLUDE_CATEGORIES="mochila,estojo". O padrão é VAZIO: nenhuma categoria
// sai da cotação por conta própria (a política real da loja para mochilas/estojos não está codificada no projeto).
import { ITEM_CATEGORIES } from "./extraction.js";

export function getCommercialPolicy(env = process.env) {
  const cats = String(env.SCHOOL_LIST_EXCLUDE_CATEGORIES || "").split(",").map((s) => s.trim().toLowerCase()).filter((c) => ITEM_CATEGORIES.includes(c));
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
