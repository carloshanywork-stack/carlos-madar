import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, isoDate, positiveId, requireObject, requireText } from '../http.js';
import { publishOperationsEvent } from '../operations-events.js';

const MANAGER_ROLES = new Set(['admin', 'operations']);
const CAIRO_CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

function cairoDateAndHour(now = new Date()) {
  const parts = Object.fromEntries(CAIRO_CLOCK.formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

async function orderAndCardNeon(orderId, cardId, executor) {
  const order = await executor.queryOne(
    'SELECT id, status, deleted_at FROM maintenance_orders WHERE id = $1',
    [positiveId(orderId, 'orderId')],
  );
  if (!order || order.deleted_at) throw new HttpError(404, 'Maintenance order was not found.');
  const card = await executor.queryOne(
    'SELECT id, order_id, archived_at, deleted_at, status FROM maintenance_cards WHERE id = $1 AND order_id = $2',
    [positiveId(cardId, 'cardId'), Number(order.id)],
  );
  if (!card || card.deleted_at) throw new HttpError(404, 'Maintenance card was not found in this order.');
  return {
    order: { ...order, id: Number(order.id) },
    card: { ...card, id: Number(card.id), order_id: Number(card.order_id) },
  };
}

function assertCanManage(order, role) {
  if (!MANAGER_ROLES.has(role)) throw new HttpError(403, 'Administrator or Operations access is required.');
  if (order.status === 'archived' && role !== 'admin') {
    throw new HttpError(403, 'Only an administrator can change follow-ups on an archived order.');
  }
}

function validateOpenCard(order, card) {
  if (order.status === 'archived' || card.archived_at) throw new HttpError(409, 'لا يمكن إضافة أو تعديل متابعة على بطاقة مؤرشفة.');
  if (card.status === 'excluded') throw new HttpError(409, 'لا يمكن إضافة متابعة إلى بطاقة مستبعدة.');
}

async function activeAssigneeNeon(employeeId, executor) {
  const employee = await executor.queryOne(
    `SELECT employee.id, employee.user_id, employee.name, usr.full_name
     FROM employees employee JOIN users usr ON usr.id = employee.user_id
     WHERE employee.id = $1 AND employee.active = 1 AND employee.deleted_at IS NULL
       AND usr.active = 1 AND usr.deleted_at IS NULL`,
    [employeeId],
  );
  if (!employee) throw new HttpError(400, 'اختر موظفًا نشطًا مرتبطًا بحساب مستخدم نشط.');
  return { id: Number(employee.id), userId: Number(employee.user_id), name: employee.name || employee.full_name };
}

function serializeFollowUp(row, { actorId, role } = {}) {
  const isManager = MANAGER_ROLES.has(role);
  const assigned = Number(row.assigned_user_id) === Number(actorId);
  const archived = row.order_status === 'archived' || Boolean(row.card_archived_at);
  const canManage = isManager && (!archived || role === 'admin');
  const managerCanWork = canManage;
  const assigneeCanWork = assigned && !archived;
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    cardId: Number(row.card_id),
    employeeId: Number(row.assigned_employee_id),
    assignedUserId: Number(row.assigned_user_id),
    employeeName: row.assigned_employee_name_snapshot,
    note: row.note,
    dueDate: row.due_date,
    status: row.status,
    reminderSentAt: toIsoString(row.reminder_sent_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    completedAt: toIsoString(row.completed_at),
    cancelledAt: toIsoString(row.cancelled_at),
    overdue: row.status === 'open' && row.due_date < cairoDateAndHour(new Date()).date,
    canManage: canManage && row.status === 'open',
    canComplete: row.status === 'open' && (managerCanWork || assigneeCanWork),
    canReopen: row.status === 'completed' && (managerCanWork || assigneeCanWork),
    canCancel: canManage && row.status === 'open',
  };
}

async function followUpRowNeon(id, executor) {
  const row = await executor.queryOne(
    `SELECT follow_up.*, order_record.status AS order_status, card.archived_at AS card_archived_at
     FROM maintenance_card_follow_ups follow_up
     JOIN maintenance_orders order_record ON order_record.id = follow_up.order_id
     JOIN maintenance_cards card ON card.id = follow_up.card_id
     WHERE follow_up.id = $1 AND order_record.deleted_at IS NULL`,
    [positiveId(id, 'followUpId')],
  );
  if (!row) throw new HttpError(404, 'متابعة الصيانة غير موجودة.');
  return row;
}

export async function listMaintenanceFollowUpAssigneesNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT employee.id, employee.user_id, employee.name,
        COALESCE(employee.department_label, employee.department) AS department,
        usr.role, usr.username, usr.full_name
     FROM employees employee JOIN users usr ON usr.id = employee.user_id
     WHERE employee.active = 1 AND employee.deleted_at IS NULL
       AND usr.active = 1 AND usr.deleted_at IS NULL
     ORDER BY LOWER(employee.name), employee.id`,
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), user_id: Number(r.user_id) }));
}

export async function listMaintenanceCardFollowUpsNeon(orderId, cardId, { actorId, role, executor = pgExecutor } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const { order, card } = await orderAndCardNeon(orderId, cardId, executor);
  const rows = await executor.query(
    `SELECT follow_up.*, order_record.status AS order_status, card.archived_at AS card_archived_at
     FROM maintenance_card_follow_ups follow_up
     JOIN maintenance_orders order_record ON order_record.id = follow_up.order_id
     JOIN maintenance_cards card ON card.id = follow_up.card_id
     WHERE follow_up.order_id = $1 AND follow_up.card_id = $2
     ORDER BY CASE follow_up.status WHEN 'open' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END,
       follow_up.due_date, follow_up.id DESC`,
    [order.id, card.id],
  );
  return rows.map((row) => serializeFollowUp(row, { actorId, role }));
}

export async function createMaintenanceCardFollowUpNeon(orderId, cardId, input, actorId, { role, executor = pgExecutor } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['employeeId', 'note', 'dueDate']);
  const { order, card } = await orderAndCardNeon(orderId, cardId, executor);
  assertCanManage(order, role);
  validateOpenCard(order, card);
  const employeeId = positiveId(body.employeeId, 'employeeId');
  const note = requireText(body.note, 'note', { maxLength: 1000 });
  const dueDate = isoDate(body.dueDate, 'dueDate');

  const out = await withTransaction(executor, async (tx) => {
    const assignee = await activeAssigneeNeon(employeeId, tx);
    const created = await tx.queryOne(
      `INSERT INTO maintenance_card_follow_ups
         (order_id, card_id, assigned_employee_id, assigned_user_id, assigned_employee_name_snapshot,
          note, due_date, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', $8)
       RETURNING id`,
      [order.id, card.id, assignee.id, assignee.userId, assignee.name, note, dueDate, actorId ?? null],
    );
    const id = Number(created.id);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'maintenance_follow_up_created',
      entityType: 'maintenance_card_follow_up',
      entityId: id,
      newValues: { order_id: order.id, card_id: card.id, employee_id: assignee.id, assigned_user_id: assignee.userId, note, due_date: dueDate },
    });
    const row = await followUpRowNeon(id, tx);
    return {
      serialized: serializeFollowUp(row, { actorId, role }),
      eventPayload: { followUpId: id, orderId: order.id, cardId: card.id, userId: assignee.userId, recipientUserIds: [assignee.userId] },
    };
  });
  publishOperationsEvent('maintenance.follow_up.changed', out.eventPayload);
  return out.serialized;
}

export async function updateMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, input, actorId, { role, executor = pgExecutor } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['employeeId', 'note', 'dueDate', 'status']);
  const { order, card } = await orderAndCardNeon(orderId, cardId, executor);
  const existing = await followUpRowNeon(followUpId, executor);
  if (Number(existing.order_id) !== order.id || Number(existing.card_id) !== card.id) {
    throw new HttpError(404, 'متابعة الصيانة غير موجودة في هذه البطاقة.');
  }

  const nextStatus = body.status;
  const hasFieldEdits = body.employeeId !== undefined || body.note !== undefined || body.dueDate !== undefined;
  if (nextStatus !== undefined && !['open', 'completed', 'cancelled'].includes(nextStatus)) {
    throw new HttpError(400, 'status must be open, completed, or cancelled.');
  }
  if (hasFieldEdits) {
    assertCanManage(order, role);
    validateOpenCard(order, card);
    if (existing.status !== 'open') throw new HttpError(409, 'يمكن تعديل المتابعة المفتوحة فقط.');
  }
  if (nextStatus !== undefined) {
    const isManager = MANAGER_ROLES.has(role);
    const isAssignee = Number(existing.assigned_user_id) === Number(actorId);
    if (order.status === 'archived' || card.archived_at) {
      if (role !== 'admin') throw new HttpError(403, 'Only an administrator can change follow-ups on an archived card.');
    }
    if (nextStatus === 'cancelled') assertCanManage(order, role);
    else if (!isManager && !isAssignee) throw new HttpError(403, 'لا تملك صلاحية تحديث هذه المتابعة.');
    if (nextStatus === 'completed' && existing.status !== 'open') throw new HttpError(409, 'المتابعة ليست مفتوحة.');
    if (nextStatus === 'open' && existing.status !== 'completed') throw new HttpError(409, 'يمكن إعادة فتح المتابعة المكتملة فقط.');
    if (nextStatus === 'cancelled' && existing.status !== 'open') throw new HttpError(409, 'يمكن إلغاء المتابعة المفتوحة فقط.');
  }

  const out = await withTransaction(executor, async (tx) => {
    const assignee = body.employeeId !== undefined ? await activeAssigneeNeon(positiveId(body.employeeId, 'employeeId'), tx) : null;
    const note = body.note !== undefined ? requireText(body.note, 'note', { maxLength: 1000 }) : existing.note;
    const dueDate = body.dueDate !== undefined ? isoDate(body.dueDate, 'dueDate') : existing.due_date;
    const status = nextStatus ?? existing.status;
    const completedAt = status === 'completed' ? (existing.completed_at ?? new Date().toISOString()) : null;
    const completedBy = status === 'completed' ? (existing.completed_by ?? actorId ?? null) : null;
    const cancelledAt = status === 'cancelled' ? (existing.cancelled_at ?? new Date().toISOString()) : null;
    const cancelledBy = status === 'cancelled' ? (existing.cancelled_by ?? actorId ?? null) : null;
    const reminderReset = (assignee && assignee.userId !== Number(existing.assigned_user_id))
      || dueDate !== existing.due_date || status === 'open';

    await tx.execute(
      `UPDATE maintenance_card_follow_ups
       SET assigned_employee_id = $1, assigned_user_id = $2, assigned_employee_name_snapshot = $3,
           note = $4, due_date = $5, status = $6,
           completed_at = $7, completed_by = $8, cancelled_at = $9, cancelled_by = $10,
           reminder_sent_at = CASE WHEN $11 = 1 THEN NULL ELSE reminder_sent_at END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $12`,
      [
        assignee?.id ?? Number(existing.assigned_employee_id),
        assignee?.userId ?? Number(existing.assigned_user_id),
        assignee?.name ?? existing.assigned_employee_name_snapshot,
        note,
        dueDate,
        status,
        completedAt,
        completedBy,
        cancelledAt,
        cancelledBy,
        reminderReset ? 1 : 0,
        Number(existing.id),
      ],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'maintenance_follow_up_updated',
      entityType: 'maintenance_card_follow_up',
      entityId: Number(existing.id),
      oldValues: { status: existing.status, due_date: existing.due_date, note: existing.note, assigned_user_id: Number(existing.assigned_user_id) },
      newValues: { status, due_date: dueDate, note, assigned_user_id: assignee?.userId ?? Number(existing.assigned_user_id) },
    });
    const row = await followUpRowNeon(Number(existing.id), tx);
    return {
      serialized: serializeFollowUp(row, { actorId, role }),
      eventPayload: { followUpId: Number(existing.id), orderId: order.id, cardId: card.id, userId: Number(row.assigned_user_id), recipientUserIds: [Number(row.assigned_user_id)] },
    };
  });
  publishOperationsEvent('maintenance.follow_up.changed', out.eventPayload);
  return out.serialized;
}

export async function completeMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, actorId, options = {}) {
  return updateMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, { status: 'completed' }, actorId, options);
}

export async function reopenMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, actorId, options = {}) {
  return updateMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, { status: 'open' }, actorId, options);
}

export async function cancelMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, actorId, options = {}) {
  return updateMaintenanceCardFollowUpNeon(orderId, cardId, followUpId, { status: 'cancelled' }, actorId, options);
}
