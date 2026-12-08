import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createDatabase } from './database.js';
import { SEED_2026_MIGRATION_ID } from './seed-2026.js';

export const FIX_2026_MIGRATION_ID = 'fix_remove_dec2026_and_cleiton_v1';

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

function isCleitonMember(member, adminJid) {
  if (!member) return false;
  if (member.jid === 'seed-cleiton-jhonatan-hammes@local') return true;
  if (
    adminJid &&
    (member.jid === adminJid || member.lid === adminJid || member.mention_jid === adminJid)
  ) {
    return true;
  }
  const normName = normalizeText(member.name);
  if (!normName) return false;
  const tokens = normName.split(' ');
  return tokens.includes('cleiton');
}

/**
 * Executa o ajuste único no banco Turso (protegido por trava em `app_migrations`):
 * 1. Remove o pagamento de dezembro de 2026 (`2026-12`) de todos os integrantes;
 * 2. Exclui Cleiton Jhonatan Hammes (e seus pagamentos/transações) da base;
 * 3. Mantém `baileys_auth` intacta e garante a trava do seed antigo de 2026.
 */
export async function runFix2026Once(db, config = {}, logger = console) {
  const client = db?.client;
  if (!client || typeof client.execute !== 'function') {
    throw new Error('Instância de banco Turso válida é obrigatória para runFix2026Once.');
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const alreadyApplied = await client.execute({
    sql: 'SELECT 1 AS applied FROM app_migrations WHERE id = ? LIMIT 1',
    args: [FIX_2026_MIGRATION_ID],
  });

  if (alreadyApplied.rows.length > 0) {
    return { applied: false, reason: 'ALREADY_APPLIED' };
  }

  const adminJid = String(config.adminJid ?? '').trim();
  const membersRes = await client.execute('SELECT * FROM members');
  const members = mapRows(membersRes);

  const cleitonJids = members
    .filter((member) => isCleitonMember(member, adminJid))
    .map((member) => member.jid);

  const statements = [
    // 1) Remove dezembro de 2026 (2026-12) de todos os integrantes
    {
      sql: 'DELETE FROM payments WHERE month_year = ?',
      args: ['2026-12'],
    },
  ];

  // 2) Remove Cleiton Jhonatan Hammes (filhos primeiro para evitar erro de FK)
  if (cleitonJids.length > 0) {
    const placeholders = cleitonJids.map(() => '?').join(', ');
    statements.push(
      {
        sql: `DELETE FROM payments WHERE member_jid IN (${placeholders})`,
        args: cleitonJids,
      },
      {
        sql: `DELETE FROM transactions WHERE member_jid IN (${placeholders})`,
        args: cleitonJids,
      },
      {
        sql: `DELETE FROM members WHERE jid IN (${placeholders})`,
        args: cleitonJids,
      },
    );
  }

  // Garante que nem o seed antigo nem este ajuste rodem novamente
  statements.push(
    {
      sql: 'INSERT OR IGNORE INTO app_migrations (id) VALUES (?)',
      args: [SEED_2026_MIGRATION_ID],
    },
    {
      sql: 'INSERT INTO app_migrations (id) VALUES (?)',
      args: [FIX_2026_MIGRATION_ID],
    },
  );

  await client.batch(statements, 'write');

  logger.info(
    `[Fix 2026] Concluído: dezembro/2026 removido de todos os integrantes e ${cleitonJids.length} registro(s) de Cleiton Jhonatan Hammes excluído(s).`,
  );

  return {
    applied: true,
    removedMonth: '2026-12',
    removedMemberJids: cleitonJids,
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
    const result = await runFix2026Once(
      db,
      { adminJid: (process.env.ADMIN_JID ?? '').trim() },
      console,
    );
    console.log('[Fix 2026] Resultado:', JSON.stringify(result));
  } finally {
    db.close();
  }
}
