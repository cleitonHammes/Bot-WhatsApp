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

    // Caso o membro tenha sido salvo anteriormente apenas pelo LID e agora recebemos o mesmo LID
    if (cleanLid) {
      const existingByJid = await findByJid(jid, executor);
      const existingByLid = await findByLid(cleanLid, executor);

      if (!existingByJid && existingByLid) {
        await executor.execute({
          sql: `
            UPDATE members
            SET
              mention_jid = ?,
              name = COALESCE(NULLIF(?, ''), name),
              active = ?,
              updated_at = datetime('now')
            WHERE lid = ?
          `,
          args: [cleanMention, cleanName, activeInt, cleanLid],
        });
        return findByLid(cleanLid, executor);
      }
    }

    await executor.execute({
      sql: `
        INSERT INTO members (jid, lid, mention_jid, name, active, updated_at)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(jid) DO UPDATE SET
          lid = COALESCE(excluded.lid, members.lid),
          mention_jid = excluded.mention_jid,
          name = COALESCE(NULLIF(excluded.name, ''), members.name),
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
      { sql: "UPDATE members SET active = 0, updated_at = datetime('now')", args: [] },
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
              name = COALESCE(NULLIF(?, ''), name),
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
              name = COALESCE(NULLIF(excluded.name, ''), members.name),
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

  async function getPaymentByMemberAndMonthYear(memberJid, monthYear) {
    const res = await client.execute({
      sql: 'SELECT * FROM payments WHERE member_jid = ? AND month_year = ? LIMIT 1',
      args: [memberJid, monthYear],
    });
    return mapFirstRow(res);
  }

  async function getMemberStatus(identifier, monthYear) {
    const member = await findMemberByIdentifier(identifier);
    if (!member) {
      return { member: null, paid: false, payment: null };
    }
    const payment = await getPaymentByMemberAndMonthYear(member.jid, monthYear);
    return {
      member,
      paid: Boolean(payment),
      payment,
    };
  }

  async function hasTransactionId(transactionId) {
    const normalized = normalizeTransactionId(transactionId);
    if (!normalized) return false;
    const res = await client.execute({
      sql: 'SELECT 1 AS found FROM payments WHERE transaction_id = ? LIMIT 1',
      args: [normalized],
    });
    return res.rows.length > 0;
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

  async function getMonthlySummary(monthYear, { excludeJids = [] } = {}) {
    const excluded = new Set(excludeJids.filter(Boolean));
    const res = await client.execute({
      sql: `
        SELECT
          m.jid,
          m.lid,
          m.mention_jid,
          m.name,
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

  return {
    client,
    upsertMember,
    syncMembers,
    findMemberByIdentifier,
    getPaymentByMemberAndMonthYear,
    getMemberStatus,
    hasTransactionId,
    recordPayment,
    getMonthlySummary,
    getPendingMembers,
    close: () => {
      if (ownsClient && typeof client.close === 'function') {
        client.close();
      }
    },
  };
}
