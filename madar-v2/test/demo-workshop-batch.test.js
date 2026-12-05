import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import test from 'node:test';
import {
  DEMO_WORKSHOP_MATERIALS,
  DEMO_WORKSHOP_RATE_FIXTURES,
  seedDemoWorkshopBatch,
} from '../server/modules/workshop/demo-batch.js';

function createDatabase() {
  const database = new Database(':memory:');
  database.exec(`
    CREATE TABLE materials (
      id INTEGER PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      specification TEXT,
      unit TEXT NOT NULL,
      stock REAL NOT NULL DEFAULT 0,
      min_stock REAL NOT NULL DEFAULT 0,
      unit_cost_cents INTEGER NOT NULL DEFAULT 0,
      weighted_average_cost_cents INTEGER NOT NULL DEFAULT 0,
      replacement_cost_cents INTEGER NOT NULL DEFAULT 0,
      is_customer_owned INTEGER NOT NULL DEFAULT 0,
      client_id INTEGER,
      family TEXT,
      sku TEXT UNIQUE,
      type TEXT,
      color TEXT,
      finish TEXT,
      width_mm INTEGER,
      height_mm INTEGER,
      thickness_mm INTEGER,
      thickness_microns INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT
    );
  `);
  return database;
}

test('demo workshop catalog load is idempotent and preserves stock and catalog snapshots on disable', () => {
  const database = createDatabase();
  try {
    const firstLoad = seedDemoWorkshopBatch(database);
    assert.deepEqual(firstLoad, { created: 9, activated: 0, disabled: 0, unchanged: 0, total: 9 });
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM materials').get().count, 9);

    database.prepare("UPDATE materials SET stock = 4 WHERE code = 'DEMO-MDF-2440-1220-18'").run();
    const secondLoad = seedDemoWorkshopBatch(database);
    assert.deepEqual(secondLoad, { created: 0, activated: 0, disabled: 0, unchanged: 9, total: 9 });
    assert.equal(database.prepare("SELECT stock FROM materials WHERE code = 'DEMO-MDF-2440-1220-18'").get().stock, 4);

    const mdf = database.prepare("SELECT * FROM materials WHERE code = 'DEMO-MDF-2440-1220-18'").get();
    assert.equal(mdf.unit_cost_cents, 95000);
    assert.equal(mdf.weighted_average_cost_cents, 95000);
    assert.match(mdf.specification, /سعر تجريبي داخلي فقط/);
    assert.equal(database.prepare("SELECT thickness_mm FROM materials WHERE code = 'DEMO-STEEL-25-25-1_5-6000'").get().thickness_mm, 1.5);

    const disabled = seedDemoWorkshopBatch(database, { enabled: false });
    assert.equal(disabled.disabled, 9);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM materials WHERE code LIKE \'DEMO-%\' AND active = 1 AND deleted_at IS NULL').get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM materials WHERE code = 'DEMO-MDF-2440-1220-18'").get().count, 1);
    assert.equal(database.prepare("SELECT unit_cost_cents FROM materials WHERE code = 'DEMO-MDF-2440-1220-18'").get().unit_cost_cents, 95000);

    const enabledAgain = seedDemoWorkshopBatch(database);
    assert.equal(enabledAgain.activated, 9);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM materials WHERE code LIKE \'DEMO-%\' AND active = 1').get().count, 9);
  } finally {
    database.close();
  }
});

test('demo unit prices use integer piastres and unknown workshop rates are not written as zero', () => {
  assert.deepEqual(DEMO_WORKSHOP_MATERIALS.map((material) => Math.round(material.priceEgp * 100)), [
    95000, 125000, 160000, 240000, 42000, 68000, 210000, 18000, 12000,
  ]);
  assert.equal(DEMO_WORKSHOP_RATE_FIXTURES.length, 4);
  assert.ok(DEMO_WORKSHOP_RATE_FIXTURES.every((rate) => rate.amountEgp === null));
  assert.ok(DEMO_WORKSHOP_RATE_FIXTURES.some((rate) => rate.kind === 'machine' && rate.unit === 'ج.م/ساعة تشغيل'));
  assert.ok(DEMO_WORKSHOP_RATE_FIXTURES.some((rate) => rate.kind === 'transport' && rate.unit === 'ج.م/طلب'));
});

test('demo catalog reload refuses to overwrite a changed trial price', () => {
  const database = createDatabase();
  try {
    seedDemoWorkshopBatch(database);
    database.prepare("UPDATE materials SET unit_cost_cents = 999 WHERE code = 'DEMO-MDF-2440-1220-18'").run();
    assert.throws(() => seedDemoWorkshopBatch(database), /differs from the fixture at unit_cost_cents/);
    assert.equal(database.prepare("SELECT unit_cost_cents FROM materials WHERE code = 'DEMO-MDF-2440-1220-18'").get().unit_cost_cents, 999);
  } finally {
    database.close();
  }
});
