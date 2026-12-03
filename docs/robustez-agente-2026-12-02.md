# Robustez do agente de triagem — entrega 1 (estabilidade): A1, B1, A2 + endurecimento (02/12/2026)

Origem: dois casos reais de 02/12/2026 — o cliente A (lock indisponível, mensagens perdidas) e o cliente B (`max_tokens`, `sem_decisao`). Os nomes e telefones foram removidos do repositório (higienização de 03/12/2026).
Base: `main` em `1814527` (inclui a PR #10 — falha de template). **Não publicada.** Esta entrega NÃO contém a nova leitura de listas
escolares (B2), que vai numa segunda entrega (`docs/listas-escolares-b2-2026-12-02.md`).

## O que a entrega contém

| Etapa | Problema | Correção |
|---|---|---|
| A1 | mensagem só era gravada sob o lock; lock indisponível = mensagem perdida + "erro técnico" | recebimento **durável** (`lib/inbox.js`): gravação atômica antes de processar e de confirmar à Meta; posse por mensagem; dedupe por `wamid`; retomada pelo cron |
| B1 | `MAX_OUTPUT_TOKENS=2048`; decisão cortada aceita; retry sem limite | 4096; `stop_reason=max_tokens` e schema incompleto nunca valem; 1 retry com `tool_choice` forçado dentro de um orçamento |
| A2 | IA e extração dentro do lock; PJ sem agrupamento; mídia não marcada como pendente | nenhuma chamada de IA sob o lock (V2); PJ ~3 s de debounce; mídia pendente adia o turno; resultado em geração é descartado se ficou obsoleto |
| Endurecimento | (pedidos da revisão) | ver abaixo |

## Endurecimento pós-revisão

**Mensagens que esgotam as tentativas (6) — recuperáveis, vinculadas e VISÍVEIS**
- O payload fica preservado (7 dias) em `sartec:inbox:msg:<wamid>`, vinculado ao telefone (`sartec:inbox:phone:<telefone>`), e entra em `sartec:inbox:dead`.
- `GET /api/inbox` (alertas) e `GET /api/inbox?phone=` (conteúdo); `POST /api/inbox {action:"retry", id}` reabre e incorpora a mensagem **agora**.
- `/api/queue` devolve `inboxAlerts`; `/api/conversation` devolve `inboxPending`.
- Painel: **banner** de pendência de processamento (some com a conversa aberta, para não cobrir o cabeçalho no celular), **faixa dentro da conversa** com o conteúdo e o botão "Reprocessar", e, para contato **sem conversa aberta**, o conteúdo no próprio banner. Texto e cor próprios — **não se confunde com falha de entrega de template** (PR #10; testado: `templateFailureActive` segue independente).
- Só alerta o que exige atenção: esgotada ou pendente há mais de 120 s (processamento normal não gera aviso).

**Atomicidade e idempotência**
- Persistência inicial e conclusão são **uma operação Lua** cada (payload + pendentes + índices por telefone), sem SADDs soltos: uma queda no meio não deixa mensagem fora da varredura.
- A resposta é gravada no histórico **antes** do envio. Uma retomada/reentrega de mensagem **já respondida** não reprocessa (`inboundAlreadyAnswered`), e o sweep não gera turno sem mensagem pendente do cliente (`nothing_to_answer`).
- Janelas de interrupção (política: **no máximo uma resposta**):
  - queda **depois do envio**, antes de gravar a conclusão ⇒ nenhuma segunda resposta (testado com falha injetada na conclusão + reentrega + cron);
  - queda **antes do envio** (resposta já gravada, ainda não enviada) ⇒ a resposta **não é reenviada** (não há como distinguir de "enviada sem vínculo do ID Meta" sem consultar a Meta). **Risco residual**, anterior a esta entrega.

## Execução serverless (Vercel, `maxDuration` 60 s)
- `lib/deadline.js`: **um prazo por invocação** (52 s) para `api/webhook.js` e `api/agent-burst-sweep.js` (a segunda passada do sweep, em t=30 s, só abre o que cabe). Cada chamada ao modelo limita o próprio timeout ao que resta; sem tempo útil (<6 s) não chama; o **retry** só começa com ≥15 s; a revisão de resposta idem; o fechamento inline do debounce só começa com ≥20 s.
- O orçamento de 40 s (`TURN_LIMITS.maxTotalMs`) continua valendo **por turno** (decisão + retry + revisões), e agora é limitado também pelo prazo da invocação. Ao esgotar, **nada é aplicado nem enviado**: o turno fica pendente e o cron refaz (`BurstSweep … tentativa n/3`).
- Testado: instância encerrada **durante o debounce** ⇒ a mensagem está gravada e o cron responde **uma vez**; **durante a chamada ao modelo** ⇒ nada aplicado/enviado, o cron refaz e responde **uma vez**; prazo esgotado no sweep ⇒ a próxima invocação responde uma vez.
- `api/inbox.js` com `maxDuration` 60 (pode processar uma mensagem).
- Latência medida do debounce de PJ: **3.031 ms** (modelo instantâneo no teste); PF inalterado (15 s de pausa + cron).

## Flags em produção (02/12/2026)
As variáveis de comportamento da Vercel são do tipo **Sensitive** (não legíveis). Evidência: logs `[AgentV2]` em produção (V2 **ligado**, modelo `claude-haiku-5-5`); nenhum trace `briefing_silencioso` nos 96 turnos retidos (briefing silencioso **desligado**, como decidido em 01/12). Não definidas (valores padrão): `AGENT_V2_MAX_OUTPUT_TOKENS` (=4096), `AGENT_BURST_PJ_QUIET_MS` (=3000), `AGENT_BURST_PJ_MAX_MS` (=20000), `AGENT_BURST_INLINE_MAX_MS`, `INBOX_*`, `AGENT_V2_EFFORT` (=low), `AGENT_BURST_*`.
Os caminhos **legado** (V2 desligada) e **briefing silencioso** continuam chamando a IA sob o lock: ao subir, o webhook agora registra `[Config] ⚠️ …` se algum deles estiver ligado.

## Recuperação dos atendimentos anteriores
`scripts/recover-lost-inbound.mjs` (dry-run, sem modo de aplicação) recebe os casos por `--plan <arquivo.json>` **fora do repositório** (modelo fictício em `docs/examples/recovery-plan.example.json`); o script recusa `--plan`/`--out` dentro do repositório.
- **Cliente A**: 1 nota interna (capacidade 15 L/7 kg) com o horário original do log; **aplicada e verificada em 03/12/2026** (idempotente, backup e auditoria no Redis). A segunda mensagem (quantidade) não foi recuperada, por decisão.
- **2 PDFs de outro cliente** (01/12): entradas de documento com `mediaStorageKey` no R2, sem `metaMessageId`. O upload foi confirmado nos logs; **a recuperação segue pendente** até verificar a existência e a integridade dos objetos no R2 (credenciais de leitura do R2 são Sensitive na Vercel). Não criar endpoint público ou permanente para isso.
- **Kit Costura**: não recuperar (URL de divulgação), sem justificativa operacional.

## Testes
Entrega 1: 1.067 testes, todos passam na rodada final (intermitente, preexistente: `v212-refinamentos` (preexistente: o teste procura `"\n}\n"` no painel e não casa com CRLF no Windows). Novos: A1 14 + 11, B1 19, A2 11, serverless 8. `check:crm-foundation` passa.

## Risco residual: resposta registrada no histórico, instância interrompida antes do envio à Meta
**Situação.** A resposta é gravada no histórico (sem `metaMessageId`) e só depois enviada; o ID da Meta é ligado à mensagem depois. Se a instância cair entre a gravação e o envio, a resposta **existe no CRM e nunca chegou ao cliente**. Uma retomada não a reenvia (política: no máximo uma vez), porque "gravada e não enviada" é indistinguível de "enviada, ID não vinculado" sem consultar a Meta.

**Como o CRM a representa hoje (verificado em `formatDeliveryStatus`, `painel/index.html`).** Sem `deliveryStatus` e sem `metaMessageId` o painel **não mostra selo algum** — nunca "✓ Enviado", "Entregue" ou "Lida". O balão aparece, porém, sem indicação de que o envio não foi confirmado; o atendente pode supor que chegou. **Falha de envio explícita** (Meta responde erro) já gera o evento `message_send_failed`.

**Proposta (não implementada nesta entrega, sem regressão crítica):**
1. **Selo "⚠️ Envio não confirmado"** para mensagem do assistente sem `metaMessageId`/`deliveryStatus` com mais de ~2 min (só visual, sem mudar dado).
2. **Marcador de envio** `pendente → enviando → enviado` gravado junto da resposta: o cron reenvia **só** "pendente" (nunca chegou a tentar); "enviando" antigo = **incerto** → alerta ao atendente, **sem reenvio automático**.
3. Contador/alerta de respostas incertas no heartbeat do sweep.

## Retenção de 7 dias
- Mensagem **em tentativa** só vive minutos (esgota em ≤6 tentativas), então nunca chega a 7 dias pendente.
- Mensagem **esgotada** teria expirado em 7 dias **sem aviso**: corrigido nesta entrega — fica **90 dias** (mesma retenção da sessão), continua no alerta do painel e, se expirar mesmo assim, o log registra `[Inbox] ⚠️ mensagem esgotada EXPIROU sem ser tratada`. O marcador de "concluída" (dedupe) segue em 7 dias (janela de reentrega da Meta).

## Estratégia de publicação
A entrega 1 contém **somente** A1, B1, A2 e o endurecimento: nenhum arquivo, import ou teste referencia a leitura de listas (verificado). Depende só da `main` atual. O B2 está em `entrega/2-listas`, que é exatamente esta entrega + o diff do B2 (verificado). Ordem recomendada: **publicar a entrega 1 → observar → publicar a entrega 2**.
