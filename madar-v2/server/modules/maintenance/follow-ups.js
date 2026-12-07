import { db as defaultDb } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, allowOnlyKeys, isoDate, positiveId, requireObject, requireText } from '../http.js';
import { enqueueOperationsEvent } from '../operations-events.js';

const MANAGER_ROLES = new Set(['admin', 'operations']);
const CAIRO_CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

function orderAndCard(orderId, cardId, database) {
  const order = database.prepare(`SELECT id, status, deleted_at FROM maintenance_orders WHERE id = ?`).get(positiveId(orderId, 'orderId'));
  if (!order || order.deleted_at) throw new HttpError(404, 'Maintenance order was not found.');
  const card = database.prepare(`SELECT id, order_id, archived_at, deleted_at, status FROM maintenance_cards WHERE id = ? AND order_id = ?`)
    .get(positiveId(cardId, 'cardId'), order.id);
  if (!card || card.deleted_at) throw new HttpError(404, 'Maintenance card was not found in this order.');
  return { order, card };
}

function assertCanManage(order, role) {
  if (!MANAGER_ROLES.has(role)) throw new HttpError(403, 'Administrator or Operations access is required.');
  if ((order.status === 'archived') && role !== 'admin') {
    throw new HttpError(403, 'Only an administrator can change follow-ups on an archived order.');
  }
}

function validateOpenCard(order, card) {
  if (order.status === 'archived' || card.archived_at) throw new HttpError(409, 'لا يمكن إضافة أو تعديل متابعة على بطاقة مؤرشفة.');
  if (card.status === 'excluded') throw new HttpError(409, 'لا يمكن إضافة متابعة إلى بطاقة مستبعدة.');
}

function activeAssignee(employeeId, database) {
  const employee = database.prepare(`SELECT employee.id, employee.user_id, employee.name, user.full_name
    FROM employees employee JOIN users user ON user.id = employee.user_id
    WHERE employee.id = ? AND employee.active = 1 AND employee.deleted_at IS NULL
      AND user.active = 1 AND user.deleted_at IS NULL`).get(employeeId);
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
    reminderSentAt: row.reminder_sent_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    cancelledAt: row.cancelled_at,
    overdue: row.status === 'open' && row.due_date < cairoDateAndHour(new Date()).date,
    canManage: canManage && row.status === 'open',
    canComplete: row.status === 'open' && (managerCanWork || assigneeCanWork),
    canReopen: row.status === 'completed' && (managerCanWork || assigneeCanWork),
    canCancel: canManage && row.status === 'open',
  };
}

export function decorateMaintenanceCardFollowUps(followUps, {
  actorId, role, orderStatus, cardArchivedAt, now = new Date(),
} = {}) {
  const archived = orderStatus === 'archived' || Boolean(cardArchivedAt);
  const manager = MANAGER_ROLES.has(role) && (!archived || role === 'admin');
  const date = cairoDateAndHour(now).date;
  return (followUps ?? []).map((item) => {
    const assigned = Number(item.assignedUserId) === Number(actorId) && !archived;
    const open = item.status === 'open';
    return {
      ...item,
      overdue: open && item.dueDate < date,
      canManage: open && manager,
      canComplete: open && (manager || assigned),
      canReopen: item.status === 'completed' && (manager || assigned),
      canCancel: open && manager,
    };
  });
}

function followUpRow(id, database) {
  const row = database.prepare(`SELECT follow_up.*, order_record.status AS order_status,
      card.archived_at AS card_archived_at
    FROM maintenance_card_follow_ups follow_up
    JOIN maintenance_orders order_record ON order_record.id = follow_up.order_id
    JOIN maintenance_cards card ON card.id = follow_up.card_id
    WHERE follow_up.id = ? AND order_record.deleted_at IS NULL`).get(positiveId(id, 'followUpId'));
  if (!row) throw new HttpError(404, 'متابعة الصيانة غير موجودة.');
  return row;
}

export function listMaintenanceFollowUpAssignees(database = defaultDb) {
  return database.prepare(`SELECT employee.id, employee.name, employee.department_label, employee.department
    FROM employees employee JOIN users user ON user.id = employee.user_id
    WHERE employee.active = 1 AND employee.deleted_at IS NULL
      AND user.active = 1 AND user.deleted_at IS NULL
    ORDER BY employee.name COLLATE NOCASE, employee.id`).all().map((row) => ({
    id: Number(row.id), name: row.name, department: row.department_label || row.department || null,
  }));
}

export function listMaintenanceCardFollowUps(orderId, cardId, { actorId, role, database = defaultDb } = {}) {
  const { order, card } = orderAndCard(orderId, cardId, database);
  const rows = database.prepare(`SELECT follow_up.*, ? AS order_status, ? AS card_archived_at
    FROM maintenance_card_follow_ups follow_up
    WHERE follow_up.order_id = ? AND follow_up.card_id = ?
    ORDER BY CASE follow_up.status WHEN 'open' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END,
      follow_up.due_date, follow_up.id`).all(order.status, card.archived_at, order.id, card.id);
  return rows.map((row) => serializeFollowUp(row, { actorId, role }));
}

export function createMaintenanceCardFollowUp(orderId, cardId, input, actorId, { role, database = defaultDb } = {}) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['note', 'dueDate', 'employeeId']);
  const { order, card } = orderAndCard(orderId, cardId, database);
  assertCanManage(order, role);
  validateOpenCard(order, card);
  const note = requireText(body.note, 'note', { maxLength: 3000 });
  const dueDate = isoDate(body.dueDate, 'dueDate');
  if (!dueDate) throw new HttpError(400, 'موعد المتابعة مطلوب.');
  const assignee = activeAssignee(positiveId(body.employeeId, 'employeeId'), database);
  const id = database.transaction(() => {
    const result = database.prepare(`INSERT INTO maintenance_card_follow_ups
      (order_id, card_id, assigned_employee_id, assigned_user_id, assigned_employee_name_snapshot,
        note, due_date, created_by, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(order.id, card.id, assignee.id, assignee.userId, assignee.name, note, dueDate, actorId, actorId);
    const followUpId = Number(result.lastInsertRowid);
    recordAudit({ database, actorId, action: 'maintenance_follow_up_created', entityType: 'maintenance_card_follow_up', entityId: followUpId,
      newValues: { order_id: order.id, card_id: card.id, assigned_employee_id: assignee.id, due_date: dueDate, note, status: 'open' } });
    return followUpId;
  }).immediate();
  return listMaintenanceCardFollowUps(order.id, card.id, { actorId, role, database }).find((row) => row.id === id);
}

export function updateMaintenanceCardFollowUp(orderId, cardId, followUpId, input, actorId, { role, database = defaultDb } = {}) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['note', 'dueDate', 'employeeId']);
  if (!Object.keys(body).length) throw new HttpError(400, 'أدخل تعديلًا واحدًا على الأقل.');
  const { order, card } = orderAndCard(orderId, cardId, database);
  assertCanManage(order, role);
  validateOpenCard(order, card);
  const id = positiveId(followUpId, 'followUpId');
  const current = database.prepare(`SELECT * FROM maintenance_card_follow_ups WHERE id = ? AND order_id = ? AND card_id = ?`)
    .get(id, order.id, card.id);
  if (!current) throw new HttpError(404, 'متابعة الصيانة غير موجودة في هذه البطاقة.');
  if (current.status !== 'open') throw new HttpError(409, 'أعد فتح المتابعة قبل تعديلها.');
  const note = body.note === undefined ? current.note : requireText(body.note, 'note', { maxLength: 3000 });
  const dueDate = body.dueDate === undefined ? current.due_date : isoDate(body.dueDate, 'dueDate');
  if (!dueDate) throw new HttpError(400, 'موعد المتابعة مطلوب.');
  const assignee = body.employeeId === undefined
    ? { id: Number(current.assigned_employee_id), userId: Number(current.assigned_user_id), name: current.assigned_employee_name_snapshot }
    : activeAssignee(positiveId(body.employeeId, 'employeeId'), database);
  const reminderReset = dueDate !== current.due_date
    || assignee.userId !== Number(current.assigned_user_id)
    || assignee.id !== Number(current.assigned_employee_id);
  database.transaction(() => {
    database.prepare(`UPDATE maintenance_card_follow_ups
      SET assigned_employee_id = ?, assigned_user_id = ?, assigned_employee_name_snapshot = ?, note = ?, due_date = ?,
        reminder_sent_at = CASE WHEN ? THEN NULL ELSE reminder_sent_at END,
        updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'open'`)
      .run(assignee.id, assignee.userId, assignee.name, note, dueDate, reminderReset ? 1 : 0, actorId, id);
    recordAudit({ database, actorId, action: 'maintenance_follow_up_updated', entityType: 'maintenance_card_follow_up', entityId: id,
      oldValues: { assigned_employee_id: current.assigned_employee_id, due_date: current.due_date, note: current.note },
      newValues: { assigned_employee_id: assignee.id, due_date: dueDate, note, reminder_reset: reminderReset } });
  }).immediate();
  return listMaintenanceCardFollowUps(order.id, card.id, { actorId, role, database }).find((row) => row.id === id);
}

function transitionFollowUp(orderId, cardId, followUpId, nextStatus, actorId, { role, database = defaultDb } = {}) {
  const id = positiveId(followUpId, 'followUpId');
  const { order, card } = orderAndCard(orderId, cardId, database);
  const current = database.prepare(`SELECT * FROM maintenance_card_follow_ups
    WHERE id = ? AND order_id = ? AND card_id = ?`).get(id, order.id, card.id);
  if (!current) throw new HttpError(404, 'متابعة الصيانة غير موجودة في هذه البطاقة.');
  const archived = order.status === 'archived' || Boolean(card.archived_at);
  const manager = MANAGER_ROLES.has(role) && (!archived || role === 'admin');
  const assigned = Number(current.assigned_user_id) === Number(actorId) && !archived;
  if (nextStatus === 'cancelled') {
    if (!manager) throw new HttpError(403, 'يلزم صلاحية الإدارة لإلغاء المتابعة.');
    if (current.status !== 'open') throw new HttpError(409, 'يمكن إلغاء المتابعة المفتوحة فقط.');
  } else if (nextStatus === 'completed') {
    if (!(manager || assigned)) throw new HttpError(403, 'يمكن إكمال المتابعة للمكلّف بها أو للإدارة فقط.');
    if (current.status !== 'open') throw new HttpError(409, 'المتابعة ليست مفتوحة.');
  } else if (nextStatus === 'open') {
    if (!(manager || assigned)) throw new HttpError(403, 'يمكن إعادة فتح المتابعة للمكلّف بها أو للإدارة فقط.');
    if (current.status !== 'completed') throw new HttpError(409, 'يمكن إعادة فتح متابعة مكتملة فقط.');
  }
  database.transaction(() => {
    database.prepare(`UPDATE maintenance_card_follow_ups SET status = ?,
      completed_by = CASE WHEN ? = 'completed' THEN ? WHEN ? = 'open' THEN NULL ELSE completed_by END,
      completed_at = CASE WHEN ? = 'completed' THEN CURRENT_TIMESTAMP WHEN ? = 'open' THEN NULL ELSE completed_at END,
      cancelled_by = CASE WHEN ? = 'cancelled' THEN ? ELSE cancelled_by END,
      cancelled_at = CASE WHEN ? = 'cancelled' THEN CURRENT_TIMESTAMP ELSE cancelled_at END,
      updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(nextStatus, nextStatus, actorId, nextStatus, nextStatus, nextStatus, nextStatus, actorId, nextStatus, actorId, id);
    recordAudit({ database, actorId, action: `maintenance_follow_up_${nextStatus}`, entityType: 'maintenance_card_follow_up', entityId: id,
      oldValues: { status: current.status }, newValues: { status: nextStatus } });
  }).immediate();
  return listMaintenanceCardFollowUps(order.id, card.id, { actorId, role, database }).find((row) => row.id === id);
}

export function completeMaintenanceCardFollowUp(orderId, cardId, followUpId, actorId, options = {}) {
  return transitionFollowUp(orderId, cardId, followUpId, 'completed', actorId, options);
}

export function reopenMaintenanceCardFollowUp(orderId, cardId, followUpId, actorId, options = {}) {
  return transitionFollowUp(orderId, cardId, followUpId, 'open', actorId, options);
}

export function cancelMaintenanceCardFollowUp(orderId, cardId, followUpId, actorId, options = {}) {
  return transitionFollowUp(orderId, cardId, followUpId, 'cancelled', actorId, options);
}

function cairoDateAndHour(now) {
  const values = Object.fromEntries(CAIRO_CLOCK.formatToParts(now).map(({ type, value }) => [type, value]));
  return { date: `${values.year}-${values.month}-${values.day}`, hour: Number(values.hour) };
}

/** Sends one durable due reminder per open follow-up and per due-date/assignee generation. */
export function dispatchDueMaintenanceFollowUpReminders(database = defaultDb, now = new Date()) {
  if (!database.open) return 0;
  const { date, hour } = cairoDateAndHour(now);
  const due = database.prepare(`SELECT id, order_id, card_id, assigned_user_id, assigned_employee_name_snapshot,
      note, due_date FROM maintenance_card_follow_ups
    WHERE status = 'open' AND reminder_sent_at IS NULL
      AND (due_date < ? OR (due_date = ? AND ? >= 9))
    ORDER BY due_date, id`).all(date, date, hour);
  let sent = 0;
  for (const reminder of due) {
    const claimed = database.transaction(() => {
      const update = database.prepare(`UPDATE maintenance_card_follow_ups SET reminder_sent_at = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'open' AND reminder_sent_at IS NULL AND due_date = ?`)
        .run(now.toISOString(), reminder.id, reminder.due_date);
      if (!update.changes) return false;
      enqueueOperationsEvent('maintenance.followup.due', {
        followUpId: Number(reminder.id), orderId: Number(reminder.order_id), cardId: Number(reminder.card_id),
        employeeName: reminder.assigned_employee_name_snapshot, note: reminder.note,
        userId: Number(reminder.assigned_user_id), recipientUserIds: [Number(reminder.assigned_user_id)],
      }, database);
      return true;
    }).immediate();
    if (claimed) sent++;
  }
  return sent;
}

let reminderTimer = null;
let reminderCheckRunning = false;
export function startMaintenanceFollowUpReminderScheduler(database = defaultDb, { intervalMs = 60_000, now = () => new Date() } = {}) {
  if (reminderTimer) return stopMaintenanceFollowUpReminderScheduler;
  const check = () => {
    if (reminderCheckRunning || !database.open) return;
    reminderCheckRunning = true;
    try { dispatchDueMaintenanceFollowUpReminders(database, now()); }
    catch (error) { console.error('Maintenance follow-up reminder check failed:', error.message); }
    finally { reminderCheckRunning = false; }
  };
  check();
  reminderTimer = setInterval(check, intervalMs);
  reminderTimer.unref?.();
  return stopMaintenanceFollowUpReminderScheduler;
}

export function stopMaintenanceFollowUpReminderScheduler() {
  if (!reminderTimer) return;
  clearInterval(reminderTimer);
  reminderTimer = null;
}
