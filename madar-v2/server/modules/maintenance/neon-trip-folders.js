import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deleteFromGDrive, downloadFromGDrive, getFromGDrive, getGDriveFileMetadata, isGDriveConfigured,
  listGDriveFolder, uploadToGDrive } from '../gdrive-storage.js';
import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, positiveId, requireObject, requireText } from '../http.js';
import { classifyMachinePhotos, matchMachineFolder, matchMachineFolderGroups, photoTimestamp,
  readTripZip, TRIP_PHOTO_EXTENSIONS } from './trip-folder.js';
import { getMaintenanceOrderNeon } from './neon-maintenance.js';
import { queueCardPhotoReviewNeon } from './neon-photo-review.js';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const MAX_TRIP_FOLDER_FILES = 50_000;
const MAX_TRIP_FOLDER_BYTES = 20 * 1024 * 1024 * 1024;
const MAX_TRIP_PHOTO_BYTES = 200 * 1024 * 1024;
const MAX_CARD_PHOTOS = 10_000;
const MAX_CLOUD_ZIP_BYTES = 4 * 1024 * 1024;
const MAX_CLOUD_ZIP_EXPANDED_BYTES = 350 * 1024 * 1024;
const progressTablePromises = new WeakMap();
const defaultStorage = {
  configured: isGDriveConfigured,
  listFolder: listGDriveFolder,
  getMetadata: getGDriveFileMetadata,
  async download(path) { return (await downloadFromGDrive(path)).buffer; },
  getStream: getFromGDrive,
  upload: uploadToGDrive,
  remove: deleteFromGDrive,
};

function parseJsonArray(value) {
  try {
    const parsed = Array.isArray(value) ? value : JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function orderAreas(value) {
  return [...new Set(String(value ?? '').split(/[،,]/).map((item) => item.trim()).filter(Boolean))];
}

function safeSegment(value) {
  const cleaned = String(value ?? '').normalize('NFKC').trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 120);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'Unknown folder';
}

function validFolderPath(value) {
  const path = requireText(value, 'folderPath', { maxLength: 1024 }).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const parts = path.split('/');
  if (!['Areas', 'Uploads'].includes(parts[0]) || parts.length < 2
    || parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.') || part.includes(':'))) {
    throw new HttpError(400, 'Choose a trip folder under Areas or Uploads.');
  }
  return parts.join('/');
}

async function ensureTripProgressTable(executor) {
  let promise = progressTablePromises.get(executor);
  if (!promise) {
    promise = executor.execute(`CREATE TABLE IF NOT EXISTS maintenance_trip_progress (
      order_id BIGINT PRIMARY KEY,
      progress_json JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    progressTablePromises.set(executor, promise);
    promise.catch(() => progressTablePromises.delete(executor));
  }
  await promise;
}

async function saveProgress(orderId, progress, executor) {
  await executor.execute(`INSERT INTO maintenance_trip_progress(order_id,progress_json,updated_at)
    VALUES($1,$2::jsonb,NOW()) ON CONFLICT(order_id) DO UPDATE SET
      progress_json=EXCLUDED.progress_json,updated_at=NOW()`, [orderId, JSON.stringify(progress)]);
}

export async function getMaintenanceTripProgressNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  await ensureTripProgressTable(executor);
  const row = await executor.queryOne('SELECT progress_json FROM maintenance_trip_progress WHERE order_id=$1', [id]);
  if (!row) return { percent: 0, processed: 0, total: 0, stage: 'جارٍ فحص المجلد وربط الصور...', active: false };
  if (row.progress_json && typeof row.progress_json === 'object') return row.progress_json;
  try { return JSON.parse(row.progress_json); } catch { return { percent: 0, processed: 0, total: 0, active: false }; }
}

async function listDrivePhotos(folderPath, storage, onProgress) {
  const metadata = await storage.getMetadata(folderPath);
  if (!metadata || metadata.mimeType !== FOLDER_MIME) throw new HttpError(404, 'Trip folder was not found in cloud storage.');
  const stack = [{ path: folderPath, relative: '' }];
  const photos = [];
  let scanned = 0;
  let totalBytes = 0;
  while (stack.length) {
    const directory = stack.pop();
    const children = await storage.listFolder(directory.path);
    for (const entry of children) {
      scanned += 1;
      if (scanned > MAX_TRIP_FOLDER_FILES) throw new HttpError(413, 'The trip folder contains too many files.');
      if (!entry.name || entry.name.startsWith('.') || entry.name.includes('/') || entry.name.includes('\\')) continue;
      const path = `${directory.path}/${entry.name}`;
      const relativePath = directory.relative ? `${directory.relative}/${entry.name}` : entry.name;
      if (entry.mimeType === FOLDER_MIME) {
        stack.push({ path, relative: relativePath });
        continue;
      }
      const extension = extname(entry.name).toLowerCase();
      if (!TRIP_PHOTO_EXTENSIONS.has(extension)) continue;
      if (Number(entry.size) > MAX_TRIP_PHOTO_BYTES) throw new HttpError(413, 'A trip photo exceeds the 200 MB processing limit.');
      totalBytes += Number(entry.size) || 0;
      if (totalBytes > MAX_TRIP_FOLDER_BYTES) throw new HttpError(413, 'The trip folder exceeds the 20 GB processing limit.');
      const parts = relativePath.split('/');
      if (parts.length < 2 || parts.some((part) => part.toLocaleLowerCase('en') === '.incoming')) continue;
      photos.push({
        relativePath,
        name: entry.name,
        machineRelativePath: parts.slice(1).join('/'),
        sourcePath: path,
        source: 'drive',
        modifiedAt: entry.modifiedTime ? new Date(entry.modifiedTime).getTime() : null,
        size: Number(entry.size) || 0,
      });
      onProgress?.({ scanned, photos: photos.length });
    }
  }
  return photos;
}

function zipFolderWrapper(files, machines) {
  const topFolders = new Set(files.map((file) => file.relativePath.split('/')[0]));
  if (topFolders.size !== 1) return null;
  const [wrapper] = topFolders;
  if (matchMachineFolder(wrapper, machines)) return null;
  const childNames = files.map((file) => file.relativePath.split('/')[1]).filter(Boolean);
  return childNames.some((name) => matchMachineFolder(name, machines)) ? wrapper : null;
}

function groupTripPhotos(files, wrapper = null) {
  const groups = new Map();
  for (const file of files) {
    const rawSegments = file.relativePath.split('/').filter(Boolean);
    const segments = wrapper && rawSegments[0] === wrapper ? rawSegments.slice(1) : rawSegments;
    if (segments.length < 2) continue;
    const folderName = segments[0];
    const photo = { ...file, name: segments.at(-1), machineRelativePath: segments.slice(1).join('/') };
    const photos = groups.get(folderName) ?? [];
    photos.push(photo);
    groups.set(folderName, photos);
  }
  return groups;
}

async function sourceBytes(photo, storage) {
  if (photo.source === 'drive') return storage.download(photo.sourcePath);
  return readFile(photo.sourceAbsolutePath);
}

async function prepareZip(file, onProgress) {
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) throw new HttpError(400, 'A trip ZIP file is required.');
  if (file.buffer.length > MAX_CLOUD_ZIP_BYTES) throw new HttpError(413, 'Cloud trip ZIP uploads are limited to 4 MB. Use the Google Drive folder picker for larger trips.');
  if (extname(file.originalname ?? '').toLowerCase() !== '.zip') throw new HttpError(400, 'Trip uploads must be ZIP files.');
  const directory = await mkdtemp(join(tmpdir(), 'madar-trip-'));
  const zipPath = join(directory, `${randomUUID()}.zip`);
  await writeFile(zipPath, file.buffer, { flag: 'wx' });
  try {
    const files = await readTripZip(zipPath, {
      tempDirectory: directory,
      maxUncompressedBytes: MAX_CLOUD_ZIP_EXPANDED_BYTES,
      maxFileBytes: MAX_TRIP_PHOTO_BYTES,
      onProgress,
    });
    return { directory, files, sourceName: String(file.originalname ?? 'trip.zip').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function processMaintenanceTripFolderNeon(orderId, input = {}, actorId = null, executor = pgExecutor,
  storage = defaultStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = input && typeof input === 'object' ? input : {};
  const folderPath = body.folderPath ? validFolderPath(body.folderPath) : null;
  const file = body.file ?? null;
  if (Boolean(file) === Boolean(folderPath)) throw new HttpError(400, 'Provide either one ZIP file or a cloud folder path.');
  if (!storage.configured()) throw new HttpError(503, 'Google Drive storage is not configured for maintenance photos.');
  await ensureTripProgressTable(executor);
  const order = await executor.queryOne(`SELECT work_order.*,client.code AS client_storage_code
    FROM maintenance_orders work_order JOIN clients client ON client.id=work_order.client_id
    WHERE work_order.id=$1 AND work_order.deleted_at IS NULL`, [id]);
  if (!order) throw new HttpError(404, 'Maintenance order was not found.');
  if (order.status !== 'in_progress') throw new HttpError(409, 'Trip photos can only be imported while the order is in progress.');
  const areas = orderAreas(order.area);
  if (!areas.length) throw new HttpError(400, 'Set at least one order area before importing a trip folder.');
  let temporaryDirectory = null;
  const writtenPaths = [];
  let lastProgressWrite = 0;
  const progress = async (values, force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressWrite < 500) return;
    lastProgressWrite = now;
    await saveProgress(id, { percent: Math.max(0, Math.min(100, Math.round(values.percent ?? 0))),
      processed: Number(values.processed ?? 0), total: Number(values.total ?? 0),
      stage: values.stage ?? 'جارٍ فحص المجلد وربط الصور...', active: values.active ?? true }, executor);
  };
  await progress({ percent: 2, stage: 'جارٍ تجهيز قائمة الماكينات ومصدر الرحلة...' }, true);
  try {
    const machineRows = await executor.query(`SELECT id,code,name_ar,name_en,area FROM machines
      WHERE active=1 AND deleted_at IS NULL AND lower(area)=ANY($1::text[])
      ORDER BY lower(area),lower(code),id`, [areas.map((area) => area.toLocaleLowerCase('ar-EG'))]);
    const machines = machineRows.map((machine) => ({ ...machine, id: Number(machine.id) }));
    let sourceName;
    let files;
    let wrapper = null;
    if (file) {
      const extraction = await prepareZip(file, (entry) => {
        const fraction = entry.totalFiles ? entry.processedFiles / entry.totalFiles : 0;
        void progress({ total: entry.totalFiles, processed: entry.processedFiles,
          percent: 3 + fraction * 42, stage: entry.stage }).catch(() => {});
      });
      temporaryDirectory = extraction.directory;
      files = extraction.files.map((photo) => ({ ...photo, source: 'zip' }));
      sourceName = extraction.sourceName;
      wrapper = zipFolderWrapper(files, machines);
    } else {
      sourceName = folderPath;
      files = await listDrivePhotos(folderPath, storage, (state) => {
        void progress({ processed: state.scanned, total: 0,
          percent: Math.min(22, 3 + Math.round(Math.log2(state.scanned + 1) * 3)),
          stage: `جارٍ فحص ملفات الرحلة (${state.scanned})...` }).catch(() => {});
      });
    }
    if (!files.length) throw new HttpError(400, 'No supported photos were found in the selected trip folder.');
    const folderGroups = groupTripPhotos(files, wrapper);
    if (!folderGroups.size) throw new HttpError(400, 'The trip folder must contain first-level machine subfolders.');
    const totalPhotos = [...folderGroups.values()].reduce((count, photos) => count + photos.length, 0);
    await progress({ total: totalPhotos, processed: 0, percent: 46, stage: 'جارٍ تصنيف الصور حسب الماكينة ومرحلة الصيانة...' }, true);
    const matches = new Map(matchMachineFolderGroups([...folderGroups.keys()], machines).map((result) => [result.folderName, result]));
    const matchedByMachine = new Map();
    const unmatchedPlans = [];
    const duplicateWarnings = [];
    let classifiedFiles = 0;
    for (const [folderName, photos] of folderGroups) {
      for (const photo of photos) {
        const bytes = await sourceBytes(photo, storage);
        photo.resolvedTimestamp = await photoTimestamp({ name: photo.name, buffer: bytes, modifiedAt: photo.modifiedAt });
      }
      const classified = await classifyMachinePhotos(photos, ({ processedFiles }) => {
        classifiedFiles += 1;
        void progress({ total: totalPhotos, processed: classifiedFiles,
          percent: 46 + (classifiedFiles / totalPhotos) * 25,
          stage: `جارٍ تصنيف صور المجلد ${folderName}...` }).catch(() => {});
      });
      const match = matches.get(folderName);
      const plan = { folderName, before: classified.before, after: classified.after };
      if (match?.machine) {
        matchedByMachine.set(Number(match.machine.id), { machine: match.machine, ...plan, folders: [folderName] });
      } else if (match?.duplicate) {
        unmatchedPlans.push({ ...plan, isDuplicate: true,
          duplicateOfFolder: match.duplicateOfFolder, duplicateMachineId: Number(match.duplicateMachine.id) });
        duplicateWarnings.push({ machineId: Number(match.duplicateMachine.id),
          machineName: match.duplicateMachine.name_ar || match.duplicateMachine.code,
          originalFolder: match.duplicateOfFolder, duplicateFolder: folderName });
      } else unmatchedPlans.push(plan);
    }
    const existingCards = await executor.query(`SELECT id,machine_id,before_photos_json,after_photos_json,status
      FROM maintenance_cards WHERE order_id=$1 AND deleted_at IS NULL`, [id]);
    const cardsByMachine = new Map(existingCards.map((card) => [Number(card.machine_id), card]));
    for (const [machineId, plan] of matchedByMachine) {
      const existing = cardsByMachine.get(machineId);
      if (parseJsonArray(existing?.before_photos_json).length + plan.before.length > MAX_CARD_PHOTOS
        || parseJsonArray(existing?.after_photos_json).length + plan.after.length > MAX_CARD_PHOTOS) {
        throw new HttpError(400, `A maintenance card may contain at most ${MAX_CARD_PHOTOS} photos in each phase.`);
      }
    }
    for (const plan of unmatchedPlans) {
      if (plan.before.length > MAX_CARD_PHOTOS || plan.after.length > MAX_CARD_PHOTOS)
        throw new HttpError(400, `An unmatched folder may contain at most ${MAX_CARD_PHOTOS} photos in each phase.`);
    }
    const plans = [];
    for (const plan of matchedByMachine.values()) {
      for (const [phase, photos] of [['Before', plan.before], ['After', plan.after]]) for (const photo of photos) {
        plans.push({ photo, phase, storedPath: ['Clients', safeSegment(order.client_storage_code), 'Archived_Orders',
          safeSegment(order.order_code), safeSegment(plan.machine.code), phase,
          `${randomUUID()}${extname(photo.name).toLowerCase()}`].join('/') });
      }
    }
    for (const plan of unmatchedPlans) {
      for (const [phase, photos] of [['Before', plan.before], ['After', plan.after]]) for (const photo of photos) {
        plans.push({ photo, phase, storedPath: ['Clients', safeSegment(order.client_storage_code), 'Archived_Orders',
          safeSegment(order.order_code), 'Unmatched', safeSegment(plan.folderName), phase,
          `${randomUUID()}${extname(photo.name).toLowerCase()}`].join('/') });
      }
    }
    await progress({ total: plans.length, processed: 0, percent: 76, stage: 'جارٍ حفظ صور الرحلة في أرشيف العميل...' }, true);
    for (const [index, plan] of plans.entries()) {
      let bodyStream;
      let size;
      if (plan.photo.source === 'drive') {
        const source = await storage.getStream(plan.photo.sourcePath);
        bodyStream = { stream: source.stream, size: source.size || plan.photo.size };
        size = bodyStream.size;
      } else {
        const details = await stat(plan.photo.sourceAbsolutePath);
        bodyStream = { stream: createReadStream(plan.photo.sourceAbsolutePath), size: details.size };
        size = details.size;
      }
      if (!Number.isFinite(size) || size <= 0 || size > MAX_TRIP_PHOTO_BYTES) throw new HttpError(413, 'A trip photo has an invalid or unsupported size.');
      await storage.upload(plan.storedPath, bodyStream, `image/${extname(plan.photo.name).slice(1).toLowerCase().replace('jpg','jpeg')}`);
      writtenPaths.push(plan.storedPath);
      plan.photo.storedPath = plan.storedPath;
      await progress({ total: plans.length, processed: index + 1,
        percent: plans.length ? 76 + ((index + 1) / plans.length) * 21 : 97,
        stage: `جارٍ حفظ الصور (${index + 1}/${plans.length})...` });
    }
    await progress({ total: plans.length, processed: plans.length, percent: 98,
      stage: 'جارٍ ربط الصور ببطاقات الصيانة وتسجيل العملية...' }, true);
    const result = await withTransaction(executor, async (tx) => {
      const currentOrder = await tx.queryOne(`SELECT id,status,client_id,order_code,area FROM maintenance_orders
        WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!currentOrder || currentOrder.status !== 'in_progress' || currentOrder.order_code !== order.order_code)
        throw new HttpError(409, 'Maintenance order changed while the trip photos were being imported.');
      let attachedBefore = 0;
      let attachedAfter = 0;
      let cardsCreated = 0;
      for (const [machineId, plan] of matchedByMachine) {
        const existing = await tx.queryOne(`SELECT id,before_photos_json,after_photos_json,status FROM maintenance_cards
          WHERE order_id=$1 AND machine_id=$2 AND deleted_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE`, [id, machineId]);
        const before = parseJsonArray(existing?.before_photos_json);
        const after = parseJsonArray(existing?.after_photos_json);
        for (const photo of plan.before) before.push(photo.storedPath);
        for (const photo of plan.after) after.push(photo.storedPath);
        if (before.length > MAX_CARD_PHOTOS || after.length > MAX_CARD_PHOTOS) throw new HttpError(400, 'A maintenance card photo limit was reached.');
        const status = existing?.status === 'excluded' ? 'excluded' : 'pending';
        let cardId;
        if (existing) {
          cardId = Number(existing.id);
          await tx.execute(`UPDATE maintenance_cards SET before_photos_json=$1,after_photos_json=$2,status=$3,
            updated_at=CURRENT_TIMESTAMP WHERE id=$4`, [JSON.stringify(before), JSON.stringify(after), status, cardId]);
        } else {
          const row = await tx.queryOne(`INSERT INTO maintenance_cards(order_id,machine_id,before_photos_json,after_photos_json,status)
            VALUES($1,$2,$3,$4,$5) RETURNING id`, [id, machineId, JSON.stringify(before), JSON.stringify(after), status]);
          cardId = Number(row.id);
          cardsCreated += 1;
        }
        await queueCardPhotoReviewNeon(cardId, actorId, tx);
        await tx.execute(`INSERT INTO client_machines(client_id,machine_id,site_area)
          VALUES($1,$2,$3) ON CONFLICT(client_id,machine_id) DO UPDATE SET
            site_area=EXCLUDED.site_area,active=1,last_seen_at=CURRENT_TIMESTAMP`,
        [currentOrder.client_id, machineId, plan.machine.area]);
        attachedBefore += plan.before.length;
        attachedAfter += plan.after.length;
      }
      for (const plan of unmatchedPlans) {
        await tx.execute(`INSERT INTO maintenance_unmatched_folders(order_id,folder_name,source_name,before_photos_json,
          after_photos_json,is_duplicate,duplicate_of_folder,duplicate_machine_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [id, plan.folderName.slice(0, 200), sourceName,
          JSON.stringify(plan.before.map((photo) => photo.storedPath)), JSON.stringify(plan.after.map((photo) => photo.storedPath)),
          plan.isDuplicate ? 1 : 0, plan.duplicateOfFolder ?? null, plan.duplicateMachineId ?? null]);
      }
      await recordAuditAsync({ tx, actorId, action: 'process_trip_folder', entityType: 'maintenance_order', entityId: id,
        newValues: { source_name: sourceName, matched_machine_count: matchedByMachine.size,
          unmatched_folder_count: unmatchedPlans.length, duplicate_folder_count: duplicateWarnings.length,
          duplicate_warnings: duplicateWarnings, attached_before: attachedBefore, attached_after: attachedAfter, cards_created: cardsCreated } });
      return { matchedMachineCount: matchedByMachine.size, unmatchedFolderCount: unmatchedPlans.length,
        duplicateWarnings, attachedBefore, attachedAfter, cardsCreated };
    });
    await saveProgress(id, { percent: 100, processed: plans.length, total: plans.length,
      stage: 'اكتمل فحص وربط صور الرحلة.', active: false }, executor);
    return { ...result, order: await getMaintenanceOrderNeon(id, executor) };
  } catch (error) {
    await Promise.all(writtenPaths.map((path) => storage.remove(path).catch(() => {})));
    await saveProgress(id, { percent: 100, processed: 0, total: 0,
      stage: 'تعذر إكمال فحص مجلد الرحلة.', active: false }, executor).catch(() => {});
    throw error;
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function importMaintenanceServerFolderNeon(orderId, input, actorId = null, executor = pgExecutor,
  storage = defaultStorage) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['folderPath']);
  const result = await processMaintenanceTripFolderNeon(orderId, body, actorId, executor, storage);
  return { attachedBefore: result.attachedBefore, attachedAfter: result.attachedAfter,
    cardsCreated: result.cardsCreated, skipped: 0 };
}

export async function bindUnmatchedMaintenanceFolderNeon(orderId, folderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const unmatchedId = positiveId(folderId, 'folderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['machineId']);
  const machineId = positiveId(body.machineId, 'machineId');
  const result = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(`SELECT id,status,client_id,area FROM maintenance_orders
      WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    if (order.status === 'archived') throw new HttpError(409, 'Archived maintenance orders are read-only.');
    const folder = await tx.queryOne(`SELECT * FROM maintenance_unmatched_folders
      WHERE id=$1 AND order_id=$2 AND status='pending' FOR UPDATE`, [unmatchedId, id]);
    if (!folder) throw new HttpError(404, 'Unmatched folder was not found or has already been bound.');
    const machine = await tx.queryOne(`SELECT id,code,area FROM machines
      WHERE id=$1 AND active=1 AND deleted_at IS NULL FOR UPDATE`, [machineId]);
    const areas = orderAreas(order.area).map((area) => area.toLocaleLowerCase('ar-EG'));
    if (!machine || !areas.includes(String(machine.area ?? '').trim().toLocaleLowerCase('ar-EG')))
      throw new HttpError(400, 'Choose an active machine from one of the order areas.');
    if (await tx.queryOne(`SELECT 1 FROM maintenance_unmatched_folders
      WHERE order_id=$1 AND status='bound' AND bound_machine_id=$2 AND id<>$3 LIMIT 1`, [id, machineId, unmatchedId]))
      throw new HttpError(409, 'This machine is already linked to another reviewed folder.');
    const card = await tx.queryOne(`SELECT id,before_photos_json,after_photos_json,status FROM maintenance_cards
      WHERE order_id=$1 AND machine_id=$2 AND deleted_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE`, [id, machineId]);
    const before = parseJsonArray(card?.before_photos_json);
    const after = parseJsonArray(card?.after_photos_json);
    const sourceBefore = parseJsonArray(folder.before_photos_json);
    const sourceAfter = parseJsonArray(folder.after_photos_json);
    before.push(...sourceBefore);
    after.push(...sourceAfter);
    if (before.length > MAX_CARD_PHOTOS || after.length > MAX_CARD_PHOTOS)
      throw new HttpError(400, `A maintenance card may contain at most ${MAX_CARD_PHOTOS} photos in each phase.`);
    const status = card?.status === 'excluded' ? 'excluded' : 'pending';
    let cardId;
    if (card) {
      cardId = Number(card.id);
      await tx.execute(`UPDATE maintenance_cards SET before_photos_json=$1,after_photos_json=$2,status=$3,
        updated_at=CURRENT_TIMESTAMP WHERE id=$4`, [JSON.stringify(before), JSON.stringify(after), status, cardId]);
    } else {
      cardId = Number((await tx.queryOne(`INSERT INTO maintenance_cards(order_id,machine_id,before_photos_json,after_photos_json,status)
        VALUES($1,$2,$3,$4,$5) RETURNING id`, [id, machineId, JSON.stringify(before), JSON.stringify(after), status])).id);
    }
    await queueCardPhotoReviewNeon(cardId, actorId, tx);
    await tx.execute(`INSERT INTO client_machines(client_id,machine_id,site_area)
      VALUES($1,$2,$3) ON CONFLICT(client_id,machine_id) DO UPDATE SET
        site_area=EXCLUDED.site_area,active=1,last_seen_at=CURRENT_TIMESTAMP`, [order.client_id, machineId, machine.area]);
    await tx.execute(`UPDATE maintenance_unmatched_folders SET status='bound',bound_machine_id=$1,bound_at=CURRENT_TIMESTAMP WHERE id=$2`,
      [machineId, unmatchedId]);
    await recordAuditAsync({ tx, actorId, action: 'bind_unmatched_folder', entityType: 'maintenance_unmatched_folder', entityId: unmatchedId,
      oldValues: { status: 'pending', folder_name: folder.folder_name },
      newValues: { status: 'bound', machine_id: machineId, machine_code: machine.code, card_id: cardId } });
    return { cardId, machineCode: machine.code };
  });
  return { ...result, order: await getMaintenanceOrderNeon(id, executor) };
}

export async function deleteUnmatchedMaintenanceFolderNeon(orderId, folderId, actorId = null, executor = pgExecutor,
  storage = defaultStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const unmatchedId = positiveId(folderId, 'folderId');
  if (executor === pgExecutor && !storage.configured()) throw new HttpError(503, 'Google Drive storage is not configured for maintenance photos.');
  const folder = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT status FROM maintenance_orders WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    if (order.status === 'archived') throw new HttpError(409, 'Archived maintenance orders are read-only.');
    const row = await tx.queryOne(`SELECT * FROM maintenance_unmatched_folders
      WHERE id=$1 AND order_id=$2 AND status='pending' FOR UPDATE`, [unmatchedId, id]);
    if (!row) throw new HttpError(404, 'Unmatched folder was not found.');
    const photoPaths = [...parseJsonArray(row.before_photos_json), ...parseJsonArray(row.after_photos_json)];
    await tx.execute('DELETE FROM maintenance_unmatched_folders WHERE id=$1 AND order_id=$2', [unmatchedId, id]);
    await recordAuditAsync({ tx, actorId, action: 'delete_unmatched_folder', entityType: 'maintenance_unmatched_folder', entityId: unmatchedId,
      oldValues: { folder_name: row.folder_name, source_name: row.source_name, photo_count: photoPaths.length },
      newValues: { deleted: true } });
    return { folderName: row.folder_name, photoPaths };
  });
  let fileCleanupPending = false;
  for (const path of folder.photoPaths) {
    try { await storage.remove(path); }
    catch { fileCleanupPending = true; }
  }
  return { deleted: true, folderName: folder.folderName, ...(fileCleanupPending ? { fileCleanupPending: true } : {}) };
}

