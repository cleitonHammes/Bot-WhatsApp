import { createClient } from '@libsql/client';

/**
 * Retorna o mês atual no formato YYYY-MM considerando o fuso horário configurado.
 * @param {string} [timezone='America/Sao_Paulo']
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function getCurrentMonth(timezone = 'America/Sao_Paulo', date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return `${year}-${month}`;
}

/**
 * Avança (ou retrocede) meses a partir de uma string YYYY-MM.
 * @param {string} monthYear
 * @param {number} [delta=1]
 * @returns {string}
 */
export function addMonths(monthYear, delta = 1) {
  const match = String(monthYear ?? '').match(/^(\d{4})-(\d{2})$/);
  if (!match) {
    throw new Error(`Formato de mês inválido (esperado YYYY-MM): ${monthYear}`);
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const totalMonths = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (((totalMonths % 12) + 12) % 12) + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function extractMonthYear(dateText) {
  const match = String(dateText ?? '').match(/^(\d{4}-\d{2})/);
  return match ? match[1] : null;
}

function toCents(amount) {
  return Math.round(Number(amount ?? 0) * 100);
}

function fromCents(cents) {
  return Number((cents / 100).toFixed(2));
}

/**
 * Normaliza o ID de transação Pix para evitar duplicatas por espaços ou caixa diferente.
 * @param {string} transactionId
 * @returns {string}
 */
export function normalizeTransactionId(transactionId) {
  return String(transactionId ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

/**
 * Formata valor numérico em moeda BRL (ex: R$ 10,50).
 * @param {number} amount
 * @returns {string}
 */
export function formatBRL(amount) {
  return Number(amount).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });
}

export const BOT_NAME = 'Bob Esponja Agiota';

/**
 * Adiciona o cabeçalho padrão com o nome do bot no início da mensagem.
 * @param {string} text
 * @returns {string}
 */
export function withBotHeader(text) {
  return `🧽 *${BOT_NAME}*\n\n${text}`;
}

/**
 * Retorna a chave Pix limpa, sem parênteses externos ou espaços extras.
 * @param {string} pixKey
 * @returns {string}
 */
export function formatPixKey(pixKey) {
  return String(pixKey ?? '')
    .trim()
    .replace(/^\(+|\)+$/g, '')
    .trim();
}

/**
 * Converte um ResultSet do @libsql/client em array de objetos simples.
 */
function mapRows(result) {
  const columns = result?.columns ?? [];
  return (result?.rows ?? []).map((row) => {
    const obj = {};
    for (let i = 0; i < columns.length; i += 1) {
      obj[columns[i]] = row[i];
    }
    return obj;
  });
}

function mapFirstRow(result) {
  const rows = mapRows(result);
  return rows[0] ?? null;
}

/**
 * Cria o cliente libSQL/Turso a partir das variáveis de ambiente ou opções informadas.
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {string} [options.authToken]
 */
export function createTursoClient({
  url = process.env.TURSO_URL,
  authToken = process.env.TURSO_AUTH_TOKEN,
} = {}) {
  const resolvedUrl = String(url ?? '').trim();
  const resolvedToken = String(authToken ?? '').trim();

  if (!resolvedUrl) {
    throw new Error('TURSO_URL não definida. Configure a variável de ambiente TURSO_URL.');
  }

  return createClient(
    resolvedToken ? { url: resolvedUrl, authToken: resolvedToken } : { url: resolvedUrl },
  );
}

/**
 * Cria e inicializa o banco persistente no Turso (@libsql/client).
 * @param {object|string} [options]
 */
export async function createDatabase(options = {}) {
  const normalizedOptions =
    typeof options === 'string' ? { url: options } : (options ?? {});

  const ownsClient = !normalizedOptions.client;
  const client =
    normalizedOptions.client ??
    createTursoClient({
      url: normalizedOptions.url,
      authToken: normalizedOptions.authToken,
    });

  await client.execute('PRAGMA foreign_keys = ON');

  await client.execute(`
    CREATE TABLE IF NOT EXISTS members (
      jid TEXT PRIMARY KEY,
      lid TEXT UNIQUE,
      mention_jid TEXT NOT NULL,
      name TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      credit_balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_jid TEXT NOT NULL,
      month_year TEXT NOT NULL,
      amount REAL NOT NULL,
      payment_date TEXT,
      recipient TEXT NOT NULL,
      transaction_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (member_jid) REFERENCES members(jid) ON DELETE CASCADE,
      UNIQUE (member_jid, month_year)
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS transactions (
      transaction_id TEXT PRIMARY KEY,
      member_jid TEXT NOT NULL,
      amount REAL NOT NULL,
      payment_date TEXT,
      recipient TEXT NOT NULL,
      credit_before REAL NOT NULL DEFAULT 0,
      credit_after REAL NOT NULL DEFAULT 0,
      settled_months TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (member_jid) REFERENCES members(jid) ON DELETE CASCADE
    )
  `);

  // Migração automática caso a tabela members ainda não possua credit_balance
  const memberColumnsRes = await client.execute('PRAGMA table_info(members)');
  const memberColumns = mapRows(memberColumnsRes);
  if (!memberColumns.some((col) => col.name === 'credit_balance')) {
    await client.execute('ALTER TABLE members ADD COLUMN credit_balance REAL NOT NULL DEFAULT 0');
  }

  // Migração automática caso exista uma tabela anterior com a coluna "month"
  const paymentColumnsRes = await client.execute('PRAGMA table_info(payments)');
  const paymentColumns = mapRows(paymentColumnsRes);
  if (
    paymentColumns.some((col) => col.name === 'month') &&
    !paymentColumns.some((col) => col.name === 'month_year')
  ) {
    await client.execute('ALTER TABLE payments RENAME COLUMN month TO month_year');
  }

  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_payments_month_year ON payments(month_year)',
  );
  await client.execute('CREATE INDEX IF NOT EXISTS idx_members_lid ON members(lid)');
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_transactions_member ON transactions(member_jid)',
  );

  async function findByJid(jid, executor = client) {
    const res = await executor.execute({
      sql: 'SELECT * FROM members WHERE jid = ? LIMIT 1',
      args: [jid],
    });
    return mapFirstRow(res);
  }

  async function findByLid(lid, executor = client) {
    const res = await executor.execute({
      sql: 'SELECT * FROM members WHERE lid = ? LIMIT 1',
      args: [lid],
    });
    return mapFirstRow(res);
  }

  async function findSeedMemberByName(name, executor = client) {
    const clean = String(name ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return null;

    const incomingTokens = new Set(clean.split(' '));
    if (incomingTokens.has('thiago')) incomingTokens.add('tiago');
    if (incomingTokens.has('tiago')) incomingTokens.add('thiago');

    const res = await executor.execute(
      "SELECT * FROM members WHERE jid LIKE 'seed-%@local'",
    );
    const seedRows = mapRows(res);

    for (const row of seedRows) {
      const seedNorm = String(row.name ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const firstToken = seedNorm.split(' ')[0];
      if (firstToken && incomingTokens.has(firstToken)) {
        return row;
      }
    }
    return null;
  }

  async function upsertMember(
    { jid, lid = null, mentionJid = null, name = null, active = 1 },
    executor = client,
  ) {
    if (!jid) {
      throw new Error('jid é obrigatório para cadastrar membro.');
    }

    const cleanLid = lid || null;
    const cleanMention = mentionJid || jid;
    const cleanName = name ? String(name).trim() : null;
    const activeInt = active ? 1 : 0;

    const existingByJid = await findByJid(jid, executor);

    // Caso o membro tenha sido salvo anteriormente apenas pelo LID e agora recebemos o mesmo LID
    if (cleanLid && !existingByJid) {
      const existingByLid = await findByLid(cleanLid, executor);

      if (existingByLid) {
        await executor.execute({
          sql: `
            UPDATE members
            SET
              mention_jid = ?,
              name = COALESCE(NULLIF(name, ''), NULLIF(?, '')),
              active = ?,
              updated_at = datetime('now')
            WHERE lid = ?
          `,
          args: [cleanMention, cleanName, activeInt, cleanLid],
        });
        return findByLid(cleanLid, executor);
      }
    }

    // Caso exista um registro inicial (seed-%@local) correspondente pelo nome, vincula ao JID real do WhatsApp
    if (!existingByJid && cleanName && !String(jid).startsWith('seed-')) {
      const seedMember = await findSeedMemberByName(cleanName, executor);
      if (seedMember) {
        await client.batch(
          [
            {
              sql: `
                INSERT INTO members (jid, lid, mention_jid, name, active, credit_balance, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
              `,
              args: [
                jid,
                cleanLid,
                cleanMention,
                seedMember.name || cleanName,
                activeInt,
                Number(seedMember.credit_balance ?? 0),
                seedMember.created_at,
              ],
            },
            {
              sql: 'UPDATE payments SET member_jid = ? WHERE member_jid = ?',
              args: [jid, seedMember.jid],
            },
            {
              sql: 'UPDATE transactions SET member_jid = ? WHERE member_jid = ?',
              args: [jid, seedMember.jid],
            },
            {
              sql: 'DELETE FROM members WHERE jid = ?',
              args: [seedMember.jid],
            },
          ],
          'write',
        );
        return findByJid(jid, executor);
      }
    }

    await executor.execute({
      sql: `
        INSERT INTO members (jid, lid, mention_jid, name, active, updated_at)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(jid) DO UPDATE SET
          lid = COALESCE(excluded.lid, members.lid),
          mention_jid = excluded.mention_jid,
          name = COALESCE(NULLIF(members.name, ''), NULLIF(excluded.name, '')),
          active = excluded.active,
          updated_at = datetime('now')
      `,
      args: [jid, cleanLid, cleanMention, cleanName, activeInt],
    });

    return findByJid(jid, executor);
  }

  async function syncMembers(participants) {
    const existingRes = await client.execute('SELECT jid, lid FROM members');
    const existingRows = mapRows(existingRes);
    const existingJids = new Set(existingRows.map((row) => row.jid));
    const existingLids = new Set(existingRows.map((row) => row.lid).filter(Boolean));

    const statements = [
      {
        sql: "UPDATE members SET active = 0, updated_at = datetime('now') WHERE jid NOT LIKE 'seed-%@local'",
        args: [],
      },
    ];

    for (const p of participants) {
      if (!p?.jid) continue;
      const cleanLid = p.lid || null;
      const cleanMention = p.mentionJid || p.jid;
      const cleanName = p.name ? String(p.name).trim() : null;

      if (cleanLid && !existingJids.has(p.jid) && existingLids.has(cleanLid)) {
        statements.push({
          sql: `
            UPDATE members
            SET
              mention_jid = ?,
              name = COALESCE(NULLIF(name, ''), NULLIF(?, '')),
              active = 1,
              updated_at = datetime('now')
            WHERE lid = ?
          `,
          args: [cleanMention, cleanName, cleanLid],
        });
      } else {
        statements.push({
          sql: `
            INSERT INTO members (jid, lid, mention_jid, name, active, updated_at)
            VALUES (?, ?, ?, ?, 1, datetime('now'))
            ON CONFLICT(jid) DO UPDATE SET
              lid = COALESCE(excluded.lid, members.lid),
              mention_jid = excluded.mention_jid,
              name = COALESCE(NULLIF(members.name, ''), NULLIF(excluded.name, '')),
              active = 1,
              updated_at = datetime('now')
          `,
          args: [p.jid, cleanLid, cleanMention, cleanName],
        });
        existingJids.add(p.jid);
        if (cleanLid) existingLids.add(cleanLid);
      }
    }

    await client.batch(statements, 'write');

    const syncedRes = await client.execute('SELECT * FROM members WHERE active = 1');
    return mapRows(syncedRes);
  }

  async function findMemberByIdentifier(identifier) {
    if (!identifier) return null;
    const res = await client.execute({
      sql: 'SELECT * FROM members WHERE jid = ? OR lid = ? OR mention_jid = ? LIMIT 1',
      args: [identifier, identifier, identifier],
    });
    return mapFirstRow(res);
  }

  async function getMemberCreditBalance(identifier) {
    const member = await findMemberByIdentifier(identifier);
    return Number(member?.credit_balance ?? 0);
  }

  async function getPaymentByMemberAndMonthYear(memberJid, monthYear) {
    const res = await client.execute({
      sql: 'SELECT * FROM payments WHERE member_jid = ? AND month_year = ? LIMIT 1',
      args: [memberJid, monthYear],
    });
    return mapFirstRow(res);
  }

  async function getPaidMonthsForMember(memberJid) {
    const res = await client.execute({
      sql: 'SELECT month_year FROM payments WHERE member_jid = ? ORDER BY month_year ASC',
      args: [memberJid],
    });
    return mapRows(res).map((row) => String(row.month_year));
  }

  async function getMemberStatus(identifier, monthYear) {
    const member = await findMemberByIdentifier(identifier);
    if (!member) {
      return { member: null, paid: false, payment: null, creditBalance: 0 };
    }
    const payment = await getPaymentByMemberAndMonthYear(member.jid, monthYear);
    return {
      member,
      paid: Boolean(payment),
      payment,
      creditBalance: Number(member.credit_balance ?? 0),
    };
  }

  async function hasTransactionId(transactionId) {
    const normalized = normalizeTransactionId(transactionId);
    if (!normalized) return false;

    const txRes = await client.execute({
      sql: 'SELECT 1 AS found FROM transactions WHERE transaction_id = ? LIMIT 1',
      args: [normalized],
    });
    if (txRes.rows.length > 0) {
      return true;
    }

    const payRes = await client.execute({
      sql: 'SELECT 1 AS found FROM payments WHERE transaction_id = ? LIMIT 1',
      args: [normalized],
    });
    return payRes.rows.length > 0;
  }

  async function recordPayment({
    memberJid,
    monthYear,
    month,
    amount,
    paymentDate = null,
    recipient,
    transactionId,
  }) {
    const resolvedMonthYear = monthYear ?? month;
    const normalizedTx = normalizeTransactionId(transactionId);
    if (!normalizedTx) {
      throw new Error('id_transacao inválido.');
    }

    const member = await findMemberByIdentifier(memberJid);
    if (!member) {
      throw new Error(`Membro não encontrado para o JID: ${memberJid}`);
    }

    try {
      const info = await client.execute({
        sql: `
          INSERT INTO payments (member_jid, month_year, amount, payment_date, recipient, transaction_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        args: [
          member.jid,
          resolvedMonthYear,
          Number(amount),
          paymentDate ? String(paymentDate) : null,
          String(recipient),
          normalizedTx,
        ],
      });

      return {
        id: Number(info.lastInsertRowid),
        member_jid: member.jid,
        month_year: resolvedMonthYear,
        amount: Number(amount),
        payment_date: paymentDate ? String(paymentDate) : null,
        recipient: String(recipient),
        transaction_id: normalizedTx,
      };
    } catch (err) {
      const errMessage = String(err?.message ?? '');
      const isUniqueConstraint =
        err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        err?.code === 'SQLITE_CONSTRAINT' ||
        /UNIQUE constraint failed/i.test(errMessage);

      if (isUniqueConstraint) {
        if (errMessage.includes('transaction_id')) {
          const dupErr = new Error('Comprovante já utilizado anteriormente (id_transacao duplicado).');
          dupErr.code = 'DUPLICATE_TRANSACTION';
          throw dupErr;
        }
        const monthErr = new Error('Pagamento deste mês já registrado para este membro.');
        monthErr.code = 'ALREADY_PAID';
        throw monthErr;
      }
      throw err;
    }
  }

  /**
   * Registra um pagamento com liquidação em cascata (FIFO) e saldo de crédito acumulado.
   * Quita meses pendentes do mais antigo para o mais recente (atrasados, atual e futuros)
   * e guarda eventual troco em `members.credit_balance`.
   */
  async function recordCascadingPayment({
    memberJid,
    currentMonth,
    monthlyFee,
    amount,
    paymentDate = null,
    recipient,
    transactionId,
    startMonth = null,
  }) {
    const normalizedTx = normalizeTransactionId(transactionId);
    if (!normalizedTx) {
      throw new Error('id_transacao inválido.');
    }

    const monthlyFeeCents = toCents(monthlyFee);
    if (!Number.isFinite(monthlyFeeCents) || monthlyFeeCents <= 0) {
      throw new Error('Valor da mensalidade (EXPECTED_AMOUNT) inválido.');
    }

    const paidCents = toCents(amount);
    if (!Number.isFinite(paidCents) || paidCents <= 0) {
      throw new Error('Valor do pagamento inválido.');
    }

    const member = await findMemberByIdentifier(memberJid);
    if (!member) {
      throw new Error(`Membro não encontrado para o JID: ${memberJid}`);
    }

    if (await hasTransactionId(normalizedTx)) {
      const dupErr = new Error('Comprovante já utilizado anteriormente (id_transacao duplicado).');
      dupErr.code = 'DUPLICATE_TRANSACTION';
      throw dupErr;
    }

    const paidMonths = await getPaidMonthsForMember(member.jid);
    const paidMonthsSet = new Set(paidMonths);

    const candidateStarts = [currentMonth];
    const memberCreatedMonth = extractMonthYear(member.created_at);
    if (memberCreatedMonth) candidateStarts.push(memberCreatedMonth);
    if (paidMonths.length > 0) candidateStarts.push(paidMonths[0]);
    if (startMonth) candidateStarts.push(startMonth);

    const oldestMonth = candidateStarts.sort()[0];

    const creditBeforeCents = Math.max(0, toCents(member.credit_balance ?? 0));
    let availableCents = paidCents + creditBeforeCents;

    const settledMonths = [];
    let cursorMonth = oldestMonth;

    while (availableCents >= monthlyFeeCents) {
      while (paidMonthsSet.has(cursorMonth)) {
        cursorMonth = addMonths(cursorMonth, 1);
      }

      const txForRow =
        settledMonths.length === 0 ? normalizedTx : `${normalizedTx}#${cursorMonth}`;

      settledMonths.push({
        month_year: cursorMonth,
        amount: fromCents(monthlyFeeCents),
        transaction_id: txForRow,
      });

      paidMonthsSet.add(cursorMonth);
      availableCents -= monthlyFeeCents;
      cursorMonth = addMonths(cursorMonth, 1);
    }

    // Descobre o próximo mês pendente (útil para feedback quando ainda falta valor)
    let nextPendingMonth = cursorMonth;
    while (paidMonthsSet.has(nextPendingMonth)) {
      nextPendingMonth = addMonths(nextPendingMonth, 1);
    }

    const creditBefore = fromCents(creditBeforeCents);
    const creditAfter = fromCents(availableCents);
    const paidDateStr = paymentDate ? String(paymentDate) : null;
    const recipientStr = String(recipient);

    const statements = [
      {
        sql: `
          INSERT INTO transactions (
            transaction_id,
            member_jid,
            amount,
            payment_date,
            recipient,
            credit_before,
            credit_after,
            settled_months
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        args: [
          normalizedTx,
          member.jid,
          fromCents(paidCents),
          paidDateStr,
          recipientStr,
          creditBefore,
          creditAfter,
          JSON.stringify(settledMonths.map((item) => item.month_year)),
        ],
      },
    ];

    for (const item of settledMonths) {
      statements.push({
        sql: `
          INSERT INTO payments (member_jid, month_year, amount, payment_date, recipient, transaction_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        args: [
          member.jid,
          item.month_year,
          item.amount,
          paidDateStr,
          recipientStr,
          item.transaction_id,
        ],
      });
    }

    statements.push({
      sql: `
        UPDATE members
        SET credit_balance = ?, updated_at = datetime('now')
        WHERE jid = ?
      `,
      args: [creditAfter, member.jid],
    });

    try {
      await client.batch(statements, 'write');
    } catch (err) {
      const errMessage = String(err?.message ?? '');
      const isUniqueConstraint =
        err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        err?.code === 'SQLITE_CONSTRAINT' ||
        /UNIQUE constraint failed/i.test(errMessage);

      if (isUniqueConstraint) {
        if (errMessage.includes('transaction_id')) {
          const dupErr = new Error('Comprovante já utilizado anteriormente (id_transacao duplicado).');
          dupErr.code = 'DUPLICATE_TRANSACTION';
          throw dupErr;
        }
        const monthErr = new Error('Pagamento deste mês já registrado para este membro.');
        monthErr.code = 'ALREADY_PAID';
        throw monthErr;
      }
      throw err;
    }

    return {
      member_jid: member.jid,
      transaction_id: normalizedTx,
      amount_paid: fromCents(paidCents),
      credit_before: creditBefore,
      available_total: fromCents(paidCents + creditBeforeCents),
      settled_months: settledMonths,
      credit_balance: creditAfter,
      next_pending_month: nextPendingMonth,
      amount_needed_for_next: fromCents(Math.max(0, monthlyFeeCents - availableCents)),
    };
  }

  async function getMonthlySummary(monthYear, { excludeJids = [] } = {}) {
    const excluded = new Set(excludeJids.filter(Boolean));
    const res = await client.execute({
      sql: `
        SELECT
          m.jid,
          m.lid,
          m.mention_jid,
          m.name,
          m.credit_balance,
          p.id AS payment_id,
          p.amount AS paid_amount,
          p.payment_date AS payment_date,
          p.recipient AS payment_recipient,
          p.transaction_id AS transaction_id,
          p.created_at AS paid_at
        FROM members m
        LEFT JOIN payments p
          ON p.member_jid = m.jid AND p.month_year = ?
        WHERE m.active = 1
        ORDER BY COALESCE(NULLIF(m.name, ''), m.jid) COLLATE NOCASE ASC
      `,
      args: [monthYear],
    });
    const rows = mapRows(res);

    return rows
      .filter((row) => !excluded.has(row.jid) && (!row.lid || !excluded.has(row.lid)))
      .map((row) => ({
        jid: row.jid,
        lid: row.lid,
        mention_jid: row.mention_jid,
        name: row.name,
        credit_balance: Number(row.credit_balance ?? 0),
        paid: Boolean(row.payment_id),
        payment: row.payment_id
          ? {
              id: row.payment_id,
              amount: row.paid_amount,
              payment_date: row.payment_date,
              recipient: row.payment_recipient,
              transaction_id: row.transaction_id,
              created_at: row.paid_at,
            }
          : null,
      }));
  }

  async function getPendingMembers(monthYear, options = {}) {
    const summary = await getMonthlySummary(monthYear, options);
    return summary.filter((member) => !member.paid);
  }

  async function getExportRows() {
    const res = await client.execute(`
      SELECT
        m.name,
        m.jid,
        m.active,
        m.credit_balance,
        p.month_year,
        p.amount,
        p.payment_date,
        p.recipient,
        p.transaction_id,
        p.created_at AS payment_created_at
      FROM members m
      LEFT JOIN payments p ON p.member_jid = m.jid
      ORDER BY
        COALESCE(NULLIF(m.name, ''), m.jid) COLLATE NOCASE ASC,
        p.month_year ASC
    `);
    return mapRows(res);
  }

  return {
    client,
    upsertMember,
    syncMembers,
    findMemberByIdentifier,
    getMemberCreditBalance,
    getPaymentByMemberAndMonthYear,
    getPaidMonthsForMember,
    getMemberStatus,
    hasTransactionId,
    recordPayment,
    recordCascadingPayment,
    getMonthlySummary,
    getPendingMembers,
    getExportRows,
    close: () => {
      if (ownsClient && typeof client.close === 'function') {
        client.close();
      }
    },
  };
}
