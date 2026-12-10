import { securePrivateFile } from '../config/private-files.js';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { databasePath } from '../config/paths.js';

const require = createRequire(import.meta.url);

export function loadSqliteDriver() {
  try {
    return require('better-sqlite3');
  } catch {
    return null;
  }
}

function createUnavailableSqliteProxy() {
  const err = () => {
    throw new Error(
      'SQLite (better-sqlite3) is not installed in this environment. Use neon-connection.js (Neon PostgreSQL) instead.',
    );
  };
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return err;
      },
    },
  );
}

export function createConnection(filePath = databasePath, { allowWhenNeonEnabled = false } = {}) {
  if (!allowWhenNeonEnabled && (process.env.DATABASE_URL?.trim() || process.env.VERCEL)) {
    return createUnavailableSqliteProxy();
  }
  const Database = loadSqliteDriver();
  if (!Database) {
    return createUnavailableSqliteProxy();
  }

  if (filePath !== ':memory:' && !filePath.startsWith('file:')) {
    const directory = isAbsolute(filePath) ? dirname(filePath) : dirname(resolve(filePath));
    mkdirSync(directory, { recursive: true });
  }

  const connection = new Database(filePath);
  connection.pragma('foreign_keys = ON');
  connection.pragma('journal_mode = WAL');
  connection.pragma('synchronous = NORMAL');
  connection.pragma('busy_timeout = 5000');
  connection.pragma('cache_size = -64000');
  if (filePath !== ':memory:' && !filePath.startsWith('file:')) {
    connection.pragma('mmap_size = 268435456');
  }
  connection.pragma('temp_store = MEMORY');
  if(filePath!==':memory:'&&!filePath.startsWith('file:')) for(const path of [filePath,`${filePath}-wal`,`${filePath}-shm`]) securePrivateFile(path);
  return connection;
}

export const db = createConnection();

/** Run a synchronous callback atomically, rolling back if it throws. */
export function transaction(callback, ...args) {
  if (typeof callback !== 'function') {
    throw new TypeError('transaction() requires a callback.');
  }

  const run = db.transaction((...callbackArgs) => {
    const result = callback(...callbackArgs);
    if (result && typeof result.then === 'function') {
      throw new TypeError('SQLite transactions must use a synchronous callback.');
    }
    return result;
  });

  return run(...args);
}
