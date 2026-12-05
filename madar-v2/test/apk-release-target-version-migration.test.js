import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import test, { after } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';
process.env.MADAR_V2_DATABASE_PATH = ':memory:';
process.env.MADAR_V2_JWT_SECRET = 'apk-release-migration-isolated-secret-over-32-bytes';
const { migrateApkReleaseTargetVersion, apkReleaseTargetVersionMigration } = await import('../server/database/init.js');

const database = new Database(':memory:');
database.pragma('foreign_keys = ON');
database.exec(`
  CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
  CREATE TABLE users (id INTEGER PRIMARY KEY);
  CREATE TABLE apk_releases (
    id INTEGER PRIMARY KEY,
    version_code INTEGER NOT NULL UNIQUE CHECK (version_code > 0),
    version_name TEXT NOT NULL,
    source_revision TEXT NOT NULL,
    source_tree_dirty INTEGER NOT NULL CHECK (source_tree_dirty IN (0, 1)),
    apk_sha256 TEXT NOT NULL CHECK (length(apk_sha256) = 64),
    signer_certificate_sha256 TEXT NOT NULL CHECK (length(signer_certificate_sha256) = 64),
    artifact_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'retained', 'withdrawn')),
    published_by INTEGER REFERENCES users(id),
    published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    notes TEXT
  );
  CREATE INDEX idx_apk_releases_status_version ON apk_releases(status, version_code DESC);
`);
database.prepare('INSERT INTO users (id) VALUES (15)').run();
database.prepare(`INSERT INTO apk_releases
  (id, version_code, version_name, source_revision, source_tree_dirty, apk_sha256,
   signer_certificate_sha256, artifact_path, status, published_by, published_at, notes)
  VALUES (1, 46, '2.5.14', ?, 0, ?, ?, 'madar-rep-release.apk', 'available', 15, ?, 'kept release')`)
  .run('a'.repeat(40), 'b'.repeat(64), 'c'.repeat(64), '2026-12-04 12:00:00');

after(() => database.close());

test('APK release migration preserves rows and makes version codes unique per artifact', () => {
  migrateApkReleaseTargetVersion(database);
  const preserved = database.prepare('SELECT * FROM apk_releases WHERE id = 1').get();
  assert.equal(preserved.version_code, 46);
  assert.equal(preserved.version_name, '2.5.14');
  assert.equal(preserved.artifact_path, 'madar-rep-release.apk');
  assert.equal(preserved.status, 'available');
  assert.equal(preserved.published_by, 15);
  assert.equal(preserved.published_at, '2026-12-04 12:00:00');
  assert.equal(preserved.notes, 'kept release');

  const insert = database.prepare(`INSERT INTO apk_releases
    (version_code, version_name, source_revision, source_tree_dirty, apk_sha256,
     signer_certificate_sha256, artifact_path, status)
    VALUES (?, ?, ?, 0, ?, ?, ?, 'available')`);
  insert.run(46, 'manager-2.5.14', 'd'.repeat(40), 'e'.repeat(64), 'f'.repeat(64), 'madar-manager-release.apk');
  assert.throws(() => insert.run(46, 'duplicate-rep', '1'.repeat(40), '2'.repeat(64), '3'.repeat(64), 'madar-rep-release.apk'), /UNIQUE constraint failed/);

  migrateApkReleaseTargetVersion(database);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM apk_releases').get().count, 2);
  assert.deepEqual(database.pragma('foreign_key_check'), []);
  assert.equal(database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(apkReleaseTargetVersionMigration) !== undefined, true);
});
