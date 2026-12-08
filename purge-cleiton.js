import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createDatabase } from './database.js';
import { FIX_2026_MIGRATION_ID } from './fix-2026.js';
import { SEED_2026_MIGRATION_ID } from './seed-2026.js';

export const PURGE_CLEITON_MIGRATION_ID = 'purge_cleiton_like_v1';

/**
 * Rotina única (com trava em `app_migrations`, sem mexer em `baileys_auth`) para apagar
 * todos os registros de "Cleiton" das tabelas `payments`, `transactions` e `members`
 * usando `LIKE '%Cleiton%'` (case-insensitive via LOWER).
 */
export async function runPurgeCleitonOnce(db, logger = console) {
  const client = db?.client;
  if (!client || typeof client.execute !== 'function') {
    throw new Error('Instância de banco Turso válida é obrigatória para runPurgeCleitonOnce.');
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const alreadyApplied = await client.execute({
    sql: 'SELECT 1 AS applied FROM app_migrations WHERE id = ? LIMIT 1',
    args: [PURGE_CLEITON_MIGRATION_ID],
  });

  if (alreadyApplied.rows.length > 0) {
    return { applied: false, reason: 'ALREADY_APPLIED' };
  }

  const pattern = '%cleiton%';

  const statements = [
    {
      sql: `
        DELETE FROM payments
        WHERE member_jid IN (
          SELECT jid FROM members
          WHERE LOWER(COALESCE(name, '')) LIKE ?
             OR LOWER(jid) LIKE ?
        )
        OR LOWER(transaction_id) LIKE ?
      `,
      args: [pattern, pattern, pattern],
    },
    {
      sql: `
        DELETE FROM transactions
        WHERE member_jid IN (
          SELECT jid FROM members
          WHERE LOWER(COALESCE(name, '')) LIKE ?
             OR LOWER(jid) LIKE ?
        )
      `,
      args: [pattern, pattern],
    },
    {
      sql: `
        DELETE FROM members
        WHERE LOWER(COALESCE(name, '')) LIKE ?
           OR LOWER(jid) LIKE ?
      `,
      args: [pattern, pattern],
    },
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
      args: [PURGE_CLEITON_MIGRATION_ID],
    },
  ];

  const results = await client.batch(statements, 'write');
  const deletedPayments = Number(results[0]?.rowsAffected ?? 0);
  const deletedTransactions = Number(results[1]?.rowsAffected ?? 0);
  const deletedMembers = Number(results[2]?.rowsAffected ?? 0);

  logger.info(
    `[Purge Cleiton] Concluído: ${deletedMembers} membro(s), ${deletedPayments} pagamento(s) e ${deletedTransactions} transação(ões) removidos.`,
  );

  return {
    applied: true,
    deletedMembers,
    deletedPayments,
    deletedTransactions,
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  const db = await createDatabase({
    url: process.env.TURSO_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
  try {
    const result = await runPurgeCleitonOnce(db, console);
    console.log('[Purge Cleiton] Resultado:', JSON.stringify(result));
  } finally {
    db.close();
  }
}
