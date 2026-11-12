# Transição para o WhatsApp Business App e retorno por coexistência — plano técnico (13/11/2026)

Estado: **somente preparação. Nada deste documento foi executado.** Produção = `dpl_FH5QLVWs6zAvcQidE1xPwuG6rjvN` (main + P2, dual-write desligado). Ações no WhatsApp Manager, aparelho, chip, escolha do número e orientação da equipe são do responsável pelo negócio.
Decisão tomada: equipe usa o WhatsApp Business App; depois, coexistência com a Cloud API. Se o número atual não permitir, usa-se outro número no App.

## 1. Preservação dos atendimentos (antes da mudança)

**Fato que dita a urgência:** as sessões do Redis têm TTL de 90 dias a partir da última gravação. Depois da troca ninguém escreve mais nelas, então o histórico do painel **expira sozinho em até 90 dias**. O App começa vazio e nada é transferido automaticamente. Logo, preservar é obrigatório, não opcional.

| Camada | Ferramenta | Conteúdo | Efeito colateral |
|---|---|---|---|
| **A. Atendimentos abertos (consulta da equipe)** | `scripts/export-open-conversations.js` (novo, testado) | CSV (Excel) + JSON: telefone, cliente, tipo, demanda, assunto, estado, etapa do funil, responsável, encaminhamento, última interação (quando/quem/texto), última mensagem do cliente, última resposta da equipe, **aguardando nossa resposta**, prazo, entrega, escola/série, observações, notas do contato | **Nenhum**: só `SCAN`/`MGET`; grava fora do repositório; recusa `--out` dentro dele; neutraliza fórmulas no CSV; manifesto com sha256 |
| **B. Despejo completo** | mesmo script com `--full-dump` | `sessions-*.ndjson` e `contacts-*.ndjson` (todas as sessões e contatos, íntegros) | idem |
| **C. Cópia longa no Supabase** | catch-up Redis→Supabase da branch `feature/supabase-gate-d-migration-tools` (runner Gate F) | o Supabase já tem 901 clientes / 894 conversas / 20.191 mensagens até 12/11; falta o delta até a troca | exige staged do runner + autorização própria (o dual-write **não** substitui isso: está desligado) |
| **D. Mídia** | já em R2 (referências `mediaStorageKey`) | áudios/imagens recebidos | nenhum; **não apagar o bucket** |

Procedimento (executar só com autorização, perto da troca): `REDIS_URL=… node scripts/export-open-conversations.js --out=<pasta fora do repo>` (dry-run mostra contagens) → conferir → repetir com `--apply --full-dump` → guardar com acesso restrito + sha256 do manifesto → (C) catch-up final. Repetir A na véspera e no dia da troca (a lista de "aguardando nossa resposta" é o que a equipe usa na segunda-feira). Os arquivos têm dados pessoais: acesso restrito e descarte quando não forem mais necessários.

## 2. O que desligar/adaptar quando o número sair da Cloud API (Caminho A: número atual no App)

Princípio: **não apagar nada**; o painel passa a ser consulta. Inventário real do código:

| Componente | O que acontece sem a Cloud API | Ação |
|---|---|---|
| `POST /api/webhook` | não recebe mais eventos; `GET` de verificação continua | **manter implantado** (será reutilizado na coexistência) |
| Agente de triagem (Anthropic) | só roda a partir de mensagem recebida → silencia sozinho | nada; manter `ANTHROPIC_API_KEY` |
| `/api/agent-burst-sweep` (cron 1/min) | continua; heartbeat e varredura de triagem inofensivos | **manter**. Trocar **somente com `pendentes=0`** no log do cron: turno pendente tentaria responder e falharia (`message_send_failed`), deixando no histórico uma resposta "enviada" que não saiu |
| `api/send.js`, `send-template.js`, `forward-media.js` | falham com erro da Meta; nada é gravado no histórico em caso de falha (verificado) | comunicar à equipe (não enviar pelo painel). *Recomendável, não indispensável:* guarda `canal=app` (chave Redis `sartec:settings:channelMode`) devolvendo 409 claro + faixa no painel |
| `painel/` (+ `queue`, `conversation`, `conversations`, `metrics`, `resolve`, `update-*`, `contacts`) | só leem/escrevem Redis → seguem funcionando como consulta/anotação | manter |
| Templates, `TEMPLATE_*`, janela 24h, pjLunchMode | só têm efeito com mensagens | nada |
| Feedback pós-venda (`sartec:feedback:*`) | só grava/agenda; **nenhum consumidor envia mensagem** (verificado) | nada |
| Dual-write / CAS / Supabase | desligados | continuam desligados |
| Variáveis Vercel (`WHATSAPP_*`, `META_APP_SECRET`) | ficam inertes | **não remover**: voltam a ser usadas |

Fora do código (responsável do negócio): desregistrar da Cloud API, registrar no App, manter o número vinculado à WABA (não apagar), webhook/assinatura Meta como estão.

## 3. Caminho B: número novo no App
- O número atual **continua na Cloud API**: nada a desligar; CRM e agente seguem. Sugestão leve: mensagem de apresentação do agente apontando o número novo (ajuste de texto, sem infraestrutura).
- O número novo no App **não está no CRM** até a coexistência. Na integração: trocar `WHATSAPP_PHONE_NUMBER_ID`/token (e WABA/assinatura de webhook) pelos do número novo.
- **Limitação de modelo:** as sessões são chaveadas só pelo telefone do **cliente** (`sartec:{fone}`); não há "número do negócio". Dois números alimentando o mesmo CRM ao mesmo tempo misturariam conversas. Só vira problema se os dois ficarem ativos juntos; nesse caso, adicionar `channelNumberId` à sessão antes.

## 4. Retomada do CRM com coexistência — adaptações necessárias
Hoje `handleIncomingMessage` percorre `entry.changes[]` **sem olhar `change.field`** e só usa `value.statuses` e `value.messages`; eventos `smb_message_echoes`, `history`, `smb_app_state_sync` e `account_update` são **ignorados em silêncio** (nenhum erro, nenhum dado). Também **não há deduplicação de wamid** para mensagens comuns (só para cliques de botão): hoje uma reentrega da Meta duplicaria a mensagem; com coexistência isso passa a importar.

**Indispensável antes do onboarding de coexistência (não antes da ida ao App):**
1. **Deduplicação universal por `metaMessageId`** (mensagens, ecos, histórico), sob o lock da sessão, sem sobrescrever.
2. **`smb_message_echoes`** → anexar como mensagem de saída `sentByHuman:true`, `origin:"whatsapp_business_app"` (o mapper já reconhece), responsável "Aplicativo (equipe)"; **marca o atendimento como assumido por humano** (`handoffDone`, `aguardando_humano`) para o agente **não** responder por cima; não conta para a janela de 24h.
3. **`smb_app_state_sync`** → `upsertContact` (nome/telefone da agenda), com remoção tratada.
4. **`history`** (180 dias, 3 fases, por *threads*; mídia só nos últimos 14 dias; recusa devolve erro `2593109`): ingestão **idempotente**, mesclando por `metaMessageId`/data, **fora do funil** (não criar cartão "resolvido" para cada conversa antiga): gravar em namespace próprio `crm-history:{fone}` (não casa com `sartec:*`, logo não aparece em queue/sweep/metrics) e/ou direto no Supabase; sem alterar identidade de mensagens existentes.
5. **Runner único de sincronização** (`POST /{phone-id}/smb_app_data`: `smb_app_state_sync` e depois `history`) — **só pode ser feito uma vez e dentro de 24 h do onboarding** → ensaiar com dados sintéticos antes.
6. **Assinatura do webhook**: hoje `verifyMetaSignature` valida `X-Hub-Signature-256` com `META_APP_SECRET`. Se o onboarding for por provedor (BSP), confirmar como ele assina/reenvia e adaptar.
7. Seleção de assinatura (`history`, `smb_message_echoes`, `smb_app_state_sync`, `account_update`) e tratamento de `account_update` (`PARTNER_REMOVED`, `ACCOUNT_OFFBOARDED`, `PRIMARY_INACTIVITY`) com alerta.

**Continuidade dos atendimentos:** a janela de 24 h só abre para mensagens do cliente *depois* do onboarding; antes disso só template (`attendance_resume` já existe). A lógica atual (`windowExpiresAt`) já respeita isso. Respostas pelo App não têm janela nem custo de API.

**Pode ficar para depois:** guarda `channelMode`; `channelNumberId`; leitura do painel pelo Supabase; dual-write contínuo; cutover do painel.

## 5. Preparação — indispensável × pode esperar

| # | Item | Quando | Estado |
|---|---|---|---|
| 1 | Exportação dos abertos + despejo (script) | **antes da troca** | **pronto, testado (5 testes, só leitura); não executado** |
| 2 | Execução da exportação final + catch-up Supabase | véspera/dia da troca | aguarda autorização e data |
| 3 | Confirmar `pendentes=0` no cron na hora da troca | dia da troca | procedimento definido |
| 4 | Aviso à equipe (≥ 2 dias úteis) + treino do App | antes da troca | responsável do negócio |
| 5 | Dedupe universal + ecos + histórico + contatos + runner de sync (§4) | **antes da coexistência** (não da ida ao App) | a construir (~1 sprint curta; nada disso bloqueia a ida ao App) |
| 6 | Guarda `channelMode` + faixa no painel | recomendável | opcional |
| 7 | Tech Provider **ou** provedor com coexistência; assinatura/Embedded Signup | decisão do negócio, em paralelo | fora do código |

## 6. Retomada (resumo operacional)
1. Número no App em uso real → 2. onboarding de coexistência (Tech Provider/provedor) → 3. **com os adaptadores do §4 já em produção** → 4. rodar o sync (≤24h) → 5. conferir deduplicação e continuidade (amostra de conversas) → 6. reativar envio pelo painel (respeitando janela/templates) e o agente, com o responsável do negócio presente. Retorno seguro se falhar: desconectar pelo App (Configurações → Conta → Plataforma de negócios) — o número permanece no App; o CRM volta ao modo consulta.
