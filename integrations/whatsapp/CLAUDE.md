# CLAUDE.md — Integração `whatsapp-stay`

Fork da integração oficial `whatsapp` do Botpress, mantido pela Stay e publicado como integração
privada do workspace (`@stay/whatsapp-stay`). Mantém todo o comportamento original e adiciona capacidades
de produto (WhatsApp Flows, BSUID) e integração com o **Darwin** (forwarding de eventos).

## 🌐 Este repositório é público

Qualquer pessoa lê o que entra aqui: código, testes, docs, mensagens de commit e título, descrição
e comentários de PR. Escreva só o que pode ser **público**; o que é sigiloso da Stay fica no Linear,
e aqui entra apenas a referência à task (ex.: `FOU-1510`). É sigiloso:

- **Segredos e acessos:** chaves, tokens, senhas e o valor de qualquer secret. Aqui entra só o nome do secret.
- **Identificadores de ambiente:** IDs de workspace, bot e projeto de nuvem, URLs e hosts internos.
- **Dados de pessoas:** telefone, nome, BSUID, wamid e conteúdo de mensagem reais. Em teste e exemplo, use valores fictícios.
- **Números da operação e do negócio:** volumes, métricas de produção, clientes e detalhes de incidente.

Na dúvida se algo pode ser público, pergunte ao dev antes de escrever.

## 🚨 Deploy real só com autorização explícita do dev, a cada deploy

Publicar uma versão é irreversível (não há *unpublish*) e afeta o workspace inteiro.
Edite, rode checks, build e `bp deploy --dryRun` à vontade. Para `bp deploy` sem `--dryRun`,
pare e peça autorização ao dev para **aquele** deploy; uma autorização anterior não vale para o próximo.

## O que este fork adiciona (mapa)

| Capability | Onde | Detalhe |
|---|---|---|
| Action `startFlow` (WhatsApp Flows) | [`src/actions/start-flow.ts`](src/actions/start-flow.ts) | [README §1](README.md#1-action-startflow--envio-de-whatsapp-flows) |
| Identidade por **BSUID** | [`src/misc/bsuid-extraction.ts`](src/misc/bsuid-extraction.ts), [`identifier-decision.ts`](src/misc/identifier-decision.ts) | [README §2](README.md#2-suporte-a-bsuid-business-scoped-user-id) |
| Forwarding p/ **Darwin** (inbound/outbound/status) | [`src/misc/darwin-inbound-forwarding.ts`](src/misc/darwin-inbound-forwarding.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#forwarding-para-o-darwin) |
| Publicação no **darwin-conversation** (antes do Darwin, mesmos eventos) | [`src/misc/conversation-forwarding.ts`](src/misc/conversation-forwarding.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#os-dois-destinos-darwin-conversation-e-darwin-fou-1333) |
| Handoff de conversa com o **Darwin** (action `delegateToDarwin`, rota `POST /handoff`, tags `handoffOwner`/`handoffResult`, devolução por mensagem injetada) | [`src/misc/darwin-handoff.ts`](src/misc/darwin-handoff.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#handoff-de-conversa-com-o-darwin) |
| Feature toggle via **Statsig** | [`src/misc/feature-toggle.ts`](src/misc/feature-toggle.ts), [`statsig.ts`](src/misc/statsig.ts) | [docs/stay-customizations.md](docs/stay-customizations.md#feature-toggle-statsig) |

Os forwarders são plugados nos handlers de `src/webhook/handlers/` (entrada dos eventos da Meta).
`integration.definition.ts` é a fonte da verdade do contrato: versão, config, secrets e schemas.
O que não está no mapa vem do upstream `botpress/botpress`: mantenha-o igual ao upstream.

## Como fazer alterações

1. Ache o arquivo pelo mapa. Mexeu em forwarding, toggle ou identidade? Leia antes
   [docs/stay-customizations.md](docs/stay-customizations.md): ele tem os invariantes (best-effort, fail-safe).
2. Siga o estilo do entorno. Todo código Stay leva **teste** vitest ao lado (`*.test.ts`).
3. Terminado quando `pnpm run test`, `check:type`, `check:bplint` e `build` passam no diretório da integração.
4. Secret novo ou alterado: declare em `integration.definition.ts`, documente no README e mantenha o valor
   **pequeno** (veja [Limite de tamanho dos secrets](README.md#limite-de-tamanho-dos-secrets)).

### Convenções

- Versão segue o README: **patch** para correção sem mudança de contrato, **minor** para capacidade nova retrocompatível (action, evento, tag ou secret novos), **major** só para quebra de contrato (remover ou mudar action/event/config existente).
- Toda customização Stay fica isolada em módulo próprio em `src/misc/` e é plugada nos handlers; o código herdado fica como no upstream.
- Forwarding é **best-effort**: falha vira log, e o hot path do bot segue.
- A publicação no darwin-conversation roda antes da entrega ao Darwin e nunca a impede nem a repete. Ela só acontece quando o Darwin recebe (gate `botpress-whatsapp-events-forwarding` + secrets do Darwin) e a gate própria `botpress-whatsapp-conversation-forwarding` está ligada. Ela só loga falhas: o sucesso se confere nos logs do Cloud Run `darwin-conversation`.

## Deploy, upgrade e rollback

Siga o runbook do **[README → "Deploy de uma nova versão"](README.md#deploy-de-uma-nova-versão)**, ou a skill
[`whatsapp-stay-deploy`](../../.claude/skills/whatsapp-stay-deploy/SKILL.md), que embute o pedido de autorização.
Leia no README, antes de agir:

- **Deploy com secret novo ou maior:** [Limite de tamanho dos secrets](README.md#limite-de-tamanho-dos-secrets). Um secret grande demais publica uma versão quebrada (502 sem log, mascarado como `already exists`).
- **Trocar a versão de um bot, inclusive para voltar:** [§9 Rollback](README.md#9-rollback). Rollback é para frente (revert + bump + upgrade); downgrade ou reinstalação no Studio apaga a conexão com a Meta.
