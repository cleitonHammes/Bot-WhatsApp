import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createDatabase } from './database.js';
import { FIX_2026_MIGRATION_ID } from './fix-2026.js';
import { SEED_2026_MIGRATION_ID } from './seed-2026.js';

export const ADJUST_2026_MIGRATION_ID = 'adjust_2026_gabriel_tiago_v1';

const TARGET_ADJUSTMENTS = [
  {
    slug: 'GABRIEL',
    fullName: 'Gabriel Anhaia Drabecki',
    placeholderJid: 'seed-gabriel-anhaia-drabecki@local',
    matchTokens: ['gabriel'],
    paidMonths: [
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05',
      '2026-06', '2026-07', '2026-08', '2026-09', '2026-10',
    ],
    pendingMonths: ['2026-11', '2026-12'],
  },
  {
    slug: 'TIAGO',
    fullName: 'Tiago José Hammes',
    placeholderJid: 'seed-tiago-jose-hammes@local',
    matchTokens: ['tiago', 'thiago'],
    paidMonths: [
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05',
      '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11',
    ],
    pendingMonths: ['2026-12'],
  },
];

function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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

function findMatchingMember(target, members) {
  const candidates = members.filter((m) => {
    if (m.jid === target.placeholderJid) return true;
    const norm = normalizeText(m.name);
    if (!norm) return false;
    const tokens = norm.split(' ');
    return target.matchTokens.some((token) => tokens.includes(token));
  });

  if (candidates.length === 0) return null;
  // Prefere o JID real do WhatsApp caso exista junto com um placeholder
  return candidates.find((m) => !String(m.jid).startsWith('seed-')) ?? candidates[0];
}

/**
 * Executa o ajuste único de pagamentos de 2026 no Turso (com trava em `app_migrations`):
 * - Gabriel Anhaia Drabecki: 2026-01 a 2026-10 PAGOS; 2026-11 e 2026-12 PENDENTES;
 * - Tiago José Hammes: 2026-01 a 2026-11 PAGOS; 2026-12 PENDENTE;
 * - Não altera `baileys_auth` e mantém os scripts anteriores desativados.
 */
export async function runAdjust2026PaymentsOnce(db, config = {}, logger = console) {
  const client = db?.client;
  if (!client || typeof client.execute !== 'function') {
    throw new Error('Instância de banco Turso válida é obrigatória para runAdjust2026PaymentsOnce.');
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const alreadyApplied = await client.execute({
    sql: 'SELECT 1 AS applied FROM app_migrations WHERE id = ? LIMIT 1',
    args: [ADJUST_2026_MIGRATION_ID],
  });

  if (alreadyApplied.rows.length > 0) {
    return { applied: false, reason: 'ALREADY_APPLIED' };
  }

  const membersRes = await client.execute('SELECT * FROM members');
  const existingMembers = mapRows(membersRes);

  const amount =
    Number.isFinite(Number(config.expectedAmount)) && Number(config.expectedAmount) > 0
      ? Number(config.expectedAmount)
      : 15;
  const recipient = String(config.recipientName ?? '').trim() || 'Cleiton Jhonatan Hammes';

  const statements = [];
  const summary = [];

  for (const target of TARGET_ADJUSTMENTS) {
    const matched = findMatchingMember(target, existingMembers);
    const memberJid = matched ? matched.jid : target.placeholderJid;

    if (matched) {
      statements.push({
        sql: `
          UPDATE members
          SET name = ?, active = 1, updated_at = datetime('now')
          WHERE jid = ?
        `,
        args: [target.fullName, memberJid],
      });
    } else {
      statements.push({
        sql: `
          INSERT INTO members (jid, lid, mention_jid, name, active, credit_balance, updated_at)
          VALUES (?, NULL, ?, ?, 1, 0, datetime('now'))
          ON CONFLICT(jid) DO UPDATE SET
            name = excluded.name,
            active = 1,
            updated_at = datetime('now')
        `,
        args: [memberJid, memberJid, target.fullName],
      });
    }

    // Garante meses PAGOS
    for (const monthYear of target.paidMonths) {
      statements.push({
        sql: `
          INSERT INTO payments (member_jid, month_year, amount, payment_date, recipient, transaction_id)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(member_jid, month_year) DO NOTHING
        `,
        args: [
          memberJid,
          monthYear,
          amount,
          `${monthYear}-10`,
          recipient,
          `ADJ-2026-${target.slug}-${monthYear}`,
        ],
      });
    }

    // Remove meses que devem ficar PENDENTES
    if (target.pendingMonths.length > 0) {
      const placeholders = target.pendingMonths.map(() => '?').join(', ');
      statements.push({
        sql: `DELETE FROM payments WHERE member_jid = ? AND month_year IN (${placeholders})`,
        args: [memberJid, ...target.pendingMonths],
      });
    }

    summary.push({
      jid: memberJid,
      name: target.fullName,
      paidMonths: target.paidMonths,
      pendingMonths: target.pendingMonths,
    });
  }

  // Marca este ajuste e mantém os scripts anteriores travados
  statements.push(
    {
      sql: 'INSERT OR IGNORE INTO app_migrations (id) VALUES (?)',
      args: [SEED_2026_MIGRATION_ID],
    },
    {
      sql: 'INSERT OR IGNORE INTO app_migrations (id) VALUES (?)',
      args: [FIX_2026_MIGRATION_ID],
    },
    {
      sql: 'INSERT INTO app_migrations (id) VALUES (?)',
      args: [ADJUST_2026_MIGRATION_ID],
    },
  );

  await client.batch(statements, 'write');

  logger.info(
    '[Adjust 2026] Concluído: Gabriel (jan-out/2026 pagos, nov-dez/2026 pendentes) e Tiago (jan-nov/2026 pagos, dez/2026 pendente).',
  );

  return {
    applied: true,
    members: summary,
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  const expectedAmount = Number.parseFloat(String(process.env.EXPECTED_AMOUNT ?? '15').replace(',', '.'));
  const db = await createDatabase({
    url: process.env.TURSO_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
  try {
    const result = await runAdjust2026PaymentsOnce(
      db,
      {
        expectedAmount: Number.isFinite(expectedAmount) && expectedAmount > 0 ? expectedAmount : 15,
        recipientName: (process.env.RECIPIENT_NAME ?? '').trim(),
      },
      console,
    );
    console.log('[Adjust 2026] Resultado:', JSON.stringify(result));
  } finally {
    db.close();
  }
}
