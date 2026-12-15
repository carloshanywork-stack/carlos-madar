import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const NAMESPACE = 'a1d8fef5-0637-4be5-951e-6b8c92e9a321';
const TARGET_SCHEMA_VERSION = 1;
const ORDER = ['clients', 'machines', 'employees'];
const SOURCE_REVIEW_CATALOG = JSON.parse(readFileSync(new URL('../../db/design/SOURCE-REVIEW-CATALOG.json', import.meta.url), 'utf8'));
const REVIEW_STATES = new Set(['SAME-NAME-REVIEW', 'REVIEW-FIELD', 'SPLIT-REVIEW', 'ARCHIVE-REVIEW']);

const RULES = Object.freeze({
  clients: Object.freeze({
    ruleId: 'synthetic.clients.v1',
    required: ['id', 'code', 'name', 'created_at'],
    allowed: ['id', 'code', 'name', 'name_ar', 'name_en', 'contact_name', 'phone', 'email', 'address', 'notes', 'primary_color', 'secondary_color', 'logo_path', 'storage_code', 'created_at', 'deleted_at'],
    target: 'clients'
  }),
  machines: Object.freeze({
    ruleId: 'synthetic.machines.v1',
    required: ['id', 'code', 'active', 'created_at', 'updated_at'],
    allowed: ['id', 'code', 'name_ar', 'name_en', 'area', 'latitude', 'longitude', 'is_location_locked', 'geofence_radius_meters', 'area_name', 'active', 'created_at', 'updated_at', 'deleted_at', 'maintenance_note', 'client_id'],
    target: 'machines'
  }),
  employees: Object.freeze({
    ruleId: 'synthetic.employees.v1',
    required: ['id', 'name', 'department', 'active', 'created_at'],
    allowed: ['id', 'name', 'department', 'active', 'created_at', 'deleted_at', 'hire_date'],
    target: 'employees'
  })
});

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function expectedTableRule(table) {
  if (Object.hasOwn(RULES, table)) return RULES[table].ruleId;
  if (Object.hasOwn(SOURCE_REVIEW_CATALOG.tables, table)) return `review-only.${table}.v1`;
  return null;
}

function catalogEvidence(table, fieldNames) {
  if (!Object.hasOwn(SOURCE_REVIEW_CATALOG.tables, table)) return null;
  const entry = SOURCE_REVIEW_CATALOG.tables[table];
  if (!isRecord(entry) || !isRecord(entry.fields)) return null;
  const reviewStateCounts = Object.create(null);
  let observedCatalogFieldCount = 0;
  for (const fieldName of fieldNames) {
    const variants = entry.fields[fieldName]?.variants ?? [];
    if (variants.length === 0) continue;
    observedCatalogFieldCount += 1;
    for (const variant of variants) {
      if (REVIEW_STATES.has(variant.state)) {
        reviewStateCounts[variant.state] = (reviewStateCounts[variant.state] ?? 0) + 1;
      }
    }
  }
  return {
    source_families: Object.keys(entry.sources).sort(),
    catalog_field_count: Object.keys(entry.fields).length,
    observed_catalog_field_count: observedCatalogFieldCount,
    field_review_state_counts: reviewStateCounts
  };
}

function lexicalCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stableJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Synthetic fixture contains a non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  throw new Error('Synthetic fixture must contain only JSON values');
}

function sourceSchema(tables) {
  return Object.fromEntries(Object.entries(tables).sort(([left], [right]) => lexicalCompare(left, right)).map(([table, rows]) => [
    table,
    [...new Set(rows.flatMap((row) => isRecord(row) ? Object.keys(row) : []))].sort()
  ]));
}

export function createSyntheticMigrationManifest({ sourceSystem, batchKey, tables }) {
  const schema = sourceSchema(tables);
  const tableRules = Object.fromEntries(Object.keys(schema).map((table) => [table, expectedTableRule(table)]));
  return Object.freeze({
    synthetic: true,
    inputFormat: 'normalized-json-v1',
    sourceSystem,
    batchKey,
    targetSchemaVersion: TARGET_SCHEMA_VERSION,
    schemaFingerprint: sha256(stableJson(schema)),
    tableRules: Object.freeze(tableRules)
  });
}

function safeFieldNames(values = []) {
  return [...new Set(values.map((value) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : 'unrecognized_field'))].sort();
}

function safeSourceTable(value) {
  return /^[a-z][a-z0-9_]{0,62}$/.test(value) ? value : 'unmapped_table';
}

function safeIssueSourceId(value, rowNumber) {
  if (typeof value !== 'string' || value.length === 0) return `row-${rowNumber}`;
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return value;
  return `invalid-${sha256(value).slice(0, 24)}-row-${rowNumber}`;
}

function duplicateSourceRowIndexes(rows) {
  const rowsById = new Map();
  for (const [rowIndex, row] of rows.entries()) {
    if (!isRecord(row) || typeof row.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.id)) continue;
    const indexes = rowsById.get(row.id) ?? [];
    indexes.push(rowIndex);
    rowsById.set(row.id, indexes);
  }
  return new Set([...rowsById.values()].filter((indexes) => indexes.length > 1).flat());
}

function uuidV5(name) {
  const namespace = Buffer.from(NAMESPACE.replaceAll('-', ''), 'hex');
  const digest = createHash('sha1').update(namespace).update(name, 'utf8').digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseSourceTime(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeActive(value) {
  if (value === true || value === 1) return 'active';
  if (value === false || value === 0) return 'inactive';
  return null;
}

function sourceStatus(active, deletedAt) {
  if (deletedAt !== null && deletedAt !== undefined && deletedAt !== '') return 'archived';
  const status = normalizeActive(active);
  return status;
}

function sourceClientStatus(deletedAt) {
  return deletedAt !== null && deletedAt !== undefined && deletedAt !== '' ? 'archived' : 'active';
}

const LEGACY_DEPARTMENTS = new Set(['Maintenance', 'Workshop', 'Warehouse', 'Finance', 'Administration']);

function parseSourceDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function sameStoredValue(stored, expected) {
  if (expected === null) return stored === null;
  if (typeof expected === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expected)) {
    if (stored === null) return false;
    const storedDate = new Date(stored);
    return Number.isFinite(storedDate.getTime()) && storedDate.toISOString().slice(0, 10) === expected;
  }
  if (typeof expected === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(expected)) {
    return stored !== null && new Date(stored).getTime() === new Date(expected).getTime();
  }
  if (typeof expected === 'string' && /^-?\d+(?:\.\d+)?$/.test(expected) && typeof stored !== 'string') return String(stored) === expected;
  return stored === expected;
}

function matchesStoredRow(stored, values) {
  return Object.entries(values).every(([key, value]) => sameStoredValue(stored[key], value));
}

function optionalText(value) {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function optionalBoolean(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return undefined;
}

function optionalInteger(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value)) return undefined;
  return value;
}

function optionalCoordinate(value, maximum) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -maximum || value > maximum) return undefined;
  return value.toFixed(6);
}

function issueId(batchId, table, sourceId, code) {
  return uuidV5(`issue:${batchId}:${table}:${sourceId}:${code}`);
}

async function recordIssue(db, batchId, table, sourceId, code, details, proposedResolution) {
  const safeEvidence = {
    field_names: safeFieldNames(details.field_names ?? []),
    reason_code: details.reason_code ?? code
  };
  if (Array.isArray(details.source_families)) {
    safeEvidence.source_families = details.source_families.filter((name) => Object.hasOwn(SOURCE_REVIEW_CATALOG.sourceFamilies, name)).sort();
    safeEvidence.catalog_field_count = Number.isSafeInteger(details.catalog_field_count) ? details.catalog_field_count : 0;
    safeEvidence.observed_catalog_field_count = Number.isSafeInteger(details.observed_catalog_field_count) ? details.observed_catalog_field_count : 0;
    safeEvidence.field_review_state_counts = Object.fromEntries(Object.entries(details.field_review_state_counts ?? {})
      .filter(([state, count]) => REVIEW_STATES.has(state) && Number.isSafeInteger(count) && count >= 0)
      .sort(([left], [right]) => lexicalCompare(left, right)));
  }
  await db.query(`
    INSERT INTO reconciliation_issues
      (id, batch_id, source_table, source_id, issue_code, redacted_evidence,
       proposed_resolution, status)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'open')
    ON CONFLICT (batch_id, source_table, source_id, issue_code) DO NOTHING
  `, [issueId(batchId, table, sourceId, code), batchId, table, sourceId, code, JSON.stringify(safeEvidence), proposedResolution]);
}

function inspectRow(table, row) {
  if (!isRecord(row)) return { error: 'ROW_NOT_OBJECT', fieldNames: [] };
  const rule = Object.hasOwn(RULES, table) ? RULES[table] : null;
  if (!rule) return {
    error: Object.hasOwn(SOURCE_REVIEW_CATALOG.tables, table) ? 'REVIEW_TABLE' : 'UNMAPPED_TABLE',
    fieldNames: Object.keys(row)
  };
  const allowed = new Set(rule.allowed);
  const fieldNames = Object.keys(row);
  const unknown = fieldNames.filter((name) => !allowed.has(name));
  const missing = rule.required.filter((name) => !Object.hasOwn(row, name));
  if (unknown.length > 0) return { error: 'UNMAPPED_FIELD', fieldNames: unknown };
  if (missing.length > 0) return { error: 'MISSING_FIELD', fieldNames: missing };
  if (typeof row.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.id)) return { error: 'INVALID_SOURCE_ID', fieldNames: ['id'] };
  if (table !== 'employees' && (typeof row.code !== 'string' || row.code.trim() === '')) return { error: 'INVALID_CODE', fieldNames: ['code'] };
  if (table === 'clients' && (typeof row.name !== 'string' || row.name.trim() === '')) return { error: 'INVALID_NAME', fieldNames: ['name'] };
  if (table === 'machines' && (typeof row.client_id !== 'string' || row.client_id.trim() === '')) return { error: 'INVALID_PARENT_ID', fieldNames: ['client_id'] };
  const status = table === 'clients' ? sourceClientStatus(row.deleted_at) : sourceStatus(row.active, row.deleted_at);
  if (!status) return { error: 'INVALID_ACTIVE_VALUE', fieldNames: ['active'] };
  if (!parseSourceTime(row.created_at)) return { error: 'INVALID_SOURCE_TIME', fieldNames: ['created_at'] };
  if (table === 'machines' && !parseSourceTime(row.updated_at)) return { error: 'INVALID_SOURCE_TIME', fieldNames: ['updated_at'] };
  if (row.deleted_at !== undefined && row.deleted_at !== null && !parseSourceTime(row.deleted_at)) return { error: 'INVALID_SOURCE_TIME', fieldNames: ['deleted_at'] };
  const strings = table === 'clients'
    ? ['code', 'name', 'name_ar', 'name_en', 'contact_name', 'phone', 'email', 'address', 'notes', 'primary_color', 'secondary_color', 'logo_path', 'storage_code']
    : table === 'machines'
      ? ['code', 'name_ar', 'name_en', 'area', 'area_name', 'maintenance_note']
      : ['name', 'department'];
  const badText = strings.filter((name) => Object.hasOwn(row, name) && row[name] !== null && typeof row[name] !== 'string');
  if (badText.length) return { error: 'INVALID_TEXT_VALUE', fieldNames: badText };
  if (table === 'clients' && typeof row.logo_path === 'string' && row.logo_path.trim() !== '') return { error: 'SOURCE_FILE_REFERENCE_PRESENT', fieldNames: ['logo_path'] };
  if (table === 'machines') {
    if (optionalBoolean(row.is_location_locked, false) === undefined) return { error: 'INVALID_BOOLEAN_VALUE', fieldNames: ['is_location_locked'] };
    const radius = optionalInteger(row.geofence_radius_meters, 50);
    if (radius === undefined || radius <= 0) return { error: 'INVALID_GEOFENCE_RADIUS', fieldNames: ['geofence_radius_meters'] };
    if (optionalCoordinate(row.latitude, 90) === undefined) return { error: 'INVALID_COORDINATE', fieldNames: ['latitude'] };
    if (optionalCoordinate(row.longitude, 180) === undefined) return { error: 'INVALID_COORDINATE', fieldNames: ['longitude'] };
    const hasLatitude = row.latitude !== undefined && row.latitude !== null;
    const hasLongitude = row.longitude !== undefined && row.longitude !== null;
    if (hasLatitude !== hasLongitude) return { error: 'INCOMPLETE_COORDINATE_PAIR', fieldNames: ['latitude', 'longitude'] };
  }
  if (table === 'employees') {
    if (!/^[1-9]\d{0,18}$/.test(row.id)) return { error: 'INVALID_SOURCE_ID', fieldNames: ['id'] };
    if (typeof row.name !== 'string' || row.name.trim() === '') return { error: 'INVALID_NAME', fieldNames: ['name'] };
    if (!LEGACY_DEPARTMENTS.has(row.department)) return { error: 'UNMAPPED_DEPARTMENT', fieldNames: ['department'] };
    if (row.hire_date !== undefined && row.hire_date !== null && !parseSourceDate(row.hire_date)) return { error: 'INVALID_SOURCE_DATE', fieldNames: ['hire_date'] };
  }
  return { error: null, fieldNames: [] };
}

async function getExistingSourceMap(db, sourceSystem, table, sourceId) {
  const result = await db.query(`
    SELECT new_id FROM source_id_map
    WHERE source_system=$1 AND source_table=$2 AND old_id=$3
  `, [sourceSystem, table, sourceId]);
  return result.rows[0]?.new_id ?? null;
}

async function upsertClient(db, row, targetId) {
  const values = {
    id: targetId,
    client_code: row.code.trim(),
    name: row.name.trim(),
    name_ar: optionalText(row.name_ar),
    name_en: optionalText(row.name_en),
    contact_name: optionalText(row.contact_name),
    phone: optionalText(row.phone),
    email: optionalText(row.email),
    address: optionalText(row.address),
    notes: optionalText(row.notes),
    primary_color: optionalText(row.primary_color),
    secondary_color: optionalText(row.secondary_color),
    legacy_storage_code: optionalText(row.storage_code),
    status: sourceClientStatus(row.deleted_at),
    created_at: parseSourceTime(row.created_at),
    updated_at: parseSourceTime(row.created_at),
    version: 1,
    deleted_at: parseSourceTime(row.deleted_at)
  };
  if (Object.values(values).some((value) => value === undefined)) return { same: false, inserted: false };
  const found = await db.query('SELECT * FROM clients WHERE id=$1 OR client_code=$2', [targetId, row.code.trim()]);
  if (found.rows.length > 0) {
    const same = found.rows.length === 1 && matchesStoredRow(found.rows[0], values);
    return { same, inserted: false };
  }
  const columns = Object.keys(values);
  await db.query(`INSERT INTO clients (${columns.join(', ')}) VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`, Object.values(values));
  return { same: true, inserted: true };
}

async function upsertMachine(db, row, targetId, clientId) {
  const values = {
    id: targetId,
    client_id: clientId,
    site_id: null,
    code: row.code.trim(),
    name_ar: optionalText(row.name_ar),
    name_en: optionalText(row.name_en),
    legacy_area: optionalText(row.area),
    legacy_area_name: optionalText(row.area_name),
    location_locked: optionalBoolean(row.is_location_locked, false),
    geofence_radius_meters: optionalInteger(row.geofence_radius_meters, 50),
    maintenance_note: optionalText(row.maintenance_note) ?? '',
    status: sourceStatus(row.active, row.deleted_at),
    latitude: optionalCoordinate(row.latitude, 90),
    longitude: optionalCoordinate(row.longitude, 180),
    effective_month: null,
    created_at: parseSourceTime(row.created_at),
    updated_at: parseSourceTime(row.updated_at),
    version: 1,
    deleted_at: parseSourceTime(row.deleted_at)
  };
  if (Object.values(values).some((value) => value === undefined)) return { same: false, inserted: false };
  const found = await db.query('SELECT * FROM machines WHERE id=$1 OR (client_id=$2 AND code=$3 AND deleted_at IS NULL AND status=\'active\')', [targetId, clientId, row.code.trim()]);
  if (found.rows.length > 0) {
    const same = found.rows.length === 1 && matchesStoredRow(found.rows[0], values);
    return { same, inserted: false };
  }
  const columns = Object.keys(values);
  await db.query(`INSERT INTO machines (${columns.join(', ')}) VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`, Object.values(values));
  return { same: true, inserted: true };
}

async function ensureDepartment(db, departmentName) {
  const code = departmentName.toLowerCase();
  const id = uuidV5(`department:legacy:${code}`);
  const values = { id, code, name: departmentName, status: 'active' };
  const found = await db.query('SELECT id, code, name, status FROM departments WHERE id=$1 OR code=$2', [id, code]);
  if (found.rows.length > 0) {
    const same = found.rows.length === 1 && matchesStoredRow(found.rows[0], values);
    return { id, same, inserted: false };
  }
  await db.query(`
    INSERT INTO departments (id, code, name, status, created_at, updated_at, version)
    VALUES ($1, $2, $3, 'active', NOW(), NOW(), 1)
  `, [id, code, departmentName]);
  return { id, same: true, inserted: true };
}

async function upsertEmployee(db, row, targetId, departmentId) {
  const sourceCreatedAt = parseSourceTime(row.created_at);
  const values = {
    id: targetId,
    department_id: departmentId,
    employee_code: `LEGACY-${row.id}`,
    full_name: row.name.trim(),
    start_date: row.hire_date === undefined || row.hire_date === null ? null : parseSourceDate(row.hire_date),
    status: sourceStatus(row.active, row.deleted_at),
    created_at: sourceCreatedAt,
    updated_at: sourceCreatedAt,
    version: 1,
    deleted_at: parseSourceTime(row.deleted_at)
  };
  if (Object.values(values).some((value) => value === undefined)) return { same: false, inserted: false };
  const found = await db.query('SELECT * FROM employees WHERE id=$1 OR employee_code=$2', [targetId, values.employee_code]);
  if (found.rows.length > 0) {
    const same = found.rows.length === 1 && matchesStoredRow(found.rows[0], values);
    return { same, inserted: false };
  }
  const columns = Object.keys(values);
  await db.query(`INSERT INTO employees (${columns.join(', ')}) VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`, Object.values(values));
  return { same: true, inserted: true };
}

function validateFixture(fixture) {
  if (!isRecord(fixture) || !isRecord(fixture.manifest) || fixture.manifest.synthetic !== true) {
    throw new Error('Synthetic migration accepts only a manifest explicitly marked synthetic=true');
  }
  const manifestFields = ['synthetic', 'inputFormat', 'sourceSystem', 'batchKey', 'targetSchemaVersion', 'schemaFingerprint', 'tableRules'].sort();
  if (stableJson(Object.keys(fixture.manifest).sort()) !== stableJson(manifestFields)) {
    throw new Error('Synthetic migration manifest contains unsupported or missing fields');
  }
  if (typeof fixture.manifest.sourceSystem !== 'string' || !/^synthetic-[A-Za-z0-9._:-]{1,72}$/.test(fixture.manifest.sourceSystem)) {
    throw new Error('Synthetic migration sourceSystem must start with synthetic-');
  }
  if (typeof fixture.manifest.batchKey !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(fixture.manifest.batchKey)) {
    throw new Error('Synthetic migration batchKey is invalid');
  }
  if (fixture.manifest.inputFormat !== 'normalized-json-v1') throw new Error('Synthetic migration inputFormat is unsupported');
  if (fixture.manifest.targetSchemaVersion !== TARGET_SCHEMA_VERSION) throw new Error('Synthetic migration target schema version is unsupported');
  if (!isRecord(fixture.tables)) throw new Error('Synthetic migration tables must be an object');
  for (const [table, rows] of Object.entries(fixture.tables)) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(table)) throw new Error('Synthetic migration table name is invalid');
    if (!Array.isArray(rows)) throw new Error('Synthetic table must contain an array: ' + table);
  }
  const schema = sourceSchema(fixture.tables);
  if (fixture.manifest.schemaFingerprint !== sha256(stableJson(schema))) throw new Error('Synthetic migration schema fingerprint does not match declared fields');
  if (!isRecord(fixture.manifest.tableRules)) throw new Error('Synthetic migration must declare reviewed table rules');
  const schemaTables = Object.keys(schema).sort();
  const declaredTables = Object.keys(fixture.manifest.tableRules).sort();
  if (stableJson(schemaTables) !== stableJson(declaredTables)) throw new Error('Synthetic migration table rules do not match declared tables');
  for (const table of schemaTables) {
    if (fixture.manifest.tableRules[table] !== expectedTableRule(table)) {
      throw new Error('Synthetic migration table rule is not approved: ' + table);
    }
  }
  stableJson(fixture);
}

export async function runSyntheticMigration(db, fixture) {
  validateFixture(fixture);
  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('migration target must provide an explicit transaction(callback) method');
  }
  const sourceSystem = fixture.manifest.sourceSystem;
  const batchKey = fixture.manifest.batchKey;
  const sourceSchemaFingerprint = fixture.manifest.schemaFingerprint;
  const inputFingerprint = sha256(stableJson(fixture));
  const batchId = uuidV5(`batch:${sourceSystem}:${batchKey}`);
  const imported = [];
  const reused = [];
  let issues = 0;
  const duplicateRowsByTable = new Map(Object.entries(fixture.tables).map(([table, rows]) => [table, duplicateSourceRowIndexes(rows)]));
  const tableReports = new Map(Object.entries(fixture.tables).map(([table, rows]) => [table, {
    targetTable: Object.hasOwn(RULES, table) ? RULES[table].target : null,
    sourceContentSha256: sha256(stableJson(rows)),
    sourceRowCount: rows.length,
    importedCount: 0,
    reusedCount: 0,
    issueCount: 0,
    exceptionCounts: Object.create(null)
  }]));

  return db.transaction(async (tx) => {
    const existingBatch = await tx.query('SELECT id, source_schema_fingerprint, notes FROM migration_batches WHERE batch_key=$1 FOR UPDATE', [batchKey]);
    if (existingBatch.rows.length > 0) {
      const row = existingBatch.rows[0];
      if (row.id !== batchId || row.source_schema_fingerprint !== sourceSchemaFingerprint || row.notes !== `synthetic-input-sha256:${inputFingerprint}`) {
        throw new Error('A synthetic batch key is already bound to different source fields or fixture content');
      }
    } else {
      await tx.query(`
        INSERT INTO migration_batches
          (id, source_system, source_schema_fingerprint, target_schema_version, batch_key, status, notes)
        VALUES ($1, $2, $3, $4, $5, 'running', $6)
      `, [batchId, sourceSystem, sourceSchemaFingerprint, fixture.manifest.targetSchemaVersion, batchKey, `synthetic-input-sha256:${inputFingerprint}`]);
    }

    const tableNames = [...new Set([...Object.keys(fixture.tables), ...ORDER])];
    const orderedTables = [...tableNames].sort((a, b) => {
      const left = ORDER.indexOf(a);
      const right = ORDER.indexOf(b);
      return (left < 0 ? Number.MAX_SAFE_INTEGER : left) - (right < 0 ? Number.MAX_SAFE_INTEGER : right) || lexicalCompare(a, b);
    });

    for (const rawTable of orderedTables) {
      const table = safeSourceTable(rawTable);
      const rows = fixture.tables[rawTable] ?? [];
      for (const [rowIndex, row] of rows.entries()) {
        const baseSourceId = safeIssueSourceId(isRecord(row) ? row.id : null, rowIndex + 1);
        const sourceId = table === rawTable ? baseSourceId : `unmapped-${sha256(`${rawTable}:${baseSourceId}`).slice(0, 20)}`;
        if (duplicateRowsByTable.get(rawTable)?.has(rowIndex)) {
          const duplicateSourceId = `duplicate-${sha256(`${rawTable}:${baseSourceId}:${rowIndex + 1}`).slice(0, 24)}`;
          await recordIssue(tx, batchId, table, duplicateSourceId, 'DUPLICATE_SOURCE_ID', { field_names: ['id'] }, 'Resolve duplicate source identifiers before importing any row with this identifier.');
          tableReports.get(rawTable).issueCount += 1;
          tableReports.get(rawTable).exceptionCounts.DUPLICATE_SOURCE_ID = (tableReports.get(rawTable).exceptionCounts.DUPLICATE_SOURCE_ID ?? 0) + 1;
          issues += 1;
          continue;
        }
        const validation = inspectRow(table, row);
        if (validation.error) {
          const catalog = validation.error === 'REVIEW_TABLE' ? catalogEvidence(table, validation.fieldNames) : null;
          await recordIssue(tx, batchId, table, sourceId, validation.error, {
            field_names: validation.fieldNames,
            ...(catalog ?? {})
          }, validation.error === 'REVIEW_TABLE'
            ? 'Review the source table and every field before adding a versioned import rule; this row was not imported.'
            : 'Add a reviewed field/table rule and rerun a new synthetic batch.');
          tableReports.get(rawTable).issueCount += 1;
          tableReports.get(rawTable).exceptionCounts[validation.error] = (tableReports.get(rawTable).exceptionCounts[validation.error] ?? 0) + 1;
          issues += 1;
          continue;
        }

        const targetId = uuidV5(`row:${sourceSystem}:${table}:${row.id}`);
        let clientId = null;
        if (table === 'machines') {
          clientId = await getExistingSourceMap(tx, sourceSystem, 'clients', row.client_id);
          if (!clientId) {
            await recordIssue(tx, batchId, table, sourceId, 'ORPHAN_CLIENT', { field_names: ['client_id'] }, 'Resolve the synthetic client key before importing this machine.');
            tableReports.get(rawTable).issueCount += 1;
            tableReports.get(rawTable).exceptionCounts.ORPHAN_CLIENT = (tableReports.get(rawTable).exceptionCounts.ORPHAN_CLIENT ?? 0) + 1;
            issues += 1;
            continue;
          }
        }
        let departmentId = null;
        if (table === 'employees') {
          const department = await ensureDepartment(tx, row.department);
          if (!department.same) {
            await recordIssue(tx, batchId, table, sourceId, 'TARGET_DEPARTMENT_DIFFERS', { field_names: ['department'] }, 'Review the target department before importing this employee.');
            tableReports.get(rawTable).issueCount += 1;
            tableReports.get(rawTable).exceptionCounts.TARGET_DEPARTMENT_DIFFERS = (tableReports.get(rawTable).exceptionCounts.TARGET_DEPARTMENT_DIFFERS ?? 0) + 1;
            issues += 1;
            continue;
          }
          departmentId = department.id;
        }

        const previousMap = await getExistingSourceMap(tx, sourceSystem, table, sourceId);
        if (previousMap && previousMap !== targetId) {
          await recordIssue(tx, batchId, table, sourceId, 'SOURCE_KEY_REBOUND', { field_names: ['id'] }, 'Review existing source identity; do not overwrite its target mapping.');
          tableReports.get(rawTable).issueCount += 1;
          tableReports.get(rawTable).exceptionCounts.SOURCE_KEY_REBOUND = (tableReports.get(rawTable).exceptionCounts.SOURCE_KEY_REBOUND ?? 0) + 1;
          issues += 1;
          continue;
        }

        const upsert = table === 'clients'
          ? await upsertClient(tx, row, targetId)
          : table === 'machines'
            ? await upsertMachine(tx, row, targetId, clientId)
            : await upsertEmployee(tx, row, targetId, departmentId);
        if (!upsert.same) {
          await recordIssue(tx, batchId, table, sourceId, 'TARGET_ROW_DIFFERS', { field_names: ['id', 'code', 'status'] }, 'Review the target row before resuming; no automatic overwrite was applied.');
          tableReports.get(rawTable).issueCount += 1;
          tableReports.get(rawTable).exceptionCounts.TARGET_ROW_DIFFERS = (tableReports.get(rawTable).exceptionCounts.TARGET_ROW_DIFFERS ?? 0) + 1;
          issues += 1;
          continue;
        }

        await tx.query(`
          INSERT INTO source_id_map (id, source_system, source_table, old_id, new_id, batch_id, mapped_at)
          VALUES ($1, $2, $3, $4, $5, $6, NOW())
          ON CONFLICT (source_system, source_table, old_id) DO NOTHING
        `, [uuidV5(`map:${sourceSystem}:${table}:${sourceId}`), sourceSystem, table, sourceId, targetId, batchId]);
        if (upsert.inserted) {
          imported.push({ table, sourceId, targetId });
          tableReports.get(rawTable).importedCount += 1;
        } else {
          reused.push({ table, sourceId, targetId });
          tableReports.get(rawTable).reusedCount += 1;
        }
      }
    }

    const openIssueResult = await tx.query("SELECT COUNT(*)::int AS count FROM reconciliation_issues WHERE batch_id=$1 AND status IN ('open', 'deferred')", [batchId]);
    const unresolved = openIssueResult.rows[0].count;
    const status = unresolved === 0 ? 'completed' : 'partial';
    const tableResults = [];
    for (const [sourceTable, report] of [...tableReports].sort(([left], [right]) => lexicalCompare(left, right))) {
      if (report.importedCount + report.reusedCount + report.issueCount !== report.sourceRowCount) {
        throw new Error('Synthetic migration disposition counts do not reconcile for table ' + sourceTable);
      }
      const tableStatus = report.sourceRowCount === 0
        ? 'empty'
        : report.targetTable === null
          ? 'unmapped'
          : report.issueCount > 0
            ? 'partial'
            : 'completed';
      await tx.query(`
        INSERT INTO migration_batch_tables
          (batch_id, source_table, target_table, source_schema_fingerprint, source_content_sha256,
           source_row_count, imported_count, reused_count, issue_count, exception_counts, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
        ON CONFLICT (batch_id, source_table) DO UPDATE SET
          target_table=EXCLUDED.target_table,
          source_schema_fingerprint=EXCLUDED.source_schema_fingerprint,
          source_content_sha256=EXCLUDED.source_content_sha256,
          source_row_count=EXCLUDED.source_row_count,
          imported_count=EXCLUDED.imported_count,
          reused_count=EXCLUDED.reused_count,
          issue_count=EXCLUDED.issue_count,
          exception_counts=EXCLUDED.exception_counts,
          status=EXCLUDED.status
      `, [batchId, sourceTable, report.targetTable, sourceSchemaFingerprint, report.sourceContentSha256,
        report.sourceRowCount, report.importedCount, report.reusedCount, report.issueCount,
        JSON.stringify(report.exceptionCounts), tableStatus]);
      tableResults.push(Object.freeze({
        sourceTable,
        targetTable: report.targetTable,
        sourceSchemaFingerprint,
        sourceContentSha256: report.sourceContentSha256,
        sourceRowCount: report.sourceRowCount,
        importedCount: report.importedCount,
        reusedCount: report.reusedCount,
        issueCount: report.issueCount,
        exceptionCounts: Object.freeze({ ...report.exceptionCounts }),
        status: tableStatus
      }));
    }
    await tx.query('UPDATE migration_batches SET status=$2, completed_at=NOW() WHERE id=$1', [batchId, status]);
    return Object.freeze({ batchId, batchKey, status, imported, reused, tables: Object.freeze(tableResults), unresolvedIssues: unresolved, issueCountThisRun: issues });
  });
}
