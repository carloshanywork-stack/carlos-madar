import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-p1-catalog-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'p1.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ db }, { initializeDatabase }, warehouse, { normalizeMaterialDimensions }] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/warehouse/service.js'),
  import('../server/modules/warehouse/dimensions.js'),
]);

initializeDatabase({});

after(() => {
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('additive migration registers materials catalog fields', () => {
  const cols = new Set(db.prepare('PRAGMA table_info(materials)').all().map((c) => c.name));
  for (const c of ['family', 'sku', 'type', 'color', 'finish', 'thickness_mm', 'thickness_microns', 'width_mm', 'height_mm', 'barcode']) {
    assert.ok(cols.has(c), `missing materials.${c}`);
  }
  assert.ok(db.prepare("SELECT 1 FROM schema_migrations WHERE version = '20261202-materials-catalog-fields'").get());
});

test('normalizeMaterialDimensions canonicalizes to integer mm and microns', () => {
  assert.deepEqual(
    normalizeMaterialDimensions({ width: 1220, height: 2440, unit: 'mm' }),
    { widthMm: 1220, heightMm: 2440 },
  );
  assert.deepEqual(
    normalizeMaterialDimensions({ widthCm: 122, heightCm: 244 }),
    { widthMm: 1220, heightMm: 2440 },
  );
  assert.deepEqual(
    normalizeMaterialDimensions({ widthM: 1.22, heightM: 2.44, thicknessMm: 3 }),
    { widthMm: 1220, heightMm: 2440, thicknessMicrons: 3000, thicknessMm: 3 },
  );
  assert.deepEqual(
    normalizeMaterialDimensions('122x244 cm'),
    { widthMm: 1220, heightMm: 2440 },
  );
  // Unitless legacy text is NOT guessed.
  assert.equal(normalizeMaterialDimensions('122x244'), null);
});

test('ambiguous dimensions are rejected, not silently guessed', () => {
  assert.throws(() => normalizeMaterialDimensions({ width: 100, unit: 'mm' }), /together/i);
  assert.throws(() => normalizeMaterialDimensions({ widthMm: 100, widthCm: 10, heightMm: 200 }), /only be supplied in one unit/i);
  assert.throws(() => normalizeMaterialDimensions('100x200 parsecs'), /mm|cm|m/i);
});

test('one material with two sizes is two distinct SKUs; no mixing', () => {
  const a = warehouse.createMaterial({
    code: 'ACR-3-1220x2440', name: 'Acrylic 3mm 122x244', unit: 'sheet', minStock: 0, unitCostCents: 100000,
    family: 'acrylic', sku: 'ACR3-122x244', type: 'sheet', finish: 'polished', barcode: 'BC-1',
    dimensions: { widthMm: 1220, heightMm: 2440, thicknessMm: 3 },
  }, null, db);
  const b = warehouse.createMaterial({
    code: 'ACR-3-1000x1000', name: 'Acrylic 3mm 100x100', unit: 'sheet', minStock: 0, unitCostCents: 30000,
    family: 'acrylic', dimensions: { widthCm: 100, heightCm: 100, thicknessMm: 3 },
  }, null, db);
  assert.notEqual(a.id, b.id);
  assert.equal(a.width_mm, 1220);
  assert.equal(a.height_mm, 2440);
  assert.equal(a.thickness_microns, 3000);
  assert.equal(b.width_mm, 1000);
  assert.equal(b.height_mm, 1000);
  // balances are independent per SKU
  assert.equal(a.stock, 0);
  assert.equal(b.stock, 0);
});

test('material without provable size is flagged for review, never assigned a guessed size', () => {
  const m = warehouse.createMaterial({
    code: 'LEGACY-SHEET', name: 'Acrylic sheet legacy', unit: 'sheet', minStock: 0, unitCostCents: 1000,
  }, null, db);
  assert.equal(m.width_mm ?? null, null);
  assert.equal(m.height_mm ?? null, null);
  const listed = warehouse.listMaterials(db).find((x) => x.id === m.id);
  assert.equal(listed.dimension_review_required, true);
  assert.equal(listed.dimensions, null);
});

test('createMaterial rejects ambiguous dimension input', () => {
  assert.throws(() => warehouse.createMaterial({
    code: 'BAD-DIM', name: 'Bad', unit: 'sheet', minStock: 0, unitCostCents: 1,
    dimensions: { widthMm: 100 }, // height missing
  }, null, db), /together/i);
});

test('existing data is preserved: create does not rewrite other rows', () => {
  const before = warehouse.listMaterials(db).length;
  warehouse.createMaterial({ code: 'NEW-ROW', name: 'New', unit: 'piece', minStock: 0, unitCostCents: 1 }, null, db);
  assert.equal(warehouse.listMaterials(db).length, before + 1);
});
