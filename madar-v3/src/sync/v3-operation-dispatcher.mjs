import { applyDeviceDecision } from '../auth/device-approval.mjs';
import {
  advanceCashCustody,
  consumeMaterialCustody,
  createInventoryMaterial,
  createMaintenanceWarehouse,
  createInventoryPurchase,
  issueMaterialCustody,
  openCustodyAccount,
  returnCashCustody,
  returnMaterialCustody,
  setReferenceMaterialPrice
} from '../finance/inventory-custody-service.mjs';
import { createManualOffcut, releaseOffcutReservation, reserveOffcut } from '../finance/offcut-service.mjs';
import { createCustodySettlementDraft, postCustodySettlement } from '../finance/custody-settlement-service.mjs';
import { allocateWorkshopMaterialCost, createWorkshopMaterialPurchase } from '../finance/workshop-material-service.mjs';
import { confirmOffcutCut } from '../workshop/offcut-cut-service.mjs';
import { postOffcutCutCost } from '../workshop/offcut-cost-review-service.mjs';
import {
  acceptWorkshopOrder,
  approveWorkshopExtraCost,
  completeWorkshopOrder,
  completeWorkshopStage,
  confirmWorkshopDelivery,
  pauseWorkshopSession,
  resumeWorkshopSession,
  startWorkshopSession,
  startWorkshopStage,
  submitWorkshopExtraCost
} from '../workshop/work-order-service.mjs';
import { recordMainAccountTransfer, recordMaintenanceCibRevenue, recordTreasuryExpense, recordTreasuryReceipt } from '../finance/treasury-service.mjs';
import { issueEmployeeAdvance, payPayrollLine } from '../payroll/database-service.mjs';
import { approvePayrollRun, preparePayrollRun } from '../payroll/run-service.mjs';
import { approveSalaryHistory, recordPayrollAdjustment, settlePayrollLine } from '../payroll/payroll-admin-service.mjs';
import { cancelOfflineInvoiceNumber, consumeOfflineInvoiceNumber, reserveOfflineInvoiceNumberRange } from '../finance/offline-invoice-numbers.mjs';
import {
  cancelSalesInvoice, collectSalesPayment, issueAdditionalSalesInvoice,
  generateOverdueSalesReminders, issueDirectSalesInvoice, issueSalesInvoice,
  revisePaidSalesInvoice
} from '../finance/sales-invoice-service.mjs';
import {
  createMonthlyMaintenanceCycle,
  finishMaintenanceVisit,
  publishMaintenanceArea,
  reopenMaintenanceCard,
  startMaintenanceVisit
} from '../maintenance/cycle-service.mjs';
import { appendDutyGpsPoints, startDutySession, stopDutySession } from '../maintenance/gps-session-service.mjs';
import {
  changeDirectoryMachineCode,
  changeDirectoryMachineSite,
  createDirectoryArea,
  createDirectoryClient,
  createDirectoryMachine,
  createDirectorySite
} from '../maintenance/directory-service.mjs';
import { approveQuotationAndConvert, createQuickQuotation } from '../workshop/quotation-approval-service.mjs';
import { createOperationDispatcher } from './operation-dispatcher.mjs';

export function getV3OperationRegistry() {
  return Object.freeze({
    'device.approve': { requiredPermission: 'devices.manage', handle: applyDeviceDecision },
    'maintenance.cycle.create': { requiredPermission: 'maintenance.manage', handle: createMonthlyMaintenanceCycle },
    'maintenance.area.publish': { requiredPermission: 'maintenance.manage', handle: publishMaintenanceArea },
    'maintenance.visit.start': { requiredPermission: 'visit.create', handle: startMaintenanceVisit },
    'maintenance.visit.finish': { requiredPermission: 'visit.create', handle: finishMaintenanceVisit },
    'maintenance.card.reopen': { requiredPermission: 'maintenance.manage', handle: reopenMaintenanceCard },
    'gps.duty.start': { requiredPermission: 'visit.create', handle: startDutySession },
    'gps.duty.stop': { requiredPermission: 'visit.create', handle: stopDutySession },
    'gps.points.append': { requiredPermission: 'visit.create', handle: appendDutyGpsPoints },
    'directory.client.create': { requiredPermission: 'directory.manage', handle: createDirectoryClient },
    'directory.area.create': { requiredPermission: 'directory.manage', handle: createDirectoryArea },
    'directory.site.create': { requiredPermission: 'directory.manage', handle: createDirectorySite },
    'directory.machine.create': { requiredPermission: 'directory.manage', handle: createDirectoryMachine },
    'directory.machine.code.change': { requiredPermission: 'directory.manage', handle: changeDirectoryMachineCode },
    'directory.machine.site.change': { requiredPermission: 'directory.manage', handle: changeDirectoryMachineSite },
    'employee.advance.issue': { requiredPermission: 'payroll.manage', handle: issueEmployeeAdvance },
    'treasury.receipt.create': { requiredPermission: 'finance.manage', handle: recordTreasuryReceipt },
    'treasury.transfer.create': { requiredPermission: 'finance.manage', handle: recordMainAccountTransfer },
    'treasury.expense.create': { requiredPermission: 'finance.manage', handle: recordTreasuryExpense },
    'maintenance.cib-revenue.record': { requiredPermission: 'finance.manage', handle: recordMaintenanceCibRevenue },
    'custody.account.open': { requiredPermission: 'finance.manage', handle: openCustodyAccount },
    'custody.cash.advance': { requiredPermission: 'finance.manage', handle: advanceCashCustody },
    'custody.cash.return': { requiredPermission: 'finance.manage', handle: returnCashCustody },
    'custody.settlement.create': { requiredPermission: 'finance.manage', handle: createCustodySettlementDraft },
    'custody.settlement.post': { requiredPermission: 'finance.manage', handle: postCustodySettlement },
    'inventory.material.create': { requiredPermission: 'finance.manage', handle: createInventoryMaterial },
    'inventory.warehouse.create': { requiredPermission: 'finance.manage', handle: createMaintenanceWarehouse },
    'inventory.reference-price.set': { requiredPermission: 'finance.manage', handle: setReferenceMaterialPrice },
    'inventory.offcut.create': { requiredPermission: 'finance.manage', handle: createManualOffcut },
    'inventory.offcut.reserve': { requiredPermission: 'finance.manage', handle: reserveOffcut },
    'inventory.offcut.release': { requiredPermission: 'finance.manage', handle: releaseOffcutReservation },
    'workshop.offcut.confirm-cut': { requiredPermission: 'workshop.production', handle: confirmOffcutCut },
    'workshop.offcut.cost.post': { requiredPermission: 'finance.manage', handle: postOffcutCutCost },
    'workshop.material-purchase.create': { requiredPermission: 'finance.manage', handle: createWorkshopMaterialPurchase },
    'workshop.material-cost.allocate': { requiredPermission: 'finance.manage', handle: allocateWorkshopMaterialCost },
    'inventory.purchase.create': { requiredPermission: 'finance.manage', handle: createInventoryPurchase },
    'custody.material.issue': { requiredPermission: 'finance.manage', handle: issueMaterialCustody },
    'custody.material.consume': { requiredPermission: 'finance.manage', handle: consumeMaterialCustody },
    'custody.material.return': { requiredPermission: 'finance.manage', handle: returnMaterialCustody },
    'payroll.payment.create': { requiredPermission: 'payroll.manage', handle: payPayrollLine },
    'payroll.run.prepare': { requiredPermission: 'payroll.manage', handle: preparePayrollRun },
    'payroll.run.approve': { requiredPermission: 'payroll.manage', handle: approvePayrollRun },
    'payroll.salary.approve': { requiredPermission: 'payroll.manage', handle: approveSalaryHistory },
    'payroll.adjustment.record': { requiredPermission: 'payroll.manage', handle: recordPayrollAdjustment },
    'payroll.line.settle': { requiredPermission: 'payroll.manage', handle: settlePayrollLine },
    'invoice.number-range.reserve': { requiredPermission: 'finance.manage', handle: reserveOfflineInvoiceNumberRange },
    'invoice.number.consume': { requiredPermission: 'finance.manage', handle: consumeOfflineInvoiceNumber },
    'invoice.number.cancel': { requiredPermission: 'finance.manage', handle: cancelOfflineInvoiceNumber },
    'sales.invoice.issue': { requiredPermission: 'finance.manage', handle: issueSalesInvoice },
    'sales.invoice.quick-issue': { requiredPermission: 'finance.manage', handle: issueDirectSalesInvoice },
    'sales.invoice.additional-issue': { requiredPermission: 'finance.manage', handle: issueAdditionalSalesInvoice },
    'sales.invoice.document-revise': { requiredPermission: 'finance.manage', handle: revisePaidSalesInvoice },
    'sales.payment.collect': { requiredPermission: 'finance.manage', handle: collectSalesPayment },
    'sales.invoice.cancel': { requiredPermission: 'finance.manage', handle: cancelSalesInvoice },
    'sales.overdue.reminders.generate': { requiredPermission: 'finance.manage', handle: generateOverdueSalesReminders },
    'workshop.order.accept': { requiredPermission: 'workshop.production', handle: acceptWorkshopOrder },
    'workshop.session.start': { requiredPermission: 'workshop.production', handle: startWorkshopSession },
    'workshop.session.pause': { requiredPermission: 'workshop.production', handle: pauseWorkshopSession },
    'workshop.session.resume': { requiredPermission: 'workshop.production', handle: resumeWorkshopSession },
    'workshop.stage.start': { requiredPermission: 'workshop.production', handle: startWorkshopStage },
    'workshop.stage.complete': { requiredPermission: 'workshop.production', handle: completeWorkshopStage },
    'workshop.order.complete': { requiredPermission: 'workshop.production', handle: completeWorkshopOrder },
    'workshop.extra-cost.submit': { requiredPermission: 'workshop.production', handle: submitWorkshopExtraCost },
    'workshop.extra-cost.approve': { requiredPermission: 'finance.manage', handle: approveWorkshopExtraCost },
    'workshop.delivery.confirm': { requiredPermission: 'workshop.production', handle: confirmWorkshopDelivery },
    'quotation.create': { requiredPermission: 'finance.manage', handle: createQuickQuotation },
    'quotation.approve': { requiredPermission: 'finance.manage', handle: approveQuotationAndConvert }
  });
}

export function createV3OperationDispatcher(db) {
  return createOperationDispatcher(db, getV3OperationRegistry());
}

