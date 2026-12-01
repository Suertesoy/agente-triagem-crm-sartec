# Agente conversacional V2

Este documento descreve o novo agente de atendimento, ainda não publicado. Ele substitui as frases prontas por respostas escritas pela IA, com o código controlando ações e limites. A arquitetura está isolada pela flag `AGENT_CONVERSATIONAL_V2`: **desligada, o comportamento anterior é idêntico** e serve de rollback sem deploy.

## 1. Princípio

| Quem | Responsável por |
|---|---|
| **IA** | Compreender a mensagem e o contexto, identificar intenção, perfil (PF/PJ) e categoria (cliente ou fornecedor), perceber sinais (frustração, mudança de assunto, urgência) e **redigir a resposta** |
| **Código** | Executar e **confirmar** as ações (encaminhar, destacar), decidir quando a IA pode falar (posse do atendimento), verificar a resposta contra fatos e ações executadas, persistir e auditar |

Textos literais restantes:
- botões PF/PJ, que são um componente interativo;
- templates aprovados pela Meta;
- fallbacks técnicos indispensáveis: API de IA indisponível e falha de transcrição de áudio;
- um literal de segurança, usado só quando a IA falha duas vezes na verificação. Ele só é enviado com encaminhamento gravado, então é sempre verdadeiro.

## 2. Arquivos

| Arquivo | Papel |
|---|---|
| `lib/agent/v2/knowledge.js` | Fatos oficiais da Sartec (ids) e extração de literais verificáveis (R$, %, telefone, link, horário) |
| `lib/agent/v2/prompt.js` | Prompt estático (seções 1–3), com cache |
| `lib/agent/v2/context.js` | Contexto dinâmico (seções 4–5): estado, ações executadas, ciclo atual com autoria, resumo dos ciclos anteriores |
| `lib/agent/v2/tool.js` | Ferramenta `registrar_turno` (schema estrito): intenção, perfil, categoria, sinais, ação, resposta, fatos usados, resumo interno, itens |
| `lib/agent/v2/engine.js` | Núcleo puro: `decideTurn`, `applyPolicy`, `finalizeReply`, `reviseReply` |
| `lib/agent/v2/guard.js` | Verificador da resposta |
| `lib/agent/v2/attendance.js` | Estado operacional derivado (posse do atendimento) |
| `lib/agent/v2/config.js` | Flags, modelo, esforço e preços de referência |
| `api/webhook.js` | `planConversationalTurnV2` / `applyConversationalTurnV2` e os desvios por flag |
| `api/agent-burst-sweep.js` | Fechamento de rajadas na V2: modelo fora do lock, aplicação dentro dele |
| `tools/agent-v2-lab/` | Simulador local e comparação de modelos (fora do deploy) |

## 3. Fluxo de um turno

1. A mensagem chega pelo webhook, com assinatura verificada e sem mudanças nessa parte.
2. Template de retomada, janela de 24h e retorno pós-resolução seguem como antes. Na V2, o retorno encaminhado e o botão PJ gravam o encaminhamento **antes** e a mensagem é escrita pela IA.
3. `shouldRespond`: com **atendente conduzindo**, nada é gerado. Nos outros estados, a IA lê o turno.
4. Turno agrupado (rajada) para PF antes do encaminhamento: igual ao anterior.
5. `planConversationalTurnV2`: estado do atendimento, contato, almoço PJ, contexto e chamada ao modelo.
6. `applyConversationalTurnV2`, sob o lock da sessão:
   1. Relê a posse gravada pelo painel, que escreve sem lock.
   2. Grava o que a IA leu: perfil, categoria, resumo interno, itens.
   3. `applyPolicy`: garantias do código (ver 5).
   4. **Executa e confirma a ação** (`commitHandoff(..., noMessage)`) ou destaca o card.
   5. Faz a extração de lista escolar (igual ao anterior).
   6. `finalizeReply`: revisão, verificação, no máximo uma regeneração por recusa e o literal de segurança.
   7. Se a posse mudou durante a geração, a resposta é descartada.
   8. Grava a resposta e o trace em `sartec:agentv2:trace:<tel>` (30 entradas, 7 dias).
7. Envio: `sendTextMessage` confere a posse **de novo** antes de chamar a Meta. Se um atendente assumiu, a resposta vira nota interna e não sai.

## 4. Atendimento humano (posse)

Não há estado novo no CRM: tudo é derivado dos campos existentes.

| Estado | Como é identificado | Comportamento |
|---|---|---|
| `triagem` | Sem encaminhamento | A IA conduz |
| `aguardando_atendente` | `handoffDone`, sem resposta humana no ciclo | Responde só quando agrega (pergunta, frustração, mudança de assunto). Complementos simples ficam em silêncio, e o código impõe 2 minutos entre respostas, salvo sinal forte. Reclamação de demora destaca o card |
| `atendente_conduzindo` | Posse fresca no painel (`activeAttendantAt` < 5 min) **ou** resposta humana no ciclo há menos de 30 min | **Nenhuma resposta automática pública**, e o modelo nem é chamado |
| `atendimento_pausado` | Houve resposta humana no ciclo, mas sem posse e sem resposta há 30 min ou mais | Fala só diante de frustração ou pergunta direta, sem falar pelo atendente |
| `resolvido` | `status = resolvido` | Fluxo de retorno pós-resolução |

**Corrida.** O painel grava a posse sem o lock da sessão. A V2 relê a posse antes de qualquer escrita, preserva o que o painel gravou, descarta a resposta se a assinatura de posse mudou e confere de novo imediatamente antes do envio.

**Janela residual:** o envio do painel (`api/send.js`) manda à Meta **antes** de gravar o histórico. Se um atendente enviar sem abrir a conversa e exatamente entre a última verificação e o envio da IA (milissegundos), as duas mensagens podem sair. Abrir a conversa (o fluxo normal) grava a posse na hora e fecha essa janela.

## 5. Garantias do código (`applyPolicy`)

**Antes do encaminhamento:**
- Encaminha quando a IA pede.
- Encaminha **sempre** para: fornecedor (`motivo=fornecedor`), pedido de humano, consulta de estoque ou preço, lista ou orçamento com itens, problema com pedido, reclamação, e compra PJ (`motivo=pj`).
- Rede de segurança: sinais de problema ou urgência no texto, e mídia ilegível.
- Se o código encaminhou sem a IA ter previsto, a resposta é **revisada** sabendo disso.

**Depois do encaminhamento:**
- "Encaminhar de novo" não muda nada.
- V2.1: frustração, reclamação do atendimento ou urgência **não** destacam mais o card. A ação `sinalizar_atencao` foi removida; a IA só responde quando agrega.

**Fornecedor:**
- É uma categoria independente de PF/PJ: `demandType = "fornecedor"` e `contactCategory = "fornecedor"`.
- Palavras como "compras" não o tornam PJ.
- Não há coluna nova no Kanban, só um rótulo no card.
- No Supabase, `demand_type` vira `outro` pelo mapeador, porque a restrição do schema não tem "fornecedor". O valor real fica no registro bruto. Incluir a categoria no schema exige uma migration, a autorizar.

## 6. Verificador (`guard.js`)

O verificador **não** depende só de palavras-chave. Ele tem quatro camadas:

1. **Literais rastreáveis.** Todo valor, percentual, telefone, link, horário ou número longo da resposta precisa existir nos fatos **citados** em `fatos_usados` ou no que foi escrito na conversa.
2. **Ações executadas.** A resposta só pode afirmar um encaminhamento que esteja gravado. Ofertas condicionais ("posso passar, se preferir") são permitidas. Avisar ou chamar uma pessoa específica nunca é permitido, nem citar o nome de um atendente.
3. **Coerência com a leitura da própria IA.** Para fornecedor, a resposta não pode pedir CNPJ, lista, orçamento ou cadastro. A resposta também não pode afirmar nem negar disponibilidade de estoque.
4. **Afirmações sem sustentação.** A IA não pode dizer que é humana, afirmar que a loja está aberta hoje ou agora, nem dizer que não conseguiu abrir um arquivo que foi lido.

**Limite:** o verificador não prova que cada frase é verdadeira. A qualidade é medida pela avaliação (seção 8) e pela revisão humana.

## 7. Contexto (correções da auditoria)

- Uma única mensagem de usuário, com rótulos de autoria: `Cliente`, `Assistente virtual`, `Atendente (nome)`, `[Sistema] template…`.
- Só o **ciclo atual** entra na íntegra. As "mensagens recebidas" nunca atravessam a fronteira do ciclo (caso Tintex: a pergunta antiga a "Pedro" não reaparece como nova).
- Ciclos anteriores entram como resumo (data, demanda, motivo, card e resumo interno) mais as 6 últimas falas.
- O contexto informa o estado real do atendimento, as ações **já executadas** (com quando) e os eventos do turno ("o cliente se identificou como Pessoa jurídica e o sistema encaminhou…").

## 8. Modelos, cache e custo

- **Modelo:** `claude-haiku-5-5` é o padrão (V2.1, escolha registrada pelo responsável). `claude-sonnet-5-5` continua aceito via `AGENT_V2_MODEL`.
- **Esforço:** `AGENT_V2_EFFORT`, padrão `low`.
- **Ferramenta:** `tool_choice: auto` com `strict: true`, porque o Sonnet 5.5 recusa uso forçado de ferramenta com erro 400.
- **Cache de prompt:** o breakpoint fica no fim do `system`, cobrindo ferramentas e prompt (cerca de 4 mil tokens). O mínimo para cache é 512 tokens no Haiku 5.5 e no Sonnet 5.5.
- O custo de cada chamada é calculado a partir de `usage` (entrada, saída, cache lido e gravado) e registrado no trace e no log `[AgentV2]`.

## 9. Laboratório (`tools/agent-v2-lab/`)

Roda o **pipeline real**: webhook, cron de rajadas, envio do painel, resolução e posse. O Redis fica em memória, o WhatsApp é interceptado e nada toca produção.

```bash
# simulador navegável — http://127.0.0.1:4320
ANTHROPIC_API_KEY=... node tools/agent-v2-lab/simulador.mjs
LAB_FAKE_MODEL=true node tools/agent-v2-lab/simulador.mjs      # ensaio sem custo

# comparação de modelos (cenários em scenarios.mjs)
node tools/agent-v2-lab/eval.mjs --estimate                    # estimativa, sem chamadas
node tools/agent-v2-lab/eval.mjs --dry-run                     # ensaio sem custo
ANTHROPIC_API_KEY=... node tools/agent-v2-lab/eval.mjs --run --max-cost 2
```

A comparação gera, em `tools/agent-v2-lab/out/`:
- `blind.md`: respostas lado a lado, sem identificar o modelo;
- `key.json`: quem é A e quem é B;
- `results.json`;
- `summary.md`.

O juiz automático (`--judge`, padrão `claude-opus-5-5`) é **complementar**: a revisão humana de `blind.md` decide.

## 10. Ativação (quando autorizada)

1. Escolher o modelo pela comparação e pela revisão humana.
2. Configurar na Vercel: `AGENT_V2_MODEL` e `AGENT_V2_EFFORT`. Manter `AGENT_V2_TRACE_CONTEXT` desligado em produção.
3. Ligar `AGENT_CONVERSATIONAL_V2=true` e acompanhar os logs `[AgentV2]` (ação, resposta, tokens, cache, latência, custo, fallback) e os traces.
4. **Rollback:** `AGENT_CONVERSATIONAL_V2=false`, com efeito no próximo cold start ou redeploy de variável. Nada precisa ser migrado.

## 11. Limitações conhecidas

- O modelo de extração de lista escolar continua `claude-haiku-4-5-20251001`, como antes. Está fora do escopo.
- A transcrição de áudio que falha mantém os textos técnicos atuais.
- A categoria "fornecedor" vai como `outro` no Supabase até uma migration autorizada.
- Há a janela residual de corrida descrita na seção 4.
- Não houve medição com modelos reais neste ambiente, porque não há credencial da Anthropic local. A comparação está pronta para rodar.

## 12. V2.1 — simplificação do CRM e briefing de atendimento

### 12.1 Cor do card

Não há mais cor manual: a bolinha e o menu Alta/Média/Baixa/Concluindo foram removidos, e `priorityManual` deixou de ser editável e de influenciar cor e ordem. O valor histórico continua gravado e não é apagado.

| Momento | Quem decide | Cor |
|---|---|---|
| Encaminhamento (V2) | A IA, **no mesmo turno** do Haiku (campo `cor_inicial` de `registrar_turno`, sem chamada extra). O código valida | branco (normal), amarelo (triagem incompleta), vermelho (insatisfação intensa e inequívoca) |
| Humano move o card | A etapa (`api/update-status.js` e `api/update-card.js`) | ver 12.2 |
| Novo ciclo (`cycleId` novo) | A cor do ciclo anterior deixa de valer | a IA classifica de novo no encaminhamento |

**Validação do vermelho** (`lib/agent/card-color.js`):
- exige um trecho **literal** (`evidencia`) de uma mensagem do cliente **deste ciclo**, com pelo menos 4 palavras e 18 letras;
- não aceita simples pedido de atendente;
- rejeita mensagem curta, emoji, pontuação, caixa alta isolada e ausência de resposta;
- quando é rejeitado, a cor vira branco, ou amarelo se a triagem estiver incompleta. O motivo fica em `cardColor.downgraded`.

**Precedência:**
1. Cor posta por humano neste ciclo. A IA não a sobrescreve.
2. Cor inicial da IA. É definida **uma vez** por ciclo.
3. Sem cor no ciclo: triagem incompleta fica amarelo; caso contrário, vale a cor da etapa atual (cobre cards antigos).

Uma cor de etapa só vale enquanto o card continua nela. Se uma reabertura devolve o card a "Novo" sem humano, ele volta a branco.

**Persistência:** o campo `session.cardColor` guarda `{ color, source: "ai"|"stage", stage?, cycleId, setAt, proposed?, downgraded?, model? }` no Redis. O Supabase guarda o mesmo valor no registro bruto (`unmappedFields`). `/api/queue` devolve `cardColor` já calculado (`resolveCardColor`), igual para todos os atendentes e no recarregamento. Durante uma movimentação ainda em gravação, o painel mostra a cor da etapa de destino.

**Nunca** usar a cor para escolher clientes para avaliação no Google: o pós-venda não lê `cardColor`.

### 12.2 Etapas reais e cores

| # | PF (chave → rótulo) | PJ (chave → rótulo) | Cor |
|---|---|---|---|
| 1 | `novo` → NOVO | `novo` → NOVO | branco |
| 2 | `em_atendimento` → EM ATENDIMENTO | `em_cotacao` → EM COTAÇÃO | branco |
| 3 | `orcamento_enviado` → ORÇAMENTO ENVIADO | `proposta_enviada` → PROPOSTA ENVIADA | amarelo |
| 4 | `confirmado` → PEDIDO APROVADO / SEPARAÇÃO | `confirmado` → PEDIDO APROVADO / SEPARAÇÃO | verde |
| 5 | `finalizado` → ENTREGA / RETIRADA | `entregue` → ENTREGA / RETIRADA | verde |
| — | `resolvido` → RESOLVIDOS | `resolvido` → RESOLVIDOS | visual próprio |

O mapeamento usa as chaves (`STAGE_COLORS`), nunca texto, posição ou rótulo. O painel tem uma cópia idêntica, conferida por teste.

### 12.3 Briefing do atendimento

O briefing substitui o "Resumo para o atendente", que deduzia "Pedido urgente", prazo e setor por expressões regulares e às vezes inventava dados.

**Fonte:** `lib/agent/briefing.js` monta as seções. `/api/conversation` devolve o campo `briefing` sem horário.

**Seções, na ordem:**
1. identificação;
2. perfil (PF/PJ, fornecedor, cliente recorrente quando houver);
3. pedido atual;
4. itens, com quantidades e características;
5. já informado;
6. pendências;
7. último atendimento relevante.

**Regras:**
- Seção vazia não aparece.
- Itens repetidos entre seções são removidos.
- Briefing de outro ciclo é ignorado.
- Não há alertas, classificação de sentimento nem "Atualizado há…". `session.briefing.updatedAt` existe só no backend.

**Atualização contínua:** a IA preenche `briefing` a cada turno, no mesmo `registrar_turno`. Um turno sem conteúdo novo não apaga o anterior. O chat redesenha o briefing a cada leitura, inclusive quando não chegou mensagem nova, e só se o conteúdo mudou.

**Abertura:**
- No desktop, fica sempre visível na coluna lateral.
- No celular e no PWA, abre no **primeiro acesso** ao atendimento (por conversa e ciclo) e depois fica recolhido, disponível pelo título.

### 12.4 Card

- Sem a bolinha de cor e sem o título "Cliente:". O nome é o título do card, com até 2 linhas; sem nome real, aparece o telefone (que não é gravado como nome).
- Os selos (motivo, retorno, triagem) ficam numa linha própria abaixo do nome.
- Sem a engrenagem de classificações. As categorias existentes, inclusive as personalizadas, continuam no seletor do card; nada foi apagado ou renomeado.
- Sem destaque automático por urgência: o selo "Urgente", o prefixo "urgente:" e o "Pedido urgente" dos detalhes do card foram removidos. O motivo e a prioridade continuam gravados como dados.

### 12.5 Pendente de especificação

O complemento cita decisões de V2.1 que **não constam** deste repositório nem das mensagens recebidas: a política de entrega e o calendário de feriados. Elas não foram implementadas. O agente continua dizendo que não sabe o dia nem se é feriado.
