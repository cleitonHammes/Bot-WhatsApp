# YouTube Família Bot (WhatsApp + Baileys + Gemini + SQLite)

Bot leve em Node.js para gerenciar o rateio mensal do **YouTube Família** em um grupo específico do WhatsApp, com leitura automática de comprovantes Pix via **Google Gemini** e cobrança mensal automática.

## Estrutura do projeto

- `index.js` — Conexão com o WhatsApp via `@whiskeysockets/baileys` (QR Code ou Pairing Code), sincronização de participantes do grupo e comandos (`!status`, `!pagar`, `!resumo`).
- `database.js` — Persistência em SQLite com `better-sqlite3` (`members` e `payments`, com trava de unicidade para `transaction_id` e `(member_jid, month)`).
- `validator.js` — Extração estruturada de comprovantes Pix (`{ valor, data, destinatario, id_transacao }`) via `@google/genai` e validação contra `.env` e SQLite.
- `scheduler.js` — Agendamento mensal com `node-cron` que marca (`@membro`) no grupo apenas quem está pendente no mês atual.
- `.env.example` — Modelo de variáveis de ambiente.

## Instalação

```bash
npm install
cp .env.example .env
```

> **Nota (npm 12+):** caso o npm bloqueie o script de compilação nativa do `better-sqlite3`, execute:
> ```bash
> npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3
> ```

## Configuração (`.env`)

Preencha as variáveis principais no `.env`:

| Variável | Descrição |
|---|---|
| `PIX_KEY` | Chave Pix informada nos comandos `!status` e na cobrança automática |
| `EXPECTED_AMOUNT` | Valor mínimo da cota mensal (ex: `10.50`) |
| `RECIPIENT_NAME` | Nome do favorecido esperado no comprovante Pix |
| `GROUP_JID` | JID do grupo alvo (ex: `120363012345678901@g.us`) |
| `ADMIN_JID` | JID do administrador autorizado a executar `!resumo` (ex: `5511999999999@s.whatsapp.net`) |
| `GEMINI_API_KEY` | Chave de API do Google Gemini |

### Conexão: QR Code ou Pairing Code

- **QR Code (padrão):** deixe `PAIRING_PHONE=` vazio e escaneie o QR exibido no terminal.
- **Pairing Code:** defina `PAIRING_PHONE=5511999999999` (DDI + DDD + número, apenas dígitos) e digite o código de 8 caracteres exibido no terminal em *WhatsApp > Aparelhos conectados > Conectar com número de telefone*.

### Descobrindo o `GROUP_JID`

Se você ainda não sabe o JID do grupo, deixe `GROUP_JID=` vazio, inicie o bot (`npm start`) e envie qualquer mensagem no grupo — o bot imprimirá o JID no console.

## Comandos no grupo

- `!status` — Consulta o mês atual no SQLite e informa se você está **Pago** ou **Pendente** (exibindo a chave Pix e o valor da cota).
- `!mes <mês> [ano]` — Consulta o status de um mês específico (aceita nome completo como `agosto`/`março`, abreviação como `ago`, ou número como `08`/`8`; se o ano for omitido, usa o ano atual).
- `!pagar` *(enviado como legenda da foto do comprovante Pix, ou respondendo à foto)* — Lê a imagem com o Gemini, valida valor, destinatário e unicidade do `id_transacao`, registra o pagamento no SQLite e reage com ✅.
- `!resumo` *(somente `ADMIN_JID`)* — Lista todos os membros ativos do grupo indicando quem pagou e quem está pendente no mês atual.

## Execução e testes

```bash
# Rodar o bot
npm start

# Rodar testes automatizados
npm test
```
