import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { applyMaintenanceArchiveImport, previewMaintenanceArchiveImport } from '../scripts/import-maintenance-archive.js';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-maintenance-archive-import-'));
const database = new Database(join(temporaryDirectory, 'test.sqlite'));
database.pragma('foreign_keys = ON');
database.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL);
  CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY, actor_id INTEGER, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
    old_values_json TEXT, new_values_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE maintenance_reason_categories (
    id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE maintenance_action_types (
    id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE maintenance_reason_versions (
    id INTEGER PRIMARY KEY, reason_id INTEGER NOT NULL, name TEXT, category TEXT, action_meaning TEXT,
    is_countable INTEGER, unit TEXT, changed_by INTEGER
  );
  CREATE TABLE maintenance_reasons (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1,
    category TEXT, category_group_id INTEGER REFERENCES maintenance_reason_categories(id), action_meaning TEXT NOT NULL,
    is_countable INTEGER NOT NULL DEFAULT 0, unit TEXT
  );
  CREATE TABLE machines (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE);
  CREATE TABLE maintenance_orders (
    id INTEGER PRIMARY KEY, order_code TEXT NOT NULL, archive_month TEXT, status TEXT NOT NULL, deleted_at TEXT
  );
  CREATE TABLE maintenance_cards (
    id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES maintenance_orders(id),
    machine_id INTEGER NOT NULL REFERENCES machines(id), status TEXT NOT NULL, notes TEXT,
    reason_id INTEGER REFERENCES maintenance_reasons(id), reason_ids_json TEXT NOT NULL DEFAULT '[]',
    before_photos_json TEXT NOT NULL DEFAULT '[]', after_photos_json TEXT NOT NULL DEFAULT '[]',
    deleted_at TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE maintenance_card_inspection_details (
    id INTEGER PRIMARY KEY, card_id INTEGER NOT NULL REFERENCES maintenance_cards(id) ON DELETE CASCADE,
    reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id), reason_label_snapshot TEXT NOT NULL,
    category_snapshot TEXT NOT NULL, category_group_id INTEGER REFERENCES maintenance_reason_categories(id),
    action_type_id INTEGER REFERENCES maintenance_action_types(id), action_snapshot TEXT NOT NULL,
    part_snapshot TEXT, note TEXT, created_by INTEGER, updated_by INTEGER, UNIQUE(card_id, reason_id)
  );
  CREATE TABLE maintenance_card_lines (
    id INTEGER PRIMARY KEY, card_id INTEGER NOT NULL REFERENCES maintenance_cards(id) ON DELETE CASCADE,
    reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id), reason_label_snapshot TEXT NOT NULL,
    category_snapshot TEXT NOT NULL, action_meaning_snapshot TEXT, quantity INTEGER NOT NULL, unit_snapshot TEXT,
    quantity_provenance TEXT, UNIQUE(card_id, reason_id)
  );
  CREATE TABLE maintenance_card_follow_ups (
    id INTEGER PRIMARY KEY, card_id INTEGER NOT NULL REFERENCES maintenance_cards(id), note TEXT NOT NULL
  );
  INSERT INTO users (id, username, role, active) VALUES (1, 'test-admin', 'admin', 1), (2, 'inactive-admin', 'admin', 0);
  INSERT INTO maintenance_reason_categories (id, code, name) VALUES
    (1, 'electrical_lighting', 'الإضاءة والكهرباء'),
    (2, 'spotlights_transformers', 'الكشافات والمحولات'),
    (3, 'decoration_structural', 'الزينة والهيكل'),
    (4, 'awnings_supports', 'المظلات والدعامات'),
    (5, 'kits_accessories', 'الأطقم والإكسسوارات'),
    (6, 'permits_access', 'التصاريح والوصول'),
    (7, 'general_observation', 'ملاحظات عامة');
  INSERT INTO maintenance_action_types (id, code, name) VALUES
    (1, 'installation', 'تركيب'), (2, 'repair', 'إصلاح'), (3, 'replacement_full', 'تغيير كامل'),
    (4, 'replacement_partial', 'تغيير جزئي'), (5, 'inspection_only', 'فحص فقط');
  INSERT INTO maintenance_reasons
    (id, name, category, category_group_id, action_meaning, is_countable, unit)
    VALUES (20, 'سبب قديم', 'spotlights_transformers', 2, 'observation', 0, NULL),
      (21, 'تم عمل صيانه كهرباء بي الديكور', 'electrical_lighting', 1, 'executed_work', 1, 'piece');
  INSERT INTO machines (id, code) VALUES (1, 'CLEAR'), (2, 'ELECTRICAL'), (3, '977');
  INSERT INTO maintenance_orders (id, order_code, archive_month, status) VALUES
    (1, 'MN-CLEAR', '2026-11', 'archived'), (2, 'MN-ELECTRICAL', '2026-11', 'archived'),
    (3, 'MN-977', '2026-11', 'archived');
  INSERT INTO maintenance_cards
    (id, order_id, machine_id, status, notes, reason_id, reason_ids_json, before_photos_json, after_photos_json)
    VALUES (1, 1, 1, 'archived', 'ملاحظة يجب حفظها', 20, '[20]', '["before.jpg"]', '["after.jpg"]'),
      (2, 2, 2, 'archived', NULL, 21, '[21]', '[]', '[]'),
      (3, 3, 3, 'archived', NULL, NULL, '[]', '[]', '[]'),
      (4, 3, 3, 'archived', NULL, 20, '[20]', '["complete.jpg"]', '[]');
  INSERT INTO maintenance_card_inspection_details
    (card_id, reason_id, reason_label_snapshot, category_snapshot, category_group_id, action_snapshot)
    VALUES (1, 20, 'سبب قديم', 'الكشافات والمحولات', 2, 'غير مسجّل'),
      (2, 21, 'تم تغير سلك كهرباء تالف', 'الإضاءة والكهرباء', 1, 'غير مسجّل'),
      (4, 20, 'سبب قديم', 'الكشافات والمحولات', 2, 'غير مسجّل');
  INSERT INTO maintenance_card_lines
    (card_id, reason_id, reason_label_snapshot, category_snapshot, action_meaning_snapshot, quantity, unit_snapshot)
    VALUES (2, 21, 'تم تغير سلك كهرباء تالف', 'electrical_lighting', 'executed_work', 1, 'piece');
  INSERT INTO maintenance_card_follow_ups (id, card_id, note) VALUES (7, 1, 'مراجعة لاحقة');
`);

test.after(() => {
  database.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

const manifest = {
  version: 'test-v1',
  archiveMonth: '2026-11',
  categoryMerges: [
    { fromCode: 'spotlights_transformers', toCode: 'electrical_lighting' },
    { fromCode: 'decoration_structural', toCode: 'awnings_supports' },
  ],
  actionTypes: [{ code: 'maintenance_remove', name: 'إزالة' }, { code: 'maintenance_change', name: 'تغيير' }],
  clearMachineCodes: ['CLEAR'],
  items: [
    { machineCode: 'ELECTRICAL', label: 'تم عمل صيانه كهرباء بي الديكور', catalogName: 'تم عمل صيانه كهرباء بي الديكور', categoryCode: 'electrical_lighting', meaning: 'executed_work', actionCode: 'repair' },
    { machineCode: '977', label: 'تم تغيير سلك كهرباء بيت النور', categoryCode: 'electrical_lighting', meaning: 'executed_work', actionCode: 'maintenance_change', selection: 'most_populated' },
  ],
};

test('dry-run validates the November targets without changing the database', () => {
  const before = {
    reasons: database.prepare('SELECT COUNT(*) AS count FROM maintenance_reasons').get().count,
    audits: database.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count,
    category: database.prepare('SELECT active FROM maintenance_reason_categories WHERE id = 2').get().active,
  };
  const preview = previewMaintenanceArchiveImport(database, manifest, 1);
  assert.equal(preview.archiveMonth, '2026-11');
  assert.equal(preview.categoryReasonsMoved, 1);
  assert.equal(preview.categoriesToDeactivate, 2);
  assert.equal(preview.cardsToClear[0].machineCode, 'CLEAR');
  assert.equal(preview.items.find((item) => item.machineCode === '977').cardId, 4);
  assert.ok(preview.items.some((item) => item.result.includes('create_catalog_reason:تم عمل صيانه كهرباء بي الديكور (بدون كمية)')));
  assert.deepEqual({
    reasons: database.prepare('SELECT COUNT(*) AS count FROM maintenance_reasons').get().count,
    audits: database.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count,
    category: database.prepare('SELECT active FROM maintenance_reason_categories WHERE id = 2').get().active,
  }, before);
});

test('import moves catalog entries, adds non-countable report items, and clears only selected causes', () => {
  const result = applyMaintenanceArchiveImport(database, manifest, 1);
  assert.deepEqual({
    categoryReasonsMoved: result.categoryReasonsMoved,
    categoriesDeactivated: result.categoriesDeactivated,
    actionsCreated: result.actionsCreated,
    cardsCleared: result.cardsCleared,
    itemsAdded: result.itemsAdded,
    exactDuplicatesSkipped: result.exactDuplicatesSkipped,
  }, { categoryReasonsMoved: 1, categoriesDeactivated: 2, actionsCreated: 2, cardsCleared: 1, itemsAdded: 2, exactDuplicatesSkipped: 0 });

  assert.equal(database.prepare('SELECT active FROM maintenance_reason_categories WHERE code = ?').get('spotlights_transformers').active, 0);
  assert.equal(database.prepare('SELECT category_group_id FROM maintenance_reasons WHERE id = 20').get().category_group_id, 1);
  assert.equal(database.prepare('SELECT category_group_id FROM maintenance_card_inspection_details WHERE card_id = 4 AND reason_id = 20').get().category_group_id, 2,
    'category snapshots on existing cards remain unchanged');
  assert.equal(database.prepare('SELECT id FROM maintenance_action_types WHERE code = ?').get('maintenance_remove').id > 0, true);

  const cleared = database.prepare('SELECT reason_id, reason_ids_json, notes, before_photos_json, after_photos_json FROM maintenance_cards WHERE id = 1').get();
  assert.equal(cleared.reason_id, null);
  assert.equal(cleared.reason_ids_json, '[]');
  assert.equal(cleared.notes, 'ملاحظة يجب حفظها');
  assert.equal(cleared.before_photos_json, '["before.jpg"]');
  assert.equal(cleared.after_photos_json, '["after.jpg"]');
  assert.equal(database.prepare('SELECT note FROM maintenance_card_follow_ups WHERE id = 7').get().note, 'مراجعة لاحقة');
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM maintenance_card_inspection_details WHERE card_id = 1').get().count, 0);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM maintenance_card_lines WHERE card_id = 1').get().count, 0);

  const newElectrical = database.prepare(`SELECT detail.reason_label_snapshot, detail.action_snapshot, reason.is_countable
    FROM maintenance_card_inspection_details detail JOIN maintenance_reasons reason ON reason.id = detail.reason_id
    WHERE detail.card_id = 2 AND detail.reason_label_snapshot = ?`).get('تم عمل صيانه كهرباء بي الديكور');
  assert.deepEqual(newElectrical, { reason_label_snapshot: 'تم عمل صيانه كهرباء بي الديكور', action_snapshot: 'إصلاح', is_countable: 0 });
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM maintenance_card_lines WHERE card_id = 2 AND reason_label_snapshot = ?')
    .get('تم عمل صيانه كهرباء بي الديكور').count, 0, 'the import does not invent a quantity for the new entry');
  assert.deepEqual(JSON.parse(database.prepare('SELECT reason_ids_json FROM maintenance_cards WHERE id = 4').get().reason_ids_json).slice(0, 1), [20]);
  assert.equal(database.prepare('SELECT reason_ids_json FROM maintenance_cards WHERE id = 3').get().reason_ids_json, '[]',
    'the empty duplicate card is left untouched');

  const clearAudit = database.prepare(`SELECT old_values_json, new_values_json FROM audit_log
    WHERE action = 'clear_november_causes' AND entity_id = '1'`).get();
  assert.deepEqual(JSON.parse(clearAudit.old_values_json).reasonIds, [20]);
  assert.deepEqual(JSON.parse(clearAudit.new_values_json).reasonIds, []);
  assert.ok(database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get('20261207-maintenance-archive-import-test-v1'));
});

test('a completed import is idempotent and rejects a non-admin actor', () => {
  const countBefore = database.prepare('SELECT COUNT(*) AS count FROM maintenance_card_inspection_details').get().count;
  const repeated = applyMaintenanceArchiveImport(database, manifest, 1);
  assert.deepEqual(repeated, { applied: false, alreadyApplied: true, version: '20261207-maintenance-archive-import-test-v1' });
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM maintenance_card_inspection_details').get().count, countBefore);
  assert.throws(() => previewMaintenanceArchiveImport(database, manifest, 2), /active administrator/);
});
