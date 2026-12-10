import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { requireFinanceOrAdmin } from '../auth/authorization.js';
import { asyncHandler } from '../http.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { createMatchedPurchaseInvoice, createPurchaseInvoice, getInvoice, getPurchaseInvoiceOperation, getSettlementOperation, listInvoices, recordPurchasePayment, recordSalesReceipt } from './invoices.service.js';
import {
  closeAccountingPeriod,
  getLedgerReconciliation,
  listAccountingPeriodEvents,
  listAccountingPeriods,
  listJournalEntries,
  readJournalEntry,
  reopenAccountingPeriod,
  reverseJournalEntry,
} from './ledger.service.js';
import {
  closeAccountingPeriodNeon,
  getLedgerReconciliationNeon,
  listAccountingPeriodEventsNeon,
  listAccountingPeriodsNeon,
  listJournalEntriesNeon,
  readJournalEntryNeon,
  reopenAccountingPeriodNeon,
  reverseJournalEntryNeon,
} from './neon-ledger.js';
import {
  listOperationalLedgerConfiguration,
  listPendingWorkshopMaterialCost,
  releaseWorkshopMaterialCost,
  saveOperationalLedgerMapping,
  setOperationalLedgerEnabled,
} from './operational-ledger.service.js';
import {
  listOperationalLedgerConfigurationNeon,
  listPendingWorkshopMaterialCostNeon,
  releaseWorkshopMaterialCostNeon,
  saveOperationalLedgerMappingNeon,
  setOperationalLedgerEnabledNeon,
} from './neon-operational-ledger.js';
import { createTreasuryEntry, getTreasury } from './treasury.service.js';
import { createTreasuryEntryNeon, getTreasuryNeon } from './neon-treasury.js';
import {
  createPurchaseInvoiceNeon,
  createMatchedPurchaseInvoiceNeon,
  getInvoiceNeon,
  getPurchaseInvoiceOperationNeon,
  getSettlementOperationNeon,
  listInvoicesNeon,
  recordPurchasePaymentNeon,
  recordSalesReceiptNeon,
} from './neon-invoices.js';
import {
  confirmNoWorkshopServiceExpense,
  createWorkshopServiceExpense,
  getWorkshopServiceExpenseOperation,
  linkExistingWorkshopServiceExpense,
  listUnlinkedWorkshopServiceExpenses,
  reverseWorkshopServiceExpenseLink,
  revokeNoWorkshopServiceExpenseConfirmation,
} from './workshop-service-expenses.service.js';
import {
  confirmNoWorkshopServiceExpenseNeon,
  createWorkshopServiceExpenseNeon,
  getWorkshopServiceExpenseOperationNeon,
  linkExistingWorkshopServiceExpenseNeon,
  listUnlinkedWorkshopServiceExpensesNeon,
  reverseWorkshopServiceExpenseLinkNeon,
  revokeNoWorkshopServiceExpenseConfirmationNeon,
} from './neon-workshop-service-expenses.js';
import { getBusinessTargets, listBusinessTargetHistory, recordBusinessTargets } from './business-targets.service.js';
import {
  getBusinessTargetsNeon,
  listBusinessTargetHistoryNeon,
  recordBusinessTargetsNeon,
} from './neon-business-targets.js';

const router = Router();

router.get('/treasury', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getTreasuryNeon() : getTreasury());
}));

router.get('/business-targets', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const [current, history] = await Promise.all([
      getBusinessTargetsNeon(req.query.month),
      listBusinessTargetHistoryNeon(),
    ]);
    res.json({ current, history });
    return;
  }
  res.json({ current: getBusinessTargets(req.query.month), history: listBusinessTargetHistory() });
}));

router.post('/business-targets', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await recordBusinessTargetsNeon(req.body, requestActorId(req))
    : recordBusinessTargets(req.body, requestActorId(req)));
}));

router.post('/treasury/entries', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await createTreasuryEntryNeon(req.body, requestActorId(req))
    : createTreasuryEntry(req.body, requestActorId(req)));
}));

router.get('/workshop-service-expenses/unlinked', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json({ entries: isNeonEnabled()
    ? await listUnlinkedWorkshopServiceExpensesNeon(req.query.orderId)
    : listUnlinkedWorkshopServiceExpenses(req.query.orderId) });
}));

router.get('/workshop-service-expense-operations/:operationId', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await getWorkshopServiceExpenseOperationNeon(req.params.operationId, requestActorId(req))
    : getWorkshopServiceExpenseOperation(req.params.operationId, requestActorId(req)));
}));

router.post('/workshop-service-expenses', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await createWorkshopServiceExpenseNeon(req.body, requestActorId(req))
    : createWorkshopServiceExpense(req.body, requestActorId(req)));
}));

router.post('/workshop-service-expenses/link', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await linkExistingWorkshopServiceExpenseNeon(req.body, requestActorId(req))
    : linkExistingWorkshopServiceExpense(req.body, requestActorId(req)));
}));

router.post('/workshop-service-expenses/no-expense', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await confirmNoWorkshopServiceExpenseNeon(req.body, requestActorId(req))
    : confirmNoWorkshopServiceExpense(req.body, requestActorId(req)));
}));

router.post('/workshop-service-expenses/links/:id/reverse', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await reverseWorkshopServiceExpenseLinkNeon(req.params.id, req.body, requestActorId(req))
    : reverseWorkshopServiceExpenseLink(req.params.id, req.body, requestActorId(req)));
}));

router.post('/workshop-service-expenses/no-expense/:id/revoke', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await revokeNoWorkshopServiceExpenseConfirmationNeon(req.params.id, req.body, requestActorId(req))
    : revokeNoWorkshopServiceExpenseConfirmation(req.params.id, req.body, requestActorId(req)));
}));

router.get('/invoices', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await listInvoicesNeon(req.query.kind) : listInvoices(req.query.kind));
}));

router.get('/invoices/:id', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getInvoiceNeon(req.params.id) : getInvoice(req.params.id));
}));

// Verification path for a client that lost the response of a settlement: it
// proves whether the money moved before a new attempt is started.
router.get('/settlement-operations/:operationId', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await getSettlementOperationNeon(req.params.operationId, requestActorId(req))
    : getSettlementOperation(req.params.operationId, requestActorId(req)));
}));

router.get('/purchase-invoice-operations/:operationId', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await getPurchaseInvoiceOperationNeon(req.params.operationId, requestActorId(req))
    : getPurchaseInvoiceOperation(req.params.operationId, requestActorId(req)));
}));

router.post('/invoices/purchase', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await createPurchaseInvoiceNeon(req.body, requestActorId(req))
    : createPurchaseInvoice(req.body, requestActorId(req)));
}));

router.post('/invoices/purchase/matched', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await createMatchedPurchaseInvoiceNeon(req.body, requestActorId(req))
    : createMatchedPurchaseInvoice(req.body, requestActorId(req)));
}));

router.post('/invoices/:id/receipt', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await recordSalesReceiptNeon(req.params.id, req.body, requestActorId(req))
    : recordSalesReceipt(req.params.id, req.body, requestActorId(req)));
}));

router.post('/invoices/:id/payment', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await recordPurchasePaymentNeon(req.params.id, req.body, requestActorId(req))
    : recordPurchasePayment(req.params.id, req.body, requestActorId(req)));
}));

// ---- Accounting periods and the double-entry ledger (finance or admin only) ----

router.get('/accounting-periods', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json({ periods: isNeonEnabled() ? await listAccountingPeriodsNeon() : listAccountingPeriods() });
}));

router.get('/accounting-periods/:yearMonth/events', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json({
    events: isNeonEnabled()
      ? await listAccountingPeriodEventsNeon(req.params.yearMonth)
      : listAccountingPeriodEvents(req.params.yearMonth),
  });
}));

router.post('/accounting-periods/:yearMonth/close', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const options = { actorId: requestActorId(req), reason: req.body?.reason };
  res.json({
    period: isNeonEnabled()
      ? await closeAccountingPeriodNeon(req.params.yearMonth, options)
      : closeAccountingPeriod(req.params.yearMonth, options),
  });
}));

router.post('/accounting-periods/:yearMonth/reopen', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const options = { actorId: requestActorId(req), reason: req.body?.reason };
  res.json({
    period: isNeonEnabled()
      ? await reopenAccountingPeriodNeon(req.params.yearMonth, options)
      : reopenAccountingPeriod(req.params.yearMonth, options),
  });
}));

router.get('/ledger/entries', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const options = { limit: req.query.limit, offset: req.query.offset, month: req.query.month };
  res.json(isNeonEnabled() ? await listJournalEntriesNeon(options) : listJournalEntries(options));
}));

router.get('/ledger/entries/:id', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  res.json(isNeonEnabled() ? await readJournalEntryNeon(id) : readJournalEntry(id));
}));

router.post('/ledger/entries/:id/reverse', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const options = {
    actorId: requestActorId(req),
    entryDate: req.body?.entryDate ?? null,
    description: req.body?.description ?? '',
  };
  res.status(201).json({
    entry: isNeonEnabled()
      ? await reverseJournalEntryNeon(id, options)
      : reverseJournalEntry(id, options),
  });
}));

router.get('/ledger/reconciliation', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getLedgerReconciliationNeon() : getLedgerReconciliation());
}));

router.get('/ledger/configuration', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await listOperationalLedgerConfigurationNeon()
    : listOperationalLedgerConfiguration());
}));

router.put('/ledger/configuration/mappings', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await saveOperationalLedgerMappingNeon(req.body, requestActorId(req))
    : saveOperationalLedgerMapping(req.body, requestActorId(req)));
}));

router.put('/ledger/configuration/enabled', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await setOperationalLedgerEnabledNeon(req.body?.enabled, requestActorId(req))
    : setOperationalLedgerEnabled(req.body?.enabled, requestActorId(req)));
}));

router.get('/ledger/production-costs/pending', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json({
    orders: isNeonEnabled()
      ? await listPendingWorkshopMaterialCostNeon()
      : listPendingWorkshopMaterialCost(),
  });
}));

router.post('/ledger/production-costs/:id/release', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const options = { actorId: requestActorId(req), entryDate: req.body?.entryDate };
  res.status(201).json({
    entry: isNeonEnabled()
      ? await releaseWorkshopMaterialCostNeon(req.params.id, options)
      : releaseWorkshopMaterialCost(req.params.id, options),
  });
}));

export default router;
