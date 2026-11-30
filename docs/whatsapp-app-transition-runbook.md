# Dia da troca para o WhatsApp Business App — preservação, procedimento e reconexão (13/11/2026)

Estado: **preparação; nada executado em produção.** Complementa `whatsapp-app-transition-technical-plan.md`. Ações na Meta, no aparelho, no chip e com a equipe são do responsável pelo negócio.

## 1. O que já está no Supabase e o que só existe no Redis (leitura de 13/11, somente agregados)

| Dado | Supabase hoje | Só no Redis |
|---|---|---|
| Clientes | 901 (todos com telefone normalizado: dígitos, 10–15) | atividade/estado após 11/11 21:17 UTC; clientes novos desde então; as ~43 pendências históricas já conhecidas (Redis mais antigo) |
| Conversas | 894 (11 abertas no Supabase; estado como no catch-up de 12/11) | mudanças de estado/atendente/cartão após 12/11 13:26 UTC |
| Mensagens | 20.191, de 29/05 a **11/11 21:17 UTC** (cloud_api 9.855 · human_crm 6.374 · agent 3.793 · template 112 · site 41 · system 16); 1.772 com mídia no R2 | **todas as mensagens de 11/11 ~21h até a troca (~100/dia)**, 68 com `created_at` divergente, 3 só no JSON de origem |
| Feedback pós-venda | 32 (até 06/11) | os registrados depois |
| Ordem do funil | 7 | alterações posteriores |
| Configurações (`crm_settings`) | **0** | pjLunchMode, respostas rápidas |
| Identidade do número comercial | **nenhuma mensagem/conversa traz o número usado** (só `source_mode = cloud_api_legacy` nas conversas) | — |
| Mensagens trocadas só no App | **não existem em lugar nenhum do CRM** | — (podem voltar pelo `history` da coexistência, até 180 dias; **não presumir**) |

Mensagens sem Meta ID: 2.504 (id por posição histórica; nunca reidentificadas). Mídia: bucket R2 deve ser mantido.

## 2. Vínculo histórico ↔ futuros atendimentos e identidade do número comercial (sem migration)

O esquema **já tem** o necessário (vazio hoje):
- **Cliente = telefone normalizado** (`crm_customers.phone`, id determinístico `uuid5("sartec-customer", telefone)`): é a chave de continuidade, independente do número comercial. Reconexão com o mesmo número ou outro cai no mesmo cliente.
- **Número comercial por período = `crm_channel_accounts`** (`business_phone`, `meta_phone_number_id`, `meta_waba_id`, `started_at`, `ended_at`, `is_active`, `mode ∈ {cloud_api_legacy, business_app_transition, coexistence, other}`). Uma linha por período; mensagens **não precisam de coluna nova**: o canal de uma mensagem é o período que contém seu `created_at`.
  1. `cloud_api_legacy` — início = primeira mensagem conhecida (29/05/2026 ou antes; início real a confirmar no WhatsApp Manager), fim = **instante da troca (T0)**.
  2. `business_app_transition` — início T0, fim aberto: **período sem registro automático** (a interface deve dizer isso; não é lacuna de dados do CRM, é ausência de captura).
  3. `coexistence` (mesmo número ou outro; ou `other`) — início = onboarding.
- **Identidade/origem das mensagens preservada:** ids determinísticos (`meta:{wamid}` · `live:{shadowId}` · `legacy:{fone}:{índice}`), `meta_message_id` único, `source` (`cloud_api`, `whatsapp_business_app`, `history_sync`…), `created_at` original, `legacy_payload_hash`. Mensagens vindas do `history` entram com `source='history_sync'` e **deduplicam por `meta_message_id`**; nada existente é sobrescrito (RPC v2 instalado).
- **Histórico integrado** (consulta de referência):
  `select m.*, a.mode, a.business_phone from crm_messages m join crm_conversations c on c.id=m.conversation_id join crm_customers u on u.id=c.customer_id left join crm_channel_accounts a on m.created_at >= a.started_at and (a.ended_at is null or m.created_at < a.ended_at) where u.phone = $1 order by m.created_at;`
- **Atenção BR:** o `wa_id` da Meta para celulares do Brasil pode vir sem o 9º dígito; na reconexão comparar também pelos 8 últimos dígitos antes de criar um cliente novo (hoje 0 telefones fora do padrão).
- **Registro do período no dia:** inserir as 2 linhas (SQL abaixo) com autorização, depois de T0 — exige uma escrita pequena no Supabase (fora desta preparação):
  `insert into crm_channel_accounts (channel,business_name,business_phone,mode,meta_waba_id,meta_phone_number_id,is_active,started_at,ended_at) values ('whatsapp','Sartec Papelaria','<número>','cloud_api_legacy','<waba>','<phone_number_id>',false,'<início>','<T0>'),('whatsapp','Sartec Papelaria','<número>','business_app_transition',null,null,true,'<T0>',null);`
  Os mesmos dados vão no manifesto da exportação (`--channel-number`, `--channel-phone-number-id`).

## 3. Procedimento do dia da troca (ordem e critérios)

**D-1 (véspera, ~30 min)**
1. Exportação inicial completa (ver §4) e `--verify` — confirma que o fluxo funciona e dá a base de comparação.
2. Responsável do negócio: avisos à equipe já enviados (≥ 2 dias úteis), celular/chip/versão do App (≥ 2.24.17) conferidos, janela escolhida (sugestão: sábado após as 14h).

**T-60 min**
3. **Congelar o painel para envio** (comunicação à equipe: usar o App só depois da confirmação; painel só consulta).
4. **Cron e processamento:** nos logs do `agent-burst-sweep` (últimos 3 ciclos) `pendentes=0 processados=0 erros=0`, ou `crm-health:lastSweep` com `pending=0`; nenhuma conversa com turno do agente em andamento. Se `pendentes>0`, esperar zerar. Se erros do cron/webhook (Vercel runtime) → não trocar.

**T-30 min**
5. **Exportação final** (§4) com `--include-resolved-days=7 --channel-number=… --channel-phone-number-id=…`; `--verify` OK; guardar sha256 do MANIFESTO fora do computador também (cópia offline, criptografada).
6. **Último catch-up Redis→Supabase** — *recomendado, mas não bloqueia a troca*: o Redis continua íntegro por até 90 dias e o despejo NDJSON é a cópia completa. Como o runner só existe na branch `feature/supabase-gate-d-migration-tools`, exige um staged dessa branch (sem alias) + autorização na hora: `online-resume-check` → `online-resume` (inserções: clientes/conversas/mensagens novas, ~100 msgs/dia desde 11/11) → conferir contagens. Pode ser feito nos dias seguintes (meta: em até 30 dias; **nunca depois de 60**).

**T0 (responsável do negócio):** desregistrar da Cloud API e registrar no App. Anotar o instante exato (UTC).

**T+30 min**
7. Conferir: o painel continua abrindo e listando (consulta); o webhook não recebe mensagens (esperado); cron sem erro; nenhum alerta novo.
8. Registrar os períodos em `crm_channel_accounts` (§2).

## 4. Exportação e conferência (comandos; exigem `REDIS_URL` de produção fornecido por canal autorizado)
Somente leitura (SCAN/MGET). Saída **fora do repositório**, pasta privada:
```
set REDIS_URL=<fornecido pelo responsável, na sua sessão>
node scripts/export-open-conversations.js --out=C:\Users\<usuario>\SartecBackups-privado\transicao-AAAA-MM-DD            (dry-run: só contagens)
node scripts/export-open-conversations.js --out=... --apply --full-dump --include-resolved-days=7 --channel-number=<55...> --channel-phone-number-id=<id> --channel-label=cloud_api
node scripts/export-open-conversations.js --verify=C:\Users\<usuario>\SartecBackups-privado\transicao-AAAA-MM-DD
```
Restringir a pasta ao seu usuário (`icacls <pasta> /inheritance:r /grant:r %USERNAME%:(OI)(CI)F`). O `--verify` confere sha256, tamanho, JSON/NDJSON válidos e contagens CSV × JSON × manifesto. Não envie os arquivos a serviços externos nem os versione.

## 5. Painel em modo de consulta e disponibilidade dos dados (sem Cloud API)
- **Nada a alterar no código.** O painel lê só o Redis: `queue`, `conversation`, `conversations`, `metrics` continuam funcionando; `resolve`, `update-status`, `update-card`, `contacts`, `active-attendant` continuam gravando no Redis (úteis como anotação). Envio (`send`, `send-template`, `forward-media`) falha com erro da Meta, **sem gravar nada** no histórico.
- **Prazo de vida do Redis:** cada sessão expira 90 dias após a última gravação; sem tráfego, o histórico do painel some em até 90 dias → manter o plano do Redis ativo, **não limpar chaves**, e concluir o catch-up (§3.6) bem antes.
- Opcional (não necessário): chave `sartec:settings:channelMode` + faixa "consulta" no painel.
- Manter: webhook implantado, cron, variáveis `WHATSAPP_*`/`META_APP_SECRET`, bucket R2, Supabase. Dual-write e CAS continuam desligados.

## 6. Preparação da reconexão (mesmo número ou outro)
1. Registrar em `crm_channel_accounts` o novo período `coexistence` (ou `other` para outro número) no onboarding.
2. Variáveis: `WHATSAPP_PHONE_NUMBER_ID` e token do número/WABA novos; assinar `history`, `smb_message_echoes`, `smb_app_state_sync`, `account_update`.
3. **Antes do onboarding**, em produção: dedupe universal por `metaMessageId`, ecos, contatos, ingestão de `history` e runner único `smb_app_data` (24 h) — ver plano técnico §4.
4. Continuidade: clientes pelo telefone normalizado; histórico antigo pelo Supabase (consulta integrada §2); janela de 24 h só abre para mensagens após o onboarding (template `attendance_resume` para reabrir).
5. Outro número: sessões são por telefone do cliente; dois números ativos ao mesmo tempo exigem `channelNumberId` na sessão (não necessário se o número antigo for desativado).
