# YouTube Família Bot (WhatsApp + Baileys + Gemini + Turso)

Bot leve em Node.js para gerenciar o rateio mensal do **YouTube Família** em um grupo específico do WhatsApp, com leitura automática de comprovantes Pix via **Google Gemini**, cobrança mensal automática e persistência 100% em nuvem no **Turso (libSQL)** (pronto para Render/Koyeb).

## Estrutura do projeto

- `index.js` — Conexão com o WhatsApp via `@whiskeysockets/baileys` (QR Code ou Pairing Code), servidor HTTP nativo de health check (`PORT || 3000`), sincronização de participantes do grupo e comandos (`!ajuda`, `!pix`, `!status`, `!mes`, `!pagar`, `!resumo`).
- `database.js` — Persistência em nuvem no Turso com `@libsql/client` (`members` e `payments`, com trava de unicidade para `transaction_id` e `(member_jid, month_year)`).
- `turso-auth.js` — Implementação customizada `useTursoAuthState` que armazena credenciais e chaves da sessão do Baileys na tabela `baileys_auth` no Turso (com `BufferJSON`), eliminando a dependência de disco local.
- `validator.js` — Extração estruturada de comprovantes Pix (`{ valor, data, destinatario, id_transacao }`) via `@google/genai` e validação contra `.env` e Turso.
- `scheduler.js` — Agendamento mensal com `node-cron` que marca (`@membro`) no grupo apenas quem está pendente no mês atual.
- `.env.example` — Modelo de variáveis de ambiente.

## Instalação

```bash
npm install
cp .env.example .env
```

## Configuração (`.env`)

Preencha as variáveis principais no `.env` (ou nas Environment Variables do Render/Koyeb):

| Variável | Descrição |
|---|---|
| `TURSO_URL` | URL do banco Turso (ex: `libsql://seu-banco.turso.io`) |
| `TURSO_AUTH_TOKEN` | Token de autenticação do banco Turso |
| `PIX_KEY` | Chave Pix informada nos comandos `!status` e na cobrança automática |
| `EXPECTED_AMOUNT` | Valor mínimo da cota mensal (ex: `10.50`) |
| `RECIPIENT_NAME` | Nome do favorecido esperado no comprovante Pix |
| `GROUP_JID` | JID do grupo alvo (ex: `120363012345678901@g.us`) |
| `ADMIN_JID` | JID do administrador autorizado a executar `!resumo` (ex: `5511999999999@s.whatsapp.net`) |
| `GEMINI_API_KEY` | Chave de API do Google Gemini |
| `PORT` | Porta do servidor HTTP de health check (padrão `3000`, responde `200 OK` em qualquer rota) |
| `EXPORT_TOKEN` | Token secreto para baixar a planilha em `GET /exportar-csv?token=SEU_TOKEN` |

### Conexão: QR Code ou Pairing Code

- **QR Code (padrão):** deixe `PAIRING_PHONE=` vazio e escaneie o QR exibido nos logs.
- **Pairing Code (recomendado na nuvem):** defina `PAIRING_PHONE=5511999999999` (DDI + DDD + número, apenas dígitos) e digite o código de 8 caracteres exibido nos logs em *WhatsApp > Aparelhos conectados > Conectar com número de telefone*.

### Descobrindo o `GROUP_JID`

Se você ainda não sabe o JID do grupo, deixe `GROUP_JID=` vazio, inicie o bot (`npm start`) e envie qualquer mensagem no grupo — o bot imprimirá o JID no console.

## Comandos no grupo

- `!ajuda` — Exibe a lista completa de comandos disponíveis do bot e como utilizá-los.
- `!pix` — Envia apenas a chave Pix limpa (sem texto adicional nem formatação) para copiar direto.
- `!status` — Consulta o mês atual no Turso e informa se você está **Pago** ou **Pendente** (exibindo a chave Pix e o valor da cota).
- `!mes <mês> [ano]` — Consulta o status de um mês específico (aceita nome completo como `agosto`/`março`, abreviação como `ago`, ou número como `08`/`8`; se o ano for omitido, usa o ano atual).
- `!pagar` *(enviado como legenda da foto do comprovante Pix, ou respondendo à foto)* — Lê a imagem com o Gemini, valida valor, destinatário e unicidade do `id_transacao`, registra o pagamento no Turso e reage com ✅.
- `!resumo` *(somente `ADMIN_JID`)* — Lista todos os membros ativos do grupo indicando quem pagou e quem está pendente no mês atual.

## Execução e testes

```bash
# Rodar o bot
npm start

# Rodar testes automatizados
npm test
```
