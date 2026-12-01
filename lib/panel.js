// ============================================================
// Painel operacional × perfil comercial (V2.1.2)
//
// session.clientType  — perfil comercial do cliente (PF/PJ): botões iniciais,
//                       sinal do próprio cliente, catálogo do site, cadastro.
// session.panelType   — painel operacional atual da conversa (PF/PJ): toggle do
//                       card e arrastar entre abas. Não altera o perfil.
//
// Compatibilidade: conversas antigas não têm panelType; o painel delas continua
// sendo o clientType gravado (com o mesmo fallback que o CRM já usava). Nada é
// migrado e o perfil histórico não é corrigido nem inferido a partir do painel.
// ============================================================

export function isPanelType(v) {
  return v === "pf" || v === "pj";
}

/** Painel em que a conversa aparece (Kanban, etapas, cores, Almoço PJ). */
export function panelOf(session) {
  if (!session) return "pf";
  if (isPanelType(session.panelType)) return session.panelType;
  if (isPanelType(session.clientType)) return session.clientType;
  return session.demandType === "cotacao_pj" ? "pj" : "pf";
}
