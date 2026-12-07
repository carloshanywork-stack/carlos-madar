import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('db:init runs after migration declarations and initializes an isolated database', () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'madar-v2-db-init-cli-'));
  const databasePath = join(temporaryRoot, 'madar.sqlite');
  const environment = {
    ...process.env,
    NODE_ENV: 'test',
    MADAR_V2_JWT_SECRET: process.env.MADAR_V2_JWT_SECRET || 'madar-v2-test-only-jwt-key-not-for-production-2026',
    MADAR_V2_DATABASE_PATH: databasePath,
    MADAR_V2_STORAGE_ROOT: join(temporaryRoot, 'storage'),
    MADAR_V2_DATA_DIR: join(temporaryRoot, 'data'),
    MADAR_V2_BACKUP_ROOT: join(temporaryRoot, 'backups'),
    MADAR_INITIAL_ADMIN_PASSWORD: '',
    STORAGE_MOUNT_PATH: '',
    MADAR_V2_BACKUP_MOUNT_PATH: '',
    MADAR_V2_OFFLINE_MAP_PATH: '',
    MADAR_V2_OFFLINE_MAPS_DIR: '',
  };

  try {
    const result = spawnSync(process.execPath, ['server/database/init.js'], {
      cwd: projectRoot,
      encoding: 'utf8',
      env: environment,
      timeout: 30_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const database = new Database(databasePath, { readonly: true });
    try {
      assert.equal(database.pragma('integrity_check', { simple: true }), 'ok');
      assert.deepEqual(database.pragma('foreign_key_check'), []);
      for (const version of [
        '20261202-accounting-periods',
        '20261202-inventory-return-kind',
        '20261205-apk-release-target-version',
        '20261205-workshop-service-expense-actuals',
        '20261205-quotation-approval-issues-documents-default',
        '20261207-workshop-inventory-modes-v1',
      ]) {
        assert.ok(database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version), version);
      }
      assert.ok(database.pragma('table_info(product_quotations)').some((column) => column.name === 'inventory_mode'));
      assert.ok(database.pragma('table_info(workshop_orders)').some((column) => column.name === 'inventory_mode'));
    } finally {
      database.close();
    }
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
