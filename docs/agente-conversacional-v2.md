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
- Frustração, reclamação do atendimento ou urgência destacam o card (prioridade alta e evento `attention_requested`).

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

- **Candidatos:** `claude-haiku-5-5` e `claude-sonnet-5-5`, via `AGENT_V2_MODEL`. O padrão do código é `claude-sonnet-5-5`; a escolha final depende da comparação.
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
