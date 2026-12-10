import test from 'node:test';
import assert from 'node:assert/strict';
import { listCloudStorageDirectories } from '../server/modules/maintenance/cloud-storage-explorer.js';

test('cloud Areas explorer uses Drive entries and keeps the local response projection', async () => {
  const calls = [];
  const listFolder = async (path) => {
    calls.push(path);
    if (path === 'Areas') return [
      { name: 'West', mimeType: 'application/vnd.google-apps.folder' },
      { name: 'East', mimeType: 'application/vnd.google-apps.folder' },
      { name: '.incoming', mimeType: 'application/vnd.google-apps.folder' },
    ];
    if (path === 'Areas/East') return [
      { name: '2026', mimeType: 'application/vnd.google-apps.folder' },
      { name: 'front.jpg', mimeType: 'image/jpeg' },
      { name: 'side.PNG', mimeType: 'image/png' },
      { name: 'report.pdf', mimeType: 'application/pdf' },
      { name: '.hidden.jpg', mimeType: 'image/jpeg' },
    ];
    if (path === 'Areas/West') return [{ name: 'back.jpeg', mimeType: 'image/jpeg' }];
    throw new Error(`Unexpected path: ${path}`);
  };
  const getMetadata = async (path) => ({ name: path.split('/').at(-1), mimeType: 'application/vnd.google-apps.folder' });
  const directories = await listCloudStorageDirectories('Areas', { listFolder, getMetadata, concurrency: 2 });
  assert.deepEqual(directories, [
    { name: 'East', hasSubfolders: true, photoCount: 2 },
    { name: 'West', hasSubfolders: false, photoCount: 1 },
  ]);
  assert(calls.includes('Areas/East') && calls.includes('Areas/West'));
  await assert.rejects(listCloudStorageDirectories('Machines', { listFolder, getMetadata }), { status: 400 });
  await assert.rejects(listCloudStorageDirectories('Areas/Missing', {
    listFolder,
    getMetadata: async () => null,
  }), { status: 404 });
});
