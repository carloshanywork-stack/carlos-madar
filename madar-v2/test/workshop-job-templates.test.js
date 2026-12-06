import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-job-templates-'));
Object.assign(process.env, {
  MADAR_V2_DATABASE_PATH: join(temporaryDirectory, 'data', 'templates.sqlite'),
  MADAR_V2_DATA_DIR: join(temporaryDirectory, 'data'),
  MADAR_V2_STORAGE_ROOT: join(temporaryDirectory, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(temporaryDirectory, 'backups'),
  NODE_ENV: 'test',
  MADAR_V2_JWT_SECRET: 'job-template-tests-only-secret-longer-than-32-bytes',
});

const [{ migrateWorkshopJobTemplates }, templatesService, { db }] = await Promise.all([
  import('../server/database/init.js'),
  import('../server/modules/workshop/job-templates.service.js'),
  import('../server/database/connection.js'),
]);
const {
  createWorkshopJobTemplate,
  createWorkshopJobTemplateVersion,
  deactivateWorkshopJobTemplate,
  duplicateWorkshopJobTemplate,
  listWorkshopJobTemplates,
} = templatesService;

function memoryDatabase() {
  const database = new Database(':memory:');
  database.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
    CREATE TABLE materials (id INTEGER PRIMARY KEY);
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY,
      actor_id INTEGER,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      old_values_json TEXT,
      new_values_json TEXT
    );
  `);
  migrateWorkshopJobTemplates(database);
  return database;
}

test('workshop templates reject retired material orientation, version immutably and retain audit history', () => {
  const database = memoryDatabase();
  try {
    const input = { label: 'MFG-1001 — شغل أكريليك', payload: {
      family: 'sheet', kerfMm: 3, rotationAllowed: false,
      parts: [{ name: 'واجهة', materialCode: 'ACR-TEST', widthMm: 400, heightMm: 250, quantity: 2 }],
    } };
    assert.throws(() => createWorkshopJobTemplate({ ...input, payload: {
      ...input.payload, parts: [{ ...input.payload.parts[0], faceOrientation: 'fixed' }],
    } }, null, database), /Unsupported template part field/);
    const first = createWorkshopJobTemplate(input, null, database);
    assert.equal(first.version, 1);
    assert.equal(first.payload.parts[0].materialCode, 'ACR-TEST');
    assert.equal(listWorkshopJobTemplates({}, database)[0].code, first.code);

    const second = createWorkshopJobTemplateVersion(first.code, {
      label: first.label, payload: { ...first.payload, parts: [{ ...first.payload.parts[0], quantity: 3 }] },
    }, null, database);
    assert.equal(second.version, 2);
    assert.equal(second.payload.parts[0].quantity, 3);
    assert.equal(database.prepare('SELECT active FROM workshop_job_templates WHERE template_code = ? AND version_number = 1').get(first.code).active, 0);

    const duplicate = duplicateWorkshopJobTemplate(first.code, { label: 'نسخة مستقلة' }, null, database);
    assert.notEqual(duplicate.code, first.code);
    assert.equal(duplicate.payload.parts[0].quantity, 3);

    deactivateWorkshopJobTemplate(first.code, null, database);
    assert.equal(listWorkshopJobTemplates({}, database).some((template) => template.code === first.code), false);
    const history = database.prepare('SELECT template_code, version_number, payload_json FROM workshop_job_templates WHERE template_code = ? ORDER BY version_number').all(first.code);
    assert.equal(history.length, 2);
    assert.equal(JSON.parse(history[0].payload_json).parts[0].quantity, 2);
    assert.equal(JSON.parse(history[1].payload_json).parts[0].quantity, 3);
    assert.equal(listWorkshopJobTemplates({ includeInactive: true }, database).find((template) => template.code === first.code).active, false);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count, 4);
  } finally {
    database.close();
  }
});

test('workshop template migration is idempotent and does not add material orientation', () => {
  const database = memoryDatabase();
  try {
    database.exec("INSERT INTO materials (id) VALUES (1)");
    migrateWorkshopJobTemplates(database);
    assert.equal(database.prepare('PRAGMA table_info(materials)').all().some((column) => column.name === 'face_orientation'), false);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM workshop_job_templates').get().count, 0);
  } finally {
    database.close();
  }
});

test.after(() => {
  db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});
