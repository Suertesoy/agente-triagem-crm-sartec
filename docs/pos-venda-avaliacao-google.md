# Pós-venda manual: solicitação de avaliação no Google

**Status:** implementado localmente na branch `feature/pos-venda-avaliacao-google`. Não há commit, push nem deploy. O envio real está **desligado**.

**Depende do Gate G** (`persistFeedbackRecord`, ainda não commitado). A integração precisa seguir esta ordem: primeiro o Gate G, depois o pós-venda.

## 1. O que faz

Depois que um atendimento é resolvido, o CRM identifica sozinho a oportunidade. O envio é sempre manual: o atendente clica em **Solicitar avaliação**, confere a prévia e confirma em **Enviar template**. Não há cron, disparo automático nem envio em massa.

## 2. Arquitetura (reaproveita os Gates 1 e 1.1)

| Peça | Onde | Retenção | Papel |
|---|---|---|---|
| `sartec:feedback:<resolutionId>` | registro do Gate 1 + sub-objeto `reviewRequest` | 365 dias | Estado da solicitação daquela resolução. Gravado por `persistFeedbackRecord` (dual-write → `crm_feedback`). |
| `session.postSaleFeedback` | espelho na sessão | sessão | `review`, `contactBlock` e `contactPref`, lidos pelo polling sem consulta extra ao Redis. |
| `sartec:postsale:feedback:<tel>` | estado do contato | intervalo + 1 dia | Última tentativa (`lastAttempt`). Reserva e bloqueio temporal **por contato**. |
| `sartec:postsale:feedback:pref:<tel>` | preferência do contato | **sem TTL** | Recusa de avaliações e autorização para avaliação e pós-venda, com histórico. |
| `sartec:postsale:feedback:msg:<msgId>` | índice da mensagem | 365 dias | Correlação dos callbacks `msgId → resolutionId/attemptId`. |
| `sartec:postsale:feedback:stash:<msgId>` | callback antecipado | 1 hora | Status que chegou antes da finalização do envio. |

Todas essas chaves contêm `:feedback:`, por isso ficam fora da fila, das conversas, das métricas, do sweep e da exportação. Nenhuma começa com `sartec:feedback:`, por isso ficam fora do migrador do Gate F.

**Código:**
- `lib/post-sale/review-request.js`: regras puras.
- `lib/post-sale/review-service.js`: estado, lock e Meta.
- `api/post-sale.js`: endpoint.
- Ganchos em `resolve.js`, `queue.js`, `conversation.js` e `webhook.js`.
- Interface em `painel/index.html`.

## 3. Elegibilidade (regra aprovada)

Um atendimento só é elegível quando, cumulativamente:

- está **resolvido**;
- houve **interação legítima:** `handoffDone` + ao menos uma mensagem de atendente (`sentByHuman`) **no ciclo atual**. A etapa `finalizado`/`entregue` sozinha **não** basta, porque é só um movimento do card no painel (`update-status.js`) e não comprova atendimento;
- não há solicitação aceita, em andamento ou indeterminada para a resolução;
- o contato não está bloqueado (seção 5);
- não há **recusa** registrada nem **autorização de marketing revogada**;
- há **autorização registrada para pedidos de avaliação e mensagens de pós-venda** (seção 6);
- a configuração está liberada (seção 9).

A oportunidade fica **pendente imediatamente após a resolução elegível** (regra de 30/11/2026): não há espera. O agendamento do Gate 1 (próximo dia útil às 10h de São Paulo, `scheduledAt` e o ZSET `sartec:feedback:due`) continua sendo gravado para outros tipos de feedback, mas não condiciona o pós-venda. Registros e marcadores antigos com `state/status = "scheduled"` e prazo futuro são lidos como pendentes, sem migration. Depois de resolver pelo chat, o painel relê a fila na hora; o polling normal cobre os demais atendentes.

## 4. Estados

| Estado | Significado | Interface |
|---|---|---|
| `not_eligible` + `reason` | `cooldown` · `in_flight` · `pending_attempt` · `restriction` · `opt_out` · `marketing_revoked` | Aviso neutro no chat; nada no card |
| `scheduled` | Legado: a visão não emite mais (ver seção 3) | — |
| `pending` | Resolução elegível, sem pedido feito | ★ "Pós-venda pendente" e entra no filtro. Sem autorização registrada, `canSend=false` / `reason=consent_missing` |
| `sending` | Reservado; envio em curso | "Enviando avaliação…" |
| `requested` | **Aceito pela Meta**. Não significa entregue nem avaliado | ✓ "Avaliação solicitada" + status de entrega |
| `failed` | Falha confirmada, classificada (seção 7) | ⚠ "Falha no envio da avaliação"; "Tentar novamente" só quando `actionable` |
| `unknown` | Sem confirmação da Meta | ⚠ "Envio não confirmado". Bloqueado, sem botões |
| `dismissed` | Dispensado por motivo operacional (lista fechada) | Aviso neutro |

O servidor calcula `view.actionable`: há resolução elegível sem pedido feito (com ou sem autorização registrada; sem ela o envio fica bloqueado e a ação disponível é registrar a autorização), **ou** houve falha com nova tentativa já permitida. O filtro "Pós-venda pendente (N)" e o botão de nova tentativa usam só esse campo; o painel não decide nada.

## 5. Bloqueio por contato, idempotência e concorrência

- Toda transição acontece sob `withSessionLock(phone)`, o mesmo lock de webhook, resolve e send.
- **Reserva dupla antes da Meta**, gravada no mesmo lock:
  - `reviewRequest.state = "sending"` + `attemptId` no registro da resolução;
  - `lastAttempt = sending` no estado do contato.
- Outra resolução do **mesmo telefone** recebe `contact_in_flight`, mesmo com outro `resolutionId`. Teste R4: uma única chamada à Meta.
- **Bloqueio do contato** a partir de `lastAttempt`, contado pelo intervalo configurado (padrão 90 dias):
  - `requested` → `cooldown`;
  - `sending` envelhecido / `unknown` → `pending_attempt` (pode ter sido enviada; nunca liberado por conferência subjetiva);
  - falha de categoria `meta_restriction` → `restriction`, sem liberação automática.
- **Prioridade da fonte:** o servidor sempre relê o estado do contato e a preferência. Se o espelho estiver defasado, ele é corrigido, e o envio nunca é liberado a partir do espelho.
- **Tela antiga:** um `resolutionId` diferente do atual recebe `stale_resolution`.

## 6. Preferência do contato e autorização do cliente

**Recusa de avaliações** (`reviewOptOut`):
- É registrada ao dispensar com o motivo "cliente pediu para não receber solicitações de avaliação", ou pela ação `preference` / `review_opt_out`.
- **Não expira** e não depende do intervalo de 90 dias.
- Sobrevive a novas resoluções e à expiração da sessão.

**Autorização para avaliação e pós-venda** (`marketingConsent`, escopo `review_post_sale`):
- O template é da categoria Marketing na Meta, mas a autorização exigida é **específica**: receber pedidos de avaliação e mensagens de pós-venda da Sartec. **Não** se exige aceite amplo de campanhas promocionais, e esta autorização também não o concede.
- **Contatos históricos não têm autorização presumida.** Nenhum registro é criado automaticamente; a autorização precisa ser registrada caso a caso.
- Nesta versão o registro é **somente manual**, feito pelo atendente no painel, com evidência e trilha de auditoria. A coleta pelo site e pelo agente de atendimento fica para uma etapa futura (não implementada).
- A política da Meta (página "Get opt-in for WhatsApp", atualizada em 16/06/2026) exige opt-in que deixe claro que a pessoa aceita receber mensagens da empresa nomeada. **Ter sido atendido não é autorização.**
- O CRM só envia com autorização **registrada**. O registro exige:
  - a origem: `whatsapp_conversation`, `in_person` ou `signup_form`;
  - a evidência (obrigatória para `whatsapp_conversation`);
  - a confirmação explícita do atendente de que foi o próprio cliente.
- O registro guarda data, nome declarado e `sessionRef`.
- Recusa informada pela Meta (`131050`) → `marketingConsent = revoked` (origem `meta_131050`), sem prazo.

**Como registrar uma mudança manifestada pelo cliente:**
1. No chat, a seção "Pós-venda" oferece "Cliente mudou de ideia" (para recusa) ou "Registrar nova autorização" (para revogação).
2. Pelo endpoint: `POST /api/post-sale { action:"preference", phone, change, source?, note, confirmed:true }`. Os valores de `change` são `review_opt_out`, `review_opt_in`, `consent_granted` e `consent_revoked`.
3. Cada mudança é anexada a `pref.history` (até 50 entradas), com data, origem, nota, nome declarado e ator. O evento `post_sale_contact_preference` também vai para a trilha da sessão.

**Retenção e exclusão:** a preferência fica sem TTL até ser alterada. Num pedido de exclusão de dados, `eraseContactPostSaleData(redis, phone)` remove o estado do contato e a preferência. O registro de feedback segue a retenção do Gate 1 (365 dias). Ainda não existe um fluxo de exclusão no CRM que chame essa função.

## 7. Classificação das falhas da Meta

Fonte: documentação de códigos de erro do WhatsApp, atualizada em 24/11/2026.

| Categoria | Códigos | Nova tentativa | Efeito no contato |
|---|---|---|---|
| `temporary` | 1, 2, 4, 130429, 131000, 131016, 131056, 131057, HTTP 429 | após 15 min (manual) | nenhum |
| `configuration` | 0, 3, 10, 100, 190, 200–299, 131005, 131008, 131009, 131037, 131042, 131045, 133010, 135000 | após 60 min (manual), depois de corrigir | nenhum |
| `template` | 132000, 132001, 132005, 132007, 132012, 132015, 132016 | após 60 min (manual), depois de corrigir | nenhum |
| `meta_restriction` | **131049**, 131066, 131048, 131064, 368, 131031, 130497, 130472 | **nunca** | **bloqueia** pelo intervalo |
| `recipient_refusal` | **131050**, 130403 | **nunca** | 131050 → autorização **revogada** (permanente) |
| `recipient_unreachable` | 131026, 131021 | nunca nesta resolução | nenhum |
| `definitive` | demais 4xx com corpo de erro | nunca | nenhum |
| indeterminado | timeout, rede, 5xx, 4xx sem corpo | nunca (bloqueado) | `pending_attempt` |

Sobre os dois códigos pedidos na revisão, segundo a documentação da Meta:
- **131049:** a mensagem de marketing não foi entregue "para manter um engajamento saudável". A Meta diz que é possível tentar mais tarde, sem garantia de entrega, e **não impõe prazo**. O bloqueio do contato por 90 dias (o intervalo de `GOOGLE_REVIEW_COOLDOWN_DAYS`), sem nova tentativa automática ou manual, é uma **decisão de produto da Sartec**, aprovada em 30/11/2026 por ser conservadora com a qualidade do número. **Não é um prazo obrigatório da Meta.**
- **131050:** o destinatário parou de receber marketing da empresa. A orientação da Meta é **não tentar de novo**.

A mesma classificação vale para falhas síncronas e para status `failed` em callbacks. Uma falha de entrega só libera o contato quando a categoria não bloqueia.

## 8. Callbacks e recuperação

**Correlação:**
- Primária: o índice durável `msg:<msgId>`, gravado **logo após o aceite**, antes da finalização.
- Secundária: `lastAttempt.messageId`.
- O registro só é atualizado se `attemptId` e `metaMessageId` baterem. Callbacks de tentativas ou resoluções antigas nunca tocam a solicitação mais recente, o estado do contato nem o espelho da sessão atual.

**Casos tratados:**
- **Callback antes da finalização:** é guardado em `stash` e aplicado pela finalização. O `sartec:pending_status` genérico também é lido.
- **Callback após falha de persistência:** se a reserva já envelheceu, um `sent`/`delivered`/`read` correlacionado pelo índice prova o envio. O registro vira `requested`, com reconciliação `source: meta_callback`, e uma entrada é adicionada ao histórico.
- **Callback após o fim do intervalo:** correlaciona pelo índice e não recria uma chave de contato vencida.
- **Duplicado ou fora de ordem:** o ranking `accepted < sent < failed < delivered < read` impede que um status rebaixe outro mais avançado.

## 9. Flags (matriz testada)

| `POST_SALE_REVIEW_UI` | `POST_SALE_REVIEW_ENABLED` | Resultado |
|---|---|---|
| off | off | Tudo oculto; o endpoint recusa todas as ações (`ui_disabled`) |
| on | off | Interface visível (homologação); prévia, dispensa e preferência permitidas; envio recusado (`review_disabled`) |
| on | on | Completo (ainda exige template, URL e autorização do cliente) |
| off | on | **Inconsistente → tudo desligado** (`ui_disabled` + aviso no log) |

O endpoint sempre exige `withAuth`. Os callbacks continuam sendo processados com qualquer combinação, para não perder estados de envios já feitos.

Outras variáveis:
- `TEMPLATE_GOOGLE_REVIEW_NAME` (`sartec_avaliacao_google_v1`)
- `GOOGLE_REVIEW_URL` (`https://g.page/sartecpapelaria/review`; só na prévia, porque o botão tem URL estática e não leva parâmetro)
- `GOOGLE_REVIEW_COOLDOWN_DAYS` (90)
- `TEMPLATE_LANGUAGE_CODE` (`pt_BR`)

## 10. Resultado indeterminado

O app WhatsApp Business não garante mostrar mensagens enviadas pela API, então **não existe fonte operacional confiável para provar que uma mensagem não saiu**. Por isso:

- `unknown` fica bloqueado, inclusive para novas resoluções do contato (`pending_attempt`), até o fim do intervalo;
- a única via automática de resolução é o callback da Meta correlacionado pelo índice;
- a conferência manual só aceita `outcome:"sent"`, exige evidência e nunca libera um envio. Ela fica registrada em `reviewRequest.reconciliations[]` com origem, nota, nome declarado e ator, e gera o evento `post_sale_review_reconciled`. A interface não oferece "não foi enviada".

**Orientação ao atendente:** não reenviar e não pedir a avaliação por outro canal.

## 11. Ativação controlada

1. Integrar primeiro o Gate G e depois o pós-venda (patches e ordem em `revisao-pos-venda-2026-11-30/`, fora do repositório).
2. Confirmar na Meta que o template está aprovado e que o corpo é idêntico a `REVIEW_TEMPLATE_TEXT`.
3. Registrar manualmente, no painel, as autorizações dadas pelos clientes (processo aprovado em 30/11/2026). Sem autorização registrada nada é enviado.
4. Homologar com `POST_SALE_REVIEW_UI=true` e `POST_SALE_REVIEW_ENABLED=false`.
5. Com autorização explícita, ligar `POST_SALE_REVIEW_ENABLED=true`. Primeiro envio para um número interno com autorização registrada, conferindo o histórico, o callback e os logs `[post-sale]`.

## 12. Desativação e rollback

- **Desligar:** `POST_SALE_REVIEW_UI=false` (isso também bloqueia o envio) e redeploy. Os dados permanecem no Redis e são inofensivos.
- **Rollback de código:** promover o deploy anterior. As chaves temporárias expiram sozinhas. A preferência e o índice permanecem, e o código antigo não os lê.
- **Supabase:** nenhuma migration. `crm_feedback.status` é texto livre e `legacy_feedback` guarda o registro inteiro. A preferência e o estado do contato **ainda não** são espelhados no Supabase; isso exigiria tabela nova e fica para uma etapa futura autorizada.

**Validação com o dual-write ligado** (`tests/post-sale-dual-write.test.js`, ambiente simulado): criação do feedback, reserva `sending` comitada antes da chamada à Meta, aceite simulado, estado final em Redis e no Supabase falso, status de entrega, falha do Supabase com recibo preservado e reconciliação pelo drain, falha do commit Lua com fallback para SET simples, ordem das revisões (recibo antigo vira `stale_ignored`), compatibilidade do mapper em todos os estados e prevenção de duplicidade. O Redis continua sendo a fonte de verdade; nenhuma etapa da migração é ativada.

## 13. Limitações conhecidas

- **Nome do atendente:** é declarado (senha compartilhada). O ator auditável é o `sessionRef`.
- **Feriados:** o agendamento não os considera; herda o comportamento do Gate 1.
- **Evento `user_preferences` da Meta (limitação atual):** o app não está inscrito nesse evento e o CRM não tem código que o trate. Não há processamento sem validação: todo POST do webhook passa pela verificação de `X-Hub-Signature-256` sobre o corpo cru antes de qualquer leitura. Consequência: se o cliente bloquear ou voltar a aceitar mensagens de marketing direto no WhatsApp, o CRM não fica sabendo. A recusa só chega pelo erro `131050` num envio, e uma nova aceitação precisa ser registrada manualmente pela equipe. Integração com esse evento fica para uma etapa futura.
- **Resoluções substituídas:** deixam registros `scheduled` antigos. Para métricas, considere só a resolução vigente de cada ciclo.
