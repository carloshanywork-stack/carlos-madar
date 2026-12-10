import { Router } from 'express';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { asyncHandler, positiveId } from '../http.js';
import { resolveStorageFile } from '../storage.js';
import { memoryUpload } from '../upload.js';
import { requestActorId } from '../actor.js';
import { requireFinanceOrAdmin, requireRoles } from '../auth/authorization.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { getFromGDrive, isGDriveConfigured } from '../gdrive-storage.js';
import {
  createClient,
  deactivateClient,
  getClientLogo,
  getClientProfile,
  getClientStatement,
  listClients,
  saveClientLogo,
  updateClient,
} from './service.js';
import {
  createClientNeon,
  deactivateClientNeon,
  getClientLogoNeon,
  getClientProfileNeon,
  getClientStatementNeon,
  listClientsNeon,
  saveClientLogoNeon,
  updateClientNeon,
} from './neon-service.js';

const router = Router();
const logoUpload = memoryUpload({
  maxBytes: 10 * 1024 * 1024,
  extensions: ['.jpg', '.jpeg', '.png', '.webp'],
}).single('logo');

router.get('/', asyncHandler(async (_req, res) => {
  res.json(isNeonEnabled() ? await listClientsNeon() : listClients());
}));

const requireClientMutationAccess = requireRoles(
  ['admin', 'operations', 'sales'],
  'صلاحية المبيعات أو العمليات أو مدير النظام مطلوبة لتعديل بيانات العملاء.',
);

router.post('/', requireClientMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await createClientNeon(req.body, requestActorId(req))
    : createClient(req.body, requestActorId(req));
  res.status(201).json(result);
}));

router.put('/:id', requireClientMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await updateClientNeon(req.params.id, req.body, requestActorId(req))
    : updateClient(req.params.id, req.body, requestActorId(req));
  res.json(result);
}));

router.delete('/:id', requireClientMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await deactivateClientNeon(req.params.id, requestActorId(req))
    : deactivateClient(req.params.id, requestActorId(req));
  res.json(result);
}));

router.get('/:id/logo', asyncHandler(async (req, res) => {
  const id = positiveId(req.params.id, 'clientId');
  const storedPath = isNeonEnabled() ? await getClientLogoNeon(id) : getClientLogo(id);
  const type = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  }[extname(storedPath).toLowerCase()];
  res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
  if (isGDriveConfigured()) {
    const file = await getFromGDrive(storedPath);
    res.set({
      'Content-Type': file.mimeType || type,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      ...(Number.isFinite(file.size) && file.size > 0 ? { 'Content-Length': String(file.size) } : {}),
    });
    await pipeline(file.stream, res);
    return;
  }
  const absolutePath = await resolveStorageFile(storedPath);
  res.send(await readFile(absolutePath));
}));

router.post('/:id/logo', requireClientMutationAccess, logoUpload, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await saveClientLogoNeon(req.params.id, req.file, requestActorId(req))
    : await saveClientLogo(req.params.id, req.file, requestActorId(req));
  res.status(200).json(result);
}));

router.get('/:id/statement', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getClientStatementNeon(req.params.id) : getClientStatement(req.params.id));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getClientProfileNeon(req.params.id) : getClientProfile(req.params.id));
}));

export default router;
