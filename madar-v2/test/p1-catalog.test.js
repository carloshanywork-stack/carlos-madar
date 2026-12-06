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

test('flexible material groups normalize cm dimensions and keep each grade as a zero-stock SKU', () => {
  const created = warehouse.createMaterialCatalog({
    name: 'أكريليك أبيض صيني', category: 'أكريليك', itemKind: 'panel', stockUnit: 'لوح',
    hasGrades: true, tracksLength: true, tracksWidth: true, tracksThickness: true,
    tracksColor: true, tracksFinish: true, dimensionUnit: 'cm',
    referencePriceListKey: 'consumer', referencePriceEffectiveDate: '2026-04-30',
    referencePriceUnit: 'لوح كامل',
    variants: [
      { code: 'ACR-WHITE-G1', gradeLabel: 'أولى', length: '200', width: '130', thickness: '0.3', color: 'أبيض صيني', finish: 'لامع', referencePriceCents: 123400 },
      { code: 'ACR-WHITE-G2', gradeLabel: 'ثانية', length: '200', width: '130', thickness: '0.3', color: 'أبيض صيني', finish: 'لامع', referencePriceCents: 98700 },
    ],
  }, null, db);

  assert.equal(created.variants.length, 2);
  const [first, second] = created.variants;
  assert.notEqual(first.id, second.id);
  assert.equal(first.catalog_id, created.catalog.id);
  assert.equal(first.stock, 0);
  assert.equal(second.stock, 0);
  assert.equal(first.height_mm, 2000);
  assert.equal(first.width_mm, 1300);
  assert.equal(first.thickness_microns, 3000);
  assert.equal(first.thickness_mm, 3);
  assert.equal(first.catalog_reference_prices.find((price) => price.grade_label === 'أولى').price_cents, 123400);
  assert.equal(first.catalog_reference_prices.find((price) => price.grade_label === 'ثانية').price_cents, 98700);

  db.prepare('UPDATE materials SET stock = 4 WHERE id = ?').run(first.id);
  assert.equal(warehouse.listMaterials(db).find((material) => material.id === first.id).stock, 4);
  assert.equal(warehouse.listMaterials(db).find((material) => material.id === second.id).stock, 0);
});

test('a later grade inherits group properties and starts at zero with its own code', () => {
  const catalog = warehouse.createMaterialCatalog({
    name: 'خشب تجريبي', category: 'خشب', itemKind: 'panel', stockUnit: 'لوح',
    hasGrades: true, tracksLength: true, tracksWidth: true, tracksThickness: false,
    tracksColor: true, tracksFinish: false, dimensionUnit: 'mm',
    variants: [{ code: 'WOOD-G1', gradeLabel: 'أولى', length: 2440, width: 1220, color: 'بني' }],
  }, null, db);
  const grade = warehouse.addMaterialGrade(catalog.catalog.id, {
    code: 'WOOD-G2', gradeLabel: 'ثانية', length: 2440, width: 1220, color: 'بني',
  }, null, db);
  assert.equal(grade.stock, 0);
  assert.equal(grade.catalog_id, catalog.catalog.id);
  assert.equal(grade.height_mm, 2440);
  assert.equal(grade.width_mm, 1220);
  assert.throws(() => warehouse.addMaterialGrade(catalog.catalog.id, {
    code: 'WOOD-G2-DUP', gradeLabel: 'ثانية', length: 2440, width: 1220, color: 'بني',
  }, null, db), /already exists/i);
});

test('consumable catalogs can omit panel fields and invalid precision is rejected', () => {
  const created = warehouse.createMaterialCatalog({
    name: 'مسامير تجريبية', category: 'مستهلكات', itemKind: 'consumable', stockUnit: 'علبة',
    hasGrades: false, tracksLength: false, tracksWidth: false, tracksThickness: false,
    tracksColor: false, tracksFinish: false, dimensionUnit: 'mm',
    variants: [{ code: 'SCREW-BOX', minStock: 2 }],
  }, null, db);
  assert.equal(created.variants[0].stock, 0);
  assert.equal(created.variants[0].dimensions, null);
  assert.equal(created.variants[0].catalog_category, 'مستهلكات');

  assert.throws(() => warehouse.createMaterialCatalog({
    name: 'مقاس غير دقيق', category: 'أكريليك', itemKind: 'panel', stockUnit: 'لوح',
    hasGrades: false, tracksLength: true, tracksWidth: true, tracksThickness: false,
    tracksColor: false, tracksFinish: false, dimensionUnit: 'mm',
    variants: [{ code: 'BAD-PRECISION', length: 1000.5, width: 500 }],
  }, null, db), /supported precision/i);
});

test('category templates support non-dimensional consumables with category-specific options', () => {
  const category = warehouse.createMaterialCategory({
    name: 'Fasteners', itemKind: 'consumable', stockUnit: 'علبة', hasGrades: false,
    tracksLength: false, tracksWidth: false, tracksThickness: false, tracksColor: false, tracksFinish: false,
    dimensionUnit: 'mm',
    customFields: [{ key: 'package_size', label: 'حجم العبوة', type: 'select', required: true, options: ['100 قطعة', '500 قطعة'] }],
  }, null, db);
  const created = warehouse.createMaterialCatalog({
    categoryId: category.id,
    name: 'مسامير صاج',
    variants: [{ code: 'FASTENER-100', customAttributes: { package_size: '100 قطعة' } }],
  }, null, db);
  const [material] = created.variants;
  assert.equal(material.item_kind, 'consumable');
  assert.equal(material.unit, 'علبة');
  assert.equal(material.stock, 0);
  assert.equal(material.dimensions, null);
  assert.deepEqual(material.custom_attributes, { package_size: '100 قطعة' });
});
