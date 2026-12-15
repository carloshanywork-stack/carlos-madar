import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tracker = dirname(fileURLToPath(import.meta.url));
const repo = resolve(tracker, '..');

function readCreateTables(source, label) {
  const result = [];
  const pattern = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(["`]?)([A-Za-z_][\w]*)\1\s*\(/ig;
  for (const match of source.matchAll(pattern)) {
    const open = match.index + match[0].lastIndexOf('(');
    let depth = 1;
    let quote = '';
    let close = open + 1;
    for (; close < source.length && depth > 0; close += 1) {
      const char = source[close];
      if (quote) {
        if (char === '\\') { close += 1; continue; }
        if (char === quote) {
          if (source[close + 1] === quote && quote !== '`') { close += 1; continue; }
          quote = '';
        }
        continue;
      }
      if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
    }
    if (depth !== 0) continue;
    const body = source.slice(open + 1, close - 1);
    const clauses = [];
    let start = 0;
    depth = 0;
    quote = '';
    for (let index = 0; index < body.length; index += 1) {
      const char = body[index];
      if (quote) {
        if (char === '\\') { index += 1; continue; }
        if (char === quote) {
          if (body[index + 1] === quote && quote !== '`') { index += 1; continue; }
          quote = '';
        }
        continue;
      }
      if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      else if (char === ',' && depth === 0) { clauses.push(body.slice(start, index).trim()); start = index + 1; }
    }
    clauses.push(body.slice(start).trim());
    const columns = [];
    const constraints = [];
    for (const clause of clauses.filter(Boolean)) {
      if (/^(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE)\b/i.test(clause)) {
        constraints.push(clause.replace(/\s+/g, ' '));
        continue;
      }
      const column = clause.match(/^(["`]?)([A-Za-z_][\w]*)\1\s+([\s\S]+)$/);
      if (column) columns.push({ name: column[2], definition: column[3].replace(/\s+/g, ' ') });
    }
    const line = source.slice(0, match.index).split(/\r?\n/).length;
    result.push({ name: match[2], line, columns, constraints, source: label });
  }
  return result;
}

function readIndexes(source) {
  const indexes = [];
  const pattern = /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(["`]?)([A-Za-z_][\w]*)\2\s+ON\s+(["`]?)([A-Za-z_][\w]*)\4\s*\(([^;]+)\)/ig;
  for (const match of source.matchAll(pattern)) {
    indexes.push({ unique: Boolean(match[1]), name: match[3], table: match[5], columns: match[6].replace(/\s+/g, ' ').trim() });
  }
  return indexes;
}

const targetTables = new Set([
  'departments', 'employees', 'users', 'roles', 'permissions', 'user_roles', 'role_permissions', 'app_access', 'expense_categories', 'business_targets', 'health_samples',
  'devices', 'sessions', 'device_tokens', 'settings', 'notifications', 'audit_log',
  'clients', 'areas', 'sites', 'machines', 'machine_history', 'machine_change_requests',
  'maintenance_cycles', 'maintenance_orders', 'order_areas', 'order_assignments', 'maintenance_cards',
  'visits', 'visit_reviews', 'inspection_details', 'reason_categories', 'reasons', 'reason_versions',
  'action_types', 'visit_reasons', 'card_reasons', 'follow_ups', 'follow_up_events', 'report_versions', 'report_selections',
  'duty_sessions', 'gps_points', 'gps_receipts', 'route_plans', 'route_stops', 'stop_machines', 'route_events',
  'salary_history', 'payroll_adjustments', 'advances', 'advance_events', 'payroll_runs', 'payroll_lines', 'payroll_line_advances',
  'accounts', 'accounting_periods', 'journal_entries', 'journal_lines', 'account_mappings', 'cost_centers', 'treasury_entries',
  'receipts', 'expenses', 'maintenance_revenues', 'revenue_allocations', 'material_categories', 'material_catalogs', 'materials',
  'material_prices', 'warehouses', 'purchases', 'purchase_lines', 'goods_receipts', 'stock_movements', 'reservations',
  'stock_counts', 'stock_count_lines', 'offcuts', 'custody_accounts', 'custody_movements', 'custody_settlements',
  'quotations', 'quote_versions', 'quote_items', 'item_components', 'cost_snapshots', 'packaging_lines', 'design_files',
  'cut_plans', 'cut_sheets', 'cut_parts', 'offcut_allocations', 'workshop_orders', 'stage_logs', 'work_sessions',
  'order_extra_costs', 'deliveries', 'invoices', 'invoice_versions', 'invoice_items', 'installments', 'payments',
  'payment_allocations', 'reminders', 'files', 'file_locations', 'file_links', 'file_versions', 'file_transfers', 'file_operations',
  'sync_operations', 'sync_receipts', 'sync_checkpoints', 'conflicts', 'approval_requests', 'outbox', 'device_actions',
  'operations_events', 'event_outbox', 'event_delivery_history', 'incident_report_events',
  'source_id_map', 'migration_batches', 'reconciliation_issues', 'storage_migration_journal', 'releases', 'diagnostics',
  'number_ranges', 'issued_numbers', 'device_approvals', 'offline_leases', 'schedules', 'advance_installments', 'payroll_payments',
  'payroll_settlements', 'gps_stops', 'tracking_alerts', 'overhead_allocations', 'backup_runs', 'restore_tests',
  'health_samples', 'incident_reports', 'release_targets'
]);

const sourceAliases = new Map([
  ['apk_releases', 'releases'], ['employee_advance_events', 'advance_events'], ['expense_categories', 'expense_categories'],
  ['maintenance_action_types', 'action_types'], ['maintenance_reason_categories', 'reason_categories'],
  ['maintenance_reason_versions', 'reason_versions'], ['maintenance_reasons', 'reasons'],
  ['manufacturing_material_consumptions', 'stock_movements'], ['manufacturing_material_consumptions_v14', 'stock_movements'],
  ['monthly_business_targets', 'business_targets'], ['operations_events', 'operations_events'],
  ['operations_event_outbox', 'event_outbox'], ['n8n_event_deliveries', 'event_delivery_history'],
  ['order_employee_assignments', 'order_assignments'], ['rep_automatic_diagnostics', 'diagnostics'],
  ['rep_bug_report_attachments', 'file_links'], ['rep_bug_report_events', 'incident_report_events'],
  ['rep_bug_reports', 'incident_reports'], ['test_mock_purge_operations', null], ['workshop_stage_logs', 'stage_logs'],
  ['backup_health', 'health_samples'],
  ['native_device_session_tokens', 'device_tokens'], ['native_device_sessions', 'sessions'], ['rep_device_installations', 'devices'],
  ['user_notifications', 'notifications'], ['client_machines', 'machines'], ['cib_public_sites', 'sites'],
  ['cib_site_machine_links', 'sites'], ['machine_correction_rename_operations', 'machine_change_requests'],
  ['machine_correction_requests', 'machine_change_requests'], ['machine_correction_reviews', 'machine_change_requests'],
  ['machine_notes_history', 'machine_history'], ['rep_machine_location_change_requests', 'machine_change_requests'],
  ['rep_machine_location_verifications', 'machine_change_requests'], ['maintenance_order_reps', 'order_assignments'],
  ['maintenance_order_technicians', 'order_assignments'], ['maintenance_card_lines', 'inspection_details'],
  ['maintenance_card_inspection_details', 'inspection_details'], ['rep_visit_inspection_details', 'inspection_details'],
  ['rep_visit_lines', 'inspection_details'], ['rep_visits', 'visits'], ['rep_visit_reviews', 'visit_reviews'],
  ['maintenance_card_follow_ups', 'follow_ups'], ['maintenance_rep_photo_edits', 'file_operations'],
  ['maintenance_card_photo_reviews', 'file_operations'], ['maintenance_card_photo_rotations', 'file_versions'],
  ['maintenance_card_photo_deletions', 'file_operations'], ['rep_visit_photos', 'file_links'],
  ['rep_duty_sessions', 'duty_sessions'], ['rep_gps_points', 'gps_points'], ['rep_gps_receipts', 'gps_receipts'],
  ['rep_location_breadcrumbs', 'gps_points'], ['rep_location_points', 'gps_points'], ['rep_attendance_sync_actions', 'sync_operations'],
  ['attendance_overtime_requests', 'payroll_adjustments'], ['attendance_overtime_sessions', 'payroll_adjustments'],
  ['employee_daily_attendance', 'payroll_adjustments'], ['employee_payroll_adjustments', 'payroll_adjustments'],
  ['employee_salary_advances', 'advances'], ['employee_tool_custody', 'custody_movements'], ['rep_custody_operations', 'custody_movements'],
  ['payroll_line_advances', 'payroll_line_advances'], ['treasury_transactions', 'treasury_entries'],
  ['ledger_event_account_mappings', 'account_mappings'], ['finance_settlement_operations', 'payment_allocations'],
  ['finance_purchase_invoice_operations', 'purchases'], ['finance_operation_events', 'journal_entries'],
  ['accounting_period_events', 'audit_log'], ['sales_invoice_lines', 'invoice_items'], ['product_quotations', 'quotations'],
  ['quotation_cut_snapshots', 'cut_plans'], ['quotation_snapshots', 'cost_snapshots'], ['manufacturing_design_files', 'design_files'],
  ['workshop_design_files', 'design_files'], ['workshop_order_technicians', 'order_assignments'],
  ['workshop_production_material_requirements', 'item_components'], ['workshop_production_offcut_requirements', 'offcut_allocations'],
  ['workshop_production_preparations', 'stage_logs'], ['workshop_quality_inspections', 'inspection_details'],
  ['workshop_service_expense_links', 'order_extra_costs'], ['workshop_service_expense_operations', 'order_extra_costs'],
  ['workshop_service_no_expense_confirmations', 'audit_log'], ['workshop_cut_return_operations', 'offcut_allocations'],
  ['workshop_material_costing_settings', 'material_prices'], ['workshop_costing_rates', 'material_prices'],
  ['workshop_overhead_rates', 'overhead_allocations'], ['workshop_job_templates', 'quotations'],
  ['inventory_movements', 'stock_movements'], ['inventory_reservations', 'reservations'],
  ['inventory_reservation_operations', 'reservations'], ['inventory_issue_operations', 'stock_movements'],
  ['inventory_lots', 'stock_movements'], ['inventory_lot_consumptions', 'stock_movements'],
  ['material_catalog_reference_prices', 'material_prices'], ['material_reference_prices', 'material_prices'],
  ['secondary_warehouse_offcuts', 'offcuts'], ['stock_count_sessions', 'stock_counts'], ['stock_count_lines', 'stock_count_lines'],
  ['stock_count_items', 'stock_count_lines'], ['stock_count_offcut_items', 'stock_count_lines'],
  ['goods_receipt_items', 'purchase_lines'], ['goods_receipt_operations', 'goods_receipts'],
  ['purchase_order_items', 'purchase_lines'], ['purchase_orders', 'purchases'], ['purchase_requests', 'purchases'],
  ['invoice_installments', 'installments'], ['invoice_charge_operations', 'invoice_versions'],
  ['invoice_due_reminders', 'reminders'], ['invoice_due_reminder_runs', 'reminders'],
  ['maintenance_photo_upload_idempotency', 'file_operations'], ['workshop_order_deliveries', 'deliveries'],
  ['workshop_order_work_sessions', 'work_sessions'], ['maintenance_machine_decommission_operations', 'machine_history'],
  ['maintenance_order_deletion_operations', 'audit_log'], ['maintenance_card_deletion_operations', 'audit_log'],
  ['maintenance_unmatched_folder_deletion_operations', 'file_operations'], ['maintenance_unmatched_folders', 'file_locations'],
  ['rep_machine_work_leases', 'offline_leases'], ['workshop_machines', null], ['workshop_machine_material_settings', null],
  ['schema_migrations', 'migration_batches'], ['orders', null], ['orders_v15', null], ['manufacturing_orders', 'workshop_orders'],
  ['order_machines', 'maintenance_cards'], ['maintenance_machine_decommission_operations', 'machine_history'],
  ['filesystem_operations', 'file_operations'], ['area_folders', 'file_locations'], ['inventory_issues', 'stock_movements'],
  ['inventory_lot_consumptions', 'stock_movements'], ['maintenance_order_settlements', 'treasury_entries'],
  ['payroll_records', 'payroll_lines'], ['persistent_notifications', 'notifications'], ['other_invoice_attachments', 'file_links'],
  ['invoice_attachments', 'file_links'], ['other_invoice_items', 'invoice_items'], ['other_invoices', 'invoices'],
  ['sales_tax_rates', 'settings'], ['secondary_warehouse_scrap_sales', 'stock_movements'],
  ['secondary_warehouse_scrap_sale_items', 'stock_movements'], ['workers', 'employees'], ['sessions', 'sessions'],
  ['counters', 'number_ranges'], ['idempotency_keys', 'sync_receipts'], ['opening_balance_batches', 'migration_batches'],
  ['opening_balance_lines', 'journal_lines'], ['purchase_corrections', 'purchases'], ['purchase_invoice_revisions', 'invoice_versions']
]);

const archiveOnlySources = new Set(['test_mock_purge_operations', 'workshop_machines', 'workshop_machine_material_settings']);

function candidateTable(sourceTable, sourceKind) {
  if (['orders', 'orders_v15'].includes(sourceTable)) return { table: null, candidateLabel: '`maintenance_orders` or `workshop_orders` by reviewed `type` and relation graph', disposition: 'SPLIT-REVIEW', reason: 'split by source type and reviewed dependent foreign keys; do not split by table name alone' };
  if (sourceAliases.has(sourceTable)) {
    const target = sourceAliases.get(sourceTable);
    return target ? { table: target, reason: 'functional candidate from source role; validate row keys and history before mapping' }
      : { table: null, disposition: archiveOnlySources.has(sourceTable) ? 'ARCHIVE-REVIEW' : 'REVIEW-TABLE', reason: archiveOnlySources.has(sourceTable) ? 'do not execute this legacy/test feature; retain a documented archive disposition and source identity' : 'explicitly excluded/reviewed source entity; no automatic target' };
  }
  if (targetTables.has(sourceTable)) return { table: sourceTable, reason: 'same-name candidate only; validate semantics, type, and unit' };
  return { table: null, reason: 'no unambiguous target; REVIEW before import' };
}

const pgPath = join(repo, 'madar-v2', 'server', 'database', 'schema.postgres.sql');
const sqlitePath = join(repo, 'system', 'src', 'db.js');
const pgSource = readFileSync(pgPath, 'utf8');
const sqliteSource = readFileSync(sqlitePath, 'utf8');
const pgTables = readCreateTables(pgSource, relative(repo, pgPath).replaceAll('\\', '/'));
const sqliteTables = readCreateTables(sqliteSource, relative(repo, sqlitePath).replaceAll('\\', '/'));
const sqliteAdditions = [...sqliteSource.matchAll(/ensureColumn\(\s*['"]([\w]+)['"]\s*,\s*['"]([\w]+)['"]\s*,\s*['"]([^'"\n]+)['"]\s*\)/g)]
  .map((match) => ({ table: match[1], name: match[2], definition: match[3].replace(/\s+/g, ' '), line: sqliteSource.slice(0, match.index).split(/\r?\n/).length }));
const pgIndexes = readIndexes(pgSource);
const sqliteIndexes = readIndexes(sqliteSource);
const targetSchemaDirectory = join(repo, 'madar-v3', 'db', 'design');
const targetDraftPaths = readdirSync(targetSchemaDirectory)
  .filter((name) => /^POSTGRES-.*-DRAFT\.sql$/i.test(name))
  .sort((left, right) => left.localeCompare(right));
const targetDraftTables = targetDraftPaths.flatMap((name) => readCreateTables(
  readFileSync(join(targetSchemaDirectory, name), 'utf8'),
  'madar-v3/db/design/' + name
));
const targetDraftFields = new Map(targetDraftTables.map((table) => [table.name, new Set(table.columns.map((column) => column.name))]));

const lines = [
  '# Local source schema inventory — read only',
  '',
  'Generated 2026-12-13 from local source text only. No database file, connection string, or runtime schema was opened. These locally modified V2 definitions are not proof of the deployed schema.',
  '',
  '## PostgreSQL source: `madar-v2/server/database/schema.postgres.sql`',
  '',
  `Parsed ${pgTables.length} CREATE TABLE definitions, ${pgTables.reduce((sum, table) => sum + table.columns.length, 0)} declared columns, and ${pgIndexes.length} CREATE INDEX definitions.`,
  '',
  'Each column line preserves the source definition (including type, null/default, inline key/check/reference clauses); table constraints and indexes follow. Multiple definitions or dynamic migrations may require review.',
  ''
];
for (const table of pgTables) {
  lines.push(`### ${table.name}`, '', `Source: \`${table.source}:${table.line}\`; ${table.columns.length} parsed columns.`, '', '| Column | Source definition |', '|---|---|');
  for (const column of table.columns) lines.push(`| \`${column.name}\` | \`${column.definition.replaceAll('|', '\\|')}\` |`);
  if (table.constraints.length) {
    lines.push('', 'Table constraints:', '');
    for (const constraint of table.constraints) lines.push(`- \`${constraint.replaceAll('|', '\\|')}\``);
  }
  lines.push('');
}
lines.push('## PostgreSQL indexes', '', '| Index | Table | Columns/expression | Unique |', '|---|---|---|---|');
for (const index of pgIndexes) lines.push(`| \`${index.name}\` | \`${index.table}\` | \`${index.columns.replaceAll('|', '\\|')}\` | ${index.unique ? 'yes' : 'no'} |`);
lines.push('', '## Legacy SQLite source: `system/src/db.js`', '', `Parsed ${sqliteTables.length} CREATE TABLE definitions, ${sqliteTables.reduce((sum, table) => sum + table.columns.length, 0)} declared columns, ${sqliteAdditions.length} literal ensureColumn additions, and ${sqliteIndexes.length} CREATE INDEX definitions. This is source DDL only; no SQLite database was read.`, '');
for (const table of sqliteTables) {
  lines.push(`### ${table.name}`, '', `Source: \`${table.source}:${table.line}\`; ${table.columns.length} parsed columns.`, '', '| Column | Source definition |', '|---|---|');
  for (const column of table.columns) lines.push(`| \`${column.name}\` | \`${column.definition.replaceAll('|', '\\|')}\` |`);
  if (table.constraints.length) {
    lines.push('', 'Table constraints:', '');
    for (const constraint of table.constraints) lines.push(`- \`${constraint.replaceAll('|', '\\|')}\``);
  }
  lines.push('');
}
if (sqliteAdditions.length) {
  lines.push('## Literal SQLite migration additions', '', '| Table | Column | Declaration | Source |', '|---|---|---|---|');
  for (const addition of sqliteAdditions) lines.push(`| \`${addition.table}\` | \`${addition.name}\` | \`${addition.definition}\` | \`system/src/db.js:${addition.line}\` |`);
  lines.push('');
}
lines.push('## SQLite indexes', '', '| Index | Table | Columns/expression | Unique |', '|---|---|---|---|');
for (const index of sqliteIndexes) lines.push(`| \`${index.name}\` | \`${index.table}\` | \`${index.columns.replaceAll('|', '\\|')}\` | ${index.unique ? 'yes' : 'no'} |`);
lines.push('', '## Mapping status and limits', '', '- This inventory preserves each parsed source column and index so the V3 field mapping can account for every source item.', '- It does not claim complete expansion of dynamically constructed SQL, runtime ALTER statements, triggers, foreign-key behavior, or live-only schema objects.', '- Unmapped, ambiguous, and legacy-only items must remain REVIEW in the V3 mapping until a synthetic migration fixture proves the proposed disposition.', '- The generated PostgreSQL schema is an existing V2 artifact; do not execute it for V3 or treat it as a V3 schema.');

const output = join(tracker, 'SOURCE-SCHEMA-INVENTORY-LOCAL.md');
writeFileSync(output, lines.join('\n') + '\n', 'utf8');

const mappingLines = [
  '# Source-to-target field mapping — draft, all unresolved candidates explicit',
  '',
  'Generated 2026-12-13 from source DDL text only. No live data or runtime schema was read. Candidate names are not approval to migrate. Every field remains REVIEW until its source meaning, unit, null/default behavior, key, and historical semantics are checked against a synthetic fixture.',
  '',
  '| Source | Source field | Source definition | Target candidate | Mapping state | Decision note |',
  '|---|---|---|---|---|---|'
];
let reviewFields = 0;
let sameNameFields = 0;
let unresolvedTableFields = 0;
let splitFields = 0;
let archiveFields = 0;
for (const [tables, kind] of [[pgTables, 'V2 PostgreSQL'], [sqliteTables, 'legacy SQLite']]) {
  for (const table of tables) {
    const candidate = candidateTable(table.name, kind === 'legacy SQLite' ? 'system' : 'cloud');
    for (const column of table.columns) {
      const targetFields = candidate.table ? targetDraftFields.get(candidate.table) : null;
      const target = candidate.table ? (targetFields?.has(column.name) ? `\`${candidate.table}.${column.name}\`` : `\`${candidate.table}\` (field not in SQL draft)`) : (candidate.candidateLabel ?? '—');
      const state = !candidate.table ? (candidate.disposition ?? 'REVIEW-TABLE') : targetFields?.has(column.name) ? 'SAME-NAME-REVIEW' : 'REVIEW-FIELD';
      if (state === 'ARCHIVE-REVIEW') archiveFields += 1;
      else if (state === 'SPLIT-REVIEW') splitFields += 1;
      else if (!candidate.table) unresolvedTableFields += 1;
      else if (targetFields?.has(column.name)) sameNameFields += 1;
      else reviewFields += 1;
      mappingLines.push(`| ${kind} \`${table.name}\` | \`${column.name}\` | \`${column.definition.replaceAll('|', '\\|')}\` | ${target} | ${state} | ${candidate.reason} |`);
    }
  }
}
for (const addition of sqliteAdditions) {
  const candidate = candidateTable(addition.table, 'system');
  const targetFields = candidate.table ? targetDraftFields.get(candidate.table) : null;
  const target = candidate.table ? (targetFields?.has(addition.name) ? `\`${candidate.table}.${addition.name}\`` : `\`${candidate.table}\` (field not in SQL draft)`) : (candidate.candidateLabel ?? '—');
  const state = !candidate.table ? (candidate.disposition ?? 'REVIEW-TABLE') : targetFields?.has(addition.name) ? 'SAME-NAME-REVIEW' : 'REVIEW-FIELD';
  if (state === 'ARCHIVE-REVIEW') archiveFields += 1;
  else if (state === 'SPLIT-REVIEW') splitFields += 1;
  else if (!candidate.table) unresolvedTableFields += 1;
  else if (targetFields?.has(addition.name)) sameNameFields += 1;
  else reviewFields += 1;
  mappingLines.push(`| legacy SQLite \`${addition.table}\` (` + '`ensureColumn`' + `) | \`${addition.name}\` | \`${addition.definition.replaceAll('|', '\\|')}\` | ${target} | ${state} | ${candidate.reason} |`);
}
mappingLines.push('', '## Disposition legend', '', '- `SAME-NAME-REVIEW`: the source and current V3 draft share a table/field name; semantic equivalence, conversion and historical identity are still unverified.', '- `REVIEW-FIELD`: a functional candidate table exists but the field is not in the current V3 SQL draft; decide preserve, extend, merge, archive, or keep isolated.', '- `REVIEW-TABLE`: no unambiguous target; retain source identity and isolate until a reviewed rule exists.', '- `SPLIT-REVIEW`: one source table may contain both maintenance and manufacturing; row-level split and dependent foreign keys need explicit rules.', '- `ARCHIVE-REVIEW`: do not execute or reactivate the source feature; retain its source identity/history under an explicit archival policy.', `- Same-name candidates: ${sameNameFields}; fields needing target-field decisions: ${reviewFields}; unresolved table fields: ${unresolvedTableFields}; conditional split fields: ${splitFields}; archive-review fields: ${archiveFields}. Every field still needs source semantics and synthetic conversion/round-trip evidence.`, '- Same-name columns are not automatically compatible: units, type, null/default, enums, soft-delete, dates, duplicates, source IDs and financial meaning must be reviewed.');
const mappingOutput = join(tracker, 'SOURCE-FIELD-MAPPING.md');
writeFileSync(mappingOutput, mappingLines.join('\n') + '\n', 'utf8');
process.stdout.write(`Wrote ${output}; PostgreSQL tables=${pgTables.length}, columns=${pgTables.reduce((sum, table) => sum + table.columns.length, 0)}, indexes=${pgIndexes.length}; SQLite CREATE TABLE definitions=${sqliteTables.length}, columns=${sqliteTables.reduce((sum, table) => sum + table.columns.length, 0)}.\n`);
process.stdout.write(`Wrote ${mappingOutput}; same-name review candidates=${sameNameFields}; field decisions=${reviewFields}; table decisions=${unresolvedTableFields}. No field mapping is approved yet.\n`);
