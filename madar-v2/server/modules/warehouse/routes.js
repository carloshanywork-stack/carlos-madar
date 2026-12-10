import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { isFinanceOrAdmin, requireFinanceOrAdmin, requireWarehouseMutationAccess } from '../auth/authorization.js';
import { asyncHandler } from '../http.js';
import { financeAware as roleAware } from '../visibility.js';
import {
  createMaterial,
  createMaterialCatalog,
  createMaterialCategory,
  listMaterialCategories,
  updateMaterialCategory,
  addMaterialGrade,
  createOffcut,
  getLowStockMaterials,
  getMaterialCostFigures,
  issueMaterial,
  listMaterials,
  listMovements,
  listOffcuts,
  releaseReservation,
  reserveMaterial,
  returnMaterial,
  scanCatalogIdentityConflicts,
  sellScrap,
  updateMaterialReplacementCost,
} from './service.js';
import { reconcileStockCount, startStockCount } from './stock-count.service.js';
import { reconcileStockCountNeon, startStockCountNeon } from './neon-stock-count.js';
import {
  addMaterialGradeNeon,
  createMaterialCatalogNeon,
  createMaterialCategoryNeon,
  createMaterialNeon,
  createOffcutNeon,
  getLowStockMaterialsNeon,
  getMaterialCostFiguresNeon,
  issueMaterialNeon,
  listMaterialCategoriesNeon,
  listMaterialsNeon,
  listMovementsNeon,
  listOffcutsNeon,
  releaseReservationNeon,
  reserveMaterialNeon,
  returnMaterialNeon,
  sellScrapNeon,
  updateMaterialCategoryNeon,
  updateMaterialReplacementCostNeon,
} from './neon-warehouse.js';
import { buildWarehouseWorkbook } from './export.js';

const router = Router();

function requireMaterialReferencePriceAccess(req, res, next) {
  const referencePriceFields = [
    'referencePriceListKey', 'referencePriceEffectiveDate', 'referencePriceUnit',
    'referenceGrade1PriceCents', 'referenceGrade2PriceCents', 'referenceGrade3PriceCents',
    'referencePriceCents',
  ];
  const includesReferencePrices = referencePriceFields.some((key) =>
    Object.prototype.hasOwnProperty.call(req.body ?? {}, key))
    || (Array.isArray(req.body?.variants) && req.body.variants.some((variant) =>
      Object.prototype.hasOwnProperty.call(variant ?? {}, 'referencePriceCents')));
  if (!includesReferencePrices) {
    next();
    return;
  }
  if (isFinanceOrAdmin(req)) {
    next();
    return;
  }
  res.status(403).json({ error: 'صلاحية الإدارة المالية أو مدير النظام مطلوبة لإدارة الأسعار المرجعية.' });
}

router.get('/export.xlsx', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const preloaded = isNeonEnabled() ? { materials: await listMaterialsNeon() } : null;
  const buffer = buildWarehouseWorkbook(undefined, preloaded);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="madar-v2-warehouse-${new Date().toISOString().slice(0, 10)}.xlsx"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(buffer);
}));

router.get('/catalog/conflicts', requireWarehouseMutationAccess, (req, res) => {
  res.json(isNeonEnabled() ? { conflicts: [] } : scanCatalogIdentityConflicts());
});

router.get('/materials', asyncHandler(async (req, res) => {
  const materials = isNeonEnabled() ? await listMaterialsNeon() : listMaterials();
  res.json(roleAware(materials, req));
}));

router.get('/material-categories', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await listMaterialCategoriesNeon() : listMaterialCategories());
}));

router.post('/material-categories', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await createMaterialCategoryNeon(req.body, requestActorId(req))
    : createMaterialCategory(req.body, requestActorId(req));
  res.status(201).json(created);
}));

router.patch('/material-categories/:id', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const updated = isNeonEnabled()
    ? await updateMaterialCategoryNeon(req.params.id, req.body, requestActorId(req))
    : updateMaterialCategory(req.params.id, req.body, requestActorId(req));
  res.json(updated);
}));

router.get('/materials/low-stock', asyncHandler(async (req, res) => {
  const rows = isNeonEnabled() ? await getLowStockMaterialsNeon() : getLowStockMaterials();
  res.json(roleAware(rows, req));
}));

router.post('/materials', requireWarehouseMutationAccess, requireMaterialReferencePriceAccess, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await createMaterialNeon(req.body, requestActorId(req))
    : createMaterial(req.body, requestActorId(req));
  res.status(201).json(roleAware(created, req));
}));

router.post('/materials/catalogs', requireWarehouseMutationAccess, requireMaterialReferencePriceAccess, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await createMaterialCatalogNeon(req.body, requestActorId(req))
    : createMaterialCatalog(req.body, requestActorId(req));
  res.status(201).json(roleAware(created, req));
}));

router.post('/materials/catalogs/:catalogId/grades', requireWarehouseMutationAccess, requireMaterialReferencePriceAccess, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await addMaterialGradeNeon(req.params.catalogId, req.body, requestActorId(req))
    : addMaterialGrade(req.params.catalogId, req.body, requestActorId(req));
  res.status(201).json(roleAware(created, req));
}));

router.post('/materials/:id/replacement-cost', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const costCents = req.body?.replacementCostCents ?? req.body?.replacement_cost_cents;
  const updated = isNeonEnabled()
    ? await updateMaterialReplacementCostNeon(req.params.id, costCents, requestActorId(req))
    : updateMaterialReplacementCost(req.params.id, costCents, requestActorId(req));
  res.json(roleAware(updated, req));
}));

router.get('/materials/:id/cost-figures', asyncHandler(async (req, res) => {
  const figures = isNeonEnabled()
    ? await getMaterialCostFiguresNeon(req.params.id)
    : getMaterialCostFigures(req.params.id);
  res.json(roleAware(figures, req));
}));

router.get('/movements', asyncHandler(async (req, res) => {
  const rows = isNeonEnabled() ? await listMovementsNeon() : listMovements();
  res.json(roleAware(rows, req));
}));

router.post('/issue', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  try {
    const result = isNeonEnabled()
      ? await issueMaterialNeon(req.body, requestActorId(req))
      : issueMaterial(req.body, requestActorId(req));
    res.status(201).json(roleAware(result, req));
  } catch (error) {
    if (error.apiCode === 'OFFCUT_DIMENSION_MISMATCH') {
      res.status(409).json({
        error: 'OFFCUT_DIMENSION_MISMATCH',
        code: 'OFFCUT_DIMENSION_MISMATCH',
        message: error.message,
      });
      return;
    }
    throw error;
  }
}));

router.post('/return', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await returnMaterialNeon(req.body, requestActorId(req))
    : returnMaterial(req.body, requestActorId(req));
  res.status(201).json(roleAware(result, req));
}));

router.post('/reservations', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await reserveMaterialNeon(req.body, requestActorId(req))
    : reserveMaterial(req.body, requestActorId(req));
  res.status(201).json(roleAware(result, req));
}));

router.post('/reservations/:id/release', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await releaseReservationNeon(req.params.id, requestActorId(req))
    : releaseReservation(req.params.id, requestActorId(req));
  res.json(roleAware(result, req));
}));

router.get('/offcuts', asyncHandler(async (req, res) => {
  const status = req.query.status ?? 'available';
  const offcuts = isNeonEnabled() ? await listOffcutsNeon(status) : listOffcuts(status);
  res.json(roleAware(offcuts, req));
}));

router.post('/offcuts', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await createOffcutNeon(req.body, requestActorId(req))
    : createOffcut(req.body, requestActorId(req));
  res.status(201).json(roleAware(result, req));
}));

router.post('/offcuts/scrap-sales', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await sellScrapNeon(req.body, requestActorId(req))
    : sellScrap(req.body, requestActorId(req));
  res.status(201).json(roleAware(result, req));
}));

router.post('/stock-counts/start', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const session = isNeonEnabled()
    ? await startStockCountNeon(req.body, requestActorId(req))
    : startStockCount(req.body, requestActorId(req));
  res.status(201).json(roleAware(session, req));
}));

router.post('/stock-counts/:id/reconcile', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await reconcileStockCountNeon(req.params.id, req.body, requestActorId(req))
    : reconcileStockCount(req.params.id, req.body, requestActorId(req));
  res.json(roleAware(result, req));
}));

export default router;
