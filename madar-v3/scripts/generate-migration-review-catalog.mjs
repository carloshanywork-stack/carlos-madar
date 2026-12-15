import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inputPath = resolve(process.argv[2] ?? resolve(root, '..', '.madar-development', 'SOURCE-FIELD-MAPPING.md'));
const outputPath = resolve(root, 'db/design/SOURCE-REVIEW-CATALOG.json');
const markdown = await readFile(inputPath, 'utf8');
const entries = [];

for (const line of markdown.split(/\r?\n/)) {
  if (!line.startsWith('| ')) continue;
  const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
  if (cells.length < 6 || cells[0] === 'Source' || /^-+$/.test(cells[0])) continue;
  const sourceMatch = cells[0].match(/^(.+?)\s+`([A-Za-z][A-Za-z0-9_]*)`/);
  const field = cells[1].replaceAll('`', '').trim();
  const candidate = cells[3].replaceAll('`', '').trim();
  const state = cells[4].trim();
  if (!sourceMatch || !/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) {
    throw new Error('Unrecognized source mapping row: ' + line);
  }
  if (!['SAME-NAME-REVIEW', 'REVIEW-FIELD', 'SPLIT-REVIEW', 'ARCHIVE-REVIEW'].includes(state)) {
    throw new Error('Unexpected mapping state: ' + state);
  }
  entries.push({
    sourceFamily: sourceMatch[1].trim(),
    sourceTable: sourceMatch[2],
    field,
    definition: cells[2].replaceAll('`', '').trim(),
    candidate,
    state,
    note: cells[5].trim()
  });
}

if (entries.length === 0) throw new Error('No source field rows were found in the input map');
const tables = Object.create(null);
const sourceFamilies = Object.create(null);
const stateCounts = Object.create(null);
for (const entry of entries) {
  const table = tables[entry.sourceTable] ??= { sources: Object.create(null), fields: Object.create(null) };
  const source = table.sources[entry.sourceFamily] ??= { fieldCount: 0 };
  source.fieldCount += 1;
  const field = table.fields[entry.field] ??= { variants: [] };
  field.variants.push({
    sourceFamily: entry.sourceFamily,
    definition: entry.definition,
    candidate: entry.candidate,
    state: entry.state,
    note: entry.note
  });
  sourceFamilies[entry.sourceFamily] ??= { tableNames: new Set(), fieldCount: 0 };
  sourceFamilies[entry.sourceFamily].tableNames.add(entry.sourceTable);
  sourceFamilies[entry.sourceFamily].fieldCount += 1;
  stateCounts[entry.state] = (stateCounts[entry.state] ?? 0) + 1;
}

for (const table of Object.values(tables)) {
  for (const field of Object.values(table.fields)) {
    field.variants.sort((a, b) => a.sourceFamily.localeCompare(b.sourceFamily) || a.state.localeCompare(b.state));
  }
}

const catalog = {
  catalogVersion: 1,
  generatedFrom: 'SOURCE-FIELD-MAPPING.md',
  inputSha256: createHash('sha256').update(markdown).digest('hex'),
  status: 'schema-review-only',
  totals: {
    sourceFieldRows: entries.length,
    uniqueTableNames: Object.keys(tables).length,
    sourceFamilies: Object.keys(sourceFamilies).length,
    mappingStates: stateCounts
  },
  sourceFamilies: Object.fromEntries(Object.entries(sourceFamilies).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => [
    name,
    { tableCount: value.tableNames.size, fieldCount: value.fieldCount }
  ])),
  tables: Object.fromEntries(Object.entries(tables).sort(([a], [b]) => a.localeCompare(b)))
};

await writeFile(outputPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
console.log(`Wrote ${outputPath}: ${entries.length} source field rows across ${Object.keys(tables).length} table names.`);
