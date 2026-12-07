import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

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
 * Cria e inicializa o banco SQLite com better-sqlite3.
 * @param {string} [dbPath='./data/rateio.sqlite']
 */
export function createDatabase(dbPath = './data/rateio.sqlite') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS members (
      jid TEXT PRIMARY KEY,
      lid TEXT UNIQUE,
      mention_jid TEXT NOT NULL,
      name TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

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
    );
  `);

  // Migração automática caso exista um banco anterior com a coluna "month"
  const paymentColumns = db.prepare('PRAGMA table_info(payments)').all();
  if (
    paymentColumns.some((col) => col.name === 'month') &&
    !paymentColumns.some((col) => col.name === 'month_year')
  ) {
    db.exec('ALTER TABLE payments RENAME COLUMN month TO month_year');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_payments_month_year ON payments(month_year);
    CREATE INDEX IF NOT EXISTS idx_members_lid ON members(lid);
  `);

  const stmtFindByJid = db.prepare('SELECT * FROM members WHERE jid = ?');
  const stmtFindByLid = db.prepare('SELECT * FROM members WHERE lid = ?');
  const stmtFindByAny = db.prepare('SELECT * FROM members WHERE jid = ? OR lid = ? OR mention_jid = ? LIMIT 1');

  const stmtInsertMember = db.prepare(`
    INSERT INTO members (jid, lid, mention_jid, name, active, updated_at)
    VALUES (@jid, @lid, @mention_jid, @name, @active, datetime('now'))
    ON CONFLICT(jid) DO UPDATE SET
      lid = COALESCE(excluded.lid, members.lid),
      mention_jid = excluded.mention_jid,
      name = COALESCE(NULLIF(excluded.name, ''), members.name),
      active = excluded.active,
      updated_at = datetime('now')
  `);

  const stmtUpdateMemberByLid = db.prepare(`
    UPDATE members
    SET
      mention_jid = @mention_jid,
      name = COALESCE(NULLIF(@name, ''), name),
      active = @active,
      updated_at = datetime('now')
    WHERE lid = @lid
  `);

  const stmtDeactivateAll = db.prepare("UPDATE members SET active = 0, updated_at = datetime('now')");

  const stmtGetPaymentByMemberAndMonthYear = db.prepare(`
    SELECT * FROM payments
    WHERE member_jid = ? AND month_year = ?
    LIMIT 1
  `);

  const stmtHasTransaction = db.prepare(`
    SELECT 1 FROM payments WHERE transaction_id = ? LIMIT 1
  `);

  const stmtInsertPayment = db.prepare(`
    INSERT INTO payments (member_jid, month_year, amount, payment_date, recipient, transaction_id)
    VALUES (@member_jid, @month_year, @amount, @payment_date, @recipient, @transaction_id)
  `);

  const stmtListActiveMembersWithPayments = db.prepare(`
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
  `);

  function upsertMember({ jid, lid = null, mentionJid = null, name = null, active = 1 }) {
    if (!jid) {
      throw new Error('jid é obrigatório para cadastrar membro.');
    }

    const cleanLid = lid || null;
    const cleanMention = mentionJid || jid;
    const cleanName = name ? String(name).trim() : null;
    const activeInt = active ? 1 : 0;

    // Caso o membro tenha sido salvo anteriormente apenas pelo LID e agora recebemos o mesmo LID
    if (cleanLid) {
      const existingByJid = stmtFindByJid.get(jid);
      const existingByLid = stmtFindByLid.get(cleanLid);

      if (!existingByJid && existingByLid) {
        stmtUpdateMemberByLid.run({
          lid: cleanLid,
          mention_jid: cleanMention,
          name: cleanName,
          active: activeInt,
        });
        return stmtFindByLid.get(cleanLid);
      }
    }

    stmtInsertMember.run({
      jid,
      lid: cleanLid,
      mention_jid: cleanMention,
      name: cleanName,
      active: activeInt,
    });

    return stmtFindByJid.get(jid);
  }

  const syncMembersTx = db.transaction((participants) => {
    stmtDeactivateAll.run();
    const synced = [];
    for (const p of participants) {
      synced.push(
        upsertMember({
          jid: p.jid,
          lid: p.lid ?? null,
          mentionJid: p.mentionJid ?? p.jid,
          name: p.name ?? null,
          active: 1,
        }),
      );
    }
    return synced;
  });

  function findMemberByIdentifier(identifier) {
    if (!identifier) return null;
    return stmtFindByAny.get(identifier, identifier, identifier) ?? null;
  }

  function getPaymentByMemberAndMonthYear(memberJid, monthYear) {
    return stmtGetPaymentByMemberAndMonthYear.get(memberJid, monthYear) ?? null;
  }

  function getMemberStatus(identifier, monthYear) {
    const member = findMemberByIdentifier(identifier);
    if (!member) {
      return { member: null, paid: false, payment: null };
    }
    const payment = getPaymentByMemberAndMonthYear(member.jid, monthYear);
    return {
      member,
      paid: Boolean(payment),
      payment,
    };
  }

  function hasTransactionId(transactionId) {
    const normalized = normalizeTransactionId(transactionId);
    if (!normalized) return false;
    return Boolean(stmtHasTransaction.get(normalized));
  }

  function recordPayment({ memberJid, monthYear, month, amount, paymentDate = null, recipient, transactionId }) {
    const resolvedMonthYear = monthYear ?? month;
    const normalizedTx = normalizeTransactionId(transactionId);
    if (!normalizedTx) {
      throw new Error('id_transacao inválido.');
    }

    const member = findMemberByIdentifier(memberJid);
    if (!member) {
      throw new Error(`Membro não encontrado para o JID: ${memberJid}`);
    }

    try {
      const info = stmtInsertPayment.run({
        member_jid: member.jid,
        month_year: resolvedMonthYear,
        amount: Number(amount),
        payment_date: paymentDate ? String(paymentDate) : null,
        recipient: String(recipient),
        transaction_id: normalizedTx,
      });

      return {
        id: info.lastInsertRowid,
        member_jid: member.jid,
        month_year: resolvedMonthYear,
        amount: Number(amount),
        payment_date: paymentDate ? String(paymentDate) : null,
        recipient: String(recipient),
        transaction_id: normalizedTx,
      };
    } catch (err) {
      if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        if (String(err.message).includes('transaction_id')) {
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

  function getMonthlySummary(monthYear, { excludeJids = [] } = {}) {
    const excluded = new Set(excludeJids.filter(Boolean));
    const rows = stmtListActiveMembersWithPayments.all(monthYear);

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

  function getPendingMembers(monthYear, options = {}) {
    return getMonthlySummary(monthYear, options).filter((member) => !member.paid);
  }

  return {
    db,
    upsertMember,
    syncMembers: (participants) => syncMembersTx(participants),
    findMemberByIdentifier,
    getPaymentByMemberAndMonthYear,
    getMemberStatus,
    hasTransactionId,
    recordPayment,
    getMonthlySummary,
    getPendingMembers,
    close: () => db.close(),
  };
}
