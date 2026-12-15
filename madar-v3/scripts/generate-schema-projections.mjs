import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const design = resolve(root, 'db', 'design');
const draftFiles = (await readdir(design))
  .filter((name) => /^POSTGRES-.*-DRAFT\.sql$/i.test(name))
  .sort((left, right) => {
    const order = ['POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql', 'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'];
    return order.indexOf(left) - order.indexOf(right);
  });
if (draftFiles.length === 0) throw new Error('No V3 PostgreSQL design modules found');

const pg = new PGlite();
try {
  for (const name of draftFiles) await pg.exec(await readFile(resolve(design, name), 'utf8'));
  const columnResult = await pg.query(`
    SELECT table_name, column_name, data_type, udt_name, is_nullable,
           column_default, ordinal_position, numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `);
  const constraintResult = await pg.query(`
    SELECT r.relname AS table_name, contype, pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
    ORDER BY table_name, contype, conname
  `);
  const indexResult = await pg.query(`
    SELECT tablename AS table_name, indexname, indexdef
    FROM pg_indexes WHERE schemaname = 'public'
    ORDER BY tablename, indexname
  `);

  const mapType = (column) => {
    if (column.udt_name === 'uuid') return { sqlite: 'TEXT', room: 'TEXT', converter: 'canonical lowercase UUID string' };
    if (column.udt_name === 'timestamptz') return { sqlite: 'TEXT', room: 'TEXT', converter: 'RFC 3339 UTC timestamp; parse to Instant' };
    if (column.udt_name === 'date') return { sqlite: 'TEXT', room: 'TEXT', converter: 'ISO-8601 calendar date; parse to LocalDate' };
    if (column.udt_name === 'int2') return { sqlite: 'INTEGER', room: 'INTEGER / Short', converter: 'signed 16-bit integer' };
    if (column.udt_name === 'int8') return { sqlite: 'INTEGER', room: 'INTEGER / Long', converter: 'signed 64-bit integer; use BigInt/Long, never JS Number for piasters' };
    if (column.udt_name === 'int4') return { sqlite: 'INTEGER', room: 'INTEGER / Int', converter: 'signed 32-bit integer' };
    if (column.udt_name === 'bool') return { sqlite: 'INTEGER CHECK (value IN (0,1))', room: 'INTEGER / Boolean', converter: '0 or 1' };
    if (column.udt_name === 'jsonb') return { sqlite: 'TEXT', room: 'TEXT / String', converter: 'canonical JSON with a versioned Room converter' };
    if (column.udt_name === 'numeric') return { sqlite: 'TEXT', room: 'TEXT / String', converter: 'canonical decimal string; parse with BigDecimal, never binary float' };
    if (column.udt_name === '_uuid') return { sqlite: 'TEXT', room: 'TEXT / String', converter: 'canonical JSON array of UUID strings' };
    if (column.udt_name === 'bytea') return { sqlite: 'BLOB', room: 'BLOB / ByteArray', converter: 'binary bytes; apply size limits and hash check' };
    if (column.udt_name === 'text') return { sqlite: 'TEXT', room: 'TEXT / String', converter: 'UTF-8 text' };
    throw new Error(`No local schema projection for PostgreSQL type ${column.udt_name} on ${column.table_name}.${column.column_name}`);
  };

  const tableMap = new Map();
  for (const column of columnResult.rows) {
    if (!tableMap.has(column.table_name)) tableMap.set(column.table_name, { name: column.table_name, columns: [], constraints: [], indexes: [] });
    tableMap.get(column.table_name).columns.push({
      name: column.column_name,
      postgres: column.udt_name,
      nullable: column.is_nullable === 'YES',
      default: column.column_default,
      ordinal: Number(column.ordinal_position),
      precision: column.numeric_precision === null ? null : Number(column.numeric_precision),
      scale: column.numeric_scale === null ? null : Number(column.numeric_scale),
      ...mapType(column)
    });
  }
  for (const constraint of constraintResult.rows) tableMap.get(constraint.table_name)?.constraints.push({ kind: constraint.contype, postgresDefinition: constraint.definition });
  for (const index of indexResult.rows) tableMap.get(index.table_name)?.indexes.push({ name: index.indexname, postgresDefinition: index.indexdef });

  const result = {
    generatedFrom: draftFiles,
    mode: 'design-only; ephemeral PGlite; no database file or network listener',
    tableCount: tableMap.size,
    columnCount: columnResult.rows.length,
    constraintCount: constraintResult.rows.length,
    indexCount: indexResult.rows.length,
    projections: {
      postgresql: 'Canonical relational model; enforce all listed constraints and indexes.',
      windowsSqlite: 'Use mapped storage types, enable foreign_keys per connection, use explicit transactions, and keep encrypted user-scoped data; rewrite/test dialect-specific CHECK/index clauses.',
      androidRoom: 'Use mapped SQLite types and Room entities/converters; version every migration; no SQLCipher choice is made by this generated mapping.'
    },
    tables: [...tableMap.values()]
  };
  const output = resolve(design, 'CLIENT-SCHEMA-PROJECTIONS.json');
  await writeFile(output, JSON.stringify(result, null, 2) + '\n', 'utf8');
  process.stdout.write(`Wrote ${output}; tables=${result.tableCount}, columns=${result.columnCount}, constraints=${result.constraintCount}, indexes=${result.indexCount}.\n`);
} finally {
  await pg.close();
}
