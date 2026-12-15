import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { DomainError } from '../core/api-errors.mjs';
import { ensureLocalV3Schema } from './local-schema-bootstrap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCHEMA_FILES = Object.freeze([
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
]);
const LOCAL_CONNECTION = Object.freeze({
  host: '127.0.0.1',
  port: 55432,
  user: 'madar_v3_test',
  ssl: false,
  connectionTimeoutMillis: 2_000,
  max: 8,
  application_name: 'madar-v3-local-runtime'
});
const LOCAL_DATABASE = 'madar_v3_local';
const ALLOWED_LOCAL_DB_RE = /^madar_v3_[a-z0-9_]{1,32}$/;

export function resolveLocalDatabaseName(env = process.env, explicitName) {
  const candidate = String(explicitName ?? env?.MADAR_V3_LOCAL_DB_NAME ?? LOCAL_DATABASE).trim();
  if (!ALLOWED_LOCAL_DB_RE.test(candidate)) {
    throw new DomainError('LOCAL_DATABASE_NAME_REJECTED', 400, 'اسم قاعدة V3 المحلية غير مسموح به.');
  }
  return candidate;
}

async function readSchemaSources() {
  return Promise.all(SCHEMA_FILES.map(async (name) => ({
    name,
    sql: await readFile(resolve(root, 'db/design', name), 'utf8')
  })));
}

async function verifyLocalConnection(client, database) {
  const result = await client.query(`
    SELECT inet_server_addr()::text AS address, inet_server_port()::int AS port,
           current_database() AS database, current_user AS username
  `);
  const row = result.rows[0];
  if (!['127.0.0.1', '127.0.0.1/32'].includes(row?.address)
      || row.port !== 55432 || row.database !== database || row.username !== LOCAL_CONNECTION.user) {
    throw new DomainError('LOCAL_DATABASE_BOUNDARY_REJECTED', 503, 'اتصال قاعدة V3 المحلية خرج عن الحدود الثابتة.');
  }
}

export async function openLocalV3Database({ databaseName, env = process.env } = {}) {
  const dbName = resolveLocalDatabaseName(env, databaseName);
  const pool = new Pool({ ...LOCAL_CONNECTION, database: dbName });
  try {
    const client = await pool.connect();
    try {
      await verifyLocalConnection(client, dbName);
      await ensureLocalV3Schema(client, await readSchemaSources());
    } finally {
      client.release();
    }
    return pool;
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }
}

export async function bootstrapLocalV3Database({ databaseName, env = process.env } = {}) {
  const dbName = resolveLocalDatabaseName(env, databaseName);
  const adminPool = new Pool({ ...LOCAL_CONNECTION, database: 'postgres', max: 1 });
  let databaseCreated = false;
  try {
    const client = await adminPool.connect();
    try {
      await verifyLocalConnection(client, 'postgres');
      const privilege = await client.query('SELECT rolcreatedb FROM pg_roles WHERE rolname=current_user');
      if (privilege.rows[0]?.rolcreatedb !== true) {
        throw new DomainError('LOCAL_DATABASE_CREATE_NOT_ALLOWED', 503, 'الدور المحلي مش مسموح له بإنشاء قاعدة V3.');
      }
      const existing = await client.query(`
        SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1
      `, [dbName]);
      if (existing.rows.length === 0) {
        await client.query(`CREATE DATABASE "${dbName}"`);
        databaseCreated = true;
      } else if (existing.rows[0].owner !== LOCAL_CONNECTION.user) {
        throw new DomainError('LOCAL_DATABASE_OWNER_MISMATCH', 503, 'ملكية قاعدة V3 المحلية مش مطابقة للدور المعزول.');
      }
    } finally {
      client.release();
    }
  } finally {
    await adminPool.end();
  }

  const pool = await openLocalV3Database({ databaseName: dbName, env });
  const client = await pool.connect();
  try {
    const state = await client.query(`SELECT version, fingerprint, applied_at FROM madar_v3_local_schema_state WHERE id=1`);
    return Object.freeze({
      database: dbName,
      created: databaseCreated,
      schema: state.rows[0],
      authorization: await client.query(`
        SELECT (SELECT COUNT(*)::int FROM roles) AS roles,
               (SELECT COUNT(*)::int FROM permissions) AS permissions,
               (SELECT COUNT(*)::int FROM role_permissions WHERE role_id=(SELECT id FROM roles WHERE code='admin')) AS admin_grants
      `).then((result) => result.rows[0])
    });
  } finally {
    client.release();
    await pool.end();
  }
}
