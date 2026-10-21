# Estabilização integrada do CRM e do Agente Sartec — relatório final

Branch: `security/gate-s0-auth-api` (a partir de `main` @ `0ed6693`). Escopo: Gate S0 (segurança) + handoff, retorno pós-resolução, confiabilidade do agente/cron, UX conversacional e observabilidade, em uma só rodada.

## 0. Situação da publicação — **NÃO publicado**

**A `main` não foi alterada, não houve push e não houve deploy.** Pelo critério definido (não publicar se faltar configuração que possa interromper o atendimento), a publicação ficou bloqueada na checagem de produção:

`npm run check:prod-env` (Vercel CLI com a sessão deste computador; só nomes, nenhum valor lido) — ambiente **Production**:

| Variável | Estado | O que acontece sem ela |
|---|---|---|
| `META_APP_SECRET` | **AUSENTE** | o webhook rejeita (503) **todas** as mensagens recebidas |
| `CRON_SECRET` | **AUSENTE** | o cron do assistente responde 503 e **para** de fechar respostas |
| `PANEL_PASSWORD_HASH` | **AUSENTE** | ninguém consegue entrar no painel (login 503) |
| `PANEL_SESSION_SECRET` | **AUSENTE** | idem |
| `REDIS_URL`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `ANTHROPIC_API_KEY` | OK | — |

(O app Meta e a senha do painel só você pode fornecer; o MCP da Vercel não tem permissão de listar variáveis — por isso usei a CLI.)

### Ação manual necessária (4 passos, ~10 min)
1. **Meta**: developers.facebook.com → seu app → Configurações → Básico → *Chave secreta do app* → na Vercel (Settings → Environment Variables), crie `META_APP_SECRET` em **Production**.
2. Neste computador: `npm run auth:hash-password` — digite a senha NOVA do painel (≥12 caracteres, **diferente da antiga**, que esteve em texto no `login.html` público). Ele imprime `PANEL_PASSWORD_HASH`, `PANEL_SESSION_SECRET` e `CRON_SECRET`; cole os três na Vercel (**Production**, marque *Sensitive*). A senha em si nunca é impressa nem gravada.
3. `npm run check:prod-env` — deve mostrar tudo **OK**.
4. Avise "variáveis configuradas": eu faço o merge na `main`, **um único push**, acompanho o deploy automático, rodo o smoke de produção (seção 6) e reverto se houver regressão crítica.

Estado atual da produção (verificado em somente leitura): deploy `dpl_7bL5CVxfJPC7GjJRabx5CqVTFY7u` (`0ed6693`), READY; o cron **está** rodando (30 execuções de `/api/agent-burst-sweep` nos últimos 30 min). Esse é o ponto de rollback.

## 1. Correções e causas resolvidas

### Segurança (Gate S0 — revisado integralmente)
APIs do CRM exigem sessão válida no servidor (cookie HttpOnly/Secure/SameSite=Strict assinado + registro no Redis; expira em 12h/4h ocioso; logout revoga; limite de tentativas; verificação de Origin contra CSRF); webhook valida `X-Hub-Signature-256` sobre os bytes crus; cron falha fechado sem `CRON_SECRET`; reset remoto removido (410); Service Worker v2 apaga o cache com o `login.html` antigo. Revisão desta rodada: comparação em tempo constante do token de verificação da Meta; tratamento de 401 no painel mantido (aviso sobre a tela, sem perder rascunho, sem loop); contexto `req.auth` (sessão opaca, sem identidade individual) disponível às rotas para auditoria. Detalhes em `docs/SECURITY_GATE_S0.md`.

### Handoff definitivo
| Causa (auditoria) | Correção |
|---|---|
| Handoff inferido de 4 frases literais (62 promessas sem card em 13 dias; caso Eduarda) | O modelo responde pela ferramenta `registrar_decisao` (responder / perguntar / **encaminhar**, com motivo, prioridade, resumo, itens), `tool_choice` forçado. O texto de encaminhamento é do **sistema**. Promessa de equipe em texto livre (amplo detector, 20+ formulações) vira handoff real. |
| Aviso saía antes do estado | `commitHandoff`: estado + mensagem numa só escrita, **verificada por leitura** (3 tentativas) e só então enviada. Falha ⇒ resposta neutra, **nenhuma promessa**; evento `handoff_persist_failed`. |
| `saveSession`/`loadSession` engolindo erros (leitura falha virava sessão vazia regravada por cima do histórico) | Passam a propagar erros. |
| Fallbacks "Nossa equipe vai te atender" sem estado (erro da API, lock, download de mídia) | `recoverFromAgentError`: registra o encaminhamento primeiro; se nem isso persistir, mensagem neutra. |
| Caminhos | Texto, áudio (inclui 2ª falha de transcrição), imagem, PDF, documento (Word/zip → encaminha na hora), botões PF/PJ e Quick Reply, listas do site, PJ instantâneo — todos pelo mesmo mecanismo. Pedido de atendente/reclamação/urgência já na 1ª mensagem pula a pergunta PF/PJ e o burst. |
| Beco sem saída: pedido escrito antes do clique PF/PJ ignorado | O clique passa a responder ao pedido anterior (fallback: saudação + burst). |
| `reaction_event` vazio ⇒ HTTP 400 ⇒ "equipe vai te atender" sem estado | Mensagens vazias/reações nunca vão ao modelo; resposta vazia do modelo vira handoff. |

### Retorno de conversas resolvidas
- Antes: retorno ≥6h zerava o ciclo e o card **sumia** do Kanban; "obrigada" reabria card; o dia era comparado em **UTC** (vira às 21h de Brasília).
- Agora: dia operacional em **America/Sao_Paulo**. Só agradecimento ⇒ permanece resolvida. Continuação (<6h) / problema / pagamento / urgência / pedido de humano / arquivo ⇒ humano (em ≥6h, novo ciclo **já encaminhado**, estado gravado antes do aviso). Demanda nova ⇒ triagem curta **visível** (`em_triagem`, selo *Retorno*). Dados do ciclo anterior (título, escola, lista, atendente, observações…) preservados em `previousCycles`; histórico intacto.

### Confiabilidade do agente / cron
| Defeito | Correção |
|---|---|
| Envio dentro do lock (auto-deadlock; 79% das respostas sem ID Meta; +3 s por resposta) | Cron em fases: (1) lock: valida; (2) **modelo sem lock**; (3) lock: revalida e aplica; (4) **envio fora do lock**. Mensagem nova, humano ou outra execução durante o modelo descartam o resultado velho (sem resposta defasada nem duplicada). |
| Associação mensagem↔ID | Cada resposta recebe o ID da Meta da sua própria mensagem (testado com duas conversas no mesmo sweep). |
| Telefones órfãos (179 pendentes ociosos) | Órfão é removido sob o lock da sessão (sem corrida com mensagem nova); turno pendente nunca é tocado. Na primeira execução pós-deploy o acúmulo atual se limpa sozinho (é só membro de conjunto — sem manutenção destrutiva manual). |
| Turno perdido se o cron parar >5 min | Registro do turno sobrevive ~1h; vencido há >30 min vai à fila humana (sem resposta tardia); `clearBurst` só após aplicar com sucesso; 3 tentativas do modelo antes de escalar. |
| `GET /api/queue` gravava sessões inteiras sem lock | Somente leitura; `triagem_incompleta` é derivada para exibição e **persistida pelo cron sob lock** (5 min, antes 15). |
| Cron parado 47 dias sem ninguém ver | Heartbeat (`crm-health:lastSweep`) → `sweepHealth` em `/api/queue` → **faixa vermelha no painel** quando >3 min. `maxDuration` 60 s (sweep e webhook), 2 passadas/min na Vercel. |

**Causa da interrupção histórica (28/08–15/10): não determinável pelo código** (nenhuma diferença de triagem entre `f346206` e `0ed6693`; hoje o cron roda). Hipóteses e como fechar: *Project → Settings → Cron Jobs* e *Team → Audit Log* de 27–28/08 e 15/10 (a API só devolve `403`). O que ficou é detecção: heartbeat + faixa no painel + tolerância a atraso.

### UX conversacional (prompt v7.7)
Disponibilidade/preço, lista/orçamento, reclamação, urgência e pedido de humano encaminham **na primeira mensagem clara**, sem o "Precisa de mais alguma coisa?" (item do catálogo mantém a abertura "Tem sim!"). Perguntas só quando necessárias e únicas (foto ambígua, nenhum item citado). Informações de loja/entrega/xerox seguem respondidas. **Inalterados**: regras de horário/deslocamento, PJ (handoff instantâneo, almoço PJ), listas escolares (extração estruturada mantida), catálogo. Burst: padrões de 60 s/180 s **mantidos**; pedido já completo (texto substantivo/mídia) usa silêncio de 20 s (`AGENT_BURST_FAST_QUIET_MS`) e o cron passa a fechar a cada ~30 s ⇒ latência típica de ~96 s para ~40–50 s. O card do assistente (`resumo`) aparece no título do card.

### Observabilidade
Eventos estruturados (trilha curta em `session.events`, na **mesma escrita** do estado, + linha `[evt] {...}` no log só depois de a escrita confirmar): `cycle_started`, `triage_visible`, `triage_incomplete/resumed`, `handoff_requested`, `handoff_persisted`, `queue_entered`, `priority_raised`, `reopened`, `ack_after_resolve`, `resolved`/`resolve_noop`, `handoff_by_human`, `human_first_reply`, `handoff_persist_failed`, `handoff_forced_by_text`, `burst_expired_to_human`, `message_send_failed`. Telefone aparece só como referência opaca; **nenhum texto de mensagem**. Ações do painel registram a *sessão de login compartilhada* (`identified:false`) — nunca `attendantId` do corpo e **sem atribuição retroativa**; quando houver identidade individual (gate futuro), basta preencher o ator.

## 2. Arquivos e commits
Commits sobre `0ed6693` (10): `6e1ee38` auth · `d38307b` APIs protegidas · `9f5b10b` webhook+reset · `f1dec2b` cron · `6fd39a5` painel/PWA · `3853f4a` relatório S0 · `ea56023` núcleo `lib/agent` · `9fd4541` handoff persistido + cron 3 fases + fila · `218becb` painel (triagem/selos/alerta) · `d65ede8` 1ª mensagem + checagem de produção.
Novos: `lib/agent/{clock,events,handoff,decision,conversation-state}.js`, `scripts/check-production-env.js`, testes `agent-*.test.js`, `panel-ui-states.test.js`. Alterados: `api/{webhook,agent-burst-sweep,queue,resolve,send,update-status}.js`, `lib/agent-burst.js`, `lib/auth/guard.js`, `painel/index.html`, `vercel.json`, `package.json`, `tests/helpers/*`. Total da branch vs `main`: ~55 arquivos.

## 3. Testes
`npm test`: **570 aprovados, 0 falhas** (441 do ponto de partida — todos preservados — + 129 novos). `check:crm-foundation` ok. Novos cobrem: casos **Mayara** e **Eduarda** sintéticos; estado gravado **antes** do envio (inspeção do Redis no instante da entrega); falha total e transitória de gravação; lock indisponível; Anthropic fora (imediato e no cron, com escalonamento); resposta vazia; `reaction_event`; pedido antes do clique; áudio/imagem/documento/botões/PJ/site; retorno pós-resolução (ack, continuação, novo ciclo, relógio de SP); cron (envio fora do lock, ID por mensagem, órfãos, turno vencido, mensagem nova/humano/duas execuções simultâneas, heartbeat); fila somente leitura; eventos sem PII e sem identidade falsa; painel. Mutações verificadas (desligar cada proteção quebra testes).

## 4. Pendências que não pude resolver com segurança
1. **Variáveis de produção ausentes** (seção 0) — bloqueiam a publicação.
2. **Causa do cron parado em 28/08** (precisa do painel/Audit Log da Vercel).
3. **Comportamento real do prompt v7.7 com a Anthropic**: foi validado contra um *fake* fiel ao formato da API (tool_use), não contra o modelo real (nenhuma chamada paga/credencial usada). Acompanhar nos primeiros dias: logs `[Agente]`, eventos `handoff_forced_by_text` (promessa em texto livre ainda escapando), taxa de `erro_tecnico`.
4. **`bodyParser:false` na Vercel** (assinatura Meta): segue a documentação oficial, exercitado só com stream simulado. Confirmar no primeiro POST real (log sem `assinatura inválida/ausente`).
5. **Identidade individual** dos atendentes (gate futuro); `attendantId` ainda vem do frontend.
6. Itens do backlog da auditoria **não** feitos: alerta ativo (e-mail/WhatsApp) de cron/LLM (#3/#16 — só faixa no painel e logs), fluxo "Resolver com motivo" (#19), métrica de 1ª resposta substantiva (#20), trilha imutável em Supabase/R2 (#13 parcial), higiene de `pending_status`/`url.parse` (#23), nova auditoria em temporada de listas (#24).
7. Rotacionar a senha do Redis (a auditoria encontrou credencial antiga em arquivo local) — ação manual no provedor.

## 5. Riscos residuais
Custo/latência: gatilhos determinísticos fazem 1 chamada ao modelo só para o resumo; o cron roda ~45 s por minuto (2 passadas) — monitorar duração/custo. Falsos positivos de gatilho ("para hoje" ⇒ urgência) levam à fila humana, nunca ao silêncio. Faixa de "cron parado" aparece por ~1 min logo após o deploy (até o 1º batimento). Senha compartilhada e shell estático público (ver S0).

## 6. Plano de publicação, smoke e rollback (executar após a seção 0)
1. `npm run check:prod-env` ⇒ tudo OK. 2. Merge `security/gate-s0-auth-api` → `main` e **um** push; deploy automático. 3. **Smoke de produção** (sem tocar em clientes): `GET /api/queue` e `/api/conversations` sem login ⇒ 401; `GET /api/auth?action=session` ⇒ 401; `login.html` sem senha embutida; `POST /api/webhook` sem assinatura ⇒ 401; `GET /api/webhook?reset=x` ⇒ 410; login com a senha nova ⇒ painel abre, Kanban atualiza; logs: `[BurstSweep] ✅` a cada minuto (sem 503) e `crm-health` fresco (sem faixa vermelha); **primeira mensagem real recebida** processada (sem `assinatura inválida`), resposta enviada e card visível; acompanhar `[Webhook] ⛔`, `[auth]`, `handoff_persist_failed`. 4. **Rollback imediato** (Vercel → *Promote* do deploy `dpl_7bL5CVxfJPC7GjJRabx5CqVTFY7u`) se mensagens deixarem de chegar, o cron parar ou o painel não abrir; as novas variáveis podem ficar (inofensivas ao código antigo). O código antigo ignora a assinatura e aceita o cron com Bearer, então configurar as variáveis **antes** do deploy é seguro.
