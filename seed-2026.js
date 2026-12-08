import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createDatabase } from './database.js';

export const SEED_2026_MIGRATION_ID = 'seed_2026_members_paid_v1';

export const SEED_2026_MEMBERS = [
  {
    slug: 'CLEITON',
    fullName: 'Cleiton Jhonatan Hammes',
    placeholderJid: 'seed-cleiton-jhonatan-hammes@local',
    matchTokens: ['cleiton'],
    matchAdminJid: true,
  },
  {
    slug: 'TIAGO',
    fullName: 'Tiago José Hammes',
    placeholderJid: 'seed-tiago-jose-hammes@local',
    matchTokens: ['tiago', 'thiago'],
    matchAdminJid: false,
  },
  {
    slug: 'GABRIEL',
    fullName: 'Gabriel Anhaia Drabecki',
    placeholderJid: 'seed-gabriel-anhaia-drabecki@local',
    matchTokens: ['gabriel'],
    matchAdminJid: false,
  },
];

export const MONTHS_2026 = Array.from(
  { length: 12 },
  (_, index) => `2026-${String(index + 1).padStart(2, '0')}`,
);

function normalizeForMatch(value) {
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

function findMatchingExistingMember(target, existingMembers, usedJids, adminJid) {
  if (target.matchAdminJid && adminJid) {
    const byAdmin = existingMembers.find(
      (m) =>
        !usedJids.has(m.jid) &&
        (m.jid === adminJid || m.lid === adminJid || m.mention_jid === adminJid),
    );
    if (byAdmin) return byAdmin;
  }

  const byPlaceholder = existingMembers.find(
    (m) => !usedJids.has(m.jid) && m.jid === target.placeholderJid,
  );
  if (byPlaceholder) return byPlaceholder;

  const byName = existingMembers.find((m) => {
    if (usedJids.has(m.jid)) return false;
    const norm = normalizeForMatch(m.name);
    if (!norm) return false;
    const tokens = norm.split(' ');
    return target.matchTokens.some((token) => tokens.includes(token));
  });
  return byName ?? null;
}

/**
 * Executa a carga inicial única (protegida por trava na tabela `app_migrations`):
 * - Define os 3 integrantes oficiais e remove integrantes antigos/testes;
 * - Marca os 12 meses de 2026 (2026-01 a 2026-12) como PAGOS para os 3;
 * - NÃO toca na tabela `baileys_auth`.
 */
export async function runSeed2026Once(db, config = {}, logger = console) {
  const client = db?.client;
  if (!client || typeof client.execute !== 'function') {
    throw new Error('Instância de banco Turso válida é obrigatória para runSeed2026Once.');
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const alreadyApplied = await client.execute({
    sql: 'SELECT 1 AS applied FROM app_migrations WHERE id = ? LIMIT 1',
    args: [SEED_2026_MIGRATION_ID],
  });

  if (alreadyApplied.rows.length > 0) {
    return { applied: false, reason: 'ALREADY_APPLIED' };
  }

  const existingRes = await client.execute('SELECT * FROM members');
  const existingMembers = mapRows(existingRes);
  const usedJids = new Set();

  const adminJid = String(config.adminJid ?? '').trim();
  const amount =
    Number.isFinite(Number(config.expectedAmount)) && Number(config.expectedAmount) > 0
      ? Number(config.expectedAmount)
      : 15;
  const recipient = String(config.recipientName ?? '').trim() || 'Cleiton Jhonatan Hammes';

  const statements = [];
  const keptMembers = [];

  for (const target of SEED_2026_MEMBERS) {
    const matched = findMatchingExistingMember(target, existingMembers, usedJids, adminJid);

    if (matched) {
      usedJids.add(matched.jid);
      keptMembers.push({ ...target, jid: matched.jid });
      statements.push({
        sql: `
          UPDATE members
          SET name = ?, active = 1, updated_at = datetime('now')
          WHERE jid = ?
        `,
        args: [target.fullName, matched.jid],
      });
    } else {
      usedJids.add(target.placeholderJid);
      keptMembers.push({ ...target, jid: target.placeholderJid });
      statements.push({
        sql: `
          INSERT INTO members (jid, lid, mention_jid, name, active, credit_balance, updated_at)
          VALUES (?, NULL, ?, ?, 1, 0, datetime('now'))
          ON CONFLICT(jid) DO UPDATE SET
            name = excluded.name,
            active = 1,
            updated_at = datetime('now')
        `,
        args: [target.placeholderJid, target.placeholderJid, target.fullName],
      });
    }
  }

  const keptJids = keptMembers.map((m) => m.jid);
  const placeholders = keptJids.map(() => '?').join(', ');
  statements.push({
    sql: `DELETE FROM members WHERE jid NOT IN (${placeholders})`,
    args: keptJids,
  });

  for (const member of keptMembers) {
    for (const monthYear of MONTHS_2026) {
      const txId = `SEED-2026-${member.slug}-${monthYear}`;
      const paymentDate = `${monthYear}-10`;
      statements.push({
        sql: `
          INSERT INTO payments (member_jid, month_year, amount, payment_date, recipient, transaction_id)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(member_jid, month_year) DO NOTHING
        `,
        args: [member.jid, monthYear, amount, paymentDate, recipient, txId],
      });
    }
  }

  statements.push({
    sql: 'INSERT INTO app_migrations (id) VALUES (?)',
    args: [SEED_2026_MIGRATION_ID],
  });

  await client.batch(statements, 'write');

  logger.info(
    `[Seed 2026] Concluído: ${keptMembers.length} integrantes definidos e 12 meses de 2026 marcados como pagos.`,
  );

  return {
    applied: true,
    members: keptMembers.map((m) => ({ jid: m.jid, name: m.fullName })),
    monthsCount: MONTHS_2026.length,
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
    const result = await runSeed2026Once(
      db,
      {
        adminJid: (process.env.ADMIN_JID ?? '').trim(),
        expectedAmount: Number.isFinite(expectedAmount) && expectedAmount > 0 ? expectedAmount : 15,
        recipientName: (process.env.RECIPIENT_NAME ?? '').trim(),
      },
      console,
    );
    console.log('[Seed 2026] Resultado:', JSON.stringify(result));
  } finally {
    db.close();
  }
}
