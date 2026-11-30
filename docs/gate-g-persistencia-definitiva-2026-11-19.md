# Gate G — auditoria e preparação da persistência definitiva no Supabase (19/11/2026)

Estado: **preparação local + auditoria somente leitura. Nada foi aplicado em produção, nada foi gravado no Supabase ou no Redis.**
Produção = `dpl_gv6N2oL57VVQ7Zbn2bviDXLeqtsw` (dual-write desligado). Branch `feature/dual-write-p2-on-main`; mudanças deste gate **não commitadas** (working tree).

## 1. Auditoria

### 1.1 Método e limite
- Redis: sem credencial válida nesta sessão (a local dá erro de conexão; a de produção é secreta; `GET /api/queue` é proibido; deploy é proibido). Fonte usada: **snapshot completo de 17/11/2026 22:56Z** em `SartecBackups-privado/transicao-2026-11-17` (586 sessões, 932 contatos, 35 extras). O Redis ao vivo está ~2 dias adiante.
- Supabase: consultas somente leitura (`execute_sql`), cruzando por sufixo de 8 dígitos do telefone + contagens + status (nenhum dado pessoal saiu do ambiente).

### 1.2 Onde cada dado vive hoje
| Dado | Redis (chave) | Supabase | Situação |
|---|---|---|---|
| Sessões/mensagens/estado do atendimento | `sartec:{fone}` (TTL 90 d deslizante) | `crm_conversations`, `crm_messages` | Supabase **defasado desde 11/11 21:17Z** |
| Clientes | `sartec:contact:{fone}` (sem TTL) | `crm_customers` | defasado desde 11/11 20:50Z |
| Feedback pós-venda | `sartec:feedback:{id}` (365 d) + ZSET `due` | `crm_feedback` (32 = os 32 do Redis) | em dia, mas **sem escrita contínua** (corrigido em §2) |
| Configurações | `sartec:settings:quickMessages`, `pjLunchMode` | `crm_settings` (**vazia**) | só Redis (corrigido em §2) |
| Ordem do Kanban | `sartec:pipelineOrder` (**EX 90 d**) | `crm_pipeline_order` (7 linhas; Redis tem 8) | só Redis; expira em 90 d sem regravação (corrigido em §2) |
| Atendentes / permissões | — (perfis fixos em `painel/index.html`; acesso = senha única `PANEL_PASSWORD_HASH` + sessão assinada) | `crm_attendants` (vazia) | não há dado de atendente no Redis; mensagens já carregam `attendant_external_id/name`. Nada a migrar; permissões por perfil seguem só no front (risco aceito, ver §4) |
| Locks, burst do agente, heartbeat, rate-limit, `pending_status`, `budget_draft`, métricas `denise_forwards`, outbox `crm-shadow:*` | Redis | — | **devem ficar no Redis** (efêmeros/coordenação) |
| Arquivos `sartec:archive:{fone}:*` (TTL 90 d) | Redis | — | vazio no snapshot; tratar como efêmero |
| Mídia | R2 (`mediaStorageKey`) | referência em `crm_messages` | ok; 7 mensagens ainda com base64 legado (3,7 MB, a maior 2,9 MB) com cópia em R2 |

### 1.3 Divergência medida (snapshot 17/11 × Supabase)
| Classe | Sessões | Mensagens |
|---|---|---|
| Idênticas (mesma contagem e status) | 508 | 11.327 |
| **Sem conversa no Supabase** (clientes/atendimentos novos após 11/11) | 33 | 479 faltando |
| Supabase com **mais** mensagens (Redis já expirou/encurtou; o Supabase é o único dono) | 23 | Supabase 791 × Redis 259 — **preservar** |
| Supabase com **menos** mensagens, mesmo status | 9 | 83 faltando |
| Supabase com menos mensagens **e status diferente** (reabertas/resolvidas depois de 11/11) | 10 | 144 faltando |
| Mesmas mensagens, status diferente | 3 | 0 |
| **Total faltando no Supabase** | — | **≈ 706** (todas posteriores a 11/11 21:17Z; 718 no snapshot) |

Estados: Redis 570 resolvidas / 14 `aguardando_humano` / 1 `triagem_incompleta`; Supabase tem 10 `aguardando_humano` (defasado — o estado operacional só é confiável no Redis).

### 1.4 Integridade do Supabase (consultas)
0 `meta_message_id` duplicado · 0 mensagem sem conversa · 0 conversa sem cliente · 0 incoerência `resolved_at`×status · 0 cliente/conversa sem PF/PJ · **181 mensagens com `created_at` nulo** (origem sem timestamp; 53 no Redis atual) · 2.504 mensagens com id legado sem Meta ID (identidade por posição — por isso existe o guard de identidade) · 10.392 mensagens com mais de 90 d (histórico que o Redis já perdeu) · banco com ~39 MB (plano free: 500 MB; sem backup/PITR).

### 1.5 TTL de 90 dias e perdas
- Toda escrita em `sartec:{fone}` renova 90 d. No snapshot: **71 sessões** sem atividade há >80 d (expiram até ~27/11) — todas anteriores a 11/11, logo já estão no Supabase. Nenhuma das ≈706 mensagens faltantes está em risco imediato; o pior caso para as sessões novas é ~fevereiro/2027.
- Em 90 dias o histórico do Redis desaparece sozinho; o Supabase hoje é a **única cópia longa** das 10.392 mensagens antigas.
- `sartec:pipelineOrder` tinha TTL de 90 d no endpoint (`update-card.js`) → a ordem do Kanban se perdia após 90 d sem reordenação.

### 1.6 Riscos já conhecidos que continuam valendo (memória Gate F)
- 5 mensagens **retidas** por colisão de slot (`HELD_SLOT_COLLISION`) e 2 mensagens históricas já substituídas (sem recuperação: plano free).
- Conversa `ae14a761…` com merge de `legacy_session` pendente; 68 `created_at` distorcidos por retenção; `pipelineRows` (8) e fechamento do run `8f22c81b` pendentes.
- Divergência de versões entre `supabase/migrations` locais (5) e remotas (14): **nunca usar `supabase db push`**; só `apply_migration` com o SQL gravado.
- Esta branch **não contém** o runner Gate F (`api/gate-f-migrate-runner.js`, CAS, pilotos); ele vive em `feature/supabase-gate-d-migration-tools`.

## 2. O que foi implementado (working tree)

1. **Escrita contínua das entidades que faltavam**, no mesmo mecanismo já existente (commit atômico Redis + outbox, fallback para o `SET` original, kill switch, drain pelo cron):
   - `persistSetting` → `quickMessages` (`api/quick-messages.js`) e `pjLunchMode` (`api/active-attendant.js`);
   - `persistPipelineOrder` → ordem do Kanban, **apenas a coluna alterada** (`api/update-card.js`), preservando o `EX 90 d` operacional;
   - `persistFeedbackRecord` → feedback pós-venda (`api/_lib/feedback-service.js`, 2 pontos); o ZADD de agendamento permanece só no Redis.
   - Código em `lib/crm-shadow-write/persist-session.js`. **Com as flags desligadas (estado atual) o comando Redis é exatamente o `SET` original** (provado em teste: chave, JSON, EX).
2. **Planejador offline** `scripts/plan-snapshot-sync.js` + `lib/crm-store/snapshot-store.js`: roda o `buildPlan` existente sobre o despejo `--full-dump`, sem rede; relatório sem dados pessoais; gera `compare-supabase.sql` (SELECT puro, só sufixo de telefone + contagens + status) para medir a divergência contra o banco. Serve também para a captura final do dia da troca e para validar o catch-up antes/depois.
3. Testes novos: `tests/gate-g-aux-entities.test.js` (5) e `tests/gate-g-snapshot-plan.test.js` (4), incluídos em `npm test` e `check:crm-foundation`.

### O que NÃO foi feito e por quê
- **Nenhuma sincronização histórica foi executada.** Critério do usuário: só com idempotência, ausência de sobrescrita destrutiva, **recuperação adequada** e impacto desprezível. A recuperação não existe (plano free, sem backup/PITR), o Redis está sem credencial válida nesta sessão e o snapshot é 2 dias velho (não representa o estado atual de 19 conversas que mudaram). Apenas preparado.
- Sem deploy, sem push, sem alteração de variáveis, sem `GET /api/queue`, sem chamada à Meta.

## 3. Pendências
1. Catch-up Redis→Supabase de ≈706 mensagens, 33 conversas novas (INSERT puro), 19 conversas com atualização (status/mensagens) e clientes novos — com Redis ao vivo.
2. Deploy deste working tree (settings/pipeline/feedback no dual-write) — flags ainda desligadas.
3. Ligar dual-write (decisão sua) e observar a saúde da outbox.
4. `crm_settings` (2 chaves), `crm_pipeline_order` (+1 coluna) e feedback novos entram sozinhos via outbox quando o dual-write estiver ligado (ou pelo `buildPlan`, que já cobre essas lanes).
5. Itens herdados: 5 retidas, conv `ae14a761`, `created_at` (68), fechar run, avisar equipe ≥2 dias úteis antes do **cutover** (o dual-write em si não exige aviso).
6. Fora do escopo desta fase: leitura do painel pelo Supabase (cutover), `crm_channel_accounts`, coexistência WhatsApp.

## 4. Riscos
- **Plano free sem backup**: qualquer escrita em lote é irrecuperável. Recomendado decidir upgrade (Pro) **antes** do catch-up/cutover, ou aceitar explicitamente.
- Defasagem do Supabase cresce ~40–100 mensagens/dia; perda só ocorre se a sessão expirar (TTL) antes do catch-up — janela longa, mas finita.
- Permissões por atendente são só de front (`painel/index.html`); o backend usa senha única. Quem acessa a API autenticada pode agir como qualquer perfil. Não é regressão da migração; vale registrar.
- Dual-write com Supabase lento: protegido por timeout (2 s), disjuntor, fallback ao SET e kill switch.
- Mensagens sem `createdAt` (53 no Redis; 181 no banco) ficam sem ordenação confiável.
- Feedback sem `createdAt` receberia a hora do mapeamento (não determinístico); registros reais têm o campo.

## 5. Procedimento da próxima janela (loja fechada) — **só com sua autorização**
0. **Antes de fechar a loja (sem risco)**: decidir backup/upgrade do Supabase; fornecer `REDIS_URL` vigente na sessão; `npm run check:prod-env` (confirma `SUPABASE_URL`/chave de serviço na Vercel sem imprimir).
1. Fechar a loja. Capturar backup novo: `node scripts/export-open-conversations.js --full-dump --out=<pasta privada>` + `--verify`.
2. `node scripts/plan-snapshot-sync.js --snapshot=<pasta> --out=<pasta privada>`; rodar `compare-supabase.sql` no Supabase → anotar baseline (esperado ≈ o de §1.3, atualizado).
3. Catch-up com o runner da branch `feature/supabase-gate-d-migration-tools` (deploy staged **sem alias**): primeiro `online-resume` (INSERT puro: clientes/conversas/mensagens novas, com o guard de identidade instalado), depois `catchup-merge-apply` com CAS **por lane**, ≤25 ops, ligando/desligando o CAS conforme `docs` daquela branch (`admin_enable` → escrever → `admin_disable` + `admin_drain`). Nunca sobrescrever as conversas “Supabase com mais mensagens”.
4. Repetir o `compare-supabase.sql`: meta = `sem_conversa_supabase` 0 e `supabase_menos_msgs` apenas as retidas conhecidas; `faltam_no_sb` ≈ 0.
5. Deploy staged deste working tree (sem alias) → teste de fumaça com flags desligadas (golden trace já cobre) → promover.
6. Ligar `SUPABASE_CRM_ENABLED=true` e `SUPABASE_DUAL_WRITE=true` na Vercel → redeploy. O cron `/api/agent-burst-sweep` passa a drenar a outbox (log `[crm-shadow] health …`). Observar ≥1 h: `outbox` ≈ 0, `falhando` 0, sem alertas.
7. Reabrir a loja. Cutover do painel é **outra** janela (aviso à equipe).

## 6. Reversão
| Situação | Ação | Efeito nos dados |
|---|---|---|
| Qualquer anomalia do dual-write | Redis: `SET crm-shadow:disabled 1` (kill switch, efeito imediato, sem deploy) | atendimento segue 100% no Redis; outbox fica parada e intacta |
| Reverter o modo | Remover/`false` em `SUPABASE_DUAL_WRITE` e `SUPABASE_CRM_ENABLED` + redeploy | volta ao `SET` original |
| Reverter o código | Reatribuir os aliases ao deployment anterior `dpl_gv6N2oL57VVQ7Zbn2bviDXLeqtsw` (ou `dpl_CzMUX…`) | nenhum dado perdido: Redis nunca deixou de ser a fonte |
| Reverter este gate localmente | `git checkout -- api lib package.json && rm tests/gate-g-*.test.js lib/crm-store/snapshot-store.js scripts/plan-snapshot-sync.js` | — |
| Escrita errada no Supabase | Não há backup (free). Mitigação: lotes ≤25, CAS por lane, idempotência por id determinístico/Meta ID, fingerprints antes/depois; recuperação = reexecutar o plano a partir do Redis/snapshot (fonte de verdade) | por isso o upgrade/backup é recomendado antes do catch-up |

## 7. Testes
`npm test`: **670/670** (661 de base + 9 novos). `npm run check:crm-foundation`: ok. Cobrem: SET idêntico com flags off; commit atômico + outbox com flags on; drain idempotente no store fake (sem duplicar); fallback por payload inválido, kill switch e falha do Lua; plano determinístico sobre snapshot; relatório sem dados pessoais; SQL de comparação somente leitura. **Não executado**: Lua em Redis real (exige Redis descartável; os testes de Lua real existentes seguem passando só quando um Redis local é informado) e qualquer teste contra o Supabase real.
