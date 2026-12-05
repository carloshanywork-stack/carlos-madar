import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { requireFinanceOrAdmin } from '../auth/authorization.js';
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
  listOperationalLedgerConfiguration,
  listPendingWorkshopMaterialCost,
  releaseWorkshopMaterialCost,
  saveOperationalLedgerMapping,
  setOperationalLedgerEnabled,
} from './operational-ledger.service.js';
import { createTreasuryEntry, getTreasury } from './treasury.service.js';
import {
  confirmNoWorkshopServiceExpense,
  createWorkshopServiceExpense,
  getWorkshopServiceExpenseOperation,
  linkExistingWorkshopServiceExpense,
  listUnlinkedWorkshopServiceExpenses,
  reverseWorkshopServiceExpenseLink,
  revokeNoWorkshopServiceExpenseConfirmation,
} from './workshop-service-expenses.service.js';
import { getBusinessTargets, listBusinessTargetHistory, recordBusinessTargets } from './business-targets.service.js';

const router = Router();

router.get('/treasury', requireFinanceOrAdmin, (req, res) => {
  res.json(getTreasury());
});

router.get('/business-targets', requireFinanceOrAdmin, (req, res) => {
  res.json({ current: getBusinessTargets(req.query.month), history: listBusinessTargetHistory() });
});

router.post('/business-targets', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(recordBusinessTargets(req.body, requestActorId(req)));
});

router.post('/treasury/entries', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(createTreasuryEntry(req.body, requestActorId(req)));
});

router.get('/workshop-service-expenses/unlinked', requireFinanceOrAdmin, (req, res) => {
  res.json({ entries: listUnlinkedWorkshopServiceExpenses(req.query.orderId) });
});

router.get('/workshop-service-expense-operations/:operationId', requireFinanceOrAdmin, (req, res) => {
  res.json(getWorkshopServiceExpenseOperation(req.params.operationId, requestActorId(req)));
});

router.post('/workshop-service-expenses', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(createWorkshopServiceExpense(req.body, requestActorId(req)));
});

router.post('/workshop-service-expenses/link', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(linkExistingWorkshopServiceExpense(req.body, requestActorId(req)));
});

router.post('/workshop-service-expenses/no-expense', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(confirmNoWorkshopServiceExpense(req.body, requestActorId(req)));
});

router.post('/workshop-service-expenses/links/:id/reverse', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(reverseWorkshopServiceExpenseLink(req.params.id, req.body, requestActorId(req)));
});

router.post('/workshop-service-expenses/no-expense/:id/revoke', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(revokeNoWorkshopServiceExpenseConfirmation(req.params.id, req.body, requestActorId(req)));
});

router.get('/invoices', requireFinanceOrAdmin, (req, res) => {
  res.json(listInvoices(req.query.kind));
});

router.get('/invoices/:id', requireFinanceOrAdmin, (req, res) => {
  res.json(getInvoice(req.params.id));
});

// Verification path for a client that lost the response of a settlement: it
// proves whether the money moved before a new attempt is started.
router.get('/settlement-operations/:operationId', requireFinanceOrAdmin, (req, res) => {
  res.json(getSettlementOperation(req.params.operationId, requestActorId(req)));
});

router.get('/purchase-invoice-operations/:operationId', requireFinanceOrAdmin, (req, res) => {
  res.json(getPurchaseInvoiceOperation(req.params.operationId, requestActorId(req)));
});

router.post('/invoices/purchase', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(createPurchaseInvoice(req.body, requestActorId(req)));
});

router.post('/invoices/purchase/matched', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(createMatchedPurchaseInvoice(req.body, requestActorId(req)));
});

router.post('/invoices/:id/receipt', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(recordSalesReceipt(req.params.id, req.body, requestActorId(req)));
});

router.post('/invoices/:id/payment', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json(recordPurchasePayment(req.params.id, req.body, requestActorId(req)));
});

export default router;

// ---- Accounting periods and the double-entry ledger (finance or admin only) ----

router.get('/accounting-periods', requireFinanceOrAdmin, (req, res) => {
  res.json({ periods: listAccountingPeriods() });
});

router.get('/accounting-periods/:yearMonth/events', requireFinanceOrAdmin, (req, res) => {
  res.json({ events: listAccountingPeriodEvents(req.params.yearMonth) });
});

router.post('/accounting-periods/:yearMonth/close', requireFinanceOrAdmin, (req, res) => {
  res.json({ period: closeAccountingPeriod(req.params.yearMonth, { actorId: requestActorId(req), reason: req.body?.reason }) });
});

router.post('/accounting-periods/:yearMonth/reopen', requireFinanceOrAdmin, (req, res) => {
  res.json({ period: reopenAccountingPeriod(req.params.yearMonth, { actorId: requestActorId(req), reason: req.body?.reason }) });
});

router.get('/ledger/entries', requireFinanceOrAdmin, (req, res) => {
  res.json(listJournalEntries({ limit: req.query.limit, offset: req.query.offset, month: req.query.month }));
});

router.get('/ledger/entries/:id', requireFinanceOrAdmin, (req, res) => {
  res.json(readJournalEntry(Number(req.params.id)));
});

router.post('/ledger/entries/:id/reverse', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json({
    entry: reverseJournalEntry(Number(req.params.id), {
      actorId: requestActorId(req),
      entryDate: req.body?.entryDate ?? null,
      description: req.body?.description ?? '',
    }),
  });
});

router.get('/ledger/reconciliation', requireFinanceOrAdmin, (req, res) => {
  res.json(getLedgerReconciliation());
});

router.get('/ledger/configuration', requireFinanceOrAdmin, (req, res) => {
  res.json(listOperationalLedgerConfiguration());
});

router.put('/ledger/configuration/mappings', requireFinanceOrAdmin, (req, res) => {
  res.json(saveOperationalLedgerMapping(req.body, requestActorId(req)));
});

router.put('/ledger/configuration/enabled', requireFinanceOrAdmin, (req, res) => {
  res.json(setOperationalLedgerEnabled(req.body?.enabled, requestActorId(req)));
});

router.get('/ledger/production-costs/pending', requireFinanceOrAdmin, (req, res) => {
  res.json({ orders: listPendingWorkshopMaterialCost() });
});

router.post('/ledger/production-costs/:id/release', requireFinanceOrAdmin, (req, res) => {
  res.status(201).json({
    entry: releaseWorkshopMaterialCost(req.params.id, {
      actorId: requestActorId(req),
      entryDate: req.body?.entryDate,
    }),
  });
});
