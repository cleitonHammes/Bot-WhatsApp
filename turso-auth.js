import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

/**
 * Cria um AuthenticationState do Baileys persistido na tabela `baileys_auth` no Turso.
 * Substitui `useMultiFileAuthState` para rodar sem disco persistente (Render/Koyeb).
 *
 * @param {import('@libsql/client').Client} client
 * @param {object} [options]
 * @param {string} [options.sessionId='default']
 * @returns {Promise<{
 *   state: import('@whiskeysockets/baileys').AuthenticationState,
 *   saveCreds: () => Promise<void>,
 *   clearState: () => Promise<void>,
 * }>}
 */
export async function useTursoAuthState(client, { sessionId = 'default' } = {}) {
  if (!client || typeof client.execute !== 'function') {
    throw new Error('Cliente Turso (@libsql/client) é obrigatório para useTursoAuthState.');
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS baileys_auth (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const prefix = sessionId && sessionId !== 'default' ? `${sessionId}:` : '';
  const makeKey = (name) => `${prefix}${name}`;

  const writeData = async (key, data) => {
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    await client.execute({
      sql: `
        INSERT INTO baileys_auth (key, value, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = datetime('now')
      `,
      args: [makeKey(key), serialized],
    });
  };

  const readData = async (key) => {
    const res = await client.execute({
      sql: 'SELECT value FROM baileys_auth WHERE key = ? LIMIT 1',
      args: [makeKey(key)],
    });
    const row = res.rows?.[0];
    if (!row) return null;
    const raw = row.value ?? row[0];
    return raw ? JSON.parse(String(raw), BufferJSON.reviver) : null;
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) {
            return data;
          }

          const keyToId = new Map();
          const fullKeys = [];
          for (const id of ids) {
            const fullKey = makeKey(`${type}-${id}`);
            keyToId.set(fullKey, id);
            fullKeys.push(fullKey);
          }

          const CHUNK_SIZE = 200;
          for (let i = 0; i < fullKeys.length; i += CHUNK_SIZE) {
            const chunk = fullKeys.slice(i, i + CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(', ');
            const res = await client.execute({
              sql: `SELECT key, value FROM baileys_auth WHERE key IN (${placeholders})`,
              args: chunk,
            });

            for (const row of res.rows ?? []) {
              const rowKey = String(row.key ?? row[0]);
              const rowValue = row.value ?? row[1];
              const id = keyToId.get(rowKey);
              if (!id || !rowValue) continue;

              let value = JSON.parse(String(rowValue), BufferJSON.reviver);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            }
          }

          return data;
        },
        set: async (data) => {
          const upserts = [];
          const deletions = [];

          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const fullKey = makeKey(`${category}-${id}`);

              if (value) {
                upserts.push({
                  sql: `
                    INSERT INTO baileys_auth (key, value, updated_at)
                    VALUES (?, ?, datetime('now'))
                    ON CONFLICT(key) DO UPDATE SET
                      value = excluded.value,
                      updated_at = datetime('now')
                  `,
                  args: [fullKey, JSON.stringify(value, BufferJSON.replacer)],
                });
              } else {
                deletions.push({
                  sql: 'DELETE FROM baileys_auth WHERE key = ?',
                  args: [fullKey],
                });
              }
            }
          }

          const statements = [...upserts, ...deletions];
          if (statements.length === 0) {
            return;
          }

          if (typeof client.batch === 'function') {
            await client.batch(statements, 'write');
          } else {
            for (const stmt of statements) {
              await client.execute(stmt);
            }
          }
        },
        clear: async () => {
          const credsKey = makeKey('creds');
          if (prefix) {
            await client.execute({
              sql: 'DELETE FROM baileys_auth WHERE key LIKE ? AND key != ?',
              args: [`${prefix}%`, credsKey],
            });
          } else {
            await client.execute({
              sql: 'DELETE FROM baileys_auth WHERE key != ?',
              args: [credsKey],
            });
          }
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
    clearState: async () => {
      if (prefix) {
        await client.execute({
          sql: 'DELETE FROM baileys_auth WHERE key LIKE ?',
          args: [`${prefix}%`],
        });
      } else {
        await client.execute('DELETE FROM baileys_auth');
      }
    },
  };
}
