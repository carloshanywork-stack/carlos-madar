import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import test from 'node:test';
import {
  flexibleMaterialCatalogMigration,
  materialCategoryTemplatesMigration,
  migrateFlexibleMaterialCatalog,
  migrateMaterialCategoryTemplates,
} from '../server/database/init.js';

function previousCatalogDatabase() {
  const database = new Database(':memory:');
  database.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE materials (
      id INTEGER PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      specification TEXT,
      unit TEXT NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      min_stock INTEGER NOT NULL DEFAULT 0,
      unit_cost_cents INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,
      family TEXT,
      type TEXT,
      color TEXT,
      finish TEXT,
      width_mm INTEGER,
      height_mm INTEGER,
      thickness_mm INTEGER
    );
    CREATE TABLE material_reference_prices (
      id INTEGER PRIMARY KEY,
      material_id INTEGER NOT NULL,
      list_key TEXT NOT NULL,
      grade_1_price_cents INTEGER,
      grade_2_price_cents INTEGER,
      grade_3_price_cents INTEGER,
      currency TEXT NOT NULL DEFAULT 'EGP',
      price_unit TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      sheet_weight_grams INTEGER,
      source_document TEXT,
      source_sha256 TEXT,
      source_page INTEGER,
      tax_included INTEGER
    );
    INSERT INTO materials (
      id, code, name, specification, unit, stock, min_stock, unit_cost_cents,
      family, type, color, finish, width_mm, height_mm, thickness_mm
    ) VALUES (41, 'LEGACY-ACR', 'أكريليك أبيض', 'لوح 130x200 سم', 'لوح', 7, 1, 50000,
      'أكريليك', 'لوح', 'أبيض', 'لامع', 1300, 2000, 3);
    INSERT INTO material_reference_prices (
      material_id, list_key, grade_1_price_cents, grade_2_price_cents,
      grade_3_price_cents, price_unit, effective_date
    ) VALUES (41, 'consumer', 100000, 90000, 80000, 'لوح كامل', '2026-04-30');
  `);
  return database;
}

test('flexible catalog migration preserves legacy row ids, stock, dimensions and all reference grades', () => {
  const database = previousCatalogDatabase();
  try {
    migrateFlexibleMaterialCatalog(database);
    migrateMaterialCategoryTemplates(database);
    const material = database.prepare('SELECT * FROM materials WHERE id = 41').get();
    assert.equal(material.code, 'LEGACY-ACR');
    assert.equal(material.stock, 7);
    assert.equal(material.width_mm, 1300);
    assert.equal(material.height_mm, 2000);
    assert.equal(material.thickness_mm, 3);
    assert.equal(material.grade_label, null);

    const catalog = database.prepare('SELECT * FROM material_catalogs WHERE id = ?').get(material.catalog_id);
    assert.equal(catalog.name, 'أكريليك أبيض');
    assert.equal(catalog.category, 'أكريليك');
    assert.equal(catalog.stock_unit, 'لوح');
    assert.equal(catalog.item_kind, 'panel');
    assert.equal(catalog.tracks_length, 1);
    assert.equal(catalog.tracks_width, 1);
    assert.ok(catalog.category_id > 0);
    assert.equal(catalog.custom_fields_json, '[]');
    assert.equal(material.custom_attributes_json, '{}');
    const category = database.prepare('SELECT * FROM material_categories WHERE id = ?').get(catalog.category_id);
    assert.equal(category.name, 'أكريليك');
    assert.equal(category.item_kind, 'panel');
    const prices = new Map(database.prepare(`SELECT grade_label, price_cents FROM material_catalog_reference_prices
      WHERE catalog_id = ?`).all(material.catalog_id).map((price) => [price.grade_label, price.price_cents]));
    assert.deepEqual(Object.fromEntries(prices), {
      'الدرجة الأولى': 100000,
      'الدرجة الثانية': 90000,
      'الدرجة الثالثة': 80000,
    });

    migrateFlexibleMaterialCatalog(database);
    migrateMaterialCategoryTemplates(database);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM material_catalogs').get().count, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM material_catalog_reference_prices').get().count, 3);
    assert.ok(database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(flexibleMaterialCatalogMigration));
    assert.ok(database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(materialCategoryTemplatesMigration));
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM material_categories').get().count, 1);
  } finally {
    database.close();
  }
});
