const DEMO_PRICE_SOURCE = 'سعر تجريبي داخلي فقط؛ غير معتمد للشراء أو المحاسبة';

export const DEMO_WORKSHOP_MATERIALS = Object.freeze([
  { code: 'DEMO-MDF-2440-1220-18', name: 'MDF خام', unit: 'لوح', priceEgp: 950, family: 'sheet', type: 'MDF', color: 'خام', finish: 'خام', dimensionsMm: { widthMm: 2440, heightMm: 1220, thicknessMm: 18 } },
  { code: 'DEMO-PLY-2440-1220-12', name: 'أبلكاش', unit: 'لوح', priceEgp: 1250, family: 'sheet', type: 'plywood', color: 'طبيعي', finish: 'خام', dimensionsMm: { widthMm: 2440, heightMm: 1220, thicknessMm: 12 } },
  { code: 'DEMO-ACRYLIC-CLEAR-2440-1220-3', name: 'أكريليك شفاف', unit: 'لوح', priceEgp: 1600, family: 'sheet', type: 'acrylic', color: 'شفاف', finish: 'شفاف', dimensionsMm: { widthMm: 2440, heightMm: 1220, thicknessMm: 3 } },
  { code: 'DEMO-ACRYLIC-WHITE-2440-1220-5', name: 'أكريليك أبيض', unit: 'لوح', priceEgp: 2400, family: 'sheet', type: 'acrylic', color: 'أبيض', finish: 'أبيض', dimensionsMm: { widthMm: 2440, heightMm: 1220, thicknessMm: 5 } },
  { code: 'DEMO-STEEL-25-25-1_5-6000', name: 'قطاع حديد 25×25', unit: 'عود', priceEgp: 420, family: 'profile', type: 'steel-profile', color: 'حديد', finish: 'خام', dimensionsMm: { sectionWidthMm: 25, sectionHeightMm: 25, thicknessMm: 1.5, lengthMm: 6000 } },
  { code: 'DEMO-STEEL-40-40-2-6000', name: 'قطاع حديد 40×40', unit: 'عود', priceEgp: 680, family: 'profile', type: 'steel-profile', color: 'حديد', finish: 'خام', dimensionsMm: { sectionWidthMm: 40, sectionHeightMm: 40, thicknessMm: 2, lengthMm: 6000 } },
  { code: 'DEMO-SHEET-2500-1250-2', name: 'صاج', unit: 'لوح', priceEgp: 2100, family: 'sheet', type: 'steel-sheet', color: 'حديد', finish: 'خام', dimensionsMm: { widthMm: 2500, heightMm: 1250, thicknessMm: 2 } },
  { code: 'DEMO-PAINT-1L', name: 'دهان تجريبي', unit: 'لتر', priceEgp: 180, family: 'consumable', type: 'paint', color: null, finish: 'دهان تجريبي', dimensionsMm: null },
  { code: 'DEMO-ADHESIVE-250ML', name: 'لاصق تجريبي', unit: 'عبوة 250 مل', priceEgp: 120, family: 'consumable', type: 'adhesive', color: null, finish: null, dimensionsMm: null },
]);

export const DEMO_WORKSHOP_RATE_FIXTURES = Object.freeze([
  { code: 'DEMO-RATE-FINISHING', kind: 'finishing', amountEgp: null, unit: null, status: 'missing: no trial amount or unit is supplied by the plan or existing rate configuration' },
  { code: 'DEMO-RATE-MACHINE', kind: 'machine', amountEgp: null, unit: 'ج.م/ساعة تشغيل', status: 'missing: the current estimate has an equipment hourly rate but no approved local value' },
  { code: 'DEMO-RATE-TRANSPORT', kind: 'transport', amountEgp: null, unit: 'ج.م/طلب', status: 'missing: transport is an order amount/manual override, not a configured rate' },
  { code: 'DEMO-RATE-INSTALL', kind: 'installation', amountEgp: null, unit: 'ج.م/طلب', status: 'missing: installation is an order amount and no approved local value is supplied' },
]);

const MATERIAL_COLUMNS = [
  'code', 'name', 'specification', 'unit', 'stock', 'min_stock', 'unit_cost_cents',
  'weighted_average_cost_cents', 'replacement_cost_cents', 'is_customer_owned', 'client_id',
  'family', 'sku', 'type', 'color', 'finish', 'width_mm', 'height_mm', 'thickness_mm',
  'thickness_microns', 'active', 'deleted_at',
];

function materialRow(material) {
  const unitCostCents = Math.round(material.priceEgp * 100);
  const dims = material.dimensionsMm;
  const widthMm = dims ? (dims.widthMm ?? dims.sectionWidthMm) : null;
  const heightMm = dims ? (dims.heightMm ?? dims.lengthMm) : null;
  const thicknessMm = dims?.thicknessMm ?? null;
  const thicknessMicrons = thicknessMm == null ? null : Math.round(thicknessMm * 1000);
  const profileSpec = dims?.sectionWidthMm
    ? `${dims.sectionWidthMm}×${dims.sectionHeightMm}×${dims.thicknessMm} مم؛ طول العود ${dims.lengthMm} مم`
    : dims ? `${dims.widthMm}×${dims.heightMm}×${dims.thicknessMm} مم` : material.unit;
  return {
    code: material.code,
    name: material.name,
    specification: `${profileSpec} — ${DEMO_PRICE_SOURCE}`,
    unit: material.unit,
    unit_cost_cents: unitCostCents,
    weighted_average_cost_cents: unitCostCents,
    replacement_cost_cents: unitCostCents,
    family: material.family,
    sku: material.code,
    type: material.type,
    color: material.color,
    finish: material.finish,
    width_mm: widthMm,
    height_mm: heightMm,
    thickness_mm: thicknessMm,
    thickness_microns: thicknessMicrons,
  };
}

function assertMaterialSchema(database) {
  const columns = new Set(database.prepare('PRAGMA table_info(materials)').all().map((column) => column.name));
  const missing = MATERIAL_COLUMNS.filter((column) => !columns.has(column));
  if (missing.length) throw new Error(`Demo catalog requires migrated materials columns: ${missing.join(', ')}.`);
}

function assertExistingMatches(existing, expected) {
  if (existing.deleted_at) throw new Error(`Demo material ${expected.code} is deleted; refusing to restore it implicitly.`);
  for (const column of Object.keys(expected)) {
    if (existing[column] !== expected[column]) {
      throw new Error(`Demo material ${expected.code} differs from the fixture at ${column}; refusing to overwrite it.`);
    }
  }
}

export function seedDemoWorkshopBatch(database, { enabled = true } = {}) {
  assertMaterialSchema(database);
  const transaction = database.transaction(() => {
    let created = 0;
    let activated = 0;
    let disabled = 0;
    let unchanged = 0;

    for (const material of DEMO_WORKSHOP_MATERIALS) {
      const expected = materialRow(material);
      const existing = database.prepare('SELECT * FROM materials WHERE code = ?').get(material.code);
      if (!enabled) {
        if (!existing || existing.active === 0) continue;
        database.prepare('UPDATE materials SET active = 0 WHERE id = ?').run(existing.id);
        disabled += 1;
        continue;
      }

      if (existing) {
        assertExistingMatches(existing, expected);
        if (existing.active === 0) {
          database.prepare('UPDATE materials SET active = 1 WHERE id = ?').run(existing.id);
          activated += 1;
        } else {
          unchanged += 1;
        }
        continue;
      }

      database.prepare(`
        INSERT INTO materials (${MATERIAL_COLUMNS.join(', ')})
        VALUES (${MATERIAL_COLUMNS.map(() => '?').join(', ')})
      `).run(
        expected.code, expected.name, expected.specification, expected.unit, 0, 0,
        expected.unit_cost_cents, expected.weighted_average_cost_cents, expected.replacement_cost_cents,
        0, null, expected.family, expected.sku, expected.type, expected.color, expected.finish,
        expected.width_mm, expected.height_mm, expected.thickness_mm, expected.thickness_microns, 1, null,
      );
      created += 1;
    }

    return { created, activated, disabled, unchanged, total: DEMO_WORKSHOP_MATERIALS.length };
  });
  return transaction.immediate();
}
