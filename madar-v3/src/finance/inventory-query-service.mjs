import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_APPS = new Set(['web', 'windows', 'admin-android']);
const REFERENCE_LIMIT = 500;
const MOVEMENT_LIMIT = 50;

function requireFinanceAdmin(principal) {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('finance.manage')
      || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح بعرض أرصدة المخزون والعهد.');
  }
}

function freezeRows(rows) {
  return Object.freeze(rows.map((row) => Object.freeze(row)));
}

async function listReference(tx, query, values = []) {
  const result = await tx.query(query, values);
  return { rows: result.rows.slice(0, REFERENCE_LIMIT), truncated: result.rows.length > REFERENCE_LIMIT };
}

export async function getInventoryOverview(db, principal) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('inventory overview database adapter requires transaction(callback)');
  requireFinanceAdmin(principal);
  return db.transaction(async (tx) => {
    const materials = await listReference(tx, `
        SELECT id, code, name, unit, status FROM materials WHERE status='active'
        ORDER BY code, id LIMIT $1
      `, [REFERENCE_LIMIT + 1]);
    const warehouses = await listReference(tx, `
        SELECT id, code, name, kind FROM warehouses WHERE active=TRUE
        ORDER BY code, id LIMIT $1
      `, [REFERENCE_LIMIT + 1]);
    const employees = await listReference(tx, `
        SELECT id, employee_code AS code, full_name AS name FROM employees
        WHERE status='active' AND deleted_at IS NULL ORDER BY employee_code, id LIMIT $1
      `, [REFERENCE_LIMIT + 1]);
    const costCenters = await listReference(tx, `
        SELECT id, code, name FROM cost_centers WHERE active=TRUE ORDER BY code, id LIMIT $1
      `, [REFERENCE_LIMIT + 1]);
    const maintenanceOrders = await listReference(tx, `
        SELECT o.id, o.status, c.client_id AS "clientId", c.month
        FROM maintenance_orders o JOIN maintenance_cycles c ON c.id=o.cycle_id
        WHERE o.status IN ('assigned','in_progress','review','reopened') AND o.deleted_at IS NULL
        ORDER BY c.month DESC, o.id LIMIT $1
      `, [REFERENCE_LIMIT + 1]);
    const workshopOrders = await listReference(tx, `
        SELECT id, display_number AS "displayNumber", status, responsible_employee_id AS "employeeId"
        FROM workshop_orders WHERE status IN ('approved','queued','in_progress','quality_review','ready')
        ORDER BY display_number, id LIMIT $1
      `, [REFERENCE_LIMIT + 1]);

    const stock = await tx.query(`
        SELECT w.id AS "warehouseId", w.code AS "warehouseCode", w.name AS "warehouseName", w.kind AS "warehouseKind",
               m.id AS "materialId", m.code AS "materialCode", m.name AS "materialName", m.unit,
               SUM(sm.quantity_delta)::text AS quantity,
               COALESCE(SUM(CASE WHEN sm.quantity_delta > 0 THEN sm.amount_piasters ELSE -sm.amount_piasters END),0)::text AS valuePiasters,
               COUNT(*) FILTER (WHERE sm.amount_piasters IS NULL)::int AS unvaluedMovements
        FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id JOIN materials m ON m.id=sm.material_id
        GROUP BY w.id, m.id
        HAVING SUM(sm.quantity_delta) <> 0 OR COALESCE(SUM(CASE WHEN sm.quantity_delta > 0 THEN sm.amount_piasters ELSE -sm.amount_piasters END),0) <> 0
        ORDER BY w.code, m.code LIMIT 1001
      `);
    const custodyAccounts = await tx.query(`
        SELECT ca.id, ca.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "employeeName",
               ca.kind, ca.status, ca.opened_at AS "openedAt", ca.warehouse_id AS "warehouseId",
               COALESCE((SELECT SUM(CASE WHEN cm.direction='in' THEN cm.amount_piasters ELSE -cm.amount_piasters END)
                 FROM custody_movements cm WHERE cm.custody_account_id=ca.id AND cm.material_id IS NULL),0)::text AS "cashBalancePiasters"
        FROM custody_accounts ca JOIN employees e ON e.id=ca.employee_id
        WHERE ca.status='active' ORDER BY e.employee_code, ca.kind, ca.id LIMIT 1001
      `);
    const custodyMaterials = await tx.query(`
        SELECT cm.custody_account_id AS "custodyAccountId", ca.employee_id AS "employeeId",
               e.employee_code AS "employeeCode", e.full_name AS "employeeName",
               cm.material_id AS "materialId", m.code AS "materialCode", m.name AS "materialName", m.unit,
               SUM(CASE WHEN cm.direction='in' THEN cm.quantity ELSE -cm.quantity END)::text AS quantity,
               COALESCE(SUM(CASE WHEN cm.direction='in' THEN cm.amount_piasters ELSE -cm.amount_piasters END),0)::text AS valuePiasters,
               COUNT(*) FILTER (WHERE cm.quantity IS NOT NULL AND cm.amount_piasters IS NULL)::int AS unvaluedMovements
        FROM custody_movements cm JOIN custody_accounts ca ON ca.id=cm.custody_account_id
          JOIN employees e ON e.id=ca.employee_id JOIN materials m ON m.id=cm.material_id
        WHERE cm.material_id IS NOT NULL AND ca.status='active'
        GROUP BY cm.custody_account_id, ca.employee_id, e.employee_code, e.full_name, cm.material_id, m.id
        HAVING SUM(CASE WHEN cm.direction='in' THEN cm.quantity ELSE -cm.quantity END) <> 0
          OR COALESCE(SUM(CASE WHEN cm.direction='in' THEN cm.amount_piasters ELSE -cm.amount_piasters END),0) <> 0
        ORDER BY e.employee_code, m.code LIMIT 1001
      `);
    const custodySettlements = await tx.query(`
      SELECT cs.id, cs.custody_account_id AS "custodyAccountId", e.employee_code AS "employeeCode",
             e.full_name AS "employeeName", ca.kind, cs.settled_at AS "settledAt", cs.status,
             cs.cash_piasters::text AS "cashPiasters",
             COALESCE(SUM(csl.amount_piasters),0)::text AS "materialValuePiasters",
             COUNT(csl.id)::int AS "lineCount", cs.notes
      FROM custody_settlements cs JOIN custody_accounts ca ON ca.id=cs.custody_account_id
      JOIN employees e ON e.id=ca.employee_id LEFT JOIN custody_settlement_lines csl ON csl.settlement_id=cs.id
      GROUP BY cs.id, ca.id, e.id ORDER BY cs.settled_at DESC, cs.id DESC LIMIT 1001
    `);
    const workshopMaterialPurchases = await tx.query(`
      SELECT p.id, p.material_id AS "materialId", m.code AS "materialCode", m.name AS "materialName",
             p.quantity::text AS quantity, p.unit, p.total_piasters::text AS "totalPiasters",
             p.unit_cost_piasters::text AS "unitCostPiasters", p.purchased_at AS "purchasedAt", p.paid_from AS "paidFrom",
             p.custody_account_id AS "custodyAccountId", p.status,
             COALESCE(SUM(a.quantity) FILTER (WHERE a.status='posted'),0)::text AS "allocatedQuantity",
             (p.quantity - COALESCE(SUM(a.quantity) FILTER (WHERE a.status='posted'),0))::text AS "unallocatedQuantity",
             COALESCE(SUM(a.amount_piasters) FILTER (WHERE a.status='posted'),0)::text AS "allocatedPiasters",
             (p.total_piasters - COALESCE(SUM(a.amount_piasters) FILTER (WHERE a.status='posted'),0))::text AS "unallocatedPiasters"
      FROM workshop_material_purchases p JOIN materials m ON m.id=p.material_id
      LEFT JOIN workshop_material_cost_allocations a ON a.purchase_id=p.id
      GROUP BY p.id, m.id ORDER BY p.purchased_at DESC, p.id DESC LIMIT 1001
    `);
    const lastPrices = await tx.query(`
        SELECT DISTINCT ON (mp.material_id) mp.material_id AS "materialId", m.code AS "materialCode", mp.price_piasters::text AS "pricePiasters",
               mp.unit, mp.effective_from AS "effectiveFrom"
        FROM material_prices mp JOIN materials m ON m.id=mp.material_id
        WHERE mp.price_kind='actual' AND mp.effective_from <= NOW()
        ORDER BY mp.material_id, mp.effective_from DESC LIMIT 1001
      `);
    const referencePrices = await tx.query(`
        SELECT DISTINCT ON (mp.material_id) mp.material_id AS "materialId", m.code AS "materialCode", mp.price_piasters::text AS "pricePiasters",
               mp.unit, mp.effective_from AS "effectiveFrom"
        FROM material_prices mp JOIN materials m ON m.id=mp.material_id
        WHERE mp.price_kind='reference' AND mp.effective_from <= NOW()
        ORDER BY mp.material_id, mp.effective_from DESC LIMIT 1001
      `);
    const recentStockMovements = await tx.query(`
        SELECT sm.id, sm.material_id AS "materialId", m.code AS "materialCode", sm.warehouse_id AS "warehouseId",
               w.code AS "warehouseCode", sm.movement_kind AS "movementKind", sm.quantity_delta::text AS "quantityDelta",
               sm.amount_piasters::text AS "amountPiasters", sm.source_type AS "sourceType", sm.source_id AS "sourceId",
               sm.occurred_at AS "occurredAt"
        FROM stock_movements sm JOIN materials m ON m.id=sm.material_id JOIN warehouses w ON w.id=sm.warehouse_id
        ORDER BY sm.occurred_at DESC, sm.id DESC LIMIT $1
      `, [MOVEMENT_LIMIT]);
    const recentCustodyMovements = await tx.query(`
        SELECT cm.id, cm.custody_account_id AS "custodyAccountId", ca.employee_id AS "employeeId",
               e.employee_code AS "employeeCode", cm.material_id AS "materialId", m.code AS "materialCode",
               cm.direction, cm.quantity::text AS quantity, cm.amount_piasters::text AS "amountPiasters",
               cm.source_type AS "sourceType", cm.source_id AS "sourceId", cm.maintenance_order_id AS "maintenanceOrderId",
               cm.workshop_order_id AS "workshopOrderId", cm.occurred_at AS "occurredAt"
        FROM custody_movements cm JOIN custody_accounts ca ON ca.id=cm.custody_account_id JOIN employees e ON e.id=ca.employee_id
          LEFT JOIN materials m ON m.id=cm.material_id
        ORDER BY cm.occurred_at DESC, cm.id DESC LIMIT $1
      `, [MOVEMENT_LIMIT]);
    const offcuts = await tx.query(`
      SELECT o.id, o.material_id AS "materialId", m.code AS "materialCode", m.name AS "materialName",
             o.width::text AS "widthMm", o.length::text AS "lengthMm", o.remaining_area::text AS "remainingAreaMm2",
             o.thickness_mm::text AS "thicknessMm", o.book_value_piasters::text AS "bookValuePiasters", o.quality, o.status, o.version, o.shape,
             o.warehouse_id AS "warehouseId", w.code AS "warehouseCode", o.created_at AS "createdAt",
             o.source_purchase_id AS "sourcePurchaseId",
             oa.id AS "allocationId", wo.display_number AS "workshopOrderNumber"
      FROM offcuts o JOIN materials m ON m.id=o.material_id LEFT JOIN warehouses w ON w.id=o.warehouse_id
      LEFT JOIN offcut_allocations oa ON oa.offcut_id=o.id AND oa.status='reserved'
      LEFT JOIN workshop_orders wo ON wo.id=oa.workshop_order_id
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1001
    `);
    const offcutCutConfirmations = await tx.query(`
      SELECT cc.id, cc.allocation_id AS "allocationId", cc.source_offcut_id AS "sourceOffcutId",
             m.code AS "materialCode", wo.display_number AS "workshopOrderNumber",
             cc.planned_width::text AS "plannedWidthMm", cc.planned_length::text AS "plannedLengthMm",
             cc.actual_width::text AS "actualWidthMm", cc.actual_length::text AS "actualLengthMm",
             (cc.actual_width - cc.planned_width)::text AS "widthDifferenceMm",
             (cc.actual_length - cc.planned_length)::text AS "lengthDifferenceMm", cc.actual_rotation AS "actualRotation",
             cc.remainder_disposition AS "remainderDisposition", cc.remainder_side AS "remainderSide",
             cc.remainder_offcut_id AS "remainderOffcutId", cc.consumed_area::text AS "consumedAreaMm2",
             cc.remainder_area::text AS "remainderAreaMm2", cc.consumed_value_piasters::text AS "consumedValuePiasters",
             cc.remainder_value_piasters::text AS "remainderValuePiasters", cc.cost_status AS "costStatus",
             cc.cost_reviewed_at AS "costReviewedAt", u.login AS "confirmedByLogin",
             cc.reason, cc.confirmed_at AS "confirmedAt"
      FROM offcut_cut_confirmations cc JOIN offcuts o ON o.id=cc.source_offcut_id
        JOIN materials m ON m.id=o.material_id JOIN workshop_orders wo ON wo.id=cc.workshop_order_id
        JOIN users u ON u.id=cc.confirmed_by
      ORDER BY cc.confirmed_at DESC, cc.id DESC LIMIT 1001
    `);

    return Object.freeze({
      references: Object.freeze({
        materials: freezeRows(materials.rows), warehouses: freezeRows(warehouses.rows), employees: freezeRows(employees.rows),
        costCenters: freezeRows(costCenters.rows), maintenanceOrders: freezeRows(maintenanceOrders.rows), workshopOrders: freezeRows(workshopOrders.rows),
        truncated: Object.freeze({ materials: materials.truncated, warehouses: warehouses.truncated, employees: employees.truncated,
          costCenters: costCenters.truncated, maintenanceOrders: maintenanceOrders.truncated, workshopOrders: workshopOrders.truncated })
      }),
      stockBalances: freezeRows(stock.rows),
      custodyAccounts: freezeRows(custodyAccounts.rows),
      custodyMaterials: freezeRows(custodyMaterials.rows),
      custodySettlements: freezeRows(custodySettlements.rows.slice(0, 1000)),
      workshopMaterialPurchases: freezeRows(workshopMaterialPurchases.rows.slice(0, 1000)),
      lastActualPrices: freezeRows(lastPrices.rows),
      lastReferencePrices: freezeRows(referencePrices.rows),
      recentStockMovements: freezeRows(recentStockMovements.rows),
      recentCustodyMovements: freezeRows(recentCustodyMovements.rows),
      offcuts: freezeRows(offcuts.rows.slice(0, 1000)),
      offcutCutConfirmations: freezeRows(offcutCutConfirmations.rows.slice(0, 1000)),
      truncated: Object.freeze({ stockBalances: stock.rows.length > 1000, custodyAccounts: custodyAccounts.rows.length > 1000,
        custodyMaterials: custodyMaterials.rows.length > 1000, custodySettlements: custodySettlements.rows.length > 1000,
        workshopMaterialPurchases: workshopMaterialPurchases.rows.length > 1000, offcuts: offcuts.rows.length > 1000,
        offcutCutConfirmations: offcutCutConfirmations.rows.length > 1000, lastActualPrices: lastPrices.rows.length > 1000,
        lastReferencePrices: referencePrices.rows.length > 1000 }),
      generatedAt: new Date().toISOString()
    });
  });
}

export async function getOffcutCandidates(db, principal, filters) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('offcut query database adapter requires transaction(callback)');
  requireFinanceAdmin(principal);
  const materialId = filters?.materialId;
  const dimensionPattern = /^(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/;
  const width = String(filters?.widthMm ?? '');
  const length = String(filters?.lengthMm ?? '');
  const thickness = filters?.thicknessMm == null || filters.thicknessMm === '' ? null : String(filters.thicknessMm);
  if (!UUID_RE.test(materialId ?? '') || !dimensionPattern.test(width) || !dimensionPattern.test(length)
      || Number(width) <= 0 || Number(length) <= 0 || (thickness !== null && (!dimensionPattern.test(thickness) || Number(thickness) <= 0))
      || (filters?.allowRotation !== undefined && typeof filters.allowRotation !== 'boolean')) {
    throw new DomainError('INVALID_OFFCUT_FILTER', 400, 'الخامة والمقاسات مطلوبة بصيغة مليمتر صحيحة.');
  }
  return db.transaction(async (tx) => {
    const result = await tx.query(`
      SELECT o.id, o.material_id AS "materialId", m.code AS "materialCode", m.name AS "materialName",
             o.width::text AS "widthMm", o.length::text AS "lengthMm", o.remaining_area::text AS "remainingAreaMm2",
             o.thickness_mm::text AS "thicknessMm",
             o.book_value_piasters::text AS "bookValuePiasters", o.warehouse_id AS "warehouseId", w.code AS "warehouseCode",
             o.quality, o.status, o.version, o.shape, o.created_at AS "createdAt"
      FROM offcuts o JOIN materials m ON m.id=o.material_id JOIN warehouses w ON w.id=o.warehouse_id
      WHERE o.material_id=$1 AND o.status='available' AND o.quality='usable'
        AND o.shape->>'dimensionUnit'='mm' AND o.shape->>'geometry'='rectangle'
        AND ((o.width >= $2::numeric AND o.length >= $3::numeric)
          OR ($4::boolean AND o.width >= $3::numeric AND o.length >= $2::numeric))
        AND ($5::numeric IS NULL OR o.thickness_mm=$5::numeric)
      ORDER BY (o.remaining_area - ($2::numeric * $3::numeric)) ASC, o.created_at ASC, o.id ASC
      LIMIT 101
    `, [materialId, width, length, filters?.allowRotation === true, thickness]);
    return Object.freeze({ candidates: freezeRows(result.rows.slice(0, 100)), truncated: result.rows.length > 100,
      generatedAt: new Date().toISOString() });
  });
}
