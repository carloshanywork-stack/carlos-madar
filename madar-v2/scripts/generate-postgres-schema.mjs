#!/usr/bin/env node
/**
 * MADAR V2 — generate `server/database/schema.postgres.sql` from a SQLite database.
 *
 * The SQLite schema is the source of truth (schema.sql + init.js migrations).
 * This script introspects a freshly initialized database and translates every
 * table, column, check, foreign key, index, trigger, and view to PostgreSQL.
 *
 * Usage (from madar-v2/):
 *   node scripts/generate-postgres-schema.mjs <sqlite-db-path> [--out <file>]
 *
 * A fresh database can be produced with:
 *   MADAR_V2_DATABASE_PATH=/tmp/madar-schema.sqlite node server/database/init.js
 *
 * The output is deterministic and is committed, so Neon schema setup never
 * depends on SQLite at runtime.
 */

import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSTGRES_SCHEMA_VERSION } from '../server/database/postgres-schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUTPUT = join(__dirname, '..', 'server', 'database', 'schema.postgres.sql');

const SQLITE_SYSTEM_TABLES = new Set(['sqlite_sequence', '_cf_KV', 'sqlite_stat1']);

function stripComments(sql) {
  return String(sql).replace(/--[^\n]*/g, '');
}

/** Split `text` on top-level commas, respecting quotes and parentheses. */
function splitTopLevel(text) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = null;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === quote) {
        if (text[index + 1] === quote) {
          current += text[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Read a balanced parenthesized expression starting at `startIndex` (which is `(`). */
function readBalanced(text, startIndex) {
  let depth = 0;
  let quote = null;
  for (let index = startIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) {
        if (text[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return { content: text.slice(startIndex + 1, index), end: index };
      }
    }
  }
  throw new Error(`Unbalanced parentheses starting at ${startIndex}`);
}

/** Convert a SQLite GLOB pattern to an anchored POSIX regex. */
function globToRegex(pattern) {
  let output = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '[') {
      const close = pattern.indexOf(']', index + 1);
      if (close === -1) return null;
      output += pattern.slice(index, close + 1);
      index = close;
      continue;
    }
    if (char === '*') output += '.*';
    else if (char === '?') output += '.';
    else if (char === '\\') return null;
    else output += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  return `^${output}$`;
}

/**
 * Translate a SQLite CHECK expression. Returns null when the expression relies
 * on SQLite-only behavior (JSON validity, date helpers, storage classes), which
 * is validated by the application layer instead.
 */
function translateCheckExpression(expression) {
  if (/json_valid\s*\(/i.test(expression)) return null;
  if (/\b(typeof|julianday|datetime|strftime|date|time|randomblob|hex)\s*\(/i.test(expression)) return null;

  let output = expression
    .replace(/\bsubstr\s*\(([^,()]+),\s*([^,()]+),\s*([^()]+)\)/gi, 'substring($1 from $2 for $3)')
    .replace(/([A-Za-z_][\w."]*)\s+GLOB\s+'([^']*)'/g, (match, left, pattern) => {
      const regex = globToRegex(pattern);
      return regex ? `${left} ~ '${regex.replace(/'/g, "''")}'` : match;
    })
    .replace(/\btrim\s*\(/gi, 'btrim(')
    .replace(/\s+/g, ' ')
    .trim();

  if (/\bGLOB\b|\btypeof\b|json_valid/i.test(output)) return null;
  return output;
}

/** Find all `CHECK (...)` expressions in a definition and remove them from it. */
function extractChecks(definition) {
  const checks = [];
  let remaining = definition;
  let searchFrom = 0;

  for (;;) {
    const match = /\bCHECK\s*\(/i.exec(remaining.slice(searchFrom));
    if (!match) break;
    const openIndex = searchFrom + match.index + match[0].length - 1;
    const { content, end } = readBalanced(remaining, openIndex);
    checks.push(content.trim());
    remaining = remaining.slice(0, searchFrom + match.index) + remaining.slice(end + 1);
    searchFrom = searchFrom + match.index;
  }

  return { checks, remaining };
}

function parseDefault(definition) {
  const match = /\bDEFAULT\s+/i.exec(definition);
  if (!match) return { value: null, remaining: definition };

  const start = match.index + match[0].length;
  let end = start;
  const first = definition[start];

  if (first === "'" || first === '"') {
    const quote = first;
    end = start + 1;
    while (end < definition.length) {
      if (definition[end] === quote) {
        if (definition[end + 1] === quote) end += 2;
        else {
          end += 1;
          break;
        }
      } else {
        end += 1;
      }
    }
  } else if (first === '(') {
    end = readBalanced(definition, start).end + 1;
  } else {
    while (end < definition.length && !/[\s,]/.test(definition[end])) end += 1;
  }

  return {
    value: definition.slice(start, end).trim(),
    remaining: definition.slice(0, match.index) + definition.slice(end),
  };
}

function translateDefault(rawValue) {
  if (!rawValue) return null;
  const value = rawValue.trim();
  if (/^\(\s*CURRENT_TIMESTAMP\s*\)$/i.test(value) || /^CURRENT_TIMESTAMP$/i.test(value)) return 'NOW()';
  if (/^\(\s*(datetime|strftime)\s*\(/i.test(value)) return 'NOW()';
  if (/^\(\s*json\s*\(\s*'\[\]'\s*\)\s*\)$/i.test(value)) return "'[]'";
  if (/^\(?NULL\)?$/i.test(value)) return 'NULL';
  return value;
}

const COLUMN_TYPE_OVERRIDES = new Map([
  // SQLite's dynamic typing lets audit rows carry non-numeric entity ids
  // (for example the `operational_ledger_enabled` setting key), so the column
  // must be TEXT in PostgreSQL as well.
  ['audit_log.entity_id', 'TEXT'],
]);

function mapType(sqliteType, isPrimaryKey, columnName = '', tableName = '') {
  const override = COLUMN_TYPE_OVERRIDES.get(`${tableName}.${columnName}`);
  if (override) return override;
  if (isPrimaryKey && /^INTEGER$/i.test(sqliteType)) {
    return 'BIGINT GENERATED BY DEFAULT AS IDENTITY';
  }
  // Timestamps keep their instant semantics in PostgreSQL. Date-only and
  // time-only columns stay TEXT so existing string comparisons keep working.
  if (/^TEXT$/i.test(sqliteType) && (/_at$/i.test(columnName) || columnName === 'locked_until')) {
    return 'TIMESTAMPTZ';
  }
  switch (sqliteType.toUpperCase()) {
    case 'INTEGER':
      return 'BIGINT';
    case 'REAL':
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
      return 'DOUBLE PRECISION';
    case 'BLOB':
      return 'BYTEA';
    case 'NUMERIC':
      return 'NUMERIC';
    case 'TEXT':
    case 'VARCHAR':
    case 'BOOLEAN':
      return 'TEXT';
    default:
      return 'TEXT';
  }
}

function columnSlug(columns) {
  return columns
    .map((column) => column.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase())
    .join('_');
}

function normalizeUniqueColumns(rawColumns) {
  return splitTopLevel(rawColumns).map((column) => ({
    expression: /COLLATE\s+NOCASE/i.test(column)
      ? `lower(${column.replace(/\s+COLLATE\s+NOCASE/gi, '').replace(/\s+(ASC|DESC)$/i, '').trim()})`
      : column.trim(),
    original: column.replace(/\s+COLLATE\s+NOCASE/gi, '').replace(/\s+(ASC|DESC)$/i, '').trim(),
    nocase: /COLLATE\s+NOCASE/i.test(column),
  }));
}

function parseTableSql(sql) {
  const match = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[A-Za-z0-9_]+"?)\s*\(/i.exec(sql);
  if (!match) throw new Error('Unrecognized CREATE TABLE statement');
  const name = match[1].replace(/"/g, '');
  const openIndex = match.index + match[0].length - 1;
  const { content } = readBalanced(sql, openIndex);
  return { name, definitions: splitTopLevel(content) };
}

function buildColumn(definition, tableName, report) {
  const match = /^("?[A-Za-z0-9_]+"?)\s+([\s\S]+)$/.exec(definition);
  if (!match) throw new Error(`Unrecognized column definition in ${tableName}: ${definition}`);
  const name = match[1].replace(/"/g, '');
  let remainder = match[2].trim();

  const typeMatch = /^(INTEGER|TEXT|REAL|BLOB|NUMERIC|BOOLEAN|DOUBLE\s+PRECISION|VARCHAR\s*\([^)]*\))/i.exec(remainder);
  if (!typeMatch) throw new Error(`Unrecognized column type in ${tableName}.${name}: ${remainder}`);
  const rawType = typeMatch[1].replace(/\s+/g, ' ');
  remainder = remainder.slice(typeMatch[0].length);

  const isPrimaryKey = /\bPRIMARY\s+KEY\b/i.test(remainder);
  const isAutoIncrement = /\bAUTOINCREMENT\b/i.test(remainder);
  const isUnique = /\bUNIQUE\b/i.test(remainder);
  const nocase = /\bCOLLATE\s+NOCASE\b/i.test(remainder);

  remainder = remainder
    .replace(/\bPRIMARY\s+KEY(\s+(ASC|DESC))?/gi, ' ')
    .replace(/\bAUTOINCREMENT\b/gi, ' ')
    .replace(/\bUNIQUE\b/gi, ' ')
    .replace(/\bCOLLATE\s+(NOCASE|BINARY|RTRIM)\b/gi, ' ');

  const { checks, remaining: withoutChecks } = extractChecks(remainder);
  remainder = withoutChecks;

  const translatedChecks = [];
  for (const check of checks) {
    const translated = translateCheckExpression(check);
    if (translated) translatedChecks.push(translated);
    else report.skippedChecks.push(`${tableName}.${name}: ${check.replace(/\s+/g, ' ')}`);
  }

  let reference = null;
  const referenceMatch = /\bREFERENCES\s+("?[A-Za-z0-9_]+"?)\s*(?:\(([^)]*)\))?\s*(ON\s+DELETE\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?\s*(ON\s+UPDATE\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(remainder);
  if (referenceMatch) {
    reference = {
      table: referenceMatch[1].replace(/"/g, ''),
      columns: (referenceMatch[2] || 'id').split(',').map((column) => column.trim().replace(/"/g, '')),
      onDelete: referenceMatch[3]?.replace(/\s+/g, ' ').toUpperCase() || null,
      onUpdate: referenceMatch[4]?.replace(/\s+/g, ' ').toUpperCase() || null,
    };
    remainder = remainder.slice(0, referenceMatch.index) + remainder.slice(referenceMatch.index + referenceMatch[0].length);
  }

  const { value: rawDefault, remaining: withoutDefault } = parseDefault(remainder);
  remainder = withoutDefault;

  const notNull = /\bNOT\s+NULL\b/i.test(remainder);
  remainder = remainder.replace(/\bNOT\s+NULL\b/gi, ' ').replace(/\s+/g, ' ').trim();

  if (remainder) {
    report.unknownFragments.push(`${tableName}.${name}: ${remainder}`);
  }

  const mappedType = mapType(rawType, isPrimaryKey, name, tableName);

  return {
    name,
    type: mappedType,
    notNull,
    primaryKey: isPrimaryKey,
    autoIncrement: isAutoIncrement,
    unique: isUnique,
    nocase,
    default: translateDefault(rawDefault),
    checks: translatedChecks,
    reference,
  };
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function buildTable(tableSql, report) {
  const { name, definitions } = parseTableSql(tableSql);
  const columns = [];
  const foreignKeys = [];
  const uniqueGroups = [];
  const primaryKeys = [];
  const tableChecks = [];

  for (const definition of definitions) {
    if (/^PRIMARY\s+KEY\s*\(/i.test(definition)) {
      primaryKeys.push(splitTopLevel(definition.replace(/^PRIMARY\s+KEY\s*\(/i, '').replace(/\)\s*$/, '')));
      continue;
    }
    if (/^UNIQUE\s*\(/i.test(definition)) {
      uniqueGroups.push(normalizeUniqueColumns(definition.replace(/^UNIQUE\s*\(/i, '').replace(/\)\s*$/,'')));
      continue;
    }
    if (/^FOREIGN\s+KEY\s*\(/i.test(definition)) {
      const match = /^FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+("?[A-Za-z0-9_]+"?)\s*(?:\(([^)]*)\))?\s*(ON\s+DELETE\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?\s*(ON\s+UPDATE\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(definition);
      if (!match) {
        report.skippedFragments.push(`${name}: ${definition}`);
        continue;
      }
      foreignKeys.push({
        columns: match[1].split(',').map((column) => column.trim().replace(/"/g, '')),
        table: match[2].replace(/"/g, ''),
        targetColumns: (match[3] || 'id').split(',').map((column) => column.trim().replace(/"/g, '')),
        onDelete: match[4]?.replace(/\s+/g, ' ').toUpperCase() || null,
        onUpdate: match[5]?.replace(/\s+/g, ' ').toUpperCase() || null,
      });
      continue;
    }
    if (/^CHECK\s*\(/i.test(definition)) {
      const translated = translateCheckExpression(definition.replace(/^CHECK\s*\(/i, '').replace(/\)\s*$/, ''));
      if (translated) tableChecks.push(translated);
      else report.skippedChecks.push(`${name}: ${definition}`);
      continue;
    }
    if (/^CONSTRAINT\b/i.test(definition)) {
      report.skippedFragments.push(`${name}: ${definition}`);
      continue;
    }
    columns.push(buildColumn(definition, name, report));
  }

  for (const column of columns) {
    if (column.reference) {
      foreignKeys.push({
        columns: [column.name],
        table: column.reference.table,
        targetColumns: column.reference.columns,
        onDelete: column.reference.onDelete,
        onUpdate: column.reference.onUpdate,
      });
    }
    if (column.unique) {
      const item = column.nocase
        ? { expression: `lower(${column.name})`, original: column.name, nocase: true }
        : { expression: column.name, original: column.name, nocase: false };
      uniqueGroups.push([item]);
    }
  }

  return { name, columns, foreignKeys, uniqueGroups, primaryKeys, tableChecks };
}

function renderTable(table) {
  const lines = [];
  for (const column of table.columns) {
    let line = `  ${quoteIdentifier(column.name)} ${column.type}`;
    if (column.notNull && !column.primaryKey) line += ' NOT NULL';
    if (column.default !== null) line += ` DEFAULT ${column.default}`;
    if (column.primaryKey) line += ' PRIMARY KEY';
    lines.push(line);
  }
  if (table.primaryKeys.length) {
    for (const group of table.primaryKeys) {
      lines.push(`  PRIMARY KEY (${group.map(quoteIdentifier).join(', ')})`);
    }
  }
  for (const check of table.tableChecks) lines.push(`  CHECK (${check})`);
  for (const column of table.columns) {
    for (const check of column.checks) lines.push(`  CHECK (${check})`);
  }
  return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table.name)} (\n${lines.join(',\n')}\n);`;
}

function renderUniqueGroups(table, report) {
  const statements = [];
  const usedNames = new Set(report.indexNames);
  let counter = 0;
  for (const group of table.uniqueGroups) {
    const base = `uq_${table.name}_${columnSlug(group.map((item) => item.original))}`;
    let name = base;
    while (usedNames.has(name)) {
      counter += 1;
      name = `${base}_${counter}`;
    }
    usedNames.add(name);
    report.indexNames.add(name);
    const columns = group.map((item) => item.expression).join(', ');
    statements.push(`CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdentifier(name)} ON ${quoteIdentifier(table.name)} (${columns});`);
  }
  return statements;
}

function renderForeignKeys(table, report) {
  const statements = [];
  const usedNames = new Set(report.constraintNames);
  for (const foreignKey of table.foreignKeys) {
    const base = `fk_${table.name}_${columnSlug(foreignKey.columns)}`;
    let name = base;
    let counter = 0;
    while (usedNames.has(name)) {
      counter += 1;
      name = `${base}_${counter}`;
    }
    usedNames.add(name);
    report.constraintNames.add(name);
    const target = `${quoteIdentifier(foreignKey.table)} (${foreignKey.targetColumns.map(quoteIdentifier).join(', ')})`;
    let clause = `FOREIGN KEY (${foreignKey.columns.map(quoteIdentifier).join(', ')}) REFERENCES ${target}`;
    if (foreignKey.onDelete) clause += ` ${foreignKey.onDelete}`;
    if (foreignKey.onUpdate) clause += ` ${foreignKey.onUpdate}`;
    // Deferrable constraints let the one-time SQLite import insert tables in a
    // single transaction without a perfect parent-before-child ordering.
    clause += ' DEFERRABLE INITIALLY IMMEDIATE';
    statements.push(`DO $madar$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = '${name}' AND conrelid = '${table.name}'::regclass
  ) THEN
    ALTER TABLE ${quoteIdentifier(table.name)} ADD CONSTRAINT ${quoteIdentifier(name)} ${clause};
  END IF;
END
$madar$;`);
  }
  return statements;
}

function translateIndexExpression(expression) {
  return expression
    .replace(/julianday\s*\(\s*([A-Za-z0-9_."]+)\s*\)/gi, '$1')
    .replace(/([A-Za-z0-9_."]+)\s+COLLATE\s+NOCASE/gi, 'lower($1)')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseIndexSql(sql) {
  const match = /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[A-Za-z0-9_]+"?)\s+ON\s+("?[A-Za-z0-9_]+"?)\s*\(([\s\S]*)\)\s*(WHERE\s+([\s\S]+))?$/i.exec(sql.trim());
  if (!match) return null;
  return {
    unique: Boolean(match[1]),
    name: match[2].replace(/"/g, ''),
    table: match[3].replace(/"/g, ''),
    columns: splitTopLevel(match[4]).map(translateIndexExpression),
    where: match[6] ? translateCheckExpression(match[6]) : null,
  };
}

function renderIndex(index) {
  const columns = index.columns.join(', ');
  const where = index.where ? ` WHERE ${index.where}` : '';
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdentifier(index.name)} ON ${quoteIdentifier(index.table)} (${columns})${where};`;
}

/**
 * Hand-ported trigger and view equivalents. SQLite triggers use RAISE(ABORT)
 * and json_group_array; PostgreSQL needs plpgsql for the same behavior.
 */
function renderTriggers(triggerRows, report) {
  const statements = [];
  const outboxTriggers = triggerRows.filter((row) => row.name.startsWith('outbox_'));

  if (outboxTriggers.length) {
    statements.push(`CREATE OR REPLACE FUNCTION madar_emit_maintenance_changed() RETURNS trigger
LANGUAGE plpgsql AS $madar$
BEGIN
  INSERT INTO operations_event_outbox (publication_key, event_type, payload_json, occurred_at)
  VALUES (
    'maintenance.reconcile',
    'maintenance.changed',
    json_build_object(
      'recipientUserIds',
      COALESCE(
        (SELECT json_agg(id ORDER BY id) FROM users
         WHERE role = 'rep' AND active = 1 AND deleted_at IS NULL),
        '[]'::json
      )
    )::text,
    NOW()
  )
  ON CONFLICT (publication_key) DO UPDATE
    SET payload_json = EXCLUDED.payload_json,
        occurred_at = EXCLUDED.occurred_at;
  RETURN NULL;
END;
$madar$;`);
  }

  const outboxNames = new Set();
  for (const trigger of outboxTriggers) {
    const match = /AFTER\s+(INSERT|UPDATE|DELETE)\s+ON\s+("?[A-Za-z0-9_]+"?)/i.exec(trigger.sql);
    if (!match) {
      report.skippedTriggers.push(trigger.name);
      continue;
    }
    outboxNames.add(trigger.name);
    const event = match[1].toUpperCase();
    const table = match[2].replace(/"/g, '');
    statements.push(`DROP TRIGGER IF EXISTS ${quoteIdentifier(trigger.name)} ON ${quoteIdentifier(table)};
CREATE TRIGGER ${quoteIdentifier(trigger.name)} AFTER ${event} ON ${quoteIdentifier(table)}
FOR EACH ROW EXECUTE FUNCTION madar_emit_maintenance_changed();`);
  }

  if (triggerRows.some((row) => row.name === 'clients_storage_code_default_after_insert')) {
    statements.push(`CREATE OR REPLACE FUNCTION madar_clients_storage_code_default() RETURNS trigger
LANGUAGE plpgsql AS $madar$
BEGIN
  IF NEW.storage_code IS NULL OR btrim(NEW.storage_code) = '' THEN
    UPDATE clients SET storage_code = NEW.code WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END;
$madar$;
DROP TRIGGER IF EXISTS clients_storage_code_default_after_insert ON clients;
CREATE TRIGGER clients_storage_code_default_after_insert AFTER INSERT ON clients
FOR EACH ROW EXECUTE FUNCTION madar_clients_storage_code_default();`);
  }

  if (triggerRows.some((row) => row.name === 'trg_advance_settled_requires_line')) {
    statements.push(`CREATE OR REPLACE FUNCTION madar_assert_advance_settled_via_payroll() RETURNS trigger
LANGUAGE plpgsql AS $madar$
BEGIN
  IF NEW.settled_at IS NOT NULL AND OLD.settled_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM payroll_line_advances WHERE advance_id = OLD.id) THEN
    RAISE EXCEPTION 'A salary advance can only be settled through an approved payroll line.';
  END IF;
  RETURN NEW;
END;
$madar$;
DROP TRIGGER IF EXISTS trg_advance_settled_requires_line ON employee_salary_advances;
CREATE TRIGGER trg_advance_settled_requires_line
BEFORE UPDATE OF settled_at ON employee_salary_advances
FOR EACH ROW EXECUTE FUNCTION madar_assert_advance_settled_via_payroll();`);
  }

  const journalTriggers = triggerRows.filter((row) => row.name.startsWith('trg_journal_entries_balanced_'));
  if (journalTriggers.length) {
    statements.push(`CREATE OR REPLACE FUNCTION madar_assert_journal_balanced() RETURNS trigger
LANGUAGE plpgsql AS $madar$
BEGIN
  IF NEW.total_debit_cents <> NEW.total_credit_cents OR NEW.total_debit_cents <= 0 THEN
    RAISE EXCEPTION 'Journal entry header is not balanced.';
  END IF;
  RETURN NEW;
END;
$madar$;`);
    for (const trigger of journalTriggers) {
      const isUpdate = /UPDATE/i.test(trigger.name);
      statements.push(`DROP TRIGGER IF EXISTS ${quoteIdentifier(trigger.name)} ON journal_entries;
CREATE TRIGGER ${quoteIdentifier(trigger.name)} BEFORE ${isUpdate
        ? 'UPDATE OF total_debit_cents, total_credit_cents'
        : 'INSERT'} ON journal_entries
FOR EACH ROW EXECUTE FUNCTION madar_assert_journal_balanced();`);
    }
  }

  const materialTriggers = triggerRows.filter((row) => row.name.startsWith('trg_materials_main_stock_whole_'));
  if (materialTriggers.length) {
    statements.push(`CREATE OR REPLACE FUNCTION madar_assert_whole_main_stock() RETURNS trigger
LANGUAGE plpgsql AS $madar$
BEGIN
  IF NEW.stock <> trunc(NEW.stock) THEN
    RAISE EXCEPTION 'Main-warehouse material stock must be whole units.';
  END IF;
  RETURN NEW;
END;
$madar$;`);
    for (const trigger of materialTriggers) {
      const isUpdate = /update/i.test(trigger.name);
      statements.push(`DROP TRIGGER IF EXISTS ${quoteIdentifier(trigger.name)} ON materials;
CREATE TRIGGER ${quoteIdentifier(trigger.name)} BEFORE ${isUpdate ? 'UPDATE OF stock' : 'INSERT'} ON materials
FOR EACH ROW EXECUTE FUNCTION madar_assert_whole_main_stock();`);
    }
  }

  const payrollTriggers = triggerRows.filter((row) => row.name.startsWith('trg_payroll_runs_disbursed_link_'));
  if (payrollTriggers.length) {
    statements.push(`CREATE OR REPLACE FUNCTION madar_assert_payroll_disbursement_link() RETURNS trigger
LANGUAGE plpgsql AS $madar$
BEGIN
  IF NEW.disbursed_treasury_entry_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM treasury_entries WHERE id = NEW.disbursed_treasury_entry_id) THEN
      RAISE EXCEPTION 'Payroll disbursement must reference an existing treasury entry.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM treasury_entries
      WHERE id = NEW.disbursed_treasury_entry_id
        AND reference <> 'Payroll ' || NEW.month_year
    ) THEN
      RAISE EXCEPTION 'Payroll disbursement treasury entry does not belong to this run.';
    END IF;
  END IF;
  RETURN NEW;
END;
$madar$;`);
    for (const trigger of payrollTriggers) {
      const isUpdate = /update/i.test(trigger.name);
      statements.push(`DROP TRIGGER IF EXISTS ${quoteIdentifier(trigger.name)} ON payroll_runs;
CREATE TRIGGER ${quoteIdentifier(trigger.name)} BEFORE ${isUpdate
        ? 'UPDATE OF disbursed_treasury_entry_id'
        : 'INSERT'} ON payroll_runs
FOR EACH ROW EXECUTE FUNCTION madar_assert_payroll_disbursement_link();`);
    }
  }

  const handled = new Set([
    ...outboxNames,
    'clients_storage_code_default_after_insert',
    'trg_advance_settled_requires_line',
    ...journalTriggers.map((row) => row.name),
    ...materialTriggers.map((row) => row.name),
    ...payrollTriggers.map((row) => row.name),
  ]);
  for (const trigger of triggerRows) {
    if (!handled.has(trigger.name)) report.skippedTriggers.push(trigger.name);
  }

  return statements;
}

function renderView(viewSql) {
  return viewSql.replace(/CREATE\s+VIEW/i, 'CREATE OR REPLACE VIEW').trim() + ';';
}

function main() {
  const args = process.argv.slice(2);
  const databasePath = args.find((argument) => !argument.startsWith('--'));
  const outIndex = args.indexOf('--out');
  const outputPath = outIndex === -1
    ? DEFAULT_OUTPUT
    : resolve(args[outIndex + 1]);

  if (!databasePath) {
    console.error('Usage: node scripts/generate-postgres-schema.mjs <sqlite-db-path> [--out <file>]');
    process.exit(1);
  }

  const database = new DatabaseSync(databasePath, { readOnly: true });
  const master = database.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all();
  database.close();

  const tableRows = master.filter((row) => row.type === 'table' && row.sql && !SQLITE_SYSTEM_TABLES.has(row.name));
  const indexRows = master.filter((row) => row.type === 'index' && row.sql);
  const triggerRows = master.filter((row) => row.type === 'trigger' && row.sql);
  const viewRows = master.filter((row) => row.type === 'view' && row.sql);

  const report = {
    skippedChecks: [],
    skippedFragments: [],
    skippedTriggers: [],
    skippedIndexes: [],
    unknownFragments: [],
    indexNames: new Set(),
    constraintNames: new Set(),
  };

  const tables = tableRows.map((row) => buildTable(row.sql, report));

  const blocks = [];
  blocks.push(`-- MADAR V2 — PostgreSQL schema for Neon
-- GENERATED FILE — do not edit by hand.
-- Source: server/database/schema.sql + server/database/init.js migrations.
-- Regenerate with: node scripts/generate-postgres-schema.mjs <fresh-sqlite-db>
--
-- Every statement is idempotent and the file runs inside one transaction, so a
-- failed cold start rolls back instead of leaving a half-created schema.
-- SQLite-only checks (json_valid, GLOB, storage classes) are enforced by the
-- application layer; all relational constraints are preserved.

BEGIN;
`);

  blocks.push('-- ============================================================\n-- Tables\n-- ============================================================\n');
  for (const table of tables) blocks.push(renderTable(table));

  blocks.push('\n-- ============================================================\n-- Unique constraints (expression-aware)\n-- ============================================================\n');
  for (const table of tables) blocks.push(...renderUniqueGroups(table, report));

  blocks.push('\n-- ============================================================\n-- Foreign keys (added after all tables exist)\n-- ============================================================\n');
  for (const table of tables) blocks.push(...renderForeignKeys(table, report));

  blocks.push('\n-- ============================================================\n-- Indexes\n-- ============================================================\n');
  for (const row of indexRows) {
    const index = parseIndexSql(row.sql);
    if (!index) {
      report.skippedIndexes.push(row.name);
      continue;
    }
    blocks.push(renderIndex(index));
  }

  blocks.push('\n-- ============================================================\n-- Triggers\n-- ============================================================\n');
  blocks.push(...renderTriggers(triggerRows, report));

  if (viewRows.length) {
    blocks.push('\n-- ============================================================\n-- Views\n-- ============================================================\n');
    for (const view of viewRows) blocks.push(renderView(view.sql));
  }

  blocks.push(`\n-- ============================================================
-- Schema marker
-- ============================================================

INSERT INTO schema_migrations (version) VALUES ('${POSTGRES_SCHEMA_VERSION}')
ON CONFLICT (version) DO NOTHING;

COMMIT;
`);

  writeFileSync(outputPath, `${blocks.join('\n\n').replace(/\n{3,}/g, '\n\n')}\n`, 'utf8');

  console.log(`[schema] wrote ${outputPath}`);
  console.log(`[schema] tables=${tables.length} indexes=${indexRows.length} triggers=${triggerRows.length} views=${viewRows.length}`);
  console.log(`[schema] columns=${tables.reduce((total, table) => total + table.columns.length, 0)} foreignKeys=${tables.reduce((total, table) => total + table.foreignKeys.length, 0)} uniqueGroups=${tables.reduce((total, table) => total + table.uniqueGroups.length, 0)}`);
  if (report.skippedChecks.length) console.log(`[schema] skipped SQLite-only checks=${report.skippedChecks.length}`);
  for (const check of report.skippedChecks) console.log(`  - ${check}`);
  if (report.skippedFragments.length) console.log(`[schema] skipped fragments=${report.skippedFragments.length}`);
  for (const fragment of report.skippedFragments) console.log(`  - ${fragment}`);
  if (report.skippedTriggers.length) console.log(`[schema] skipped triggers=${report.skippedTriggers.length}`);
  for (const trigger of report.skippedTriggers) console.log(`  - ${trigger}`);
  if (report.skippedIndexes.length) console.log(`[schema] skipped indexes=${report.skippedIndexes.length}`);
  for (const index of report.skippedIndexes) console.log(`  - ${index}`);
  if (report.unknownFragments.length) {
    console.log(`[schema] unhandled column fragments=${report.unknownFragments.length}`);
    for (const fragment of report.unknownFragments) console.log(`  - ${fragment}`);
  }
}

main();
