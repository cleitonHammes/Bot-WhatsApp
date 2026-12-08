import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { runAdjust2026PaymentsOnce } from './adjust-2026-payments.js';
import {
  createDatabase,
  formatBRL,
  formatPixKey,
  getCurrentMonth,
  withBotHeader,
} from './database.js';
import { runPurgeCleitonOnce } from './purge-cleiton.js';
import { formatMonthLabel, startScheduler } from './scheduler.js';
import { useTursoAuthState } from './turso-auth.js';
import { validatePixReceipt } from './validator.js';

const baileysLogger = pino({ level: 'silent' });

/**
 * Carrega e normaliza as configurações a partir das variáveis de ambiente.
 */
export function loadConfig(env = process.env) {
  const expectedAmount = Number.parseFloat(String(env.EXPECTED_AMOUNT ?? '').replace(',', '.'));
  const adminJidRaw = (env.ADMIN_JID ?? '').trim();

  return {
    pixKey: (env.PIX_KEY ?? '').trim(),
    expectedAmount: Number.isFinite(expectedAmount) ? expectedAmount : 0,
    recipientName: (env.RECIPIENT_NAME ?? '').trim(),
    groupJid: env.GROUP_JID?.trim() || '',
    adminJid: adminJidRaw ? normalizeJid(adminJidRaw) : '',
    geminiApiKey: (env.GEMINI_API_KEY ?? '').trim(),
    geminiModel: (env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
    pairingPhone: String(env.PAIRING_PHONE ?? '').replace(/\D/g, ''),
    dueDay: Number.parseInt(env.DUE_DAY ?? '10', 10),
    dueHour: Number.parseInt(env.DUE_HOUR ?? '9', 10),
    dueMinute: Number.parseInt(env.DUE_MINUTE ?? '0', 10),
    timezone: (env.CRON_TIMEZONE ?? 'America/Sao_Paulo').trim(),
    adminExempt: String(env.ADMIN_EXEMPT ?? 'false').toLowerCase() === 'true',
    tursoUrl: (env.TURSO_URL ?? '').trim(),
    tursoAuthToken: (env.TURSO_AUTH_TOKEN ?? '').trim(),
    exportToken: (env.EXPORT_TOKEN ?? '').trim(),
    port: Number.parseInt(env.PORT ?? '3000', 10) || 3000,
  };
}

/**
 * Normaliza JIDs do WhatsApp removendo sufixos de dispositivo (ex: :12@s.whatsapp.net).
 */
export function normalizeJid(jid) {
  if (!jid) return '';
  try {
    return jidNormalizedUser(jid);
  } catch {
    return String(jid).trim();
  }
}

/**
 * Remove envelopes de mensagens temporárias ou visualização única.
 */
export function unwrapMessage(message) {
  let current = message;
  while (current) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current ?? null;
}

const MONTH_DISPLAY_NAMES = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

const MONTH_ALIASES = new Map([
  ['janeiro', 1], ['jan', 1], ['1', 1], ['01', 1],
  ['fevereiro', 2], ['fev', 2], ['2', 2], ['02', 2],
  ['marco', 3], ['mar', 3], ['3', 3], ['03', 3],
  ['abril', 4], ['abr', 4], ['4', 4], ['04', 4],
  ['maio', 5], ['mai', 5], ['5', 5], ['05', 5],
  ['junho', 6], ['jun', 6], ['6', 6], ['06', 6],
  ['julho', 7], ['jul', 7], ['7', 7], ['07', 7],
  ['agosto', 8], ['ago', 8], ['8', 8], ['08', 8],
  ['setembro', 9], ['set', 9], ['9', 9], ['09', 9],
  ['outubro', 10], ['out', 10], ['10', 10],
  ['novembro', 11], ['nov', 11], ['11', 11],
  ['dezembro', 12], ['dez', 12], ['12', 12],
]);

/**
 * Normaliza e interpreta os argumentos de `!mes <mês> [ano]` (ex: "agosto", "ago", "08", "8", "março 2025").
 * Retorna null se o mês ou ano informado for inválido.
 */
export function parseMonthYearArgument(argsText, timezone = 'America/Sao_Paulo', now = new Date()) {
  const trimmed = String(argsText ?? '').trim();
  if (!trimmed) {
    return null;
  }

  const tokens = trimmed.split(/[\s/]+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 2) {
    return null;
  }

  const normalizedMonth = tokens[0]
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const monthNumber = MONTH_ALIASES.get(normalizedMonth);
  if (!monthNumber) {
    return null;
  }

  let year;
  if (tokens.length === 2) {
    if (!/^\d{4}$/.test(tokens[1])) {
      return null;
    }
    year = Number.parseInt(tokens[1], 10);
  } else {
    year = Number.parseInt(getCurrentMonth(timezone, now).slice(0, 4), 10);
  }

  const monthPadded = String(monthNumber).padStart(2, '0');
  return {
    monthNumber,
    year,
    monthYear: `${year}-${monthPadded}`,
    label: `${MONTH_DISPLAY_NAMES[monthNumber - 1]}/${year}`,
  };
}

/**
 * Extrai o texto/legenda, o comando normalizado (sem acentos) e os argumentos.
 */
export function extractTextAndCommand(rawMessage) {
  const content = unwrapMessage(rawMessage);
  if (!content) {
    return { text: '', command: null, args: '', content: null };
  }

  const text = (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    ''
  ).trim();

  const match = text.match(/^(![\p{L}0-9_-]+)/u);
  if (!match) {
    return { text, command: null, args: '', content };
  }

  const rawCommand = match[1];
  const command = rawCommand
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  return {
    text,
    command,
    args: text.slice(rawCommand.length).trim(),
    content,
  };
}

/**
 * Extrai a identidade canônica (jid preferencialmente @s.whatsapp.net, lid e mentionJid) do remetente.
 */
export function resolveSenderIdentity(msg, botUser = null) {
  const candidates = [];

  if (msg.key?.fromMe && botUser) {
    if (botUser.id) candidates.push(normalizeJid(botUser.id));
    if (botUser.lid) candidates.push(normalizeJid(botUser.lid));
  } else {
    if (msg.key?.participant) candidates.push(normalizeJid(msg.key.participant));
    if (msg.key?.participantAlt) candidates.push(normalizeJid(msg.key.participantAlt));
  }

  const phoneJid = candidates.find((c) => c.endsWith('@s.whatsapp.net')) ?? null;
  const lid = candidates.find((c) => c.endsWith('@lid')) ?? null;
  const mentionJid = candidates[0] ?? phoneJid ?? lid ?? null;
  const jid = phoneJid ?? lid ?? mentionJid;

  return {
    jid,
    lid,
    mentionJid,
    name: msg.pushName ? String(msg.pushName).trim() : null,
  };
}

/**
 * Verifica se o remetente corresponde ao ADMIN_JID configurado no .env.
 */
export async function isAdminSender(sender, adminJid, db = null) {
  if (!adminJid) return false;
  const normalizedAdmin = normalizeJid(adminJid);
  if (sender.jid === normalizedAdmin || sender.lid === normalizedAdmin || sender.mentionJid === normalizedAdmin) {
    return true;
  }

  // Também verifica vínculo salvo no Turso (caso o grupo envie @lid e o .env tenha @s.whatsapp.net)
  if (db) {
    const member =
      (await db.findMemberByIdentifier(sender.jid)) ??
      (await db.findMemberByIdentifier(sender.lid));
    if (member && (member.jid === normalizedAdmin || member.lid === normalizedAdmin)) {
      return true;
    }
  }

  return false;
}

/**
 * Obtém o objeto de mensagem com imagem (legenda direta ou resposta a uma imagem).
 */
export function resolveReceiptImageMessage(msg, unwrappedContent) {
  if (unwrappedContent?.imageMessage) {
    return {
      downloadTarget: { key: msg.key, message: { imageMessage: unwrappedContent.imageMessage } },
      mimeType: unwrappedContent.imageMessage.mimetype || 'image/jpeg',
    };
  }

  const quotedContext = unwrappedContent?.extendedTextMessage?.contextInfo;
  const quotedContent = unwrapMessage(quotedContext?.quotedMessage);
  if (quotedContent?.imageMessage) {
    return {
      downloadTarget: {
        key: {
          remoteJid: msg.key.remoteJid,
          id: quotedContext.stanzaId,
          participant: quotedContext.participant,
        },
        message: { imageMessage: quotedContent.imageMessage },
      },
      mimeType: quotedContent.imageMessage.mimetype || 'image/jpeg',
    };
  }

  return null;
}

/**
 * Converte a lista de participantes do groupMetadata em registros para o SQLite.
 */
export function mapGroupParticipants(participants, excludeJids = []) {
  const excluded = new Set(excludeJids.map(normalizeJid).filter(Boolean));
  const result = [];

  for (const participant of participants ?? []) {
    const idNorm = normalizeJid(participant.id);
    const phoneNorm = participant.phoneNumber ? normalizeJid(participant.phoneNumber) : null;
    const lidNorm = participant.lid
      ? normalizeJid(participant.lid)
      : idNorm.endsWith('@lid')
        ? idNorm
        : null;

    const canonicalJid = phoneNorm || (idNorm.endsWith('@s.whatsapp.net') ? idNorm : idNorm);
    if (!canonicalJid) continue;

    if (excluded.has(canonicalJid) || excluded.has(idNorm) || (lidNorm && excluded.has(lidNorm))) {
      continue;
    }

    result.push({
      jid: canonicalJid,
      lid: lidNorm,
      mentionJid: idNorm || canonicalJid,
      name: participant.name || participant.notify || null,
    });
  }

  return result;
}

/**
 * Monta a mensagem de ajuda listando todos os comandos disponíveis no bot.
 */
export function buildHelpMessage() {
  return [
    '📋 *Comandos disponíveis:*',
    '',
    '• *!ajuda* — Mostra esta lista de comandos.',
    '• *!pix* — Envia apenas a chave Pix limpa para copiar direto.',
    '• *!status* — Verifica se seu pagamento do mês atual está pago ou pendente (exibe valor e chave Pix).',
    '• *!mes <mês> [ano]* — Consulta o status de um mês específico (ex: `!mes agosto`, `!mes 08`, `!mes março 2025`).',
    '• *!pagar* — Valida seu comprovante Pix automaticamente (envie na legenda da foto ou respondendo à imagem do comprovante).',
    '• *!resumo* _(somente admin)_ — Mostra o resumo geral de quem pagou e quem está pendente no mês atual.',
  ].join('\n');
}

/**
 * Processa comandos (!ajuda, !pix, !status, !mes, !pagar, !resumo) recebidos no grupo configurado.
 */
export async function handleGroupMessage({
  msg,
  sock,
  db,
  config,
  sendMessage,
  downloadImage,
  validateReceipt = validatePixReceipt,
  syncGroupMembers = null,
  getExcludeJids = () => [],
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = new Date(),
  logger = console,
}) {
  const remoteJid = msg.key?.remoteJid;
  if (!remoteJid || !remoteJid.endsWith('@g.us')) {
    return { handled: false, reason: 'NOT_GROUP' };
  }

  const allowedGroupJid = (config?.groupJid ?? process.env.GROUP_JID)?.trim() || '';
  if (!allowedGroupJid) {
    logger.info(`[Setup] Mensagem recebida no grupo: ${remoteJid} (defina GROUP_JID no .env)`);
    return { handled: false, reason: 'GROUP_NOT_CONFIGURED' };
  }

  if (remoteJid !== allowedGroupJid) {
    return { handled: false, reason: 'DIFFERENT_GROUP' };
  }

  const { command, args, content } = extractTextAndCommand(msg.message);
  if (!command || !['!ajuda', '!pix', '!status', '!mes', '!pagar', '!resumo'].includes(command)) {
    return { handled: false, reason: 'NOT_COMMAND' };
  }

  const sender = resolveSenderIdentity(msg, sock.user);
  if (!sender.jid) {
    return { handled: false, reason: 'UNKNOWN_SENDER' };
  }

  const month = getCurrentMonth(config.timezone, now);
  const monthLabel = formatMonthLabel(month);

  // Garante que o membro exista no banco (sem recriar remetentes isentos/excluídos, ex: ADMIN_EXEMPT)
  const excludedSet = new Set(getExcludeJids().map(normalizeJid).filter(Boolean));
  const isExcludedSender =
    excludedSet.has(sender.jid) ||
    (sender.lid && excludedSet.has(sender.lid)) ||
    (sender.mentionJid && excludedSet.has(sender.mentionJid)) ||
    (config.adminExempt && (await isAdminSender(sender, config.adminJid, db)));

  const existing =
    (await db.findMemberByIdentifier(sender.jid)) ??
    (await db.findMemberByIdentifier(sender.lid));

  const member =
    isExcludedSender && ['!ajuda', '!pix', '!resumo'].includes(command)
      ? existing ?? {
          jid: sender.jid,
          lid: sender.lid,
          mention_jid: sender.mentionJid,
          name: sender.name,
          credit_balance: 0,
        }
      : await db.upsertMember({
          jid: existing?.jid ?? sender.jid,
          lid: sender.lid ?? existing?.lid ?? null,
          mentionJid: existing?.mention_jid ?? sender.mentionJid,
          name: existing?.name || sender.name || null,
          active: 1,
        });

  const sendBotText = (text, options, extraPayload = {}) =>
    sendMessage(remoteJid, { text: withBotHeader(text), ...extraPayload }, options);

  if (command === '!ajuda') {
    await sendBotText(buildHelpMessage(), { quoted: msg });
    return { handled: true, command, status: 'OK' };
  }

  if (command === '!pix') {
    const cleanPixKey = formatPixKey(config.pixKey || process.env.PIX_KEY);
    if (!cleanPixKey) {
      await sendBotText('⚠️ Chave Pix não configurada no momento.', { quoted: msg });
      return { handled: true, command, status: 'MISSING_PIX_KEY' };
    }

    await sendMessage(remoteJid, { text: cleanPixKey });
    return { handled: true, command, status: 'OK' };
  }

  if (command === '!status') {
    const status = await db.getMemberStatus(member.jid, month);
    const creditBalance = Number(status.creditBalance ?? 0);

    if (status.paid) {
      const reply = [
        `✅ *Status de ${monthLabel}: PAGO*`,
        `💰 Valor confirmado: ${formatBRL(status.payment.amount)}`,
        status.payment.payment_date ? `📅 Data: ${status.payment.payment_date}` : null,
        `🧾 ID: \`${status.payment.transaction_id}\``,
        creditBalance > 0 ? `💳 Crédito acumulado: ${formatBRL(creditBalance)}` : null,
      ]
        .filter(Boolean)
        .join('\n');

      await sendBotText(reply, { quoted: msg });
      return { handled: true, command, status: 'PAID' };
    }

    const remainingToPay = Math.max(0, Number(config.expectedAmount) - creditBalance);
    const cleanPixKey = formatPixKey(config.pixKey);
    const reply = [
      `⏳ *Status de ${monthLabel}: PENDENTE*`,
      '',
      `💰 *Valor da cota:* ${formatBRL(config.expectedAmount)}`,
      creditBalance > 0 ? `💳 *Crédito acumulado:* ${formatBRL(creditBalance)}` : null,
      creditBalance > 0 ? `💵 *Valor restante para quitar:* ${formatBRL(remainingToPay)}` : null,
      `👤 *Favorecido:* ${config.recipientName}`,
      '',
      'Após transferir, envie a foto do comprovante aqui com a legenda *!pagar*.',
      cleanPixKey ? '' : null,
      cleanPixKey ? 'Chave Pix na mensagem abaixo — segure para copiar:' : null,
    ]
      .filter((line) => line !== null)
      .join('\n');

    await sendBotText(reply, { quoted: msg });
    if (cleanPixKey) {
      await sendMessage(remoteJid, { text: cleanPixKey });
    }
    return { handled: true, command, status: 'PENDING' };
  }

  if (command === '!mes') {
    const parsed = parseMonthYearArgument(args, config.timezone, now);
    if (!parsed) {
      await sendBotText('Mês inválido. Use: !mes agosto ou !mes 08', { quoted: msg });
      return { handled: true, command, status: 'INVALID_MONTH' };
    }

    const payment = await db.getPaymentByMemberAndMonthYear(member.jid, parsed.monthYear);
    if (payment) {
      const paidDate = payment.payment_date || payment.created_at;
      const formattedValue = Number(payment.amount).toFixed(2).replace('.', ',');
      await sendBotText(
        `✅ ${parsed.label}: Pago em ${paidDate} (Valor: R$ ${formattedValue}).`,
        { quoted: msg },
      );
      return { handled: true, command, status: 'PAID', monthYear: parsed.monthYear };
    }

    const cleanPixKey = formatPixKey(config.pixKey);
    await sendBotText(
      cleanPixKey
        ? `❌ ${parsed.label}: Pendente.\nChave Pix na mensagem abaixo — segure para copiar:`
        : `❌ ${parsed.label}: Pendente.`,
      { quoted: msg },
    );
    if (cleanPixKey) {
      await sendMessage(remoteJid, { text: cleanPixKey });
    }
    return { handled: true, command, status: 'PENDING', monthYear: parsed.monthYear };
  }

  if (command === '!pagar') {
    const imageRef = resolveReceiptImageMessage(msg, content);
    if (!imageRef) {
      await sendBotText(
        '📸 Envie a *foto do comprovante Pix* usando *!pagar* na legenda (ou responda a foto do comprovante com *!pagar*).',
        { quoted: msg },
      );
      return { handled: true, command, status: 'MISSING_IMAGE' };
    }

    let imageBuffer;
    try {
      imageBuffer = await downloadImage(imageRef.downloadTarget);
    } catch (err) {
      logger.error('[!pagar] Erro ao baixar imagem do comprovante:', err);
      await sendBotText(
        '❌ Não consegui baixar a imagem do comprovante. Tente enviar novamente.',
        { quoted: msg },
      );
      return { handled: true, command, status: 'DOWNLOAD_ERROR' };
    }

    const retryDelaysMs = [5000, 10000];
    let validation;
    let lastGeminiError = null;

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        validation = await validateReceipt({
          imageBuffer,
          mimeType: imageRef.mimeType,
          expectedAmount: config.expectedAmount,
          creditBalance: Number(member.credit_balance ?? 0),
          recipientName: config.recipientName,
          db,
          apiKey: config.geminiApiKey,
          model: config.geminiModel,
        });
        lastGeminiError = null;
        break;
      } catch (error) {
        lastGeminiError = error;
        console.error('[!pagar] Erro detalhado:', error?.status, error?.message || error);

        if (attempt < retryDelaysMs.length) {
          const waitMs = retryDelaysMs[attempt];
          logger.warn?.(
            `[!pagar] Tentativa ${attempt + 1}/${retryDelaysMs.length + 1} falhou ao consultar Gemini. Aguardando ${waitMs / 1000}s...`,
          );
          await sleep(waitMs);
        }
      }
    }

    if (lastGeminiError) {
      await sendBotText(
        '⚠️ Limite temporário da IA atingido. Aguarde 30 segundos e envie novamente.',
        { quoted: msg },
      );
      return { handled: true, command, status: 'GEMINI_ERROR' };
    }

    if (!validation.valid) {
      await sendBotText(`❌ *Comprovante recusado:* ${validation.reason}`, { quoted: msg });
      return { handled: true, command, status: validation.code };
    }

    let settlement;
    try {
      settlement = await db.recordCascadingPayment({
        memberJid: member.jid,
        currentMonth: month,
        monthlyFee: config.expectedAmount,
        amount: validation.receipt.valor,
        paymentDate: validation.receipt.data,
        recipient: validation.receipt.destinatario,
        transactionId: validation.receipt.id_transacao,
      });
    } catch (err) {
      if (err?.code === 'DUPLICATE_TRANSACTION' || err?.code === 'ALREADY_PAID') {
        await sendBotText(`❌ ${err.message}`, { quoted: msg });
        return { handled: true, command, status: err.code };
      }
      throw err;
    }

    await sendMessage(remoteJid, {
      react: {
        text: '✅',
        key: msg.key,
      },
    });

    let replyText;
    if (settlement.settled_months.length > 0) {
      const settledLines = settlement.settled_months.map(
        (item) => `• ${formatMonthLabel(item.month_year)} (${formatBRL(item.amount)})`,
      );
      replyText = [
        '✅ *Pagamento confirmado!*',
        `💰 Valor recebido: ${formatBRL(settlement.amount_paid)}`,
        settlement.credit_before > 0
          ? `💳 Crédito anterior utilizado: ${formatBRL(settlement.credit_before)}`
          : null,
        validation.receipt.data ? `📅 Data: ${validation.receipt.data}` : null,
        `🧾 ID: \`${settlement.transaction_id}\``,
        '',
        settlement.settled_months.length === 1 ? '📆 *Mês quitado:*' : '📆 *Meses quitados:*',
        ...settledLines,
        settlement.credit_balance > 0
          ? `\n💳 *Saldo de crédito restante:* ${formatBRL(settlement.credit_balance)}`
          : null,
      ]
        .filter((line) => line !== null)
        .join('\n');
    } else {
      const nextLabel = formatMonthLabel(settlement.next_pending_month);
      replyText = [
        '💳 *Crédito registrado!*',
        `💰 Valor recebido: ${formatBRL(settlement.amount_paid)}`,
        settlement.credit_before > 0
          ? `💳 Crédito anterior: ${formatBRL(settlement.credit_before)}`
          : null,
        validation.receipt.data ? `📅 Data: ${validation.receipt.data}` : null,
        `🧾 ID: \`${settlement.transaction_id}\``,
        '',
        `⏳ Nenhum mês completo foi quitado ainda (cota mensal: ${formatBRL(config.expectedAmount)}).`,
        `💰 *Saldo de crédito acumulado:* ${formatBRL(settlement.credit_balance)} (faltam ${formatBRL(settlement.amount_needed_for_next)} para quitar *${nextLabel}*).`,
      ]
        .filter((line) => line !== null)
        .join('\n');
    }

    await sendBotText(replyText, { quoted: msg });

    return { handled: true, command, status: 'RECORDED', settlement };
  }

  if (command === '!resumo') {
    if (!(await isAdminSender(sender, config.adminJid, db))) {
      await sendBotText(
        '🔒 Apenas o administrador do grupo pode usar o comando *!resumo*.',
        { quoted: msg },
      );
      return { handled: true, command, status: 'FORBIDDEN' };
    }

    if (typeof syncGroupMembers === 'function') {
      try {
        await syncGroupMembers();
      } catch (err) {
        logger.warn('[!resumo] Não foi possível sincronizar participantes agora:', err.message);
      }
    }

    const summary = await db.getMonthlySummary(month, { excludeJids: getExcludeJids() });
    if (summary.length === 0) {
      await sendBotText(
        `📊 *Resumo — ${monthLabel}*\n\nNenhum membro cadastrado ainda.`,
        { quoted: msg },
      );
      return { handled: true, command, status: 'EMPTY' };
    }

    const paidList = summary.filter((m) => m.paid);
    const pendingList = summary.filter((m) => !m.paid);
    const totalCollected = paidList.reduce((acc, m) => acc + Number(m.payment.amount), 0);
    const mentions = summary.map((m) => m.mention_jid || m.jid);

    const lines = [
      `📊 *Resumo YouTube Família — ${monthLabel}*`,
      `✅ Pagos: *${paidList.length}/${summary.length}* | ⏳ Pendentes: *${pendingList.length}*`,
      `💰 Arrecadado: *${formatBRL(totalCollected)}*`,
      '',
    ];

    for (const item of summary) {
      const mentionJid = item.mention_jid || item.jid;
      const tag = `@${mentionJid.split('@')[0]}`;
      const displayName = item.name ? ` (${item.name})` : '';
      const creditSuffix =
        Number(item.credit_balance) > 0
          ? ` | 💳 Crédito: ${formatBRL(item.credit_balance)}`
          : '';

      if (item.paid) {
        lines.push(`✅ ${tag}${displayName} — Pago (${formatBRL(item.payment.amount)})${creditSuffix}`);
      } else {
        lines.push(`⏳ ${tag}${displayName} — Pendente${creditSuffix}`);
      }
    }

    await sendBotText(lines.join('\n'), { quoted: msg }, { mentions });
    return { handled: true, command, status: 'OK' };
  }

  return { handled: false, reason: 'UNHANDLED' };
}

function escapeCsvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[;"\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function formatCsvDecimal(value) {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(value);
  return Number.isFinite(num) ? num.toFixed(2).replace('.', ',') : '';
}

function isTokenEqual(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Gera um CSV separado por ponto e vírgula (;) com UTF-8 BOM para abrir com acentos no Excel.
 */
export function buildPaymentsCsv(rows) {
  const header = [
    'Nome',
    'JID',
    'Ativo',
    'Crédito Acumulado (R$)',
    'Mês Referência',
    'Status',
    'Valor Pago (R$)',
    'Data Pagamento',
    'Destinatário',
    'ID Transação',
    'Registrado Em',
  ];

  const lines = [header.map(escapeCsvCell).join(';')];

  for (const row of rows ?? []) {
    const hasPayment = Boolean(row.month_year);
    const cells = [
      row.name ?? '',
      row.jid ?? '',
      row.active ? 'Sim' : 'Não',
      formatCsvDecimal(row.credit_balance ?? 0),
      row.month_year ?? '',
      hasPayment ? 'Pago' : 'Sem pagamento',
      hasPayment ? formatCsvDecimal(row.amount) : '',
      row.payment_date ?? '',
      row.recipient ?? '',
      row.transaction_id ?? '',
      row.payment_created_at ?? '',
    ];
    lines.push(cells.map(escapeCsvCell).join(';'));
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * Inicia um servidor HTTP nativo para health check (Render/Koyeb), ping 24/7 e exportação CSV.
 */
export function startHealthServer(
  port = process.env.PORT || 3000,
  logger = console,
  { getDb = null, getExportToken = () => process.env.EXPORT_TOKEN } = {},
) {
  const parsedPort = Number(port);
  const resolvedPort = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 3000;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'GET' && reqUrl.pathname === '/exportar-csv') {
      const expectedToken = String(
        typeof getExportToken === 'function' ? (getExportToken() ?? '') : '',
      ).trim();

      if (!expectedToken) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('EXPORT_TOKEN não configurado.');
        return;
      }

      const providedToken = (reqUrl.searchParams.get('token') ?? '').trim();
      if (!isTokenEqual(providedToken, expectedToken)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Não autorizado.');
        return;
      }

      const db = typeof getDb === 'function' ? getDb() : null;
      if (!db || typeof db.getExportRows !== 'function') {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Banco de dados indisponível no momento.');
        return;
      }

      try {
        const rows = await db.getExportRows();
        const csv = buildPaymentsCsv(rows);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="pagamentos-rateio.csv"',
          'Cache-Control': 'no-store',
        });
        res.end(csv);
      } catch (err) {
        logger.error('[HTTP] Erro ao exportar CSV:', err);
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Erro ao gerar exportação CSV.');
      }
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('OK');
  });

  server.listen(resolvedPort, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : resolvedPort;
    logger.info(`[HTTP] Servidor de health check escutando na porta ${actualPort}.`);
  });

  return server;
}

/**
 * Inicializa e mantém a conexão do bot com o WhatsApp via Baileys.
 */
async function startBot() {
  const config = loadConfig();
  config.groupJid = process.env.GROUP_JID?.trim() || '';
  console.log('Grupo configurado:', process.env.GROUP_JID);
  let db = null;
  const healthServer = startHealthServer(config.port, console, {
    getDb: () => db,
    getExportToken: () => config.exportToken || process.env.EXPORT_TOKEN,
  });

  const missingVars = [];
  if (!config.pixKey) missingVars.push('PIX_KEY');
  if (!config.expectedAmount || config.expectedAmount <= 0) missingVars.push('EXPECTED_AMOUNT');
  if (!config.recipientName) missingVars.push('RECIPIENT_NAME');
  if (!config.geminiApiKey) missingVars.push('GEMINI_API_KEY');
  if (!config.tursoUrl) missingVars.push('TURSO_URL');
  if (missingVars.length > 0) {
    console.warn(`[Config] Variáveis recomendadas ausentes/inválidas no .env: ${missingVars.join(', ')}`);
  }

  db = await createDatabase({
    url: config.tursoUrl,
    authToken: config.tursoAuthToken,
  });
  await runAdjust2026PaymentsOnce(db, config, console);
  await runPurgeCleitonOnce(db, console);
  const { state, saveCreds } = await useTursoAuthState(db.client);
  const sentMessageIds = new Set();

  let activeSocket = null;
  let schedulerTask = null;
  let reconnectTimer = null;
  let pairingTimer = null;

  function trackSentMessage(res) {
    const id = res?.key?.id;
    if (!id) return;
    sentMessageIds.add(id);
    if (sentMessageIds.size > 500) {
      const oldest = sentMessageIds.values().next().value;
      sentMessageIds.delete(oldest);
    }
  }

  function getExcludeJids() {
    const list = [];
    if (activeSocket?.user?.id) list.push(normalizeJid(activeSocket.user.id));
    if (activeSocket?.user?.lid) list.push(normalizeJid(activeSocket.user.lid));
    if (config.adminExempt && config.adminJid) list.push(config.adminJid);
    return list;
  }

  async function syncGroupMembers() {
    if (!activeSocket || !config.groupJid) return [];
    const metadata = await activeSocket.groupMetadata(config.groupJid);
    const participants = mapGroupParticipants(metadata.participants, getExcludeJids());
    return db.syncMembers(participants);
  }

  async function connect() {
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    activeSocket = sock;
    let pairingRequested = false;
    const pairingPhone = String(config.pairingPhone || process.env.PAIRING_PHONE || '').replace(/\D/g, '');

    async function sendTrackedMessage(jid, content, options) {
      const res = await sock.sendMessage(jid, content, options);
      trackSentMessage(res);
      return res;
    }

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        console.error('[Auth] Erro ao salvar credenciais no Turso:', err);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && pairingPhone && !sock.authState.creds.registered && !pairingRequested) {
        pairingRequested = true;
        if (pairingTimer) clearTimeout(pairingTimer);
        pairingTimer = setTimeout(async () => {
          pairingTimer = null;
          if (activeSocket !== sock || sock.authState.creds.registered) {
            return;
          }
          try {
            const code = await sock.requestPairingCode(pairingPhone);
            const formatted = code?.match(/.{1,4}/g)?.join('-') ?? code;
            console.log('\n==========================================');
            console.log(`🔑 Pairing Code (${pairingPhone}): ${formatted}`);
            console.log('No WhatsApp: Aparelhos conectados > Conectar aparelho > Conectar com número de telefone');
            console.log('==========================================\n');
          } catch (err) {
            console.error('[Auth] Erro ao gerar Pairing Code:', err);
          }
        }, 3000);
      } else if (qr && !pairingPhone) {
        console.log('\n📱 Escaneie o QR Code abaixo no WhatsApp (Aparelhos conectados):');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        console.log(`[WhatsApp] Conectado com sucesso como ${normalizeJid(sock.user?.id)}.`);

        if (config.groupJid) {
          try {
            const members = await syncGroupMembers();
            console.log(`[Grupo] ${members.length} membro(s) sincronizado(s) de ${config.groupJid}.`);
          } catch (err) {
            console.error('[Grupo] Falha ao sincronizar participantes:', err.message);
          }
        } else {
          console.log('[Setup] GROUP_JID não definido. Envie uma mensagem no grupo desejado para ver o JID no console.');
        }

        if (!schedulerTask) {
          schedulerTask = startScheduler({
            getSocket: () => activeSocket,
            db,
            config: {
              ...config,
              getExcludeJids,
            },
            syncGroupMembers,
            logger: console,
          });
        }
      }

      if (connection === 'close') {
        if (pairingTimer) {
          clearTimeout(pairingTimer);
          pairingTimer = null;
        }
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.warn(`[WhatsApp] Conexão encerrada (código: ${statusCode ?? 'desconhecido'}).`);

        if (shouldReconnect) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            console.log('[WhatsApp] Reconectando...');
            connect().catch((err) => console.error('[WhatsApp] Erro ao reconectar:', err));
          }, 3000);
        } else {
          console.error('[WhatsApp] Sessão desconectada (loggedOut). Limpe a tabela baileys_auth no Turso e autentique novamente.');
        }
      }
    });

    sock.ev.on('group-participants.update', async (event) => {
      if (config.groupJid && event.id === config.groupJid) {
        try {
          await syncGroupMembers();
          console.log(`[Grupo] Participantes atualizados (${event.action}).`);
        } catch (err) {
          console.error('[Grupo] Erro ao atualizar participantes:', err.message);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message) continue;
        if (msg.key?.id && sentMessageIds.has(msg.key.id)) continue;

        try {
          await handleGroupMessage({
            msg,
            sock,
            db,
            config,
            sendMessage: sendTrackedMessage,
            downloadImage: (target) =>
              downloadMediaMessage(
                target,
                'buffer',
                {},
                {
                  logger: baileysLogger,
                  reuploadRequest: sock.updateMediaMessage,
                },
              ),
            syncGroupMembers,
            getExcludeJids,
            logger: console,
          });
        } catch (err) {
          console.error('[Mensagem] Erro inesperado ao processar comando:', err);
        }
      }
    });
  }

  const shutdown = () => {
    console.log('\n[Bot] Encerrando...');
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (pairingTimer) clearTimeout(pairingTimer);
    if (schedulerTask) schedulerTask.stop();
    if (healthServer) healthServer.close();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await connect();
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  startBot().catch((err) => {
    console.error('[Bot] Erro fatal na inicialização:', err);
    process.exit(1);
  });
}
