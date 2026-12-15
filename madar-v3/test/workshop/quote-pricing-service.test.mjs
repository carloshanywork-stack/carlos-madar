import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { previewQuoteReferenceChanges, saveWorkshopQuotePricing } from '../../src/workshop/quote-pricing-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = ['POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql', 'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'];
const admin = { userId: randomUUID(), deviceId: randomUUID(), role: 'admin', appCode: 'web', online: true, permissionCodes: ['finance.manage'] };
const ids = { material: randomUUID(), client: randomUUID() };
const priceInput = (reference = '120000') => ({
  complexity: 'standard',
  materials: [{ materialId: ids.material, quantity: '1', actualUnitCostPiasters: '100000', referenceUnitPricePiasters: reference, physicalPercent: '72', billingRule: 'sheet-5-percent', reusableRemainder: true }],
  pricingCosts: { suppliesPiasters: '0', packagingPiasters: '0', transportPiasters: '0', directPiasters: '0' }
});

async function seed(t) {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await db.query("INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,'pricing.admin','pricing.admin','synthetic-only','active',NOW(),NOW())", [admin.userId]);
  await db.query("INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, created_at) VALUES ($1,$2,'web','web','pricing-test-0001','approved',NOW())", [admin.deviceId, admin.userId]);
  await db.query("INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES ($1,'PRICE-CLIENT','Synthetic pricing client','active',NOW(),NOW())", [ids.client]);
  await db.query("INSERT INTO materials (id, code, name, unit, status, created_at, updated_at) VALUES ($1,'PRICE-ACRYLIC','Acrylic','piece','active',NOW(),NOW())", [ids.material]);
  await db.query("INSERT INTO material_prices (id,material_id,price_kind,price_piasters,unit,effective_from,approved_by,operation_id) VALUES ($1,$2,'reference',120000,'piece',NOW(),$3,$4)", [randomUUID(), ids.material, admin.userId, randomUUID()]);
  t.after(() => db.close());
  return db;
}

test('quote pricing saves immutable cost and selling snapshots, replays once, and requires explicit reference decisions', async (t) => {
  const db = await seed(t);
  const create = {
    operationId: randomUUID(), displayNumber: 'Q-V3-TEST-01', clientId: ids.client, description: 'Stand batch',
    pricingInput: { ...priceInput(), packagingEstimate: {
      rolls: [{ kind: 'bubble', rollPricePiasters: '10000', usableLengthMm: 100000, usableWidthMm: 500, overlapMm: 50, layers: 1 }],
      parcels: [{ lengthMm: 1000, widthMm: 400, heightMm: 200, quantity: 1 }]
    } }, componentDetails: [{ dimensions: { widthMm: 100, heightMm: 70 }, partCount: 10 }]
  };
  const saved = await saveWorkshopQuotePricing(db, admin, create);
  assert.equal(saved.version, 1);
  assert.equal(saved.calculation.actualMaterialCostPiasters, '72000');
  assert.equal(saved.calculation.actualCostPiasters, '72360');
  assert.equal(saved.calculation.pricingCostPiasters, '90360');
  assert.equal(saved.calculation.proposedPricePiasters, '271080');
  assert.equal((await saveWorkshopQuotePricing(db, admin, create)).duplicate, true);
  await assert.rejects(saveWorkshopQuotePricing(db, admin, { ...create, description: 'changed' }), { code: 'QUOTE_PRICING_OPERATION_REUSED' });
  await assert.rejects(saveWorkshopQuotePricing(db, admin, { ...create, operationId: randomUUID(), quotationId: saved.quotationId }), { code: 'QUOTE_PRICING_INPUT_INVALID' });

  const before = await db.query('SELECT COUNT(*)::int AS count FROM cost_snapshots WHERE quote_version_id=$1', [saved.versionId]);
  assert.equal(before.rows[0].count, 1);
  const dimensions = await db.query('SELECT dimensions FROM item_components WHERE quote_item_id=(SELECT id FROM quote_items WHERE quote_version_id=$1)', [saved.versionId]);
  assert.equal(dimensions.rows[0].dimensions.partCount, 10);
  const packagingLine = await db.query('SELECT quantity::text AS quantity, unit_cost_piasters::text AS unit_cost, manual_override FROM packaging_lines WHERE quote_version_id=$1', [saved.versionId]);
  assert.deepEqual(packagingLine.rows, [{ quantity: '1.0000', unit_cost: '360', manual_override: false }]);

  await db.query("UPDATE material_prices SET effective_to=NOW() WHERE material_id=$1 AND price_kind='reference' AND effective_to IS NULL", [ids.material]);
  await db.query("INSERT INTO material_prices (id,material_id,price_kind,price_piasters,unit,effective_from,approved_by,operation_id) VALUES ($1,$2,'reference',150000,'piece',NOW(),$3,$4)", [randomUUID(), ids.material, admin.userId, randomUUID()]);
  const preview = await previewQuoteReferenceChanges(db, admin, saved.quotationId);
  assert.equal(preview.currentPricingCostPiasters, '90360');
  assert.equal(preview.latestReferencePricingCostPiasters, '112860');
  assert.equal(preview.impactPiasters, '22500');
  assert.equal(preview.changedMaterials.length, 1);

  const revision = await saveWorkshopQuotePricing(db, admin, {
    operationId: randomUUID(), quotationId: saved.quotationId, description: 'Stand batch',
    referenceDecision: 'use_latest_all', revisionReason: 'سعر مرجع أحدث', pricingInput: {
      ...priceInput(), packagingEstimate: {
        rolls: [{ kind: 'bubble', rollPricePiasters: '10000', usableLengthMm: 100000, usableWidthMm: 500, overlapMm: 50, layers: 1 }],
        parcels: [{ lengthMm: 1000, widthMm: 400, heightMm: 200, quantity: 1 }]
      }
    }
  });
  assert.equal(revision.version, 2);
  assert.equal(revision.calculation.pricingCostPiasters, '112860');
  assert.equal(revision.calculation.finalPricePiasters, '338580');
  assert.equal(revision.referenceChanges[0].oldPricePiasters, '120000');
  assert.equal(revision.referenceChanges[0].newPricePiasters, '150000');
  assert.equal((await db.query('SELECT status FROM quote_versions WHERE id=$1', [saved.versionId])).rows[0].status, 'superseded');
  assert.equal((await db.query('SELECT total_cost_piasters::text AS cost FROM cost_snapshots WHERE id=$1', [saved.costSnapshotId])).rows[0].cost, '72360');

  const keep = await saveWorkshopQuotePricing(db, admin, {
    operationId: randomUUID(), quotationId: saved.quotationId, description: 'Stand batch', referenceDecision: 'keep_current',
    pricingInput: priceInput('1')
  });
  assert.equal(keep.keptCurrent, true);
  assert.equal(keep.version, 2);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM quote_versions WHERE quotation_id=$1', [saved.quotationId])).rows[0].count, 2);
});

test('quote pricing and reference previews are restricted to an online admin', async (t) => {
  const db = await seed(t);
  await assert.rejects(saveWorkshopQuotePricing(db, { ...admin, role: 'rep' }, {}), { code: 'FORBIDDEN' });
  await assert.rejects(previewQuoteReferenceChanges(db, { ...admin, appCode: 'admin-android', online: false }, randomUUID()), { code: 'FORBIDDEN' });
});
