import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { isFinanceOrAdmin, requireFinanceOrAdmin, requireWarehouseMutationAccess } from '../auth/authorization.js';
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

router.get('/export.xlsx', requireFinanceOrAdmin, (req, res) => {
  const buffer = buildWarehouseWorkbook();
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="madar-v2-warehouse-${new Date().toISOString().slice(0, 10)}.xlsx"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(buffer);
});

router.get('/catalog/conflicts', requireWarehouseMutationAccess, (req, res) => {
  res.json(scanCatalogIdentityConflicts());
});

router.get('/materials', (req, res) => {
  const materials = listMaterials();
  res.json(roleAware(materials, req));
});

router.get('/material-categories', (req, res) => {
  res.json(listMaterialCategories());
});

router.post('/material-categories', requireWarehouseMutationAccess, (req, res, next) => {
  try {
    res.status(201).json(createMaterialCategory(req.body, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.patch('/material-categories/:id', requireWarehouseMutationAccess, (req, res, next) => {
  try {
    res.json(updateMaterialCategory(req.params.id, req.body, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.get('/materials/low-stock', (req, res) => {
  res.json(roleAware(getLowStockMaterials(), req));
});

router.post('/materials', requireWarehouseMutationAccess, requireMaterialReferencePriceAccess, (req, res) => {
  res.status(201).json(roleAware(createMaterial(req.body, requestActorId(req)), req));
});

router.post('/materials/catalogs', requireWarehouseMutationAccess, requireMaterialReferencePriceAccess, (req, res) => {
  res.status(201).json(roleAware(createMaterialCatalog(req.body, requestActorId(req)), req));
});

router.post('/materials/catalogs/:catalogId/grades', requireWarehouseMutationAccess, requireMaterialReferencePriceAccess, (req, res, next) => {
  try {
    res.status(201).json(roleAware(addMaterialGrade(req.params.catalogId, req.body, requestActorId(req)), req));
  } catch (error) {
    next(error);
  }
});

router.post('/materials/:id/replacement-cost', requireWarehouseMutationAccess, (req, res, next) => {
  try {
    const costCents = req.body?.replacementCostCents ?? req.body?.replacement_cost_cents;
    res.json(roleAware(updateMaterialReplacementCost(req.params.id, costCents, requestActorId(req)), req));
  } catch (error) {
    next(error);
  }
});

router.get('/materials/:id/cost-figures', (req, res, next) => {
  try {
    res.json(roleAware(getMaterialCostFigures(req.params.id), req));
  } catch (error) {
    next(error);
  }
});

router.get('/movements', (req, res) => {
  res.json(roleAware(listMovements(), req));
});

router.post('/issue', requireWarehouseMutationAccess, (req, res, next) => {
  try {
    res.status(201).json(roleAware(issueMaterial(req.body, requestActorId(req)), req));
  } catch (error) {
    if (error.apiCode === 'OFFCUT_DIMENSION_MISMATCH') {
      res.status(409).json({
        error: 'OFFCUT_DIMENSION_MISMATCH',
        code: 'OFFCUT_DIMENSION_MISMATCH',
        message: error.message,
      });
      return;
    }
    next(error);
  }
});

router.post('/return', requireWarehouseMutationAccess, (req, res) => {
  res.status(201).json(roleAware(returnMaterial(req.body, requestActorId(req)), req));
});

router.post('/reservations', requireWarehouseMutationAccess, (req, res) => {
  res.status(201).json(roleAware(reserveMaterial(req.body, requestActorId(req)), req));
});

router.post('/reservations/:id/release', requireWarehouseMutationAccess, (req, res) => {
  res.json(roleAware(releaseReservation(req.params.id, requestActorId(req)), req));
});

router.get('/offcuts', (req, res) => {
  const offcuts = listOffcuts(req.query.status ?? 'available');
  res.json(roleAware(offcuts, req));
});

router.post('/offcuts', requireWarehouseMutationAccess, (req, res) => {
  res.status(201).json(roleAware(createOffcut(req.body, requestActorId(req)), req));
});

router.post('/offcuts/scrap-sales', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(roleAware(sellScrap(req.body, requestActorId(req)), req));
});

router.post('/stock-counts/start', requireWarehouseMutationAccess, (req, res) => {
  res.status(201).json(roleAware(startStockCount(req.body, requestActorId(req)), req));
});

router.post('/stock-counts/:id/reconcile', requireWarehouseMutationAccess, (req, res) => {
  res.json(roleAware(reconcileStockCount(req.params.id, req.body, requestActorId(req)), req));
});

export default router;
