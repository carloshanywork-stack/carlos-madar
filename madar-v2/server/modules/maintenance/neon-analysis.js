import { pgExecutor, toIsoString } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId } from '../http.js';
import { compareMachineCodes, compareMaintenanceAreas } from './sorting.js';
import { normalizeFilters } from './analysis.js';

const SERVICE_DATE = 'COALESCE(order_record.archived_at,order_record.created_at)';

function addAnalysisFilters(filters, conditions, parameters) {
  if (filters.month) {
    parameters.push(filters.month);
    conditions.push(`order_record.archive_month=$${parameters.length}`);
  }
  if (filters.from) {
    parameters.push(filters.from);
    conditions.push(`${SERVICE_DATE}::date >= $${parameters.length}::date`);
  }
  if (filters.to) {
    parameters.push(filters.to);
    conditions.push(`${SERVICE_DATE}::date <= $${parameters.length}::date`);
  }
  if (filters.reasonId !== null) {
    parameters.push(filters.reasonId);
    const parameter = `$${parameters.length}`;
    conditions.push(`(card.reason_id=${parameter}
      OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(card.reason_ids_json,'[]')::jsonb) selected(value)
        WHERE selected.value::bigint=${parameter})
      OR EXISTS (SELECT 1 FROM maintenance_card_lines selected_line
        WHERE selected_line.card_id=card.id AND selected_line.reason_id=${parameter}))`);
  }
  if (filters.categoryGroupId !== null) {
    parameters.push(filters.categoryGroupId);
    conditions.push(`EXISTS (SELECT 1 FROM maintenance_card_inspection_details detail
      WHERE detail.card_id=card.id AND detail.category_group_id=$${parameters.length})`);
  }
  if (filters.actionTypeId !== null) {
    parameters.push(filters.actionTypeId);
    conditions.push(`EXISTS (SELECT 1 FROM maintenance_card_inspection_details detail
      WHERE detail.card_id=card.id AND detail.action_type_id=$${parameters.length})`);
  }
}

export async function getMaintenanceAnalysisRecordsNeon(input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const filters = normalizeFilters(input);
  const conditions = ['order_record.deleted_at IS NULL', 'card.deleted_at IS NULL'];
  if (filters.month) conditions.push("order_record.status='archived'");
  const parameters = [];
  addAnalysisFilters(filters, conditions, parameters);
  const records = await executor.query(`SELECT machine.area AS area,machine.code AS machine_code,
      machine.name_ar AS machine_name,order_record.order_code,order_record.archive_month,reason.name AS reason_name,
      card.id AS card_id,card.status AS card_status,card.reason_ids_json,${SERVICE_DATE} AS service_date,
      COALESCE((SELECT string_agg(employee.name,'، ' ORDER BY lower(employee.name),employee.id)
        FROM maintenance_order_technicians assignment JOIN employees employee ON employee.id=assignment.employee_id
        WHERE assignment.order_id=order_record.id),'') AS technicians,order_record.status
    FROM maintenance_cards card JOIN maintenance_orders order_record ON order_record.id=card.order_id
    JOIN machines machine ON machine.id=card.machine_id LEFT JOIN maintenance_reasons reason ON reason.id=card.reason_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY machine.area,machine.code,${SERVICE_DATE} DESC,order_record.id DESC,card.id`, parameters);
  const cardIds = records.map((record) => Number(record.card_id));
  const linesByCard = new Map();
  if (cardIds.length) {
    const lines = await executor.query(`SELECT detail.card_id,detail.reason_id,detail.reason_label_snapshot,
        detail.category_snapshot,detail.category_group_id,detail.action_type_id,
        COALESCE(detail.action_snapshot,action.name,'غير مسجّل') AS action,detail.part_snapshot,detail.note,
        line.action_meaning_snapshot,line.quantity,line.unit_snapshot,line.quantity_provenance,detail.id AS sort_id
      FROM maintenance_card_inspection_details detail
      LEFT JOIN maintenance_action_types action ON action.id=detail.action_type_id
      LEFT JOIN maintenance_card_lines line ON line.card_id=detail.card_id AND line.reason_id=detail.reason_id
      WHERE detail.card_id=ANY($1::bigint[])
      UNION ALL
      SELECT line.card_id,line.reason_id,line.reason_label_snapshot,line.category_snapshot,
        NULL::bigint AS category_group_id,NULL::bigint AS action_type_id,'غير مسجّل'::text AS action,
        NULL::text AS part_snapshot,NULL::text AS note,line.action_meaning_snapshot,line.quantity,line.unit_snapshot,
        line.quantity_provenance,line.id AS sort_id
      FROM maintenance_card_lines line WHERE line.card_id=ANY($1::bigint[])
        AND NOT EXISTS (SELECT 1 FROM maintenance_card_inspection_details detail
          WHERE detail.card_id=line.card_id AND detail.reason_id=line.reason_id)
      ORDER BY card_id,sort_id`, [cardIds]);
    for (const line of lines) {
      const cardId = Number(line.card_id);
      const list = linesByCard.get(cardId) ?? [];
      list.push({ reasonId: Number(line.reason_id), label: line.reason_label_snapshot, category: line.category_snapshot,
        categoryGroupId: line.category_group_id === null ? null : Number(line.category_group_id),
        actionMeaning: line.action_meaning_snapshot ?? 'observation', action: line.action, part: line.part_snapshot ?? '',
        note: line.note ?? '', quantity: line.quantity === null ? null : Number(line.quantity),
        unit: line.unit_snapshot ?? null, quantityProvenance: line.quantity_provenance ?? null });
      linesByCard.set(cardId, list);
    }
  }
  return records.map((record) => {
    const lines = linesByCard.get(Number(record.card_id)) ?? [];
    const totalQuantity = lines.reduce((sum, line) => sum + (Number(line.quantity) || 0), 0);
    const itemsSummary = lines.map((line) => line.quantity !== null
      ? `${line.label} (${line.quantity} ${line.unit === 'piece' ? 'قطعة' : line.unit === 'set' ? 'طقم' : (line.unit || '')})`
      : [line.category, line.label, line.action, line.part].filter(Boolean).join(' · ')).join('، ');
    return { ...record, card_id: Number(record.card_id), service_date: toIsoString(record.service_date),
      maintenance_lines: lines, total_quantity: totalQuantity, items_summary: itemsSummary };
  });
}

export async function getMaintenanceAreaAnalysisNeon(input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const filters = normalizeFilters(input);
  const machines = await executor.query(`SELECT id,code,name_ar,area FROM machines
    WHERE active=1 AND deleted_at IS NULL`);
  machines.sort((left, right) => compareMaintenanceAreas(left.area, right.area)
    || compareMachineCodes(left.code, right.code) || Number(left.id) - Number(right.id));
  const conditions = ["order_record.status='archived'", 'order_record.deleted_at IS NULL','card.deleted_at IS NULL',
    "card.status='completed'",'machine.active=1','machine.deleted_at IS NULL'];
  const parameters = [];
  addAnalysisFilters(filters, conditions, parameters);
  const completed = await executor.query(`SELECT DISTINCT card.machine_id FROM maintenance_cards card
    JOIN maintenance_orders order_record ON order_record.id=card.order_id JOIN machines machine ON machine.id=card.machine_id
    WHERE ${conditions.join(' AND ')}`, parameters);
  const completedIds = new Set(completed.map((row) => Number(row.machine_id)));
  const areas = new Map();
  for (const machine of machines) {
    const key = String(machine.area).trim().toLocaleLowerCase('ar-EG');
    const area = areas.get(key) ?? { area: machine.area, total_count: 0, completed_count: 0, missing_machines: [] };
    area.total_count += 1;
    if (completedIds.has(Number(machine.id))) area.completed_count += 1;
    else area.missing_machines.push({ id: Number(machine.id), code: machine.code, name_ar: machine.name_ar });
    areas.set(key, area);
  }
  return [...areas.values()].map((area) => {
    const missingCount = area.total_count - area.completed_count;
    return { ...area, missing_count: missingCount,
      completion_ratio: area.total_count ? area.completed_count / area.total_count : 0 };
  }).sort((left, right) => compareMaintenanceAreas(left.area, right.area));
}
