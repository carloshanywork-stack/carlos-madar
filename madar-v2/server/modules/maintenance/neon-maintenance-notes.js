import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, positiveId, requireText } from '../http.js';
import { formatMachineNoteDate } from './note-history.js';
import { compareMachineCodes, compareMachineNames, compareMaintenanceAreas } from './sorting.js';

async function appendMachineNoteHistory(tx, { machineId, cardId = null, orderId = null, actorId = null, note }) {
  const actor = actorId == null ? null : await tx.queryOne('SELECT full_name,role FROM users WHERE id=$1', [actorId]);
  const role = actor?.role === 'rep' ? 'rep' : actor?.role === 'admin' ? 'admin' : 'supervisor';
  const authorName = actor?.full_name ?? (role === 'rep' ? 'مندوب ميداني' : role === 'supervisor' ? 'مشرف' : 'إدارة');
  const row = await tx.queryOne(`INSERT INTO machine_notes_history
    (machine_id,card_id,order_id,author_id,author_name,author_role,note)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [machineId, cardId, orderId, actorId, authorName, role, note]);
  return Number(row.id);
}

export async function recordMachineNoteNeon({ machineId: machineIdValue, note, actorId = null }, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const machineId = positiveId(machineIdValue, 'machineId');
  const text = requireText(note, 'notes', { maxLength: 2000 });
  return withTransaction(executor, async (tx) => {
    const machine = await tx.queryOne('SELECT id,maintenance_note FROM machines WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [machineId]);
    if (!machine) throw new HttpError(404, 'Machine was not found.');
    const card = await tx.queryOne(`SELECT card.id,card.notes,card.order_id
      FROM maintenance_cards card JOIN maintenance_orders order_record ON order_record.id=card.order_id
      WHERE card.machine_id=$1 AND order_record.deleted_at IS NULL AND card.deleted_at IS NULL
      ORDER BY COALESCE(order_record.archived_at,order_record.updated_at,order_record.created_at) DESC,
        order_record.id DESC,card.id DESC LIMIT 1 FOR UPDATE OF card`, [machineId]);
    if (card) {
      await tx.execute('UPDATE maintenance_cards SET notes=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2', [text, card.id]);
      await tx.execute("UPDATE machines SET maintenance_note='' WHERE id=$1", [machineId]);
      const historyId = await appendMachineNoteHistory(tx, { machineId, cardId: Number(card.id), orderId: Number(card.order_id), actorId, note: text });
      await recordAuditAsync({ tx, actorId, action: 'update_notes', entityType: 'maintenance_card', entityId: Number(card.id),
        oldValues: { notes: card.notes ?? '' }, newValues: { notes: text } });
      return { success: true, machineId, cardId: Number(card.id), notes: text, historyId };
    }
    await tx.execute('UPDATE machines SET maintenance_note=$1 WHERE id=$2', [text, machineId]);
    const historyId = await appendMachineNoteHistory(tx, { machineId, actorId, note: text });
    await recordAuditAsync({ tx, actorId, action: 'update_notes', entityType: 'machine', entityId: machineId,
      oldValues: { notes: machine.maintenance_note ?? '' }, newValues: { notes: text } });
    return { success: true, machineId, cardId: null, notes: text, historyId };
  });
}

export async function clearMachineMaintenanceNotesNeon(machineIdValue, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const machineId = positiveId(machineIdValue, 'machineId');
  return withTransaction(executor, async (tx) => {
    const machine = await tx.queryOne('SELECT id,maintenance_note FROM machines WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [machineId]);
    if (!machine) throw new HttpError(404, 'Machine was not found.');
    const cards = await tx.query('SELECT id,notes FROM maintenance_cards WHERE machine_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE', [machineId]);
    await tx.execute("UPDATE maintenance_cards SET notes='',updated_at=CURRENT_TIMESTAMP WHERE machine_id=$1 AND deleted_at IS NULL", [machineId]);
    await tx.execute("UPDATE machines SET maintenance_note='' WHERE id=$1", [machineId]);
    let clearedCount = 0;
    for (const card of cards) {
      if (card.notes === null || card.notes === '') continue;
      clearedCount += 1;
      await recordAuditAsync({ tx, actorId, action: 'clear_notes', entityType: 'maintenance_card', entityId: Number(card.id),
        oldValues: { notes: card.notes }, newValues: { notes: '' } });
    }
    const machineNote = String(machine.maintenance_note ?? '');
    if (machineNote.trim()) {
      clearedCount += 1;
      await recordAuditAsync({ tx, actorId, action: 'clear_notes', entityType: 'machine', entityId: machineId,
        oldValues: { notes: machineNote }, newValues: { notes: '' } });
    }
    return { id: machineId, clearedCount };
  });
}

export async function getMachineNotesHistoryNeon(machineIdValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const machineId = positiveId(machineIdValue, 'machineId');
  if (!await executor.queryOne('SELECT id FROM machines WHERE id=$1 AND deleted_at IS NULL', [machineId])) {
    throw new HttpError(404, 'Machine was not found.');
  }
  const rows = await executor.query(`SELECT history.id,history.machine_id,history.card_id,history.order_id,
      history.author_id,history.author_name,history.author_role,history.note,history.created_at,
      COALESCE(order_record.order_code,'') AS order_code
    FROM machine_notes_history history LEFT JOIN maintenance_orders order_record ON order_record.id=history.order_id
    WHERE history.machine_id=$1 ORDER BY history.created_at DESC,history.id DESC`, [machineId]);
  return rows.map((row) => ({ ...row, id: Number(row.id), machine_id: Number(row.machine_id),
    card_id: row.card_id == null ? null : Number(row.card_id), order_id: row.order_id == null ? null : Number(row.order_id),
    author_id: row.author_id == null ? null : Number(row.author_id), created_at: toIsoString(row.created_at),
    formatted_date: formatMachineNoteDate(toIsoString(row.created_at)) }));
}

function normalizeAreaFilter(areaValue) {
  if (areaValue === undefined || areaValue === null || areaValue === '') return null;
  if (typeof areaValue !== 'string') throw new HttpError(400, 'area must be text.');
  return requireText(areaValue, 'area', { maxLength: 160 });
}

export async function getAreaMaintenanceNotesNeon(input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const area = normalizeAreaFilter(input?.area);
  const machineId = input?.machineId === undefined || input.machineId === null || input.machineId === ''
    ? null : positiveId(input.machineId, 'machineId');
  const onlyNotesValue = input?.onlyNotes ?? input?.onlyWithNotes;
  if (onlyNotesValue !== undefined && ![true, false, 'true', 'false'].includes(onlyNotesValue)) {
    throw new HttpError(400, 'onlyNotes must be true or false.');
  }
  const onlyNotes = onlyNotesValue === true || onlyNotesValue === 'true';
  const historyMode = input?.historyMode ?? 'latest';
  if (!['latest', 'all'].includes(historyMode)) throw new HttpError(400, 'historyMode must be latest or all.');
  const rows = await executor.query(`WITH listed_machines AS (
      SELECT machine.id,machine.code,machine.name_ar,machine.name_en,machine.area,
        COALESCE((SELECT card.notes FROM maintenance_cards card
          JOIN maintenance_orders order_record ON order_record.id=card.order_id
          WHERE card.machine_id=machine.id AND order_record.deleted_at IS NULL AND card.deleted_at IS NULL
            AND TRIM(COALESCE(card.notes,''))<>''
          ORDER BY COALESCE(order_record.archived_at,order_record.updated_at,order_record.created_at) DESC,
            order_record.id DESC,card.id DESC LIMIT 1),NULLIF(TRIM(COALESCE(machine.maintenance_note,'')),''),'') AS current_note,
        (SELECT COUNT(*)::int FROM machine_notes_history note_history WHERE note_history.machine_id=machine.id) AS history_count
      FROM machines machine WHERE machine.active=1 AND machine.deleted_at IS NULL
        AND ($1::text IS NULL OR lower(machine.area)=lower($1))
        AND ($2::bigint IS NULL OR machine.id=$2)
    ) SELECT id,code,name_ar,name_en,area,current_note,history_count FROM listed_machines
      ORDER BY lower(area),lower(name_ar),lower(code),id`, [area, machineId]);
  if (machineId !== null && rows.length === 0) throw new HttpError(404, 'Active machine was not found.');
  const historyByMachine = new Map();
  if (historyMode === 'all') {
    const history = await executor.query(`SELECT history.id,history.machine_id,history.card_id,history.order_id,
        history.author_id,history.author_name,history.author_role,history.note,history.created_at,
        COALESCE(order_record.order_code,'') AS order_code
      FROM machine_notes_history history JOIN machines machine ON machine.id=history.machine_id
      LEFT JOIN maintenance_orders order_record ON order_record.id=history.order_id
      WHERE machine.active=1 AND machine.deleted_at IS NULL
        AND ($1::text IS NULL OR lower(machine.area)=lower($1)) AND ($2::bigint IS NULL OR machine.id=$2)
      ORDER BY history.machine_id,history.created_at,history.id`, [area, machineId]);
    for (const row of history) {
      const id = Number(row.machine_id);
      const list = historyByMachine.get(id) ?? [];
      const createdAt = toIsoString(row.created_at);
      list.push({ ...row, id: Number(row.id), machine_id: id,
        card_id: row.card_id == null ? null : Number(row.card_id), order_id: row.order_id == null ? null : Number(row.order_id),
        author_id: row.author_id == null ? null : Number(row.author_id), created_at: createdAt,
        formatted_date: formatMachineNoteDate(createdAt) });
      historyByMachine.set(id, list);
    }
  }
  const listed = rows.map((row) => {
    const history = historyByMachine.get(Number(row.id)) ?? [];
    const currentNote = String(row.current_note ?? '').trim();
    const historyCount = Math.max(Number(row.history_count) || 0, history.length);
    const historicalNotes = history.map((entry) => {
      const authorRole = entry.author_role === 'rep' ? 'مندوب ميداني' : entry.author_role === 'supervisor' ? 'مشرف' : 'إدارة';
      const order = entry.order_code ? ` · أمر ${entry.order_code}` : '';
      return `[${entry.formatted_date}] ${entry.author_name} (${authorRole})${order}: ${entry.note}`;
    }).join('\n');
    return { ...row, id: Number(row.id), current_note: currentNote,
      notes: historyMode === 'all' ? (historicalNotes || currentNote) : currentNote,
      history_count: historyCount, has_history: historyCount > 0,
      ...(historyMode === 'all' ? { history } : {}) };
  }).filter((machine) => machineId !== null || !onlyNotes || Boolean(machine.current_note || (historyMode === 'all' && machine.history_count)));
  const areas = new Map();
  for (const machine of listed) {
    const group = areas.get(machine.area) ?? { area: machine.area, machines: [] };
    group.machines.push(machine); areas.set(machine.area, group);
  }
  return [...areas.values()].map((group) => ({ ...group, machines: group.machines.sort((left, right) =>
    compareMachineNames(left.name_ar, right.name_ar) || compareMachineCodes(left.code, right.code) || left.id - right.id) }))
    .filter((group) => group.machines.length > 0).sort((left, right) => compareMaintenanceAreas(left.area, right.area));
}
