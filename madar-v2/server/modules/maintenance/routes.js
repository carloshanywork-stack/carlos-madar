import { db } from '../../database/connection.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { Router } from 'express';
import {
  addMaintenanceCardNeon,
  archiveMaintenanceCardNeon,
  archiveMaintenanceOrderNeon,
  createMachineNeon,
  createMaintenanceActionTypeNeon,
  createMaintenanceOrderNeon,
  createMaintenanceReasonCategoryNeon,
  createMaintenanceReasonNeon,
  deactivateMachineNeon,
  deactivateMaintenanceReasonNeon,
  deleteCardPhotoNeon,
  deleteMaintenanceCardNeon,
  deleteMaintenanceOrderNeon,
  decommissionMaintenanceMachineWithoutCardNeon,
  getMaintenanceOrderNeon,
  getMaintenancePhotoTagTargetsNeon,
  getMaintenancePhotoNeon,
  getMaintenanceUnmatchedPhotoNeon,
  listArchivedMaintenanceCardsNeon,
  listAreasNeon,
  listMachinesNeon,
  listMaintenanceActionTypesNeon,
  listMaintenanceOrdersNeon,
  listMaintenanceReasonCategoriesNeon,
  listMaintenanceReasonsNeon,
  listMaintenanceRepresentativesNeon,
  populateMaintenanceOrderAreaNeon,
  replaceMaintenanceOrderRepresentativesNeon,
  restoreCardPhotoDeletionNeon,
  rotateMaintenanceCardPhotoNeon,
  retagMaintenancePhotoNeon,
  resetMachineGeofenceLocationNeon,
  setMachineGeofenceLocationNeon,
  transitionMaintenanceToReviewNeon,
  updateMachineNeon,
  updateMaintenanceActionTypeNeon,
  updateMaintenanceCardNeon,
  updateMaintenanceReasonCategoryNeon,
  updateMaintenanceReasonNeon,
  uploadMaintenancePhotoNeon,
  unarchiveMaintenanceOrderNeon,
} from './neon-maintenance.js';
import {
  cancelMaintenanceCardFollowUpNeon,
  completeMaintenanceCardFollowUpNeon,
  createMaintenanceCardFollowUpNeon,
  listMaintenanceCardFollowUpsNeon,
  listMaintenanceFollowUpAssigneesNeon,
  reopenMaintenanceCardFollowUpNeon,
  updateMaintenanceCardFollowUpNeon,
} from './neon-follow-ups.js';
import { setOrderArchiveMonth, setOrderArchiveMonthNeon } from '../archive-period.js';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { allowOnlyKeys, asyncHandler, HttpError, requireObject, requireText } from '../http.js';
import { diskUpload, memoryUpload } from '../upload.js';
import { requestActorId } from '../actor.js';
import { requireFinanceOrAdmin, requireWarehouseMutationAccess } from '../auth/authorization.js';
import { publishOperationsEvent } from '../operations-events.js';
import { getMaintenanceThumbnail, getMaintenancePhotoVariant, computePhotoETag } from './thumbnails.js';
import { applyPhotoRotation } from './photo-images.js';
import { getMachineCorrectionCodeCandidatesNeon, getMachineCorrectionEvidenceNeon,
  listMachineCorrectionRequestsNeon, resolveMachineCorrectionNeon } from '../rep/neon-machine-corrections.js';
import { disburseMaintenanceCustodyNeon, issueMaintenanceConsumableNeon,
  returnMaintenanceConsumableNeon } from './neon-consumables.js';
import { clearMachineMaintenanceNotesNeon, getAreaMaintenanceNotesNeon,
  getMachineNotesHistoryNeon, recordMachineNoteNeon } from './neon-maintenance-notes.js';
import { getMachineLatestPhotosNeon, getMachineMapNeon } from './neon-machine-map.js';
import { commitCibSitesImportNeon, linkCibSiteToMachineNeon, previewCibSitesImportNeon } from './neon-cib-sites.js';
import { getMachineOrCardRouteNeon } from './neon-machine-route.js';
import { getMaintenanceAnalysisRecordsNeon, getMaintenanceAreaAnalysisNeon } from './neon-analysis.js';
import { listCloudStorageDirectories } from './cloud-storage-explorer.js';
import { importMachinesNeon } from './neon-machine-import.js';
import {
  cancelMaintenanceCardFollowUp,
  completeMaintenanceCardFollowUp,
  createMaintenanceCardFollowUp,
  decorateMaintenanceCardFollowUps,
  listMaintenanceCardFollowUps,
  listMaintenanceFollowUpAssignees,
  reopenMaintenanceCardFollowUp,
  updateMaintenanceCardFollowUp,
} from './follow-ups.js';
import { ensureStorageDirectory, listStorageDirectories, removeStorageFile } from '../storage.js';
import {
  buildMaintenanceArchivePrintData,
  downloadReport,
  exportMaintenancePptx,
  exportMaintenanceReport,
  getCompletedExportReport,
  getExportProgress,
} from './export.js';
import {
  buildMaintenanceArchivePrintDataNeon,
  downloadMaintenanceExportNeon,
  exportMaintenancePptxNeon,
  exportMaintenanceReportNeon,
  getMaintenanceExportProgressNeon,
} from './neon-export.js';
import {
  bindUnmatchedMaintenanceFolderNeon,
  deleteUnmatchedMaintenanceFolderNeon,
  getMaintenanceTripProgressNeon,
  importMaintenanceServerFolderNeon,
  processMaintenanceTripFolderNeon,
} from './neon-trip-folders.js';
import { buildMaintenanceAnalysisWorkbook, getMaintenanceAreaAnalysis } from './analysis.js';
import { buildAreaMaintenanceNotesWorkbook, getAreaMaintenanceNotes } from './area-notes.js';
import {
  addMaintenanceCard,
  archiveMaintenanceCard,
  archiveMaintenanceOrder,
  listArchivedMaintenanceCards,
  beginMaintenanceTripProgress,
  bindUnmatchedMaintenanceFolder,
  clearMachineMaintenanceNotes,
  createMachine,
  createMaintenanceReason,
  createMaintenanceReasonCategory,
  createMaintenanceActionType,
  createMaintenanceOrder,
  createTestMockMaintenanceOrder,
  purgeTestMockMaintenanceOrder,
  purgeTestMockMaintenanceMachine,
  deactivateMachine,
  deactivateMaintenanceReason,
  deleteMaintenanceReasonPermanently,
  deleteMaintenanceCard,
  deleteCardPhoto,
  restoreCardPhotoDeletion,
  deleteMaintenanceOrder,
  deleteUnmatchedMaintenanceFolder,
  decommissionMaintenanceMachineWithoutCard,
  disburseMaintenanceCustody,
  failMaintenanceTripProgress,
  getMaintenanceOrder,
  getMaintenanceTripProgress,
  getMachineCorrectionEvidence,
  getMachineCorrectionCodeCandidates,
  getMachineCorrectionRequests,
  getMachineNotesHistory,
  getMachineMap,
  getMachineLatestPhotos,
  previewCibSitesImport,
  commitCibSitesImport,
  linkCibSiteToMachine,
  getMachineOrCardRoute,
  getMaintenancePhotoTagTargets,
  getMaintenancePhotoDetails,
  getUnmatchedMaintenancePhoto,
  importMachines,
  importMaintenanceServerFolder,
  listAreas,
  listMachines,
  listMaintenanceRepresentatives,
  listMaintenanceReasons,
  listMaintenanceReasonCategories,
  listMaintenanceActionTypes,
  listMaintenanceOrders,
  retagMaintenancePhoto,
  populateMaintenanceOrderArea,
  replaceMaintenanceOrderRepresentatives,
  rotateMaintenanceCardPhoto,
  setMachineGeofenceLocation,
  resetMachineGeofenceLocation,
  recordMachineNote,
  resolveMachineCorrection,
  processMaintenanceTripFolder,
  previewMachineImport,
  transitionMaintenanceToReview,
  updateMaintenanceCard,
  updateMaintenanceReason,
  updateMaintenanceReasonCategory,
  updateMaintenanceActionType,
  updateMachine,
  unarchiveMaintenanceOrder,
  uploadMaintenancePhoto,
  issueMaintenanceConsumable,
  returnMaintenanceConsumable,
} from './service.js';

const router = Router();
// Durable maintenance invalidation is enqueued by database triggers in each mutation transaction.
const NO_CACHE_HEADERS = {
  'Cache-Control': 'private, no-cache, no-store, must-revalidate, max-age=0',
  Pragma: 'no-cache', Expires: '0',
};
const photoUpload = memoryUpload({
  maxBytes: 25 * 1024 * 1024,
  extensions: ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'],
}).single('photo');
const machineImportUpload = memoryUpload({ maxBytes: 50 * 1024 * 1024, extensions: ['.xlsx', '.xls', '.csv'] }).single('file');
const tripFolderDiskUpload = diskUpload({
  maxBytes: 20 * 1024 * 1024 * 1024,
  extensions: ['.zip'],
  destination: () => ensureStorageDirectory('.incoming'),
}).single('file');
const tripFolderMemoryUpload = memoryUpload({ maxBytes: 4 * 1024 * 1024, extensions: ['.zip'] }).single('file');

function receiveTripFolderUpload(req, res, next) {
  if (isNeonEnabled()) {
    tripFolderMemoryUpload(req, res, next);
    return;
  }
  try {
    beginMaintenanceTripProgress(req.params.id);
    tripFolderDiskUpload(req, res, (error) => {
      if (error) failMaintenanceTripProgress(req.params.id, 'تعذر استلام ملف الرحلة.');
      next(error);
    });
  } catch (error) {
    next(error);
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role)) {
      res.status(403).json({
        error: roles.length === 1 && roles[0] === 'admin'
          ? 'Administrator access is required.'
          : 'You do not have permission to perform this maintenance action.',
      });
      return;
    }
    next();
  };
}

function requireAdminOrOperations(req, res, next) {
  if (!['admin', 'operations'].includes(req.user?.role)) {
    res.status(403).json({ error: 'Administrator or Operations access is required.' });
    return;
  }
  next();
}

function explorerPath(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > 1024 || value.includes('\\') || value.includes('\0')) {
    throw new HttpError(400, 'Invalid Areas folder path.');
  }
  const segments = value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.') || segment.includes(':'))) {
    throw new HttpError(400, 'Invalid Areas folder path.');
  }
  return segments.join('/');
}

router.get('/areas', asyncHandler(async (_req, res) => {
  res.json(isNeonEnabled() ? await listAreasNeon() : listAreas());
}));

router.get('/area-notes/export.xlsx', asyncHandler(async (req, res) => {
  const onlyNotesParameter = req.query.onlyNotes;
  const allMachinesParameter = req.query.allMachines;
  const historyMode = req.query.historyMode ?? 'latest';
  if (onlyNotesParameter !== undefined && !['true', 'false'].includes(onlyNotesParameter)) {
    throw new HttpError(400, 'onlyNotes must be true or false.');
  }
  if (allMachinesParameter !== undefined && !['true', 'false'].includes(allMachinesParameter)) {
    throw new HttpError(400, 'allMachines must be true or false.');
  }
  if (!['latest', 'all'].includes(historyMode)) {
    throw new HttpError(400, 'historyMode must be latest or all.');
  }
  const onlyNotes = allMachinesParameter === 'true'
    ? false
    : onlyNotesParameter === undefined || onlyNotesParameter === 'true';
  const workbookInput = {
    area: req.query.area,
    machineId: req.query.machineId,
    onlyNotes,
    historyMode,
  };
  const workbook = isNeonEnabled()
    ? await buildAreaMaintenanceNotesWorkbook(workbookInput, undefined, {
      groups: await getAreaMaintenanceNotesNeon(workbookInput),
      getMachineNotesHistory: getMachineNotesHistoryNeon,
    })
    : await buildAreaMaintenanceNotesWorkbook(workbookInput);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="Madar-Area-Maintenance.xlsx"',
    'Cache-Control': 'private, no-store',
  }).send(workbook);
}));

router.get('/area-notes', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getAreaMaintenanceNotesNeon(req.query) : getAreaMaintenanceNotes(req.query));
}));

router.get('/storage-explorer', asyncHandler(async (req, res) => {
  const currentPath = explorerPath(req.query.path);
  const storagePath = currentPath ? `Areas/${currentPath}` : 'Areas';
  let directories;
  if (isNeonEnabled()) {
    directories = await listCloudStorageDirectories(storagePath);
  } else {
    try {
      directories = await listStorageDirectories(storagePath, { photoExtensions: ['.jpg', '.jpeg', '.png'] });
    } catch (error) {
      if (currentPath || error.status !== 404) throw error;
      directories = [];
    }
  }

  const breadcrumbs = [{ name: 'Areas', path: '' }];
  let breadcrumbPath = '';
  for (const segment of currentPath ? currentPath.split('/') : []) {
    breadcrumbPath = breadcrumbPath ? `${breadcrumbPath}/${segment}` : segment;
    breadcrumbs.push({ name: segment, path: breadcrumbPath });
  }
  const folders = directories.map((directory) => {
    const folderPath = currentPath ? `${currentPath}/${directory.name}` : directory.name;
    return {
      ...directory,
      path: folderPath,
      fullStoragePath: `Areas/${folderPath}`,
    };
  });

  res.json({ currentPath, breadcrumbs, folders });
}));

router.get('/machines', asyncHandler(async (req, res) => {
  if (req.query.locationStatus === 'pending_correction' && req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Administrator access is required.' });
    return;
  }
  const params = {
    area: req.query.area,
    search: req.query.search ?? req.query.q,
    page: req.query.page,
    limit: req.query.limit,
    locationStatus: req.query.locationStatus ?? 'all',
  };
  const directory = isNeonEnabled() ? await listMachinesNeon(params) : listMachines(params);
  if (req.user?.role !== 'admin') {
    directory.machines = directory.machines.map(({ pending_correction_count: _pendingCount, ...machine }) => machine);
  }
  res.json(directory);
}));

router.get('/machines/map', requireRole('admin'), asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  const input = {
    area: req.query.area,
    search: req.query.search ?? req.query.q,
    locationStatus: req.query.locationStatus ?? 'all',
    clientCode: req.query.clientCode,
    clientId: req.query.clientId,
  };
  res.json(isNeonEnabled() ? await getMachineMapNeon(input) : getMachineMap(input));
}));

router.get('/machines/:id/latest-photos', requireRole('admin', 'operations', 'supervisor'), asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json(isNeonEnabled() ? await getMachineLatestPhotosNeon(req.params.id) : getMachineLatestPhotos(req.params.id));
}));

router.post('/cib-sites/import-preview', requireRole('admin'), (req, res, next) => {
  machineImportUpload(req, res, async (uploadError) => {
    if (uploadError) { next(uploadError); return; }
    try {
      if (!req.file?.buffer) throw new HttpError(400, 'ارفع ملف CSV أو Excel أولاً.');
      const options = { source: req.body?.source || 'cib_official' };
      res.json(isNeonEnabled()
        ? await previewCibSitesImportNeon(req.file.buffer, options)
        : previewCibSitesImport(req.file.buffer, options));
    } catch (error) {
      next(error);
    }
  });
});

router.post('/cib-sites/import', requireRole('admin'), asyncHandler(async (req, res) => {
  const options = {
      source: req.body?.source || 'cib_official',
      actorId: requestActorId(req),
  };
  res.json(isNeonEnabled()
    ? await commitCibSitesImportNeon(req.body?.rows, options)
    : commitCibSitesImport(req.body?.rows, options));
}));

router.post('/cib-sites/:siteId/link', requireRole('admin'), asyncHandler(async (req, res) => {
  const siteId = req.params.siteId;
  const machineId = req.body?.machineId;
  const matchMethod = req.body?.matchMethod || 'manual';
  res.json(isNeonEnabled()
    ? await linkCibSiteToMachineNeon(siteId, machineId, matchMethod, requestActorId(req))
    : linkCibSiteToMachine(siteId, machineId, matchMethod, requestActorId(req)));
}));

router.get('/machines/:id/route', asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  const input = { machineId: req.params.id, repId: req.query.repId, dutySessionId: req.query.dutySessionId,
    from: req.query.from, to: req.query.to, visitId: req.query.visitId };
  const route = isNeonEnabled() ? await getMachineOrCardRouteNeon(input) : getMachineOrCardRoute(input);
  if (req.user?.role === 'rep' && route.context.representativeId && route.context.representativeId !== req.user.id) {
    res.status(403).json({ error: 'Representatives can only access their own route history.' });
    return;
  }
  res.json(route);
}));

router.get('/orders/:orderId/cards/:cardId/route', asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  const input = { orderId: req.params.orderId, cardId: req.params.cardId, repId: req.query.repId,
    dutySessionId: req.query.dutySessionId, from: req.query.from, to: req.query.to, visitId: req.query.visitId };
  const route = isNeonEnabled() ? await getMachineOrCardRouteNeon(input) : getMachineOrCardRoute(input);
  if (req.user?.role === 'rep' && route.context.representativeId && route.context.representativeId !== req.user.id) {
    res.status(403).json({ error: 'Representatives can only access their own route history.' });
    return;
  }
  res.json(route);
}));

router.get('/machine-corrections', requireRole('admin'), asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json({ success: true, corrections: isNeonEnabled()
    ? await listMachineCorrectionRequestsNeon({ status: req.query.status ?? 'pending' })
    : getMachineCorrectionRequests({ status: req.query.status ?? 'pending' }) });
}));

router.get('/machine-corrections/:id/candidates', requireRole('admin'), asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json(isNeonEnabled()
    ? await getMachineCorrectionCodeCandidatesNeon(req.params.id, req.query.code)
    : getMachineCorrectionCodeCandidates(req.params.id, req.query.code));
}));

router.get('/machine-corrections/:id/evidence', requireRole('admin'), asyncHandler(async (req, res) => {
  const evidence = isNeonEnabled()
    ? await getMachineCorrectionEvidenceNeon(req.params.id)
    : getMachineCorrectionEvidence(req.params.id);
  res.set({
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': evidence.contentType,
  }).status(200).send(evidence.data);
}));

router.patch('/machine-corrections/:id/review', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await resolveMachineCorrectionNeon(req.params.id, req.body, requestActorId(req))
    : await resolveMachineCorrection(req.params.id, req.body, requestActorId(req)));
}));

router.get('/representatives', requireRole('admin'), asyncHandler(async (_req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json(isNeonEnabled() ? await listMaintenanceRepresentativesNeon() : listMaintenanceRepresentatives());
}));

router.post('/machines/import/preview', requireAdminOrOperations, machineImportUpload, (req, res, next) => {
  try { res.json(previewMachineImport(req.file)); }
  catch (error) { next(error); }
});

router.post('/machines/import', requireAdminOrOperations, machineImportUpload, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await importMachinesNeon(req.file, requestActorId(req))
    : await importMachines(req.file, requestActorId(req)));
}));

router.post('/machines', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await createMachineNeon(req.body, requestActorId(req))
    : await createMachine(req.body, requestActorId(req));
  res.status(201).json(created);
}));

router.patch('/machines/:id', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const updated = isNeonEnabled()
    ? await updateMachineNeon(req.params.id, req.body, requestActorId(req))
    : await updateMachine(req.params.id, req.body, requestActorId(req));
  res.json(updated);
}));

router.patch('/machines/:id/geofence', requireRole('admin'), asyncHandler(async (req, res) => {
  const updated = isNeonEnabled()
    ? await setMachineGeofenceLocationNeon(req.params.id, req.body, requestActorId(req))
    : setMachineGeofenceLocation(req.params.id, req.body, requestActorId(req));
  res.json(updated);
}));

router.post('/machines/:id/reset-location', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const machine = isNeonEnabled()
    ? await resetMachineGeofenceLocationNeon(req.params.id, requestActorId(req))
    : resetMachineGeofenceLocation(req.params.id, requestActorId(req));
  publishOperationsEvent('rep.machine.location-reset', { machineId: machine.id });
  res.json({ success: true, machine });
}));

router.delete('/machines/:id', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await deactivateMachineNeon(req.params.id, requestActorId(req))
    : deactivateMachine(req.params.id, requestActorId(req));
  res.json(result);
}));

router.delete('/machines/:id/test-mock', requireRole('admin'), asyncHandler(async (req, res) => {
  if (isNeonEnabled()) throw new HttpError(404, 'Test-mock machines are available only with the local SQLite runtime.');
  res.json(await purgeTestMockMaintenanceMachine(req.params.id, requestActorId(req)));
}));

router.delete('/machines/:id/maintenance-note', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await clearMachineMaintenanceNotesNeon(req.params.id, requestActorId(req))
    : clearMachineMaintenanceNotes(req.params.id, requestActorId(req)));
}));

router.put('/machines/:id/maintenance-note', requireRole('admin'), asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['notes']);
  const note = requireText(body.notes, 'notes', { maxLength: 2000 });
  res.json(isNeonEnabled()
    ? await recordMachineNoteNeon({ machineId: req.params.id, note, actorId: requestActorId(req) })
    : recordMachineNote({ machineId: req.params.id, note, actorId: requestActorId(req) }));
}));

router.put('/areas/notes', requireRole('admin'), asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['machineId', 'notes']);
  const note = requireText(body.notes, 'notes', { maxLength: 2000 });
  res.json(isNeonEnabled()
    ? await recordMachineNoteNeon({ machineId: body.machineId, note, actorId: requestActorId(req) })
    : recordMachineNote({ machineId: body.machineId, note, actorId: requestActorId(req) }));
}));

router.get('/machines/:id/notes-history', asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json(isNeonEnabled()
    ? await getMachineNotesHistoryNeon(req.params.id)
    : getMachineNotesHistory(req.params.id));
}));

router.get('/reasons', asyncHandler(async (req, res) => {
  const includeInactive = req.query.includeInactive;
  if (includeInactive !== undefined && !['true', 'false', '1', '0'].includes(includeInactive)) {
    throw new HttpError(400, 'includeInactive must be true or false.');
  }
  const flag = includeInactive === 'true' || includeInactive === '1';
  res.json(isNeonEnabled() ? await listMaintenanceReasonsNeon({ includeInactive: flag }) : listMaintenanceReasons({ includeInactive: flag }));
}));
router.get('/reasons/categories', asyncHandler(async (req, res) => {
  const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
  res.json(isNeonEnabled() ? await listMaintenanceReasonCategoriesNeon({ includeInactive }) : listMaintenanceReasonCategories({ includeInactive }));
}));
router.post('/reasons/categories', requireRole('admin'), asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled() ? await createMaintenanceReasonCategoryNeon(req.body, requestActorId(req)) : createMaintenanceReasonCategory(req.body, requestActorId(req)));
}));
router.patch('/reasons/categories/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await updateMaintenanceReasonCategoryNeon(req.params.id, req.body, requestActorId(req)) : updateMaintenanceReasonCategory(req.params.id, req.body, requestActorId(req)));
}));
router.get('/reasons/actions', asyncHandler(async (req, res) => {
  const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
  res.json(isNeonEnabled() ? await listMaintenanceActionTypesNeon({ includeInactive }) : listMaintenanceActionTypes({ includeInactive }));
}));
router.post('/reasons/actions', requireRole('admin'), asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled() ? await createMaintenanceActionTypeNeon(req.body, requestActorId(req)) : createMaintenanceActionType(req.body, requestActorId(req)));
}));
router.patch('/reasons/actions/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await updateMaintenanceActionTypeNeon(req.params.id, req.body, requestActorId(req)) : updateMaintenanceActionType(req.params.id, req.body, requestActorId(req)));
}));
router.post('/reasons', requireRole('admin'), asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled() ? await createMaintenanceReasonNeon(req.body, requestActorId(req)) : createMaintenanceReason(req.body, requestActorId(req)));
}));
router.patch('/reasons/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await updateMaintenanceReasonNeon(req.params.id, req.body, requestActorId(req)) : updateMaintenanceReason(req.params.id, req.body, requestActorId(req)));
}));
router.delete('/reasons/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  const permanentFlag = req.query.permanent;
  const forceFlag = req.query.force;
  if (permanentFlag !== undefined && !['true', 'false', '1', '0'].includes(String(permanentFlag))) {
    throw new HttpError(400, 'permanent must be true or false.');
  }
  if (forceFlag !== undefined && !['true', 'false', '1', '0'].includes(String(forceFlag))) {
    throw new HttpError(400, 'force must be true or false.');
  }
  const permanent = permanentFlag === 'true' || permanentFlag === '1';
  const force = forceFlag === 'true' || forceFlag === '1';
  if (isNeonEnabled()) {
    res.json(await deactivateMaintenanceReasonNeon(req.params.id, requestActorId(req)));
    return;
  }
  if (permanent) {
    res.json(deleteMaintenanceReasonPermanently(req.params.id, { force }, requestActorId(req)));
    return;
  }
  res.json(deactivateMaintenanceReason(req.params.id, requestActorId(req)));
}));

router.get('/analysis/areas', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getMaintenanceAreaAnalysisNeon(req.query) : getMaintenanceAreaAnalysis(req.query));
}));
router.get('/analysis/export.xlsx', asyncHandler(async (req, res) => {
  // The legacy flag is ignored: reportable inspection-line notes are always
  // included, while private card notes and follow-ups are never exported.
  const options = isNeonEnabled() ? { records: await getMaintenanceAnalysisRecordsNeon(req.query) } : {};
  const workbook = buildMaintenanceAnalysisWorkbook(req.query, undefined, options);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="Madar-Maintenance-Analysis.xlsx"',
    'Cache-Control': 'private, no-store',
  }).send(workbook);
}));

router.get('/orders', asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  const orders = isNeonEnabled()
    ? await listMaintenanceOrdersNeon(req.query.status, undefined, { month: req.query.month })
    : listMaintenanceOrders(req.query.status, undefined, { month: req.query.month });
  res.json(orders);
}));

router.post('/orders', requireAdminOrOperations, asyncHandler(async (req, res) => {
  if (req.body?.repUserIds !== undefined && req.user?.role !== 'admin') {
    throw new HttpError(403, 'Only administrators may assign field representatives to an order.');
  }
  const order = isNeonEnabled()
    ? await createMaintenanceOrderNeon(req.body, requestActorId(req))
    : createMaintenanceOrder(req.body, requestActorId(req));
  if (order.representatives?.length) {
    publishOperationsEvent('maintenance.order.assigned', {
      orderId: order.id,
      orderCode: order.order_code,
      areas: order.areas ?? [order.area].filter(Boolean),
      recipientUserIds: order.representatives.map((representative) => Number(representative.id)),
    });
  }
  res.status(201).json(order);
}));

router.post('/orders/test-mock', requireRole('admin'), (req, res, next) => {
  if (isNeonEnabled()) return next(new HttpError(404, 'Test-mock orders are available only with the local SQLite runtime.'));
  try {
    const order = createTestMockMaintenanceOrder(req.body, requestActorId(req));
    publishOperationsEvent('maintenance.order.assigned', {
      orderId: order.id,
      orderCode: order.order_code,
      areas: order.areas ?? [order.area].filter(Boolean),
      recipientUserIds: order.representatives.map((representative) => Number(representative.id)),
    });
    res.status(201).json(order);
  } catch (error) { next(error); }
});

router.put('/orders/:id/representatives', requireRole('admin'), asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await replaceMaintenanceOrderRepresentativesNeon(req.params.id, req.body, requestActorId(req))
    : replaceMaintenanceOrderRepresentatives(req.params.id, req.body, requestActorId(req));
  const order = isNeonEnabled() ? await getMaintenanceOrderNeon(req.params.id) : getMaintenanceOrder(req.params.id);
  if (result.notifyRepUserIds.length) {
    publishOperationsEvent('maintenance.order.assigned', {
      orderId: order.id,
      orderCode: order.order_code,
      areas: order.areas ?? [order.area].filter(Boolean),
      assignedUserIds: result.assignedRepUserIds,
      previousUserIds: result.previousRepUserIds,
      recipientUserIds: result.notifyRepUserIds,
    });
  }
  res.json({ representatives: result.representatives });
}));

router.delete('/orders/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await deleteMaintenanceOrderNeon(req.params.id, requestActorId(req)) : await deleteMaintenanceOrder(req.params.id, requestActorId(req)));
}));

router.delete('/orders/:id/test-mock', requireRole('admin'), asyncHandler(async (req, res) => {
  if (isNeonEnabled()) throw new HttpError(404, 'Test-mock orders are available only with the local SQLite runtime.');
  res.json(await purgeTestMockMaintenanceOrder(req.params.id, requestActorId(req)));
}));

router.post('/orders/:id/unarchive', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await unarchiveMaintenanceOrderNeon(req.params.id, requestActorId(req))
    : unarchiveMaintenanceOrder(req.params.id, requestActorId(req)));
}));

router.post('/orders/:id/cards', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const card = isNeonEnabled()
    ? await addMaintenanceCardNeon(req.params.id, req.body, requestActorId(req))
    : addMaintenanceCard(req.params.id, req.body, requestActorId(req));
  res.status(201).json(card);
}));

router.delete('/orders/:id/cards/:cardId', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await deleteMaintenanceCardNeon(req.params.id, req.params.cardId, requestActorId(req))
    : await deleteMaintenanceCard(req.params.id, req.params.cardId, requestActorId(req));
  res.json(result);
}));

router.delete('/orders/:id/machines/:machineId', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await decommissionMaintenanceMachineWithoutCardNeon(req.params.id, req.params.machineId, requestActorId(req))
    : await decommissionMaintenanceMachineWithoutCard(req.params.id, req.params.machineId, requestActorId(req)));
}));

router.post('/orders/:id/populate-area', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await populateMaintenanceOrderAreaNeon(req.params.id, req.body, requestActorId(req))
    : populateMaintenanceOrderArea(req.params.id, req.body, requestActorId(req));
  res.json(result);
}));

router.post('/orders/:id/import-server-folder', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await importMaintenanceServerFolderNeon(req.params.id, req.body, requestActorId(req))
    : await importMaintenanceServerFolder(req.params.id, req.body, requestActorId(req)));
}));

router.get('/orders/:id/trip-progress', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getMaintenanceTripProgressNeon(req.params.id) : getMaintenanceTripProgress(req.params.id));
}));

router.post('/orders/:id/process-folder', requireAdminOrOperations, receiveTripFolderUpload, asyncHandler(async (req, res) => {
  try {
    const result = isNeonEnabled()
      ? await processMaintenanceTripFolderNeon(req.params.id, {
        folderPath: req.body?.folderPath,
        file: req.file,
      }, requestActorId(req))
      : await processMaintenanceTripFolder(req.params.id, {
      folderPath: req.body?.folderPath,
      file: req.file,
      }, requestActorId(req));
    res.json(result);
  } catch (error) {
    if (!isNeonEnabled()) failMaintenanceTripProgress(req.params.id);
    throw error;
  } finally {
    if (req.file?.path) await removeStorageFile(req.file.path);
  }
}));

router.post('/orders/:id/unmatched/:folderId/bind', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await bindUnmatchedMaintenanceFolderNeon(req.params.id, req.params.folderId, req.body, requestActorId(req))
    : await bindUnmatchedMaintenanceFolder(req.params.id, req.params.folderId, req.body, requestActorId(req)));
}));

router.delete('/orders/:id/unmatched/:folderId', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await deleteUnmatchedMaintenanceFolderNeon(req.params.id, req.params.folderId, requestActorId(req))
    : await deleteUnmatchedMaintenanceFolder(req.params.id, req.params.folderId, requestActorId(req)));
}));

router.get('/orders/:id/unmatched/:folderId/photos/:filename', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const photo = await getMaintenanceUnmatchedPhotoNeon(
      req.params.id, req.params.folderId, req.query.phase, req.params.filename,
    );
    if (req.headers['if-none-match'] === photo.etag) return res.status(304).end();
    res.set({
      'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      ETag: photo.etag,
      'Content-Type': photo.contentType,
      'X-Content-Type-Options': 'nosniff',
    }).send(photo.buffer);
    return;
  }
  const absolutePath = await getUnmatchedMaintenancePhoto(
    req.params.id,
    req.params.folderId,
    req.query.phase,
    req.params.filename,
  );
  const source = await stat(absolutePath);
  if (!source.isFile()) throw new HttpError(404, 'Photo was not found.');

  const etag = computePhotoETag(absolutePath, source, 0, 'original');
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  const type = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
  }[extname(req.params.filename).toLowerCase()] || 'image/jpeg';
  res.set({
    'Cache-Control': 'private, no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'ETag': etag,
    'Last-Modified': new Date(source.mtimeMs).toUTCString(),
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept',
  });
  res.send(await readFile(absolutePath));
}));

router.get('/export/pptx/progress', asyncHandler(async (req, res) => {
  const exportId = req.query.exportId;
  if (typeof exportId !== 'string' || !exportId.trim()) {
    throw new HttpError(400, 'exportId is required.');
  }
  res.set('Cache-Control', 'private, no-store');
  res.json(isNeonEnabled()
    ? await getMaintenanceExportProgressNeon(exportId.trim())
    : getExportProgress(exportId.trim()));
}));

router.get('/export/pptx/download/:exportId', asyncHandler(async (req, res) => {
  const report = isNeonEnabled()
    ? await downloadMaintenanceExportNeon(req.params.exportId)
    : getCompletedExportReport(req.params.exportId);
  if (!report) {
    throw new HttpError(404, 'انتهت صلاحية الملف أو لم يتم العثور عليه. يرجى إعادة محاولة التصدير.');
  }
  if (report.requiresTechnicalNotesAccess && !['admin', 'operations'].includes(req.user?.role)) {
    throw new HttpError(403, 'Administrator or Operations access is required to download this report.');
  }
  downloadReport(res, report);
}));

router.post('/export/archive-report-data', asyncHandler(async (req, res) => {
  const report = isNeonEnabled()
    ? await buildMaintenanceArchivePrintDataNeon(req.body)
    : buildMaintenanceArchivePrintData(req.body);
  res.set({ ...NO_CACHE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }).json(report);
}));

router.get('/export/pptx', asyncHandler(async (req, res) => {
  await (isNeonEnabled() ? exportMaintenancePptxNeon(req, res) : exportMaintenancePptx(req, res));
}));

router.post('/export/pptx', asyncHandler(async (req, res) => {
  await (isNeonEnabled() ? exportMaintenancePptxNeon(req, res) : exportMaintenancePptx(req, res));
}));

router.get('/orders/:id/export.pptx', asyncHandler(async (req, res) => {
  await (isNeonEnabled()
    ? exportMaintenanceReportNeon(req, res, 'pptx')
    : exportMaintenanceReport(req, res, 'pptx'));
}));
router.get('/orders/:id/export.docx', asyncHandler(async (req, res) => {
  await (isNeonEnabled()
    ? exportMaintenanceReportNeon(req, res, 'docx')
    : exportMaintenanceReport(req, res, 'docx'));
}));

router.post('/orders/:id/consumables/issue', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await issueMaintenanceConsumableNeon(req.params.id, req.body, requestActorId(req))
    : issueMaintenanceConsumable(req.params.id, req.body, requestActorId(req)));
}));
router.post('/orders/:id/consumables/return', requireWarehouseMutationAccess, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await returnMaintenanceConsumableNeon(req.params.id, req.body, requestActorId(req))
    : returnMaintenanceConsumable(req.params.id, req.body, requestActorId(req)));
}));

router.post('/orders/:id/custody-advance', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.status(201).json(isNeonEnabled()
    ? await disburseMaintenanceCustodyNeon(req.params.id, req.body, requestActorId(req))
    : disburseMaintenanceCustody(req.params.id, req.body, requestActorId(req)));
}));

router.post('/orders/:id/cards/:cardId/photos/move', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await retagMaintenancePhotoNeon(
    req.params.id,
    req.params.cardId,
    req.body,
    requestActorId(req),
  ) : await retagMaintenancePhoto(
    req.params.id,
    req.params.cardId,
    req.body,
    requestActorId(req),
  ));
}));

router.get('/orders/:id/photos/tag-targets', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json({ orders: isNeonEnabled() ? await getMaintenancePhotoTagTargetsNeon(req.params.id) : getMaintenancePhotoTagTargets(req.params.id) });
}));

router.post('/orders/:id/cards/:cardId/photos/rotate', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await rotateMaintenanceCardPhotoNeon(
    req.params.id,
    req.params.cardId,
    req.body,
    requestActorId(req),
  ) : await rotateMaintenanceCardPhoto(
    req.params.id,
    req.params.cardId,
    req.body,
    requestActorId(req),
  ));
}));

router.post('/photos/rotate', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['orderId', 'cardId', 'phase', 'filename', 'angle']);
  res.json(isNeonEnabled() ? await rotateMaintenanceCardPhotoNeon(
    body.orderId,
    body.cardId,
    { phase: body.phase, filename: body.filename, angle: body.angle },
    requestActorId(req),
  ) : await rotateMaintenanceCardPhoto(
    body.orderId,
    body.cardId,
    { phase: body.phase, filename: body.filename, angle: body.angle },
    requestActorId(req),
  ));
}));

router.post('/orders/:id/cards/:cardId/photos/undo', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const body = requireObject(req.body ?? {});
  allowOnlyKeys(body, ['deletionId']);
  res.json(isNeonEnabled() ? await restoreCardPhotoDeletionNeon(
    req.params.id,
    req.params.cardId,
    body.deletionId,
    requestActorId(req),
  ) : await restoreCardPhotoDeletion(
    req.params.id,
    req.params.cardId,
    body.deletionId,
    requestActorId(req),
  ));
}));
router.post('/orders/:id/cards/:cardId/photos/:phase', requireAdminOrOperations, photoUpload, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await uploadMaintenancePhotoNeon(req.params.id, req.params.cardId, req.params.phase, req.file, requestActorId(req))
    : await uploadMaintenancePhoto(req.params.id, req.params.cardId, req.params.phase, req.file, requestActorId(req));
  res.status(201).json(result);
}));

router.delete('/orders/:id/cards/:cardId/photos/:phase/:filename', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await deleteCardPhotoNeon(req.params.id, req.params.cardId, req.params.phase, req.params.filename, requestActorId(req))
    : await deleteCardPhoto(req.params.id, req.params.cardId, req.params.phase, req.params.filename, requestActorId(req));
  res.json(result);
}));
router.get('/orders/:id/cards/:cardId/photos/:phase/:filename', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const requestedVariant = String(req.query.size || req.query.variant || '').toLowerCase();
    const variant = ['thumb', 'preview', 'high'].includes(requestedVariant) ? requestedVariant : 'original';
    const photo = await getMaintenancePhotoNeon(req.params.id, req.params.cardId, req.params.phase, req.params.filename, { variant });
    if (req.headers['if-none-match'] === photo.etag) return res.status(304).end();
    res.set({
      'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      'ETag': photo.etag,
      'Content-Type': photo.contentType,
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(photo.buffer);
    return;
  }
  const photo = await getMaintenancePhotoDetails(
    req.params.id,
    req.params.cardId,
    req.params.phase,
    req.params.filename,
  );
  const source = await stat(photo.absolutePath);
  if (!source.isFile()) throw new HttpError(404, 'Photo was not found.');

  const requestedVariant = String(req.query.size || req.query.variant || '').toLowerCase();
  const isDerivedVariant = ['thumb', 'preview', 'high'].includes(requestedVariant) || (Number(requestedVariant) > 50 && Number(requestedVariant) <= 3840);
  const variant = isDerivedVariant ? requestedVariant : 'original';

  const etag = computePhotoETag(photo.absolutePath, source, photo.rotation, variant);
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  let content;
  let type;
  if (variant !== 'original') {
    content = await getMaintenancePhotoVariant(photo.absolutePath, photo.rotation, variant);
    type = 'image/webp';
  } else {
    type = photo.rotatedPath ? 'image/jpeg' : ({
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.heic': 'image/heic',
      '.heif': 'image/heif',
    }[extname(req.params.filename).toLowerCase()] || 'image/jpeg');
    content = await readFile(photo.absolutePath);
    if (photo.rotation) {
      content = await applyPhotoRotation(content, photo.rotation);
      type = 'image/jpeg';
    }
  }

  res.set({
    'Cache-Control': 'private, no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'ETag': etag,
    'Last-Modified': new Date(source.mtimeMs).toUTCString(),
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept',
  });
  res.send(content);
}));

router.get('/orders/:id/cards/:cardId/photos/:phase/:filename/thumbnail', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const photo = await getMaintenancePhotoNeon(req.params.id, req.params.cardId, req.params.phase, req.params.filename, { variant: 'thumb' });
    if (req.headers['if-none-match'] === photo.etag) return res.status(304).end();
    res.set({
      'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      'ETag': photo.etag,
      'Content-Type': photo.contentType,
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(photo.buffer);
    return;
  }
  const photo = await getMaintenancePhotoDetails(
    req.params.id,
    req.params.cardId,
    req.params.phase,
    req.params.filename,
  );
  const source = await stat(photo.absolutePath);
  if (!source.isFile()) throw new HttpError(404, 'Photo was not found.');

  const etag = computePhotoETag(photo.absolutePath, source, photo.rotation, 'thumb');
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  const thumbnail = await getMaintenanceThumbnail(photo.absolutePath, photo.rotation);
  res.set({
    'Cache-Control': 'private, no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'ETag': etag,
    'Last-Modified': new Date(source.mtimeMs).toUTCString(),
    'Content-Type': 'image/webp',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept',
  }).send(thumbnail);
}));

router.get('/follow-up-assignees', requireAdminOrOperations, asyncHandler(async (_req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json(isNeonEnabled() ? await listMaintenanceFollowUpAssigneesNeon() : listMaintenanceFollowUpAssignees());
}));

router.get('/orders/:orderId/cards/:cardId/follow-ups', asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  const opts = { actorId: requestActorId(req), role: req.user?.role };
  res.json(isNeonEnabled()
    ? await listMaintenanceCardFollowUpsNeon(req.params.orderId, req.params.cardId, opts)
    : listMaintenanceCardFollowUps(req.params.orderId, req.params.cardId, opts));
}));

router.post('/orders/:orderId/cards/:cardId/follow-ups', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const opts = { role: req.user?.role };
  const created = isNeonEnabled()
    ? await createMaintenanceCardFollowUpNeon(req.params.orderId, req.params.cardId, req.body, requestActorId(req), opts)
    : createMaintenanceCardFollowUp(req.params.orderId, req.params.cardId, req.body, requestActorId(req), opts);
  res.status(201).json(created);
}));

router.patch('/orders/:orderId/cards/:cardId/follow-ups/:followUpId', asyncHandler(async (req, res) => {
  const opts = { role: req.user?.role };
  const updated = isNeonEnabled()
    ? await updateMaintenanceCardFollowUpNeon(req.params.orderId, req.params.cardId, req.params.followUpId, req.body, requestActorId(req), opts)
    : updateMaintenanceCardFollowUp(req.params.orderId, req.params.cardId, req.params.followUpId, req.body, requestActorId(req), opts);
  res.json(updated);
}));

router.post('/orders/:orderId/cards/:cardId/follow-ups/:followUpId/complete', asyncHandler(async (req, res) => {
  const opts = { role: req.user?.role };
  const updated = isNeonEnabled()
    ? await completeMaintenanceCardFollowUpNeon(req.params.orderId, req.params.cardId, req.params.followUpId, requestActorId(req), opts)
    : completeMaintenanceCardFollowUp(req.params.orderId, req.params.cardId, req.params.followUpId, requestActorId(req), opts);
  res.json(updated);
}));

router.post('/orders/:orderId/cards/:cardId/follow-ups/:followUpId/reopen', asyncHandler(async (req, res) => {
  const opts = { role: req.user?.role };
  const updated = isNeonEnabled()
    ? await reopenMaintenanceCardFollowUpNeon(req.params.orderId, req.params.cardId, req.params.followUpId, requestActorId(req), opts)
    : reopenMaintenanceCardFollowUp(req.params.orderId, req.params.cardId, req.params.followUpId, requestActorId(req), opts);
  res.json(updated);
}));

router.post('/orders/:orderId/cards/:cardId/follow-ups/:followUpId/cancel', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const opts = { role: req.user?.role };
  const updated = isNeonEnabled()
    ? await cancelMaintenanceCardFollowUpNeon(req.params.orderId, req.params.cardId, req.params.followUpId, requestActorId(req), opts)
    : cancelMaintenanceCardFollowUp(req.params.orderId, req.params.cardId, req.params.followUpId, requestActorId(req), opts);
  res.json(updated);
}));

router.patch('/orders/:id/cards/:cardId', asyncHandler(async (req, res) => {
  if ((req.body?.reasonId !== undefined || req.body?.reasonIds !== undefined || req.body?.maintenanceLines !== undefined || req.body?.inspectionItems !== undefined)
    && !['admin', 'operations'].includes(req.user?.role)) {
    throw new HttpError(403, 'Administrator or Operations access is required to edit maintenance reasons.');
  }
  const updated = isNeonEnabled()
    ? await updateMaintenanceCardNeon(req.params.id, req.params.cardId, req.body, requestActorId(req))
    : await updateMaintenanceCard(req.params.id, req.params.cardId, req.body, requestActorId(req));
  res.json(updated);
}));

router.patch('/orders/:id/status', requireAdminOrOperations, asyncHandler(async (req, res) => {
  const updated = isNeonEnabled()
    ? await transitionMaintenanceToReviewNeon(req.params.id, requestActorId(req))
    : transitionMaintenanceToReview(req.params.id, requestActorId(req));
  res.json(updated);
}));

router.get('/archived-cards', asyncHandler(async (_req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json({ cards: isNeonEnabled() ? await listArchivedMaintenanceCardsNeon() : listArchivedMaintenanceCards() });
}));

router.post('/orders/:id/cards/:cardId/archive', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await archiveMaintenanceCardNeon(req.params.id, req.params.cardId, requestActorId(req))
    : archiveMaintenanceCard(req.params.id, req.params.cardId, requestActorId(req)));
}));

router.post('/orders/:id/archive', requireAdminOrOperations, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await archiveMaintenanceOrderNeon(req.params.id, req.body, requestActorId(req))
    : archiveMaintenanceOrder(req.params.id, req.body, requestActorId(req)));
}));

router.patch('/orders/:id/archive-month', requireRole('admin'), asyncHandler(async (req, res) => {
  res.json(isNeonEnabled()
    ? await setOrderArchiveMonthNeon('maintenance', req.params.id, req.body, requestActorId(req))
    : setOrderArchiveMonth('maintenance', req.params.id, req.body, requestActorId(req)));
}));

router.get('/orders/:id', asyncHandler(async (req, res) => {
  res.set(NO_CACHE_HEADERS);
  const order = isNeonEnabled()
    ? await getMaintenanceOrderNeon(req.params.id)
    : getMaintenanceOrder(req.params.id);
  const actorId = requestActorId(req);
  const cards = order.cards.map((card) => ({
    ...card,
    follow_ups: decorateMaintenanceCardFollowUps(card.follow_ups ?? [], {
      actorId,
      role: req.user?.role,
      orderStatus: order.status,
      cardArchivedAt: card.archived_at,
    }),
  }));
  res.json({
    ...order,
    cards,
    canAssignRepresentatives: req.user?.role === 'admin',
    canPurgeTestMock: req.user?.role === 'admin' && order.order_code.startsWith('MN-TEST-'),
    canDelete: req.user?.role === 'admin' && order.status === 'review',
    canEditReasons: ['admin', 'operations'].includes(req.user?.role)
      && (order.status !== 'archived' || req.user?.role === 'admin'),
    canManageMaintenanceCatalog: req.user?.role === 'admin',
    canManageFollowUps: ['admin', 'operations'].includes(req.user?.role)
      && (order.status !== 'archived' || req.user?.role === 'admin'),
    canRotatePhotos: ['admin', 'operations'].includes(req.user?.role)
      && (order.status !== 'archived' || req.user?.role === 'admin'),
  });
}));

export default router;
