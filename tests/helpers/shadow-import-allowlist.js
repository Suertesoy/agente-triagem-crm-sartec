// Gate F / P2: os endpoints podem importar SOMENTE estas duas facades leves do dual-write (sem Supabase estático).
// Qualquer outra referência a shadow writer / crm-store / Supabase em api/*.js continua proibida pelos testes de guarda.
export const ALLOWED_SHADOW_API_IMPORT =
  /^import \{[^}]*\} from "\.\.\/lib\/crm-shadow-write\/(?:persist-session|maintenance)\.js";\r?\n/gm;

export function stripAllowedShadowImports(source) {
  return source.replace(ALLOWED_SHADOW_API_IMPORT, "");
}
