import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const IMPORT_VERSION_PREFIX = '20261207-maintenance-archive-import-';
const DEFAULT_NON_COUNTABLE_SUFFIX = ' (بدون كمية)';

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function parseIdArray(value, fieldName) {
  let parsed;
  try {
    parsed = JSON.parse(value || '[]');
  } catch {
    throw new Error(`${fieldName} is not valid JSON.`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${fieldName} must contain a JSON array.`);
  return [...new Set(parsed.map((value) => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${fieldName} contains an invalid ID.`);
    return id;
  }))];
}

function validateManifest(manifest) {
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'Manifest must be a JSON object.');
  assert.match(manifest.version ?? '', /^[a-z0-9][a-z0-9-]{0,100}$/u, 'Manifest version must be a stable lowercase identifier.');
  assert.match(manifest.archiveMonth ?? '', /^\d{4}-\d{2}$/u, 'archiveMonth must use YYYY-MM.');
  for (const field of ['categoryMerges', 'actionTypes', 'clearMachineCodes', 'items']) {
    assert.ok(Array.isArray(manifest[field]), `${field} must be an array.`);
  }

  const sourceCategories = new Set();
  for (const merge of manifest.categoryMerges) {
    assert.ok(merge && typeof merge === 'object', 'Each category merge must be an object.');
    assert.ok(merge.fromCode && merge.toCode && merge.fromCode !== merge.toCode, 'Category merge codes must differ.');
    assert.ok(!sourceCategories.has(merge.fromCode), `Category ${merge.fromCode} is merged more than once.`);
    sourceCategories.add(merge.fromCode);
  }

  const clearCodes = new Set();
  for (const rawCode of manifest.clearMachineCodes) {
    const code = normalizeText(rawCode);
    assert.ok(code, 'Clear targets require a machine code.');
    assert.ok(!clearCodes.has(code), `Duplicate clear target ${code}.`);
    clearCodes.add(code);
  }

  for (const item of manifest.items) {
    assert.ok(item && typeof item === 'object', 'Each imported maintenance item must be an object.');
    assert.ok(normalizeText(item.machineCode), 'Each item requires a machine code.');
    assert.ok(normalizeText(item.label), 'Each item requires a reportable label.');
    assert.ok(normalizeText(item.categoryCode), 'Each item requires a category code.');
    assert.ok(['executed_work', 'required_work', 'assessment', 'blocker', 'observation'].includes(item.meaning ?? 'observation'),
      `Unsupported meaning for ${item.machineCode}: ${item.meaning}`);
    if (item.selection !== undefined) assert.equal(item.selection, 'most_populated', 'Only the explicit most_populated selector is supported.');
    if (item.note !== undefined) assert.ok(typeof item.note === 'string', 'Item note must be text.');
    if (item.part !== undefined) assert.ok(typeof item.part === 'string', 'Item part must be text.');
    assert.ok(!clearCodes.has(normalizeText(item.machineCode)), `Machine ${item.machineCode} cannot be both cleared and updated.`);
  }
  return manifest;
}

function readReasonIds(card) {
  const values = parseIdArray(card.reason_ids_json, `Card ${card.id} reason_ids_json`);
  return values.length || !card.reason_id ? values : [Number(card.reason_id)];
}

function rowCount(database, sql, ...parameters) {
  return Number(database.prepare(sql).get(...parameters)?.count ?? 0);
}

function resolveCategory(database, code) {
  const category = database.prepare('SELECT id, code, name, active FROM maintenance_reason_categories WHERE code = ?').get(code);
  if (!category) throw new Error(`Maintenance category ${code} was not found.`);
  return category;
}

function effectiveCategoryId(reason, categoryMerges, expectedCategory) {
  const merge = categoryMerges.find((item) => item.from.id === Number(reason.category_group_id)
    || (!reason.category_group_id && item.from.code === reason.category));
  if (merge) return Number(merge.to.id);
  if (reason.category_group_id) return Number(reason.category_group_id);
  return reason.category === expectedCategory.code ? Number(expectedCategory.id) : 0;
}

function getAction(database, spec) {
  const byCode = database.prepare('SELECT id, code, name, active FROM maintenance_action_types WHERE code = ?').get(spec.code);
  if (byCode) {
    if (byCode.name !== spec.name) throw new Error(`Action code ${spec.code} already has a different label.`);
    return byCode;
  }
  return database.prepare('SELECT id, code, name, active FROM maintenance_action_types WHERE name = ? COLLATE NOCASE').get(spec.name);
}

function getCardPopulation(database, card) {
  const reasons = readReasonIds(card).length;
  const notes = normalizeText(card.notes) ? 1 : 0;
  const photos = JSON.parse(card.before_photos_json || '[]').length + JSON.parse(card.after_photos_json || '[]').length;
  const details = rowCount(database, 'SELECT COUNT(*) AS count FROM maintenance_card_inspection_details WHERE card_id = ?', card.id);
  const lines = rowCount(database, 'SELECT COUNT(*) AS count FROM maintenance_card_lines WHERE card_id = ?', card.id);
  return { score: reasons * 100 + details * 10 + lines * 10 + photos + notes, reasons, details, lines, photos, notes };
}

function resolveCard(database, month, machineCode, selector) {
  const cards = database.prepare(`SELECT card.id, card.order_id, card.machine_id, card.status, card.notes,
      card.reason_id, card.reason_ids_json, card.before_photos_json, card.after_photos_json,
      order_record.order_code, order_record.archive_month
    FROM maintenance_cards card
    JOIN maintenance_orders order_record ON order_record.id = card.order_id
    JOIN machines machine ON machine.id = card.machine_id
    WHERE machine.code = ? AND order_record.archive_month = ?
      AND card.deleted_at IS NULL AND order_record.deleted_at IS NULL
    ORDER BY card.id`).all(machineCode, month);
  if (!cards.length) throw new Error(`No active card found for machine code ${machineCode} in ${month}.`);
  if (cards.length === 1) return { card: cards[0], population: getCardPopulation(database, cards[0]) };
  if (selector !== 'most_populated') {
    throw new Error(`Machine code ${machineCode} has ${cards.length} cards in ${month}; an explicit selector is required.`);
  }
  const ranked = cards.map((card) => ({ card, population: getCardPopulation(database, card) }))
    .sort((left, right) => right.population.score - left.population.score || left.card.id - right.card.id);
  if (ranked[0].population.score === 0 || ranked[0].population.score === ranked[1].population.score) {
    throw new Error(`Machine code ${machineCode} does not have one uniquely populated card in ${month}.`);
  }
  return ranked[0];
}

function hasExactCardItem(database, cardId, item, category) {
  const matchingDetail = database.prepare(`SELECT 1 FROM maintenance_card_inspection_details
    WHERE card_id = ? AND lower(trim(replace(reason_label_snapshot, char(10), ' '))) = lower(trim(?))
      AND (category_group_id = ? OR category_snapshot = ? OR category_snapshot = ?)
    LIMIT 1`).get(cardId, normalizeText(item.label), category.id, category.name, category.code);
  if (matchingDetail) return true;
  return Boolean(database.prepare(`SELECT 1 FROM maintenance_card_lines
    WHERE card_id = ? AND lower(trim(replace(reason_label_snapshot, char(10), ' '))) = lower(trim(?))
      AND category_snapshot IN (?, ?)
    LIMIT 1`).get(cardId, normalizeText(item.label), category.name, category.code));
}

function resolveReasonName(database, item, category, meaning, merges) {
  const requestedName = normalizeText(item.catalogName ?? item.label);
  const candidates = [requestedName, `${requestedName}${DEFAULT_NON_COUNTABLE_SUFFIX}`];
  for (let index = 2; index < 10; index += 1) candidates.push(`${requestedName}${DEFAULT_NON_COUNTABLE_SUFFIX} ${index}`);
  for (const name of candidates) {
    const existing = database.prepare(`SELECT id, name, active, category, category_group_id, action_meaning, is_countable, unit
      FROM maintenance_reasons WHERE name = ? COLLATE NOCASE`).get(name);
    if (!existing) return { name, existing: null };
    const sameConfig = existing.active === 1 && existing.is_countable === 0 && existing.unit === null
      && existing.action_meaning === meaning && effectiveCategoryId(existing, merges, category) === Number(category.id);
    if (sameConfig) return { name, existing };
  }
  throw new Error(`Could not allocate a unique catalog label for ${item.label}.`);
}

function readCardCauses(database, cardId) {
  return {
    details: database.prepare(`SELECT id, reason_id, reason_label_snapshot, category_snapshot, category_group_id,
        action_type_id, action_snapshot, part_snapshot, note
      FROM maintenance_card_inspection_details WHERE card_id = ? ORDER BY id`).all(cardId),
    lines: database.prepare(`SELECT id, reason_id, reason_label_snapshot, category_snapshot, action_meaning_snapshot,
        quantity, unit_snapshot, quantity_provenance
      FROM maintenance_card_lines WHERE card_id = ? ORDER BY id`).all(cardId),
  };
}

function buildPlan(database, manifest, actorId) {
  validateManifest(manifest);
  const version = `${IMPORT_VERSION_PREFIX}${manifest.version}`;
  const actor = database.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(actorId);
  if (!actor || actor.active !== 1 || actor.role !== 'admin') throw new Error(`Actor ${actorId} must be an active administrator.`);
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) {
    return { alreadyApplied: true, version, categoryMoves: [], actionsToCreate: [], cardsToClear: [], itemsToAdd: [], actorId };
  }

  const merges = manifest.categoryMerges.map((merge) => ({ ...merge, from: resolveCategory(database, merge.fromCode), to: resolveCategory(database, merge.toCode) }));
  if (merges.some((merge) => !merge.from.active || !merge.to.active)) {
    throw new Error('Category merge source and target must both be active before the import.');
  }
  const actions = manifest.actionTypes.map((action) => {
    const existing = getAction(database, action);
    return { ...action, existing, activate: Boolean(existing && existing.active !== 1) };
  });
  const knownActions = new Set([...actions.map((action) => action.code), ...database.prepare('SELECT code FROM maintenance_action_types WHERE active = 1').all().map((row) => row.code)]);
  for (const item of manifest.items) {
    if (item.actionCode && !knownActions.has(item.actionCode)) throw new Error(`Action ${item.actionCode} is not active or declared in the manifest.`);
  }
  const categories = new Map();
  for (const item of manifest.items) categories.set(item.categoryCode, resolveCategory(database, item.categoryCode));

  const categoryMoves = [];
  for (const merge of merges) {
    const reasons = database.prepare(`SELECT id, name, category, category_group_id, action_meaning, is_countable, unit
      FROM maintenance_reasons WHERE category_group_id = ? OR (category_group_id IS NULL AND category = ?)
      ORDER BY id`).all(merge.from.id, merge.from.code);
    for (const reason of reasons) {
      if (Number(reason.category_group_id) === Number(merge.to.id) && reason.category === merge.to.code) continue;
      categoryMoves.push({ reason, from: merge.from, to: merge.to });
    }
  }

  const cardsToClear = manifest.clearMachineCodes.map((machineCode) => {
    const found = resolveCard(database, manifest.archiveMonth, normalizeText(machineCode), undefined);
    return { machineCode: normalizeText(machineCode), ...found, causes: readCardCauses(database, found.card.id) };
  });
  const plannedCardItems = new Set();
  const itemsToAdd = manifest.items.map((item) => {
    const machineCode = normalizeText(item.machineCode);
    const found = resolveCard(database, manifest.archiveMonth, machineCode, item.selection);
    const category = categories.get(item.categoryCode);
    if (!category.active) throw new Error(`Target category ${item.categoryCode} is inactive.`);
    const manifestItemKey = `${found.card.id}\u0000${category.id}\u0000${normalizeText(item.label).toLocaleLowerCase()}`;
    const alreadyPlanned = plannedCardItems.has(manifestItemKey);
    plannedCardItems.add(manifestItemKey);
    const duplicate = alreadyPlanned || hasExactCardItem(database, found.card.id, item, category);
    const meaning = item.meaning ?? 'observation';
    const reason = duplicate ? null : resolveReasonName(database, item, category, meaning, merges);
    const actionSpec = item.actionCode ? actions.find((action) => action.code === item.actionCode) : null;
    const action = item.actionCode
      ? (actionSpec?.existing ?? database.prepare('SELECT id, code, name, active FROM maintenance_action_types WHERE code = ?').get(item.actionCode))
      : null;
    return { item, machineCode, ...found, category, duplicate, meaning, reason, action,
      actionLabel: action?.name ?? actionSpec?.name ?? 'غير مسجّل' };
  });

  return {
    alreadyApplied: false,
    version,
    actor: { id: Number(actor.id), username: actor.username },
    categoryMoves,
    categoryMerges: merges,
    actionsToCreate: actions.filter((action) => !action.existing),
    actionsToActivate: actions.filter((action) => action.activate),
    cardsToClear,
    itemsToAdd,
  };
}

function insertAudit(database, actorId, action, entityType, entityId, oldValues, newValues) {
  database.prepare(`INSERT INTO audit_log
    (actor_id, action, entity_type, entity_id, old_values_json, new_values_json)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(actorId, action, entityType, String(entityId), oldValues === null ? null : JSON.stringify(oldValues),
      newValues === null ? null : JSON.stringify(newValues));
}

function categorySnapshot(database, categoryId) {
  return database.prepare('SELECT id, code, name, active FROM maintenance_reason_categories WHERE id = ?').get(categoryId);
}

function applyPlan(database, manifest, plan) {
  const actorId = plan.actor.id;
  const actionByCode = new Map();
  for (const action of manifest.actionTypes) {
    let row = getAction(database, action);
    if (!row) {
      const result = database.prepare(`INSERT INTO maintenance_action_types (code, name, active, created_by)
        VALUES (?, ?, 1, ?)`).run(action.code, action.name, actorId);
      row = database.prepare('SELECT id, code, name, active FROM maintenance_action_types WHERE id = ?').get(result.lastInsertRowid);
      insertAudit(database, actorId, 'create', 'maintenance_action_type', row.id, null, { code: row.code, name: row.name, active: row.active });
    } else if (row.active !== 1) {
      database.prepare('UPDATE maintenance_action_types SET active = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id);
      insertAudit(database, actorId, 'activate', 'maintenance_action_type', row.id,
        { code: row.code, name: row.name, active: row.active }, { code: row.code, name: row.name, active: 1 });
      row = { ...row, active: 1 };
    }
    actionByCode.set(action.code, row);
  }

  for (const move of plan.categoryMoves) {
    const before = database.prepare(`SELECT id, name, category, category_group_id, action_meaning, is_countable, unit
      FROM maintenance_reasons WHERE id = ?`).get(move.reason.id);
    database.prepare(`INSERT INTO maintenance_reason_versions
      (reason_id, name, category, action_meaning, is_countable, unit, changed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(before.id, before.name, before.category, before.action_meaning, before.is_countable, before.unit, actorId);
    database.prepare('UPDATE maintenance_reasons SET category = ?, category_group_id = ? WHERE id = ?')
      .run(move.to.code, move.to.id, before.id);
    insertAudit(database, actorId, 'merge_category', 'maintenance_reason', before.id,
      { name: before.name, category: before.category, categoryGroupId: before.category_group_id },
      { name: before.name, category: move.to.code, categoryGroupId: move.to.id });
  }

  for (const merge of plan.categoryMerges) {
    const before = categorySnapshot(database, merge.from.id);
    database.prepare('UPDATE maintenance_reason_categories SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(merge.from.id);
    insertAudit(database, actorId, 'deactivate_merged_category', 'maintenance_reason_category', merge.from.id,
      before, { ...before, active: 0, mergedIntoCategoryId: merge.to.id, mergedIntoCategory: merge.to.name });
  }

  const clearStatement = database.prepare(`UPDATE maintenance_cards
    SET reason_id = NULL, reason_ids_json = '[]', updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND order_id = ? AND deleted_at IS NULL`);
  for (const target of plan.cardsToClear) {
    const card = database.prepare(`SELECT id, order_id, reason_id, reason_ids_json FROM maintenance_cards WHERE id = ?`).get(target.card.id);
    const oldCauses = readCardCauses(database, card.id);
    const oldReasonIds = readReasonIds(card);
    database.prepare('DELETE FROM maintenance_card_lines WHERE card_id = ?').run(card.id);
    database.prepare('DELETE FROM maintenance_card_inspection_details WHERE card_id = ?').run(card.id);
    const result = clearStatement.run(card.id, card.order_id);
    if (result.changes !== 1) throw new Error(`Could not clear causes from card ${card.id}.`);
    insertAudit(database, actorId, 'clear_november_causes', 'maintenance_card', card.id,
      { machineCode: target.machineCode, archiveMonth: manifest.archiveMonth, reasonId: card.reason_id,
        reasonIds: oldReasonIds, details: oldCauses.details, lines: oldCauses.lines },
      { machineCode: target.machineCode, archiveMonth: manifest.archiveMonth, reasonId: null, reasonIds: [], details: [], lines: [] });
  }

  const createdReasons = new Map();
  let additions = 0;
  let duplicates = 0;
  for (const planned of plan.itemsToAdd) {
    if (planned.duplicate) {
      duplicates += 1;
      continue;
    }
    const item = planned.item;
    const reasonName = planned.reason.name;
    const key = `${reasonName}\u0000${planned.category.id}\u0000${planned.meaning}`;
    let reason = createdReasons.get(key);
    if (!reason) {
      reason = planned.reason.existing;
      if (!reason) {
        const result = database.prepare(`INSERT INTO maintenance_reasons
          (name, active, category, category_group_id, action_meaning, is_countable, unit)
          VALUES (?, 1, ?, ?, ?, 0, NULL)`)
          .run(reasonName, planned.category.code, planned.category.id, planned.meaning);
        reason = database.prepare(`SELECT id, name, active, category, category_group_id, action_meaning, is_countable, unit
          FROM maintenance_reasons WHERE id = ?`).get(result.lastInsertRowid);
        insertAudit(database, actorId, 'create_archive_import_reason', 'maintenance_reason', reason.id, null,
          { name: reason.name, active: reason.active, category: reason.category,
            categoryGroupId: reason.category_group_id, actionMeaning: reason.action_meaning,
            countable: reason.is_countable, unit: reason.unit });
      }
      createdReasons.set(key, reason);
    }

    const card = database.prepare('SELECT id, order_id, reason_id, reason_ids_json FROM maintenance_cards WHERE id = ?').get(planned.card.id);
    const currentIds = readReasonIds(card);
    if (currentIds.includes(Number(reason.id))) {
      throw new Error(`Reason ${reason.id} is already selected on card ${card.id} but is not an exact reportable duplicate.`);
    }
    const action = item.actionCode ? actionByCode.get(item.actionCode)
      ?? database.prepare('SELECT id, code, name, active FROM maintenance_action_types WHERE code = ? AND active = 1').get(item.actionCode) : null;
    if (item.actionCode && !action) throw new Error(`Action ${item.actionCode} was not created or found.`);
    const nextIds = [...currentIds, Number(reason.id)];
    const nextPrimaryId = card.reason_id ?? nextIds[0] ?? null;
    const updated = database.prepare(`UPDATE maintenance_cards SET reason_id = ?, reason_ids_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND order_id = ? AND deleted_at IS NULL`)
      .run(nextPrimaryId, JSON.stringify(nextIds), card.id, card.order_id);
    if (updated.changes !== 1) throw new Error(`Could not append a cause to card ${card.id}.`);
    database.prepare(`INSERT INTO maintenance_card_inspection_details
      (card_id, reason_id, reason_label_snapshot, category_snapshot, category_group_id, action_type_id,
       action_snapshot, part_snapshot, note, created_by, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(card.id, reason.id, normalizeText(item.label), planned.category.name, planned.category.id,
        action?.id ?? null, action?.name ?? 'غير مسجّل', item.part ? normalizeText(item.part) : null,
        item.note ? normalizeText(item.note) : null, actorId, actorId);
    insertAudit(database, actorId, 'append_archive_inspection_item', 'maintenance_card', card.id,
      { machineCode: planned.machineCode, archiveMonth: manifest.archiveMonth,
        reasonId: card.reason_id, reasonIds: currentIds },
      { machineCode: planned.machineCode, archiveMonth: manifest.archiveMonth,
        reasonId: nextPrimaryId, reasonIds: nextIds,
        item: { reasonId: reason.id, label: normalizeText(item.label), category: planned.category.name,
          categoryGroupId: planned.category.id, action: action?.name ?? 'غير مسجّل',
          part: item.part ? normalizeText(item.part) : null, note: item.note ? normalizeText(item.note) : null } });
    additions += 1;
  }

  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(plan.version);
  return {
    applied: true,
    version: plan.version,
    actor: plan.actor,
    categoryReasonsMoved: plan.categoryMoves.length,
    categoriesDeactivated: plan.categoryMerges.length,
    actionsCreated: plan.actionsToCreate.length,
    cardsCleared: plan.cardsToClear.length,
    itemsAdded: additions,
    exactDuplicatesSkipped: duplicates,
  };
}

export function previewMaintenanceArchiveImport(database, manifest, actorId) {
  const plan = buildPlan(database, manifest, Number(actorId));
  if (plan.alreadyApplied) return { alreadyApplied: true, version: plan.version };
  return {
    alreadyApplied: false,
    version: plan.version,
    actor: plan.actor,
    archiveMonth: manifest.archiveMonth,
    categoryReasonsMoved: plan.categoryMoves.length,
    categoriesToDeactivate: plan.categoryMerges.length,
    actionsToCreate: plan.actionsToCreate.map(({ code, name }) => ({ code, name })),
    actionsToActivate: plan.actionsToActivate.map(({ code, name }) => ({ code, name })),
    cardsToClear: plan.cardsToClear.map(({ machineCode, card, causes }) => ({ machineCode, cardId: Number(card.id), orderCode: card.order_code, details: causes.details.length, lines: causes.lines.length })),
    items: plan.itemsToAdd.map(({ item, machineCode, card, population, category, duplicate, reason, actionLabel }) => ({
      machineCode, cardId: Number(card.id), orderCode: card.order_code, population,
      label: normalizeText(item.label), category: category.name, action: actionLabel,
      result: duplicate ? 'exact_duplicate_skipped' : (reason.existing ? 'reuse_catalog_reason' : `create_catalog_reason:${reason.name}`),
    })),
  };
}

export function applyMaintenanceArchiveImport(database, manifest, actorId) {
  let result;
  database.transaction(() => {
    const plan = buildPlan(database, manifest, Number(actorId));
    if (plan.alreadyApplied) {
      result = { applied: false, alreadyApplied: true, version: plan.version };
      return;
    }
    result = applyPlan(database, manifest, plan);
  }).immediate();
  return result;
}

function parseArguments(argv) {
  const result = { apply: false, database: null, manifest: null, actorId: null, backupPath: null, backupSha256: null };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--apply') result.apply = true;
    else if (['--database', '--manifest', '--actor-id', '--backup-path', '--backup-sha256'].includes(argument)) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value.`);
      index += 1;
      if (argument === '--database') result.database = value;
      if (argument === '--manifest') result.manifest = value;
      if (argument === '--actor-id') result.actorId = Number(value);
      if (argument === '--backup-path') result.backupPath = value;
      if (argument === '--backup-sha256') result.backupSha256 = value.toLowerCase();
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!result.database || !result.manifest || !Number.isSafeInteger(result.actorId) || result.actorId <= 0) {
    throw new Error('Usage: node scripts/import-maintenance-archive.js --database PATH --manifest PATH --actor-id ID [--apply --backup-path PATH --backup-sha256 HEX]');
  }
  if (result.apply && (!result.backupPath || !/^[a-f0-9]{64}$/u.test(result.backupSha256 ?? ''))) {
    throw new Error('--apply requires --backup-path and a verified --backup-sha256.');
  }
  return result;
}

function verifyBackup(path, expectedSha256, databasePath) {
  const backupPath = realpathSync(path);
  const livePath = realpathSync(databasePath);
  if (backupPath === livePath) throw new Error('The backup path must be a separate file from the live database.');
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (actual !== expectedSha256) throw new Error(`Backup checksum mismatch: expected ${expectedSha256}, got ${actual}.`);
  const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = backup.pragma('integrity_check');
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw new Error('The supplied backup failed SQLite integrity_check.');
    if (backup.pragma('foreign_key_check').length) throw new Error('The supplied backup failed SQLite foreign_key_check.');
  } finally {
    backup.close();
  }
}

async function runCli(argv) {
  const options = parseArguments(argv);
  const manifest = validateManifest(JSON.parse(readFileSync(options.manifest, 'utf8')));
  if (options.apply) verifyBackup(options.backupPath, options.backupSha256, options.database);
  const database = new Database(options.database, { readonly: !options.apply, fileMustExist: true });
  try {
    database.pragma('foreign_keys = ON');
    const result = options.apply
      ? applyMaintenanceArchiveImport(database, manifest, options.actorId)
      : previewMaintenanceArchiveImport(database, manifest, options.actorId);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    database.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
}
