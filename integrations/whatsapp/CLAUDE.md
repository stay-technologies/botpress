# CLAUDE.md — Integração `whatsapp-stay`

Fork **privado** da integração oficial `whatsapp` do Botpress, mantido pela Stay
(`@stay/whatsapp-stay`). Mantém todo o comportamento original e adiciona capacidades
de produto (WhatsApp Flows, BSUID) e integração com o **Darwin** (forwarding de eventos).

Este arquivo é um **índice**. O detalhe vive nos docs/arquivos linkados — abra o que for relevant à sua tarefa.

## 🚨 Regra de ouro: NUNCA faça deploy sem permissão explícita do dev

Publicar uma versão é irreversível (não há *unpublish*) e afeta o workspace inteiro.
Você pode editar, buildar, rodar checks e até `--dryRun`. **Deploy real (`bp deploy` sem `--dryRun`)
exige autorização explícita do dev, para cada deploy.** Autorização anterior não vale para o próximo.

## O que este fork adiciona (mapa)

| Capability | Onde | Detalhe |
|---|---|---|
| Action `startFlow` (WhatsApp Flows) | [`src/actions/start-flow.ts`](src/actions/start-flow.ts) | [README §1](README.md#1-action-startflow--envio-de-whatsapp-flows) |
| Identidade por **BSUID** | [`src/misc/bsuid-extraction.ts`](src/misc/bsuid-extraction.ts), [`identifier-decision.ts`](src/misc/identifier-decision.ts) | [README §2](README.md#2-suporte-a-bsuid-business-scoped-user-id) |
| Forwarding p/ **Darwin** (inbound/outbound/status) | [`src/misc/darwin-inbound-forwarding.ts`](src/misc/darwin-inbound-forwarding.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#forwarding-para-o-darwin) |
| Publicação no **darwin-conversation** (antes do Darwin, mesmos eventos) | [`src/misc/conversation-forwarding.ts`](src/misc/conversation-forwarding.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#os-dois-destinos-darwin-conversation-e-darwin-fou-1333) |
| Handoff de conversa com o **Darwin** (action `delegateToDarwin`, rota `POST /handoff`, tags `handoffOwner`/`handoffResult`, devolução por mensagem injetada) | [`src/misc/darwin-handoff.ts`](src/misc/darwin-handoff.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#handoff-de-conversa-com-o-darwin) |
| Feature toggle via **Statsig** | [`src/misc/feature-toggle.ts`](src/misc/feature-toggle.ts), [`statsig.ts`](src/misc/statsig.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#feature-toggle-statsig) |

Arquitetura das customizações Stay: **[docs/stay-customizations.md](docs/stay-customizations.md)**.
Tudo que não estiver listado aqui vem do upstream `botpress/botpress` — evite divergir sem motivo.

## Estrutura

- `src/actions/` — actions expostas ao bot (inclui `start-flow.ts`).
- `src/channels/` — renderização de mensagens de saída por tipo.
- `src/webhook/handlers/` — entrada dos eventos do Meta (`messages`, `echo`, `status`, `oauth`, `sandbox`). **Pontos onde o forwarding p/ Darwin está plugado.**
- `src/misc/` — utilidades + módulos Stay (BSUID, Darwin, Statsig).
- `integration.definition.ts` — nome, versão, config, **secrets** e schemas. Fonte da verdade do contrato.

## Como fazer alterações

1. Descubra o arquivo pelo mapa acima. Se mexe em forwarding/toggle/identidade, **leia [docs/stay-customizations.md](docs/stay-customizations.md) antes** — há invariantes (best-effort, fail-safe) que precisam ser preservados.
2. Escreva o código seguindo o estilo do entorno. Custom sempre com **teste** (`*.test.ts` ao lado — vitest).
3. Rode localmente, do diretório da integração:
   ```bash
   cd integrations/whatsapp
   pnpm run test          # vitest
   pnpm run check:type    # tsc --noEmit
   pnpm run check:bplint  # bp lint
   pnpm run build         # bp add -y && bp build
   ```
4. Secret novo? Declare em `integration.definition.ts` (bloco `secrets`) e documente no README + no comando de deploy.
5. Regras de teste (do CLAUDE global): **adicionar** testes/asserções é livre; **modificar/remover** setup ou asserções existentes exige autorização do dev.

### Convenções

- Não quebrar o contrato do upstream sem necessidade. Versão segue o README: **patch** para correção sem mudança de contrato, **minor** para capacidade nova retrocompatível (action, evento, tag ou secret novos), **major** só para quebra de contrato (remover ou mudar action/event/config existente).
- Toda customização Stay fica isolada em módulo próprio em `src/misc/` e é plugada nos handlers — não espalhe lógica Stay dentro do código herdado.
- Forwarding é **best-effort**: nunca lançar para o hot path do bot.
- A publicação no darwin-conversation roda antes da entrega ao Darwin e nunca a impede nem a repete. Ela só acontece quando o Darwin recebe (gate `botpress-whatsapp-events-forwarding` + secrets do Darwin) e a gate própria `botpress-whatsapp-conversation-forwarding` está ligada.

## Como fazer o deploy

Runbook completo (pré-requisitos, login, bump, dry-run, deploy, upgrade dos bots, rollback):
**[README.md → "Deploy de uma nova versão"](README.md#deploy-de-uma-nova-versão)**.

Fluxo guiado e com o *gate* de permissão embutido: skill **[`whatsapp-stay-deploy`](../../.claude/skills/whatsapp-stay-deploy/SKILL.md)**.

Resumo (o detalhe está no README — não pule etapas):

1. Bump da versão em `integration.definition.ts` (SemVer).
2. `check:type` + `check:bplint` + `test` verdes → `pnpm run build`.
3. `bp profiles active` → confirme o **workspace correto**.
4. `bp deploy --dryRun --visibility private -y --secrets ...` → precisa passar.
5. **PARE e peça autorização explícita ao dev.**
6. Só então `bp deploy --visibility private -y --secrets <reais>`.
7. Avise os donos dos bots (upgrade não é automático).

> Deploy publica no **workspace**, não nos bots. Cada bot faz upgrade manual da versão.

### ⚠️ Voltar a versão ou reinstalar no bot apaga a conexão com a Meta

Voltar a integração para uma versão anterior no bot (Studio) ou reinstalá-la **apaga a configuração de conexão com a Meta**: Verify Token, Access Token, Client Secret e WABA ID. A integração fica `enabled=false` e `registration_failed`, e todo envio ao WhatsApp falha com 502. Em 11/12/2026, no rollback 1.8.0 → 1.7.0, o "Stay Chatbot" ficou sem enviar até a configuração ser preenchida de novo.

**Sem os quatro valores à mão, não volte a versão no Studio.** Faça o rollback para frente: reverta na `master` os commits da versão com problema (`git revert`), suba a versão (bump de patch, por exemplo 1.8.0 → 1.8.1), publique pelo runbook e faça o upgrade do bot para ela. O código volta a ser o da versão anterior e a configuração do bot fica como está.

Se for mesmo voltar a versão ou reinstalar no Studio, tenha os quatro valores à mão, para colar logo depois:

| Campo | Onde fica na Meta |
|---|---|
| Access Token | Configurações do negócio → Usuários do sistema → gerar novo token (`whatsapp_business_messaging`, `whatsapp_business_management`) |
| Client Secret | developers.facebook.com → app → Configurações do app → Básico → Chave secreta do app |
| WABA ID | app → WhatsApp → Configuração da API |
| Verify Token | qualquer texto novo; o webhook da Meta não precisa ser reverificado, porque a URL do webhook do bot não muda |

Os snapshots de versão do bot não guardam essa configuração. Depois de publicar, confira em `GET /v1/admin/bots/{id}` que a integração está `enabled=true` e `status=registered`, com a configuração preenchida.

### ⚠️ Secret grande demais quebra a versão, e o erro vem mascarado

O valor dos secrets tem um limite de tamanho na plataforma. Acima dele, o Botpress grava a versão mas não instala a função: toda chamada dá 502 e a integração não escreve **nenhuma** linha de log (nem "Whatsapp Registration"). Em 11/12/2026 a 1.8.0 saiu assim, com a chave JSON completa da service account (2.331 bytes) em `CONVERSATION_PUBSUB_CREDENTIAL`.

- **O limite exato não é conhecido.** Com os outros 17 secrets como estavam, 1.916 bytes passou e 2.331 não. A folga é de no máximo ~415 bytes; um secret novo ou maior pode estourar de novo.
- **`CONVERSATION_PUBSUB_CREDENTIAL` leva só os quatro campos que o código lê**, não a chave inteira:
  ```bash
  jq -c '{project_id,client_email,private_key,private_key_id}' <arquivo-da-chave>.json
  ```
- **Como o erro aparece.** Na criação da versão, a CLI repete a chamada depois do erro 5xx e termina com `version "X" already exists`: a versão existe, mas está quebrada. No redeploy da mesma versão, aparece `Could not update integration ... An unknown API error occurred`.
- **Como confirmar e corrigir.** Faça o redeploy da mesma versão (integração privada aceita sobrescrever) com o secret suspeito menor. Sem `--secrets`, `bp deploy -y` mantém os valores já gravados. Depois confira que o webhook do bot deixou de responder 502.
