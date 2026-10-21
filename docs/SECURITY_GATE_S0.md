# Gate S0 — Segurança de autenticação e APIs

Branch: `security/gate-s0-auth-api` (a partir de `main` @ `0ed6693`, confirmado no preflight; working tree estava limpo).
Estado: implementado e testado localmente. **Sem merge, sem push, sem deploy.** Nenhum dado real, endpoint de produção ou variável da Vercel foi tocado.

## 1. Diagnóstico das superfícies vulneráveis

| # | Superfície | Problema | Correção |
|---|---|---|---|
| 1 | `painel/login.html` | Senha em texto no JavaScript público; "autenticação" era `sessionStorage` no navegador (burlável com uma linha no console). | Login validado no servidor (scrypt), sessão em cookie HttpOnly. Senha removida do código. |
| 2 | 16 rotas `/api/*` do CRM | Nenhuma verificava quem chamava. Qualquer pessoa na internet lia conversas/contatos/métricas e enviava mensagens pelo WhatsApp da Sartec. | `withAuth` em todas: sem sessão → 401. |
| 3 | `POST /api/webhook` | Aceitava qualquer corpo: um terceiro podia injetar mensagens falsas de clientes e disparar o agente. | Validação de `X-Hub-Signature-256` sobre os bytes crus. |
| 4 | `GET /api/webhook?reset=<token>` | O token de **verificação** da Meta (não é segredo forte) permitia apagar sessões do Redis, inclusive `all=1` (todo o namespace `sartec:*`). | Removido. Responde 410 e não toca no Redis. |
| 5 | `/api/agent-burst-sweep` | Sem `CRON_SECRET` rodava anonimamente (gera respostas do agente e envia WhatsApp). | Falha fechada: sem segredo → 503, nada executa. |
| 6 | Service Worker | Cache v1 guardava o `login.html` antigo (com a senha) nos aparelhos. | Cache v2: o `activate` apaga o v1. |

## 2. Arquitetura de autenticação

- `POST /api/auth?action=login` `{password}` → compara com `PANEL_PASSWORD_HASH` (scrypt N=32768, salt aleatório, comparação em tempo constante). Sucesso: cria sessão e devolve `Set-Cookie`.
- Cookie `__Host-sartec_session`: `HttpOnly; Secure; SameSite=Strict; Path=/`, sem `Domain`. Valor `v1.<sid>.<HMAC-SHA256>` assinado com `PANEL_SESSION_SECRET`. A assinatura é verificada **antes** de consultar o Redis.
- Registro da sessão no Redis (`crm-auth:session:*`, fora do namespace `sartec:*` para as rotas que fazem `scan sartec:*` não o confundirem com cliente). Expiração absoluta 12h (`PANEL_SESSION_TTL_HOURS`) e por inatividade 4h (`PANEL_SESSION_IDLE_MINUTES`). Logout apaga o registro: o mesmo cookie deixa de valer (revogação real). Trocar `PANEL_SESSION_SECRET` derruba todas as sessões.
- `GET /api/auth?action=session` → 200/401. `POST ...logout` → revoga e limpa o cookie.
- Tentativas de login: 5 falhas/15 min por IP e 60/15 min globais (Redis) → 429 com `Retry-After`. Login correto zera o contador do IP.
- CSRF: cookie `SameSite=Strict` + verificação de `Origin` em todo método não-GET (aceita o próprio host em https, `PANEL_ALLOWED_ORIGINS` e `Sec-Fetch-Site: same-origin` quando não há `Origin`). Origem estranha/`null` → 403.
- Falha fechada: autenticação não configurada ou Redis indisponível → 503; nunca libera.
- Identidade do operador **nunca** vem do corpo (`attendantId`, `attendantName`, telefone). É uma senha compartilhada temporária; identificação individual fica para o gate seguinte.

## 3. Endpoints

Protegidos por sessão + origem (`withAuth`): `active-attendant`, `archive`, `contacts`, `conversation`, `conversations`, `delete-media`, `forward-media`, `metrics`, `parse-budget-pdf`, `queue`, `quick-messages`, `resolve`, `send-template`, `send`, `update-card`, `update-status`.

Exceções justificadas (cada uma com outro mecanismo):

| Rota | Quem chama | Defesa |
|---|---|---|
| `/api/auth` | navegador, antes de ter sessão | senha + rate limit + origem |
| `/api/webhook` | Meta | GET: `hub.verify_token` (preservado). POST: assinatura HMAC com `META_APP_SECRET`. |
| `/api/agent-burst-sweep` | Vercel Cron | `Authorization: Bearer CRON_SECRET` (≥16 caracteres) |

Um teste de inventário falha se surgir uma rota nova em `api/` sem `withAuth` e fora desta lista.

Webhook: `config.api.bodyParser=false`; o corpo cru é lido do stream, verificado e só então parseado. Sem assinatura/ inválida → 401; sem `META_APP_SECRET` → 503; stream já consumido → 500 (nunca processa sem verificar).

PWA: o Service Worker continua sem tocar em `/api/*`; as respostas da API levam `Cache-Control: no-store`. No painel, um wrapper de `fetch` trata 401: sem sessão prévia vai ao login; com o painel já aberto (aba suspensa que voltou) abre um aviso **sobre** a tela atual, sem recarregar (rascunhos preservados), e após o login repete a chamada uma única vez (o 401 garante que ela não foi processada, então não duplica envio). Sem loops.

## 4. Arquivos

Novos: `api/auth.js`, `lib/auth/{config,guard,origin,password,rate-limit,redis,session,webhook-signature}.js`, `scripts/hash-panel-password.js`, `scripts/smoke-webhook-signature.js`, `tests/{auth-api-protection,auth-login-session,webhook-signature,cron-auth,pwa-auth-compat}.test.js`, este relatório.
Alterados: as 16 rotas administrativas (apenas import + `export default withAuth(handler)`), `api/webhook.js`, `api/agent-burst-sweep.js`, `painel/{index,login}.html`, `painel/sw.js`, `tests/helpers/harness.js`, `tests/webhook-pfpj-buttons-and-burst.test.js`, `package.json`, `.env.example`.

Commits (5, sobre `0ed6693`): `6e1ee38` núcleo de auth · `d38307b` proteção das APIs · `9f5b10b` webhook + reset · `f1dec2b` cron · `6fd39a5` painel/PWA.

## 5. Testes

`npm test`: **441 aprovados, 0 falhas** (272 pré-existentes, todos preservados, + 169 novos). `npm run check:crm-foundation` passa.
Também verifiquei que os testes pegam regressão: desativei temporariamente, uma por vez, a assinatura do webhook, a autenticação do cron, o `withAuth` de uma rota, a checagem de Origin, a assinatura do cookie e o bloqueio do reset — cada uma fez testes falharem (e foi revertida).

Cobertura: anônimo em todas as rotas × GET/POST/PUT; sessão válida; sessão expirada (absoluta e ociosa), adulterada, de outro segredo, revogada, registro corrompido, Redis fora; CSRF (origem alheia, `null`, subdomínio parecido, http, sem `Origin`); login/logout/rate limit/segredos fora dos logs; webhook com assinatura válida/ausente/inválida/corpo alterado/formatos de header/JSON com espaços (prova que usa bytes crus)/sem App Secret/corpo grande; GET da Meta; reset 410 sem apagar dados; cron válido/inválido/ausente/curto; `vercel.json` do cron intacto; Service Worker (via `vm`); guard de 401 do frontend.

## 6. Variáveis de ambiente (apenas nomes)

Novas, **obrigatórias antes do deploy**: `PANEL_PASSWORD_HASH`, `PANEL_SESSION_SECRET`, `META_APP_SECRET`.
Já documentada, agora **obrigatória**: `CRON_SECRET` (≥16 caracteres).
Opcionais: `PANEL_SESSION_TTL_HOURS`, `PANEL_SESSION_IDLE_MINUTES`, `PANEL_ALLOWED_ORIGINS`.

Configuração na Vercel (Project → Settings → Environment Variables), para **Production e Preview**:
1. Rode localmente `npm run auth:hash-password` (pergunta a senha sem eco; imprime `PANEL_PASSWORD_HASH` e `PANEL_SESSION_SECRET`). Use uma senha **nova** — a antiga está exposta (ver riscos).
2. Cole os dois valores na Vercel. Marque como *Sensitive*.
3. `META_APP_SECRET`: Meta for Developers → seu app → Configurações → Básico → Chave secreta do app.
4. `CRON_SECRET`: confirme que existe; se não, crie uma string aleatória de ≥16 caracteres. A Vercel a envia sozinha no cron.
5. Variáveis novas só passam a valer em um **novo deploy**.

Não confirmei pela API o que já existe na Vercel (a listagem pode devolver valores e eu não consigo filtrá-los). O `.env.local` local não contém `CRON_SECRET`, `META_APP_SECRET` nem `PANEL_*`, mas pode refletir só o ambiente de desenvolvimento. **Confira o `CRON_SECRET` no painel da Vercel antes de promover.**

## 7. Riscos residuais

1. **Senha antiga comprometida**: esteve em texto no `login.html` público e permanece no histórico do Git (não reescrevi histórico). Trate como vazada; a nova senha não pode ser a mesma ou parecida.
2. **Senha compartilhada**: sem identidade por atendente nem trilha de auditoria confiável; `attendantId` ainda vem do frontend (lógica de negócio intocada nesta etapa).
3. **Shell estático público**: `painel/index.html` continua servido sem login (é só código/UI, sem dados de cliente; todos os dados exigem sessão). Protegê-lo exigiria middleware da Vercel.
4. **Bloqueio de login pode ser usado contra a equipe**: um atacante pode esgotar o limite global (60 falhas/15 min) e impedir *novos* logins por até 15 min; sessões ativas seguem funcionando.
5. **IP do cliente** vem de `x-vercel-forwarded-for`/`x-real-ip`/`x-forwarded-for`; correto na Vercel, não fora dela.
6. **Dependência do Redis**: se cair, o painel fica 503 (como já ficava sem dados). A sessão vive no mesmo Redis dos dados.
7. **`bodyParser:false` na Vercel**: segue a documentação da Vercel para funções Node, mas só foi exercitado com stream simulado. **Precisa ser validado no Preview** (passo 3 do smoke abaixo). Se a plataforma entregasse o corpo já consumido, o webhook responderia 500 (nunca processa sem verificar).
8. `GET /api/queue` grava marcações "lazy" no Redis (comportamento anterior, idempotente, agora só com sessão). Fora de escopo.
9. Sem cabeçalhos de segurança adicionais (CSP, etc.) e sem rotação automática de segredos — Gate posterior.
10. Defeitos de burst/locks/mensagens órfãs seguem para o Gate A0.

## 8. Publicação e rollback

**Ordem (as variáveis novas são inofensivas para o código antigo, então configurar primeiro é seguro):**
1. Configurar as variáveis na Vercel (seção 6) em Preview e Production.
2. Abrir PR da branch → deploy de **Preview** automático.
3. Smoke no Preview (abaixo). Só então pedir aprovação para promover.
4. Promover para produção em horário de baixo movimento, com o Meta Business e o painel abertos.

**Rollback:** Vercel → Deployments → deploy anterior → *Promote to Production* (instantâneo). As variáveis novas podem ficar. O Service Worker v2 não prejudica o código antigo. Se só o webhook falhar (assinatura), verifique `META_APP_SECRET`; é o único ponto que pode derrubar o recebimento de mensagens.

**Smoke em Preview** (sem clientes reais; Preview que usa o mesmo Redis/WhatsApp da produção deve receber apenas os payloads sintéticos abaixo):
1. `GET /api/queue` sem login → 401. `GET /painel/login.html` → página sem senha embutida.
2. Login com a senha nova → painel abre; Kanban atualiza; DevTools → Application → cookie `__Host-sartec_session` HttpOnly/Secure/Strict.
3. `SMOKE_BASE_URL=<preview> META_APP_SECRET=<…> npm run smoke:webhook-signature` → 4× OK (sem assinatura 401, inválida 401, correta 200, `?reset` 410). O payload é um callback de status de id inexistente: não envia nada a ninguém.
4. Verificação GET da Meta: no app Meta, "Testar/Verificar" a URL do webhook de Preview **somente se** for apontá-la; do contrário `curl "<preview>/api/webhook?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=ok"` → `ok`.
5. Cron: **crons da Vercel só rodam em produção**; no Preview, `curl -H "Authorization: Bearer <CRON_SECRET>" <preview>/api/agent-burst-sweep` → 200 e sem header → 401. (Cuidado: com Redis de produção isso processaria bursts reais pendentes; prefira Redis de teste ou fazê-lo apenas com a fila vazia.)
6. Sessão expirada: apague o cookie em outra aba e use o painel → aviso "Sessão expirada" sobre a tela, sem perder o texto digitado; entrar de novo continua o trabalho. Logout → voltar ao painel redireciona ao login.
7. Android PWA: instalar/abrir, login, deixar em segundo plano, voltar, conferir fila e envio.

**Smoke em produção (após aprovação):** (a) logo após o deploy, em ≤1 min, ver nos logs da Vercel `[BurstSweep] ✅` (cron autenticado) e nenhum `CRON_SECRET ausente`; (b) enviar **uma** mensagem do número interno da equipe ao WhatsApp da Sartec e confirmar que aparece no painel — logs devem mostrar o POST sem `assinatura inválida/ausente`; (c) conferir no Meta → Webhooks que não há falhas de entrega; (d) enviar uma resposta do painel; (e) monitorar `[Webhook] ⛔` e `[auth]` nos logs por algumas horas. Se mensagens deixarem de chegar: rollback imediato.
