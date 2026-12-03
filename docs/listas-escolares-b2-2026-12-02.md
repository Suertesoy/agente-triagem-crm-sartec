# Listas escolares (B2) — entrega 2, sobre a entrega de estabilidade (02/12/2026)

Branch `entrega/2-listas` = `entrega/1-estabilidade` + o diff do B2. **Não publicada.** Depende da entrega 1 (usa o plano fora do lock, o prazo por invocação e o recebimento durável).

## Regras de interpretação — o que foi verificado
Procurei no projeto (docs, `ESTADO.md`, prompts, `revisao-agente-2026-11-30/`, conhecimento do V2 e código): **só há**
`como_vendemos` ("papel sulfite em resma de 100, resma de 500 ou caixa") e o catálogo (mochilas e estojos fazem parte). As regras abaixo
**não estavam codificadas em lugar nenhum**; foram implementadas a partir da sua lista:

| Regra | Onde fica |
|---|---|
| Não alterar quantidades e unidades; não converter pacote de 500 folhas em menores | prompt da extração (regras 1) + schema (`quantidade`: "nunca converter") — a leitura grava o texto literal |
| `sulfitão` ≠ `sulfite` | regra 2 + campo `duvida`; os dois ficam como itens distintos, com confirmação pendente |
| Conjuntos/estojos/kits: cada material contido identificado individualmente | regra 3: o conjunto (`categoria`) **e** cada material com `grupo` |
| Mochilas e estojos sempre identificados, mesmo fora da cotação | `categoria` mochila/estojo; a leitura fiel (`byFile[…].fieis`) nunca perde isso |
| Não inventar marca, modelo, tamanho, quantidade, equivalência | regra 4 |
| Itens riscados conforme a instrução do cliente | regra 5 + detecção por código; riscado+pedido = fora da cotação; sem pedido/incerto = confirmação |
| Ambiguidades para confirmação | `duvida` ⇒ `pendingConfirmation` + pendência no briefing |

**Extração fiel × regras comerciais** são módulos separados: `lib/school-list/extraction.js` só lê; `lib/school-list/commercial.js` decide o que entra na cotação e o motivo
(`riscado_a_pedido`, `politica_comercial`, `riscado_sem_instrucao`, `leitura_incerta`, `ambiguidade`). **Política comercial (confirmada em 03/12/2026):** mochilas e estojos ficam **fora da cotação automática** de listas escolares. Continuam identificados na extração, com quantidade, descrição original, categoria e o motivo (`politica_comercial`, exibido como "fora da cotação por política comercial"), e **não** entram nos totais. Não vira "cancelado" (isso é só para riscado a pedido do cliente). A regra vale **somente** para itens lidos de uma lista escolar: um **pedido direto** de mochila ou estojo (fora desse contexto) não passa pela extração e não é afetado — há teste disso. Configurável sem deploy: `SCHOOL_LIST_EXCLUDE_CATEGORIES="mochila,estojo"` (padrão); definida como vazia (`""`) desliga a exclusão. Os **materiais descritos dentro** de um estojo/conjunto seguem identificados individualmente e na cotação (confirmado em 03/12/2026: a exclusão vale para a mochila e o estojo, não para os materiais contidos). Se houver ambiguidade sobre um conjunto indivisível, o conjunto recebe `duvida` e vira pendência de confirmação com o cliente.

## Mais de 5 arquivos (comportamento exato)
- **Antes (main/entrega 1):** com >5 arquivos nada era anexado à IA e a conversa ia para a equipe como `midia_nao_interpretada`. Nenhum arquivo era descartado — todos ficavam na conversa (R2/histórico) —, mas **nenhum era lido**.
- **Agora:** todos continuam na conversa; a **decisão** recebe os 5 primeiros (≤10 MB); a **extração** lê todos (até 20, ≤40 MB no total) em **lotes de 5**, na ordem de chegada, em paralelo dentro do lote e em sequência entre lotes, com a origem (`arquivo`, `posição`) em cada item. O que passar de 20 (ou não puder ser lido) fica **sinalizado** na conversa e como pendência — a extração **nunca** vira "completa" nesse caso. Arquivo ilegível não derruba os demais.

## Listas extensas (continuação)
Cada chamada devolve ≤40 itens **numerados por posição**; a continuação pede "a partir da posição N". Deduplicação **exata por posição** (produto repetido legitimamente em outra página não se perde), detecção de **lacuna** (item omitido ⇒ incompleta) e de ordem inválida; até 6 chamadas por arquivo (~240 itens). Testado com 45, 85 e 125 itens, sobreposição, omissão, corte em qualquer página e esgotamento. Lista só por **texto** usa o mesmo extrator (sem o limite de 1.200 tokens).

## Painel
Seção "Lista escolar transcrita": **Itens da cotação (N)** (únicos nos totais e nos "N itens" do card), **Fora da cotação (N)** (recolhido, riscado, com o motivo), **A confirmar com o cliente (N)**. O card do Kanban **não mudou** (sem aumento de densidade). Validado em desktop (1440 px) e PWA mobile (390 px) com dados fictícios.

## Avaliação paga (Anthropic) — NÃO executada
Sem credencial disponível (a chave do `.env.local` está em branco e a regra do projeto é você defini-la no terminal), **nenhuma chamada paga foi feita (custo real: US$ 0,00)**. Não há resultados reais de precisão/custo/tokens/latência — apenas estimativas, que não substituem medição. `scripts/eval-b2-paid.mjs` está pronto (teto US$ 0,45; `--dry` valida sem rede): cenários A–F (pequena, média, 70 e **120 itens**, múltiplas imagens e PDF, riscados **com e sem** instrução, instrução em mensagem separada, unidades/sulfitão, conjuntos, truncamento controlado com recuperação) e o caso Priscila antes/depois.
```
$env:ANTHROPIC_API_KEY="..."      # no SEU terminal
python scripts/eval-b2-make-lists.py tmp-eval-lists
node scripts/eval-b2-paid.mjs tmp-eval-lists
```

## Testes
Entrega 2: 1.095 testes, 1.094 passam (única falha: `v212`, preexistente/intermitente no Windows por CRLF). B2: 30 testes (inclui 45/85/125 itens, 12 e 25 arquivos, texto longo, política comercial, conjuntos, sulfitão, integração pelo sweep com 2 e 7 imagens).
