import { createHash } from 'node:crypto';
import { createSession, resolveBearerPrincipal, revokeCurrentSession } from '../../src/auth/sessions.mjs';
import { DomainError } from '../../src/core/api-errors.mjs';
import { listAuditEvents } from '../../src/auth/audit-service.mjs';
import { getOperationReceipt } from '../../src/sync/operation-receipt-service.mjs';
import { pullOperationOutcomes } from '../../src/sync/change-feed-service.mjs';
import { createV3OperationDispatcher } from '../../src/sync/v3-operation-dispatcher.mjs';
import { listMaintenanceDirectory } from '../../src/maintenance/directory-query-service.mjs';
import { listAssignedMaintenanceWork } from '../../src/maintenance/assigned-work-service.mjs';
import { listMachineIdentityHistory } from '../../src/maintenance/machine-history-service.mjs';
import { createMaintenanceReportVersion, getMaintenanceReportVersion, getMaintenanceReportCandidates, listMaintenanceReportClients, listMaintenanceReportVersions } from '../../src/maintenance/report-version-service.mjs';
import { prepareMaintenanceReportPhotos, renderMaintenanceReportPhotoThumbnail, renderMaintenanceReportPdf, renderMaintenanceReportPowerpoint } from '../../src/maintenance/report-document-service.mjs';
import { listDutyGpsPlayback } from '../../src/maintenance/gps-session-service.mjs';
import { proposeRemainingMaintenanceRoute } from '../../src/maintenance/route-proposal-service.mjs';
import { getInventoryOverview, getOffcutCandidates } from '../../src/finance/inventory-query-service.mjs';
import { calculateWorkshopPriceForAdmin, estimatePackagingForAdmin, previewQuoteReferenceChangesForAdmin, saveWorkshopQuotePricingForAdmin } from '../../src/workshop/pricing-service.mjs';
import { proposeWorkshopCutPlan } from '../../src/workshop/cut-plan-service.mjs';
import { listWorkerOrders } from '../../src/workshop/work-order-service.mjs';
import { listQuotationsOverview } from '../../src/workshop/quotation-approval-service.mjs';
import { listPayrollOverview } from '../../src/payroll/payroll-query-service.mjs';
import {
  exportPayrollCostCenterExcel,
  exportPayrollPayslipExcel,
  exportPayrollRunExcel,
  getPayrollCostCenterReport,
  getPayrollEmployeeFile,
  getPayrollPayslip,
  getPayrollRunReport,
  renderPayrollCostCenterPdf,
  renderPayrollPayslipPdf,
  renderPayrollRunPdf
} from '../../src/payroll/payroll-admin-service.mjs';
import { createFirstAdmin, getFirstAdminSetupStatus } from '../../src/auth/first-admin-setup.mjs';
import { changeAdminUserStatus, createAdminUser, listAdminDevices, listAdminUsers, listLinkableEmployees } from '../../src/auth/admin-access-service.mjs';
import { decideAdminConflict, listAdminConflicts } from '../../src/sync/conflict-review-service.mjs';
import { decideAdminApproval, listAdminApprovals } from '../../src/sync/approval-review-service.mjs';
import {
  appendFileUploadChunk,
  completeFileUploadTransfer,
  createFileDownloadTransfer,
  createFileUploadTransfer,
  getFileDownloadTransfer,
  getFileUploadTransfer,
  readFileDownloadChunk
} from '../../src/files/file-transfer-service.mjs';
import {
  attachFileLink,
  detachFileLink,
  listFileIntegrityIssues,
  listFileLinks,
  previewUnlinkedFileRecords,
  previewDeletedFileLinks,
  restoreFileLink
} from '../../src/files/file-link-service.mjs';
import {
  listPendingFileContentReviews,
  reviewPendingFileContent
} from '../../src/files/file-content-review-service.mjs';
import { listCustomerSalesStatement, listOverdueSalesInvoices, listSalesClients } from '../../src/finance/sales-invoice-service.mjs';
import { getFinanceProfitabilityReport } from '../../src/finance/finance-report-service.mjs';
import {
  getSalesInvoiceDocument, recordManualInvoiceResend,
  listSalesInvoiceVersions, renderCustomerSalesStatementPdf, renderSalesInvoicePdf
} from '../../src/finance/invoice-document-service.mjs';
import { getSystemHealthCenter } from '../../src/system/health-center-service.mjs';
import { createEmergencyCoordinatorRuntime } from '../../src/sync/emergency-coordinator.mjs';
import { getDashboardOverview, getTreasuryOverview, listSalesInvoicesOverview, listWorkshopExtraCosts, listWorkshopOrdersAdmin } from '../../src/dashboard/overview-query-service.mjs';
import {
  changeAdminDiagnosticStatus,
  importAdminDiagnostic,
  listAdminDiagnostics
} from '../../src/diagnostics/admin-diagnostics-service.mjs';
import {
  changeAdminReleaseStatus,
  createAdminRelease,
  listAdminReleases
} from '../../src/system/release-management-service.mjs';

async function readVerifiedReportPhoto(tx, fileStore, photo) {
  if (!fileStore || typeof fileStore.get !== 'function') {
    throw new DomainError('REPORT_PHOTO_STORE_UNAVAILABLE', 503, 'مخزن صور V3 المحلي غير متاح لعرض الصورة.');
  }
  const relativeKey = `${String(photo.sha256).slice(0, 2)}/${photo.sha256}.m3f`;
  const result = await tx.query(`
    SELECT f.sha256, f.byte_size, f.mime_type, l.role
    FROM files f
    JOIN file_links l ON l.file_id=f.id AND l.entity_type=$5 AND l.entity_id=$6 AND l.role=$7 AND l.deleted_at IS NULL
    JOIN file_locations fl ON fl.file_id=f.id AND fl.storage_target='v3_local_encrypted'
      AND fl.relative_key=$8 AND fl.status='verified' AND fl.verified_sha256=f.sha256
    WHERE f.id=$1 AND f.sha256=$2 AND f.byte_size=$3 AND f.mime_type=$4 AND f.scan_state='accepted'
    ORDER BY l.created_at, l.id, fl.verified_at DESC LIMIT 1
    FOR SHARE OF f, l, fl
  `, [photo.fileId, photo.sha256, photo.byteSize, photo.mimeType, photo.sourceType, photo.sourceId, photo.role, relativeKey]);
  const row = result.rows[0];
  if (!row || !/^[0-9a-f]{64}$/.test(row.sha256 ?? '') || Number(row.byte_size) !== photo.byteSize
      || row.mime_type !== photo.mimeType || row.role !== photo.role) {
    throw new DomainError('REPORT_PHOTO_NOT_READY', 409, 'الصورة لم تعد مقبولة أو لم يعد لها ربط وموقع تخزين متحقق في V3.');
  }
  const bytes = await fileStore.get(relativeKey, { sha256: row.sha256, byteSize: Number(row.byte_size) });
  if (!bytes || bytes.length !== photo.byteSize || createHash('sha256').update(bytes).digest('hex') !== photo.sha256) {
    throw new DomainError('REPORT_PHOTO_INTEGRITY_FAILED', 422, 'تعذر مطابقة بصمة الصورة بمحتواها المحلي.');
  }
  return Object.freeze({ bytes, mimeType: row.mime_type });
}

export function createV3ApiIntegrations(db, { fileStore = null, transferStagingStore = null, contentScanner = null } = {}) {
  if (!db || typeof db.query !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('V3 API integrations require an explicitly injected database adapter');
  }
  const dispatchOperations = createV3OperationDispatcher(db);
  const emergencyRuntime = createEmergencyCoordinatorRuntime();
  const fileApi = fileStore && transferStagingStore ? {
    createFileUploadTransfer: (principal, input) => createFileUploadTransfer(db, principal, transferStagingStore, fileStore, input),
    getFileUploadTransfer: (principal, transferId) => getFileUploadTransfer(db, principal, transferId),
    appendFileUploadChunk: (principal, transferId, offset, bytes) => appendFileUploadChunk(db, principal, transferStagingStore, fileStore, transferId, offset, bytes),
    completeFileUploadTransfer: (principal, transferId) => completeFileUploadTransfer(db, principal, transferStagingStore, fileStore, transferId),
    createFileDownloadTransfer: (principal, input) => createFileDownloadTransfer(db, principal, input),
    getFileDownloadTransfer: (principal, transferId, entityType, entityId) => getFileDownloadTransfer(db, principal, transferId, entityType, entityId),
    readFileDownloadChunk: (principal, transferId, entityType, entityId, offset, size) => readFileDownloadChunk(db, principal, fileStore, transferId, entityType, entityId, offset, size),
    attachFileLink: (principal, input) => attachFileLink(db, principal, input),
    listFileLinks: (principal, entityType, entityId) => listFileLinks(db, principal, entityType, entityId),
    detachFileLink: (principal, linkId, operationId) => detachFileLink(db, principal, linkId, operationId),
    previewDeletedFileLinks: (principal, limit) => previewDeletedFileLinks(db, principal, fileStore, limit),
    restoreFileLink: (principal, linkId, operationId) => restoreFileLink(db, principal, fileStore, linkId, operationId),
    listFileIntegrityIssues: (principal, limit) => listFileIntegrityIssues(db, principal, fileStore, limit)
  } : {};
  async function exportMaintenanceReport(principal, reportVersionId, format) {
    const report = await getMaintenanceReportVersion(db, principal, reportVersionId);
    if (!['pdf', 'powerpoint'].includes(format)) throw new DomainError('REPORT_FORMAT_INVALID', 400, 'صيغة تصدير التقرير غير صالحة.');
    if (report.reportKind !== format) throw new DomainError('REPORT_FORMAT_MISMATCH', 409, 'صيغة التصدير لازم تطابق نوع النسخة المحفوظة.');
    const snapshot = format === 'pdf' ? report.snapshot?.pdfSnapshot : report.snapshot?.powerpointSnapshot;
    if (!snapshot || snapshot.reportKind !== format) throw new DomainError('REPORT_SNAPSHOT_INVALID', 422, 'محتوى نسخة التقرير غير مكتمل أو نوعه غير مطابق.');
    const photos = (snapshot.areas ?? []).flatMap((area) => (area.cards ?? []).flatMap((card) => card.photos ?? []));
    if (photos.length && (!fileStore || typeof fileStore.get !== 'function')) {
      throw new DomainError('REPORT_PHOTO_STORE_UNAVAILABLE', 503, 'مخزن صور V3 المحلي غير متاح لتصدير التقرير.');
    }
    const preparedPhotos = photos.length ? await db.transaction(async (tx) => prepareMaintenanceReportPhotos(snapshot, async (photo) => {
      const result = await readVerifiedReportPhoto(tx, fileStore, photo);
      return result.bytes;
    })) : new Map();
    const bytes = format === 'pdf'
      ? await renderMaintenanceReportPdf(snapshot, preparedPhotos)
      : await renderMaintenanceReportPowerpoint(snapshot, preparedPhotos);
    return Object.freeze({ bytes, reportKind: format, month: report.month, version: report.version });
  }
  async function getMaintenanceReportPhotoPreview(principal, clientId, month, fileId, sourceType, sourceId) {
    const candidates = await getMaintenanceReportCandidates(db, principal, clientId, month);
    const photo = candidates.cards.flatMap((card) => card.photos).find((item) => item.fileId === fileId
      && item.sourceType === sourceType && item.sourceId === sourceId);
    if (!photo) throw new DomainError('REPORT_PHOTO_NOT_FOUND', 404, 'الصورة مش من الاختيارات المؤهلة للشهر ده.');
    const result = await db.transaction((tx) => readVerifiedReportPhoto(tx, fileStore, photo));
    return renderMaintenanceReportPhotoThumbnail(result.bytes);
  }
  return Object.freeze({
    createSession: (input) => createSession(db, input),
    getFirstAdminSetupStatus: () => getFirstAdminSetupStatus(db),
    createFirstAdmin: (input) => createFirstAdmin(db, input),
    listAdminUsers: (principal, filters) => listAdminUsers(db, principal, filters),
    listLinkableEmployees: (principal, filters) => listLinkableEmployees(db, principal, filters),
    createAdminUser: (principal, input) => createAdminUser(db, principal, input),
    changeAdminUserStatus: (principal, userId, input) => changeAdminUserStatus(db, principal, userId, input),
    listAdminDevices: (principal, filters) => listAdminDevices(db, principal, filters),
    listAdminConflicts: (principal, filters) => listAdminConflicts(db, principal, filters),
    decideAdminConflict: (principal, conflictId, input) => decideAdminConflict(db, principal, conflictId, input),
    listAdminApprovals: (principal, filters) => listAdminApprovals(db, principal, filters),
    decideAdminApproval: (principal, approvalId, input) => decideAdminApproval(db, principal, approvalId, input),
    resolvePrincipal: (request) => resolveBearerPrincipal(db, request),
    revokeSession: (principal) => revokeCurrentSession(db, principal),
    listAuditEvents: (principal, filters) => listAuditEvents(db, principal, filters),
    importAdminDiagnostic: (principal, input) => importAdminDiagnostic(db, principal, input),
    listAdminDiagnostics: (principal, filters) => listAdminDiagnostics(db, principal, filters),
    changeAdminDiagnosticStatus: (principal, diagnosticId, input) => changeAdminDiagnosticStatus(db, principal, diagnosticId, input),
    listAdminReleases: (principal, filters) => listAdminReleases(db, principal, filters),
    createAdminRelease: (principal, input) => createAdminRelease(db, principal, input),
    changeAdminReleaseStatus: (principal, releaseId, input) => changeAdminReleaseStatus(db, principal, releaseId, input),
    getOperationReceipt: (principal, operationId) => getOperationReceipt(db, principal, operationId),
    pullOperationOutcomes: (principal, filters) => pullOperationOutcomes(db, principal, filters),
    listMaintenanceDirectory: (principal, filters) => listMaintenanceDirectory(db, principal, filters),
    listAssignedMaintenanceWork: (principal, filters) => listAssignedMaintenanceWork(db, principal, filters),
    listMachineIdentityHistory: (principal, machineId, filters) => listMachineIdentityHistory(db, principal, machineId, filters),
    createMaintenanceReportVersion: (principal, input) => createMaintenanceReportVersion(db, principal, input),
    getMaintenanceReportVersion: (principal, reportVersionId) => getMaintenanceReportVersion(db, principal, reportVersionId),
    listMaintenanceReportClients: (principal) => listMaintenanceReportClients(db, principal),
    getMaintenanceReportCandidates: (principal, clientId, month) => getMaintenanceReportCandidates(db, principal, clientId, month),
    getMaintenanceReportPhotoPreview,
    listMaintenanceReportVersions: (principal, clientId, month, reportKind) => listMaintenanceReportVersions(db, principal, clientId, month, reportKind),
    exportMaintenanceReport,
    listDutyGpsPlayback: (principal, filters) => listDutyGpsPlayback(db, principal, filters),
    proposeRemainingMaintenanceRoute: (principal, dutySessionId) => proposeRemainingMaintenanceRoute(db, principal, dutySessionId),
    getInventoryOverview: (principal) => getInventoryOverview(db, principal),
    getOffcutCandidates: (principal, filters) => getOffcutCandidates(db, principal, filters),
    calculateWorkshopPrice: (principal, input) => calculateWorkshopPriceForAdmin(principal, input),
    estimatePackaging: (principal, input) => estimatePackagingForAdmin(principal, input),
    saveWorkshopQuotePricing: (principal, input) => saveWorkshopQuotePricingForAdmin(db, principal, input),
    previewQuoteReferenceChanges: (principal, quotationId) => previewQuoteReferenceChangesForAdmin(db, principal, quotationId),
    proposeWorkshopCutPlan: (principal, input) => proposeWorkshopCutPlan(db, principal, input),
    listCustomerSalesStatement: (principal, clientId) => listCustomerSalesStatement(db, principal, clientId),
    renderCustomerSalesStatementPdf: (principal, clientId) => renderCustomerSalesStatementPdf(db, principal, clientId),
    listOverdueSalesInvoices: (principal, filters) => listOverdueSalesInvoices(db, principal, filters),
    listSalesClients: (principal) => listSalesClients(db, principal),
    getFinanceProfitabilityReport: (principal, filters) => getFinanceProfitabilityReport(db, principal, filters),
    renderSalesInvoicePdf: (principal, invoiceId, version) => renderSalesInvoicePdf(db, principal, invoiceId, version),
    getSalesInvoiceDocument: (principal, invoiceId, version) => getSalesInvoiceDocument(db, principal, invoiceId, version),
    listSalesInvoiceVersions: (principal, invoiceId) => listSalesInvoiceVersions(db, principal, invoiceId),
    recordManualInvoiceResend: (principal, invoiceId) => recordManualInvoiceResend(db, principal, invoiceId),
    listWorkshopExtraCosts: (principal, filters) => listWorkshopExtraCosts(db, principal, filters),
    listWorkerOrders: (principal) => listWorkerOrders(db, principal),
    listWorkshopOrdersAdmin: (principal, filters) => listWorkshopOrdersAdmin(db, principal, filters),
    getDashboardOverview: (principal) => getDashboardOverview(db, principal),
    listSalesInvoicesOverview: (principal, filters) => listSalesInvoicesOverview(db, principal, filters),
    listQuotationsOverview: (principal, filters) => listQuotationsOverview(db, principal, filters),
    listPayrollOverview: (principal) => listPayrollOverview(db, principal),
    getPayrollRunReport: (principal, runId) => getPayrollRunReport(db, principal, runId),
    renderPayrollRunPdf: (principal, runId) => renderPayrollRunPdf(db, principal, runId),
    exportPayrollRunExcel: (principal, runId) => exportPayrollRunExcel(db, principal, runId),
    getPayrollPayslip: (principal, employeeId, month) => getPayrollPayslip(db, principal, employeeId, month),
    renderPayrollPayslipPdf: (principal, employeeId, month) => renderPayrollPayslipPdf(db, principal, employeeId, month),
    exportPayrollPayslipExcel: (principal, employeeId, month) => exportPayrollPayslipExcel(db, principal, employeeId, month),
    getPayrollEmployeeFile: (principal, employeeId) => getPayrollEmployeeFile(db, principal, employeeId),
    getPayrollCostCenterReport: (principal, filters) => getPayrollCostCenterReport(db, principal, filters),
    renderPayrollCostCenterPdf: (principal, filters) => renderPayrollCostCenterPdf(db, principal, filters),
    exportPayrollCostCenterExcel: (principal, filters) => exportPayrollCostCenterExcel(db, principal, filters),
    getTreasuryOverview: (principal, filters) => getTreasuryOverview(db, principal, filters),
    getSystemHealthCenter: (principal) => getSystemHealthCenter(db, principal),
    getEmergencyStatus: (principal) => {
      if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
      return emergencyRuntime.getStatus();
    },
    registerEmergencyHeartbeat: (principal, input) => {
      if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
      return emergencyRuntime.registerHeartbeat({
        deviceId: input?.deviceId || principal.deviceId || 'unknown',
        platform: input?.platform === 'windows' ? 'windows' : 'android',
        role: principal.roleCode || principal.role || input?.role || 'rep',
        approved: principal.deviceApproved !== false,
        priority: input?.priority,
        host: input?.host,
        port: input?.port,
        currentEpoch: input?.currentEpoch
      });
    },
    planEmergencyReconciliation: (principal, input) => {
      if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
      const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
      if (!perms.has('users.manage') && !perms.has('conflicts.manage')) {
        throw new DomainError('FORBIDDEN', 403, 'تخطيط المصالحة متاح للإدارة فقط.');
      }
      const versions = new Map(Object.entries(input?.serverEntityVersions ?? {}));
      return emergencyRuntime.planReconciliation(input?.localOperations ?? [], input?.knownServerOperationIds ?? [], versions);
    },
    ...fileApi,
    previewUnlinkedFileRecords: (principal, limit) => previewUnlinkedFileRecords(db, principal, limit),
    listPendingFileContentReviews: (principal, limit) => listPendingFileContentReviews(db, principal, limit),
    reviewPendingFileContent: (principal, fileId) => reviewPendingFileContent(db, principal, fileStore, contentScanner, fileId),
    dispatchOperations
  });
}



