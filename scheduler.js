import cron from 'node-cron';
import { formatBRL, formatPixKey, getCurrentMonth, withBotHeader } from './database.js';

/**
 * Monta a expressão cron mensal para o dia do vencimento.
 * @param {object} params
 * @param {number} [params.dueDay=10]
 * @param {number} [params.dueHour=9]
 * @param {number} [params.dueMinute=0]
 * @returns {string}
 */
export function buildCronExpression({ dueDay = 10, dueHour = 9, dueMinute = 0 } = {}) {
  const day = Number(dueDay);
  const hour = Number(dueHour);
  const minute = Number(dueMinute);

  if (!Number.isInteger(day) || day < 1 || day > 31) {
    throw new Error(`DUE_DAY inválido: ${dueDay}. Informe um número entre 1 e 31.`);
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`DUE_HOUR inválido: ${dueHour}. Informe um número entre 0 e 23.`);
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`DUE_MINUTE inválido: ${dueMinute}. Informe um número entre 0 e 59.`);
  }

  return `${minute} ${hour} ${day} * *`;
}

/**
 * Formata o mês YYYY-MM para exibição amigável (ex: "dezembro/2026").
 * @param {string} monthStr
 * @returns {string}
 */
export function formatMonthLabel(monthStr) {
  const [year, month] = monthStr.split('-').map(Number);
  if (!year || !month) return monthStr;
  const date = new Date(Date.UTC(year, month - 1, 15));
  const monthName = new Intl.DateTimeFormat('pt-BR', {
    month: 'long',
    timeZone: 'UTC',
  }).format(date);
  return `${monthName}/${year}`;
}

/**
 * Envia a cobrança no grupo marcando (@membro) apenas quem está pendente no mês atual.
 */
export async function sendDueDayReminders({
  sock,
  db,
  groupJid,
  pixKey,
  recipientName,
  expectedAmount,
  timezone = 'America/Sao_Paulo',
  excludeJids = [],
  syncGroupMembers = null,
  month = getCurrentMonth(timezone),
}) {
  if (!sock) {
    return { sent: false, reason: 'SOCKET_NOT_READY', pendingCount: 0, mentions: [] };
  }
  if (!groupJid) {
    return { sent: false, reason: 'MISSING_GROUP_JID', pendingCount: 0, mentions: [] };
  }

  if (typeof syncGroupMembers === 'function') {
    await syncGroupMembers();
  }

  const pending = await db.getPendingMembers(month, { excludeJids });
  if (pending.length === 0) {
    return { sent: false, reason: 'NO_PENDING_MEMBERS', pendingCount: 0, mentions: [] };
  }

  const mentions = pending.map((member) => member.mention_jid || member.jid);
  const mentionTags = mentions.map((jid) => `@${jid.split('@')[0]}`).join(' ');

  const cleanPixKey = formatPixKey(pixKey);
  const text = [
    `🔔 *Lembrete de vencimento — YouTube Família (${formatMonthLabel(month)})*`,
    '',
    `Ainda não identificamos o pagamento de:`,
    mentionTags,
    '',
    `💰 *Valor da cota:* ${formatBRL(expectedAmount)}`,
    `👤 *Favorecido:* ${recipientName}`,
    '',
    'Envie a foto do comprovante aqui no grupo com a legenda *!pagar* para dar baixa automaticamente.',
    cleanPixKey ? '' : null,
    cleanPixKey ? 'Chave Pix na mensagem abaixo — segure para copiar:' : null,
  ]
    .filter((line) => line !== null)
    .join('\n');

  await sock.sendMessage(groupJid, {
    text: withBotHeader(text),
    mentions,
  });

  if (cleanPixKey) {
    await sock.sendMessage(groupJid, {
      text: cleanPixKey,
    });
  }

  return {
    sent: true,
    reason: 'SENT',
    pendingCount: pending.length,
    mentions,
  };
}

/**
 * Inicia o cron job mensal de cobrança automática no dia do vencimento.
 */
export function startScheduler({ getSocket, db, config, syncGroupMembers, logger = console }) {
  const expression = buildCronExpression({
    dueDay: config.dueDay,
    dueHour: config.dueHour,
    dueMinute: config.dueMinute,
  });

  if (!cron.validate(expression)) {
    throw new Error(`Expressão cron inválida: ${expression}`);
  }

  const task = cron.schedule(
    expression,
    async () => {
      try {
        const sock = typeof getSocket === 'function' ? getSocket() : null;
        const result = await sendDueDayReminders({
          sock,
          db,
          groupJid: config.groupJid,
          pixKey: config.pixKey,
          recipientName: config.recipientName,
          expectedAmount: config.expectedAmount,
          timezone: config.timezone,
          excludeJids: config.getExcludeJids ? config.getExcludeJids() : [],
          syncGroupMembers,
        });

        if (result.sent) {
          logger.info(
            `[Scheduler] Lembrete enviado no grupo ${config.groupJid} para ${result.pendingCount} membro(s) pendente(s).`,
          );
        } else {
          logger.info(`[Scheduler] Nenhum lembrete enviado (${result.reason}).`);
        }
      } catch (err) {
        logger.error('[Scheduler] Erro ao executar cobrança automática:', err);
      }
    },
    {
      timezone: config.timezone,
      noOverlap: true,
      name: 'youtube-family-due-reminder',
    },
  );

  logger.info(
    `[Scheduler] Cobrança agendada (${expression} | TZ: ${config.timezone}) para o grupo ${config.groupJid || '(não configurado)'}.`,
  );

  return task;
}
