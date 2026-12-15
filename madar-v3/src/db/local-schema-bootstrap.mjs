import { createHash } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { seedSystemAuthorization } from '../auth/authorization-seed.mjs';

const STATE_TABLE = 'madar_v3_local_schema_state';

export function fingerprintLocalSchema(schemaSources) {
  if (!Array.isArray(schemaSources) || schemaSources.length === 0
      || schemaSources.some((source) => !source || typeof source.name !== 'string' || typeof source.sql !== 'string')) {
    throw new TypeError('schemaSources must contain named SQL sources');
  }
  const hash = createHash('sha256');
  for (const source of schemaSources) {
    hash.update(source.name, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(source.sql, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

async function executeSqlScript(client, sql) {
  if (typeof client.exec === 'function') return client.exec(sql);
  return client.query(sql);
}

export async function ensureLocalV3Schema(client, schemaSources) {
  if (!client || typeof client.query !== 'function') throw new TypeError('client must provide query(sql, params)');
  const fingerprint = fingerprintLocalSchema(schemaSources);
  await client.query('BEGIN');
  let outcome;
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('madar-v3-local-schema-bootstrap'))");
    const stateTable = await client.query(`SELECT to_regclass('public.${STATE_TABLE}') AS table_name`);
    if (stateTable.rows[0]?.table_name) {
      const state = await client.query(`SELECT version, fingerprint FROM ${STATE_TABLE} WHERE id=1`);
      if (state.rows.length !== 1 || state.rows[0].version !== 2 || state.rows[0].fingerprint !== fingerprint) {
        throw new DomainError('LOCAL_SCHEMA_MIGRATION_REQUIRED', 503, 'مخطط قاعدة V3 المحلية محتاج الترحيل الصريح npm run migrate:local-schema:v2 بعد نسخة احتياطية.');
      }
      outcome = 'already-current';
    } else {
      const existingTables = await client.query(`
        SELECT COUNT(*)::int AS count FROM information_schema.tables
        WHERE table_schema='public' AND table_type='BASE TABLE'
      `);
      if (existingTables.rows[0]?.count !== 0) {
        throw new DomainError('LOCAL_SCHEMA_STATE_MISSING', 503, 'قاعدة V3 فيها جداول بلا سجل إدارة مخطط.');
      }
      for (const source of schemaSources) await executeSqlScript(client, source.sql);
      await client.query(`
        CREATE TABLE ${STATE_TABLE} (
          id SMALLINT PRIMARY KEY CHECK (id=1),
          version INTEGER NOT NULL CHECK (version > 0),
          fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
          applied_at TIMESTAMPTZ NOT NULL
        )
      `);
      await client.query(`INSERT INTO ${STATE_TABLE} (id, version, fingerprint, applied_at) VALUES (1, 2, $1, NOW())`, [fingerprint]);
      outcome = 'initialized';
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }

  const authorization = await seedSystemAuthorization({ transaction: (callback) => client.query('BEGIN').then(async () => {
    try {
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }) });
  return Object.freeze({ status: outcome, fingerprint, authorization });
}
