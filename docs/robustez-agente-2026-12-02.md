# Robustez do agente de triagem — A1, B1, A2, B2 (02/12/2026)

Origem: casos Isabelle Coiado (lock indisponível, mensagens perdidas) e Priscila Aurelio (`max_tokens`, `sem_decisao`).
Base: `main` em `1814527` (inclui a PR #10). Branch local `fix/agente-robustez-mensagens`, **4 commits independentes**, nada publicado.

| Etapa | Commit | Problema | Prioridade |
|---|---|---|---|
| A1 | `bc6df22` | mensagem do cliente só era gravada sob o lock; lock indisponível = mensagem perdida + "erro técnico" | P0 |
| B1 | `a167454` | `MAX_OUTPUT_TOKENS=2048`; decisão truncada aceita; retry sem limite explícito | P0 |
| A2 | `c60b9ce` | IA e extração de lista dentro do lock; PJ sem agrupamento; mídia não registrada como pendente | P1 |
| B2 | `c7e83e3` | lista escolar: 1 arquivo, JSON truncável, sem regra de riscados, decisão gastando saída | P1 |

---

## A1 — recebimento durável, deduplicação atômica, retomada

**O que mudou**
- `lib/inbox.js` (novo): `recordInbound` grava o payload da Meta com `SET NX` **antes** de processar e de responder 200; posse por mensagem (`SET NX EX 90`); conclusão registrada **antes** de apagar o payload; `failInbound` conta tentativas e, ao esgotar (6), arquiva em `sartec:inbox:dead` **sem apagar**.
- `api/webhook.js`: o corpo do loop de mensagens virou `processInboundMessage` (idempotente). `receiveMessageDurably` grava → processa → conclui. Recebimento não gravado ⇒ **HTTP 500** (a Meta reentrega). `addMessage` ignora o mesmo `wamid` do cliente e só completa a mídia faltante.
- Lock indisponível **não** vira "erro técnico": `recoverFromAgentError` lança `DeferredProcessingError`; a mensagem fica pendente; retomada imediata (2 tentativas, 1,5 s e 3,5 s) e depois pela varredura (`recoverInboundMessages`, a cada passada do cron).
- Duplicado só é descartado quando a **conclusão** está registrada; pendente com posse expirada é **retomado**.

**Arquivos**: `lib/inbox.js`, `api/webhook.js`, `api/agent-burst-sweep.js`, `tests/inbox-durable.test.js` (14), `tests/agent-handoff-flows.test.js` (1 teste atualizado), `package.json`.

**Critérios de aceite (atendidos)**: 20 entregas simultâneas do mesmo wamid ⇒ 1 única "new"; 8 instâncias processando ⇒ 1 execução; queda após persistir ⇒ retomada sem duplicar; posse expirada ⇒ retomada; liberação de posse de outro dono ⇒ sem efeito; Redis fora ao gravar ⇒ 500; 4 textos simultâneos ⇒ nenhum perdido.

**Riscos**: (1) mensagem sem `id` mantém o comportamento antigo; (2) após 6 tentativas a mensagem fica em `sartec:inbox:dead` — **não há alarme ainda** (só log `[Inbox]` e contador no heartbeat do sweep); (3) nova chave de Redis por mensagem (TTL 7 dias; payload apagado na conclusão).

## B1 — integridade das decisões

**O que mudou**
- Limite de saída **4096** (`AGENT_V2_MAX_OUTPUT_TOKENS`, 1024–16000). Fundamento: no trace de 01–02/12, p50=1.126 e p99=2.006 tokens de saída; 22/96 turnos (23%) terminavam em `max_tokens` com 2048.
- `validateTurnResponse`: `stop_reason=max_tokens` **nunca** é válido; todo o schema é exigido (campo ausente = corte; vazio legítimo = presente); enums e tipos conferidos. `parseTurn` só roda depois.
- `callValidatedTurn`: no máximo **1 retry com `tool_choice` forçado**; orçamento por turno: 4 chamadas, 40 s, US$ 0,03. Núcleo puro: a tentativa descartada não tem efeito. `refusal` não é repetido.
- Sweep: decisão inválida = falha **temporária** (turno refeito, até 3 passadas); só então o encaminhamento de segurança.
- Trace por chamada: `stopReason`, `blockTypes`, `textChars`, `maxTokens`, `forcedTool`, `retryReason`, `valid`, `invalidReason`, `missing` (nomes de campos) — **sem conteúdo**.

**Arquivos**: `lib/agent/v2/engine.js`, `lib/agent/v2/tool.js`, `api/webhook.js`, `api/agent-burst-sweep.js`, `tests/agent-v2-integridade.test.js` (19), `tests/helpers/v2-fixtures.js`, fixtures de 4 arquivos de teste existentes (decisões completas).

**Aceite (atendido)**: cortada na 1ª e válida na 2ª ⇒ usa a 2ª (forçada); cortada nas duas ⇒ **nenhuma resposta nem handoff**, turno refeito e depois sai normal (caso Priscila reproduzido); limites de tempo, custo e chamadas; trace sem conteúdo.

**Riscos**: o limite maior aumenta o pior caso de uma chamada (~20 s a 190 tok/s); mitigado pelo orçamento de 40 s. Não confirmado: o que consumiu os 2.048 tokens nos casos sem decisão (texto livre antes da ferramenta × raciocínio × `itens` longo) — o trace agora registra `blockTypes`/`textChars`; a avaliação paga (`scripts/eval-b2-paid.mjs`) responde isso.

## A2 — IA fora do lock, debounce de PJ, mídia pendente

**O que mudou**
- Nenhuma chamada ao modelo sob o lock (V2): o turno é **agendado** (imediato quando há gatilho ou ação do sistema) e fechado fora do lock. Política, resposta verificada (`finalizeReply`) e extração de lista passaram para o **plano**; sob o lock só se grava (e tudo é descartado se o turno ficou obsoleto).
- **PJ agrupa**: debounce ~3 s, renovado por fragmento, teto 20 s (`AGENT_BURST_PJ_QUIET_MS`/`_MAX_MS`).
- **Latência real**: o cron roda de 1 em 1 min (2 passadas, 0 s e 30 s) — esperar por ele daria 30–60 s. O fechamento é feito pela própria invocação da **última** mensagem (`closeBurstInline`); o cron é a rede de segurança. Medido em teste: resposta 3.031 ms após a mensagem (modelo instantâneo). PF não mudou (15 s de pausa + cron).
- Mídia: o registro durável marca a mensagem (inclusive foto) como **pendente antes do download/R2**; enquanto houver pendente do telefone o turno **não fecha** e um resultado em geração é **descartado**. `holdBurstForIncomingMedia` (dependia do lock) foi removido. Falha de mídia preserva referência (id Meta, tipo, legenda, nome) e motivo; download com nova tentativa curta.
- Pedido explícito de humano com a IA indisponível/sem decisão: encaminha pelo **gatilho determinístico** (texto aprovado), sem "problema técnico".

**Arquivos**: `api/webhook.js`, `api/agent-burst-sweep.js`, `lib/agent-burst.js`, `lib/inbox.js`, `tests/a2-fora-do-lock.test.js` (11), `tests/agent-v2-webhook.test.js` (1 contrato atualizado).

**Aceite (atendido)**: toda chamada ao modelo com o lock livre; durante a geração outra mensagem grava; caso Isabelle (4 textos PJ simultâneos) ⇒ 4 gravados, 1 turno, 1 resposta, nenhum erro técnico; mídia pendente ⇒ nenhuma chamada ao modelo; mensagem nova/atendente humano durante a geração ⇒ nada sai, nenhum handoff, nenhuma mudança comercial; falha de mídia ⇒ referência preservada.

**Riscos**: (1) o modo **legado** (flag V2 desligada) não foi alterado — ainda chama o modelo sob o lock; (2) `refreshBriefingSilentV2` (desligado por padrão) ainda chama o modelo sob o lock; (3) o fechamento inline mantém a invocação viva por até ~25 s (limite da função: 60 s); (4) entre a aplicação e o envio ainda existe uma janela mínima (a verificação de posse no envio é mantida).

## B2 — listas escolares

**O que mudou**
- `lib/school-list/extraction.js`: ferramenta `registrar_lista` com `tool_choice` forçado, **uma chamada por arquivo** (em paralelo, até 5), **40 itens por chamada** com continuação por âncora (até 4), validação de `stop_reason` e schema, limites de custo (US$ 0,10) e tempo (45 s). Resposta cortada/inválida **nunca** vira lista completa (`incompleta`/`falhou`).
- **Itens riscados**: `situacao` ativo | riscado | incerto. A instrução do cliente é detectada pelo modelo **e** por código (`detectIgnoreStruckInstruction`). Riscado + pedido ⇒ **cancelado** (fora da cotação ativa); riscado sem pedido ou incerto ⇒ **pendência de confirmação** (nada decidido sozinho). Nada é convertido, agrupado ou inventado.
- `lib/school-list/apply.js`: consolidação **por arquivo** (reprocessar substitui; arquivo novo acrescenta), rastreabilidade (arquivo/ordem), `briefing.itens` ativo/cancelado, pendências, `schoolList.excludedItems/pendingConfirmation/byFile/extraction`.
- Prompt **v2.1.3**: a decisão não transcreve lista em foto/PDF (saída curta); o sistema extrai à parte.

**Arquivos**: `lib/school-list/extraction.js`, `lib/school-list/apply.js`, `api/webhook.js`, `lib/agent/v2/prompt.js`, `tests/b2-listas-escolares.test.js` (16), `scripts/eval-b2-paid.mjs`, `scripts/eval-b2-make-lists.py`.

**Aceite (atendido offline)**: 2 imagens + legenda "itens riscados não precisam ser considerados" ⇒ riscados cancelados, ativos na cotação, decisão com as duas imagens e a instrução; riscado sem pedido ⇒ confirmação; lista de 65 itens ⇒ continuação sem duplicar; resposta cortada ⇒ incompleta (confiança baixa + pendência, nenhum item parcial); 2 PDFs com produtos em comum ⇒ preservados por lista; reprocessar ⇒ sem duplicar.

**Riscos / pendências**: (1) **avaliação paga não executada**: a chave no `.env.local` está em branco e a regra do projeto é você defini-la no terminal (custo real: US$ 0,00) — script pronto, estimativa ~US$ 0,15; (2) **não há regras codificadas no repositório** para conversões de unidade, itens agrupados, materiais específicos e produtos fora da cotação — o extrator transcreve literalmente e nunca converte/agrupa; se essas regras existem em outro lugar, precisam ser fornecidas; (3) texto livre sem arquivo ainda usa o extrator anterior (JSON, 1.200 tokens); (4) acima de 5 arquivos nada é anexado e a conversa vai à equipe (limite anterior mantido); (5) o painel ainda não exibe `excludedItems`/`pendingConfirmation` (estão em `schoolList` e nas pendências do briefing).

### Teste preexistente (`parseSiteSchoolList`)
`tests/v212-refinamentos.test.js` extrai funções do `painel/index.html` procurando `"\n}\n"`; no checkout Windows (CRLF) não casa. É **parser do painel** para mensagens `[SITE_LISTA_ESCOLAR]` — sem relação com a extração de imagens/PDF do servidor. Não foi alterado (só a asserção da versão do prompt).

---

## Recuperação dos casos (somente leitura — proposta, sem alterar históricos)

| Caso | Perdido | Disponível | Recuperável |
|---|---|---|---|
| Isabelle (02/12 18:45 UTC) | 3 textos | os 3 textos nos logs `[Msg]`; o histórico já tem as dimensões (reenviadas pelo cliente às 18:48) e não tem a descrição de capacidade | descrição da capacidade, **só dos logs** (sem wamid) |
| PDFs 5512…239 (01/12) | 2 PDFs de 4 | arquivos **estão no R2** (upload ok nos logs): `media/5512982231239/202612/1946182929697656.pdf` e `…/3436701309835765.pdf` | referência ao arquivo; wamid não está nos logs |
| Kit Costura (02/12 19:57) | 1 texto (uma URL de divulgação) | texto nos logs; contato com aparência de spam/divulgação | nada a recuperar |

Proposta pontual (nada executado): script com `--dry-run` por padrão que, sob lock e idempotente, (a) acrescenta ao histórico do cliente uma **nota interna** com a descrição da capacidade, marcada `recoveredFromLogs` e com o horário do log; (b) cria as duas entradas de documento com `mediaStorageKey` existente (conferido por HEAD no R2), `recovered: true` e sem `metaMessageId`; (c) não mexe em estágio, prioridade, handoff nem janela. Aprovação necessária antes de executar.
