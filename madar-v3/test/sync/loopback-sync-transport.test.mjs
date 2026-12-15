import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createApiHandler } from '../../apps/api/server.mjs';
import { createV3ApiIntegrations } from '../../apps/api/integrations.mjs';
import { createFirstAdmin } from '../../src/auth/first-admin-setup.mjs';
import { createSession } from '../../src/auth/sessions.mjs';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { enqueueOperation, syncReadyOperations } from '../../src/sync/local-queue.mjs';
import { createLoopbackSyncTransport } from '../../src/sync/loopback-sync-transport.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const apiEnv = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};

class MemoryQueueRepository {
  state = { operations: new Map(), drafts: [], mutations: [] };
  async transaction(callback) {
    const snapshot = structuredClone(this.state);
    const tx = {
      getOperation: async (id) => this.state.operations.get(id) ?? null,
      insertOperation: async (row) => this.state.operations.set(row.operationId, row),
      updateOperation: async (row) => this.state.operations.set(row.operationId, row),
      listOperations: async () => [...this.state.operations.values()],
      saveDraft: async (draft) => this.state.drafts.push(draft),
      applyMutation: async (mutation) => this.state.mutations.push(mutation)
    };
    try { return await callback(tx); } catch (error) { this.state = snapshot; throw error; }
  }
  async listOperations() { return [...this.state.operations.values()]; }
}

function operation() {
  return {
    operationId: randomUUID(),
    command: 'maintenance.visit.start',
    envelope: { operationId: randomUUID(), entityType: 'visit', entityId: randomUUID(), schemaVersion: 1, occurredAt: new Date().toISOString() },
    payload: { cardId: randomUUID() }
  };
}

test('loopback sync transport sends one bounded operation only to the fixed V3 API', async () => {
  const item = operation();
  item.envelope.operationId = item.operationId;
  let request;
  const transport = createLoopbackSyncTransport({
    tokenProvider: async () => 'A'.repeat(43),
    fetchImpl: async (url, options) => {
      request = { url, options };
      const payload = JSON.parse(options.body);
      assert.equal(payload.operations.length, 1);
      assert.deepEqual(payload.operations[0], {
        command: item.command, envelope: item.envelope, payload: item.payload
      });
      return {
        ok: true,
        headers: { get: () => '180' },
        text: async () => JSON.stringify({ results: [{ operationId: item.operationId, response: {
          operationId: item.operationId, entityType: 'visit', entityId: item.envelope.entityId, status: 'applied', entityVersion: 2
        } }] })
      };
    }
  });
  const signal = new AbortController().signal;
  const receipt = await transport(item, { signal });
  assert.equal(request.url, 'http://127.0.0.1:4174/api/v3/sync/push');
  assert.equal(request.options.headers.authorization, 'Bearer ' + 'A'.repeat(43));
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.signal, signal);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.entityId, item.envelope.entityId);
});

test('loopback sync transport rejects missing sessions, mismatched receipts, and remote redirects', async () => {
  const item = operation();
  let requests = 0;
  const missingSession = createLoopbackSyncTransport({ tokenProvider: async () => null, fetchImpl: async () => { requests += 1; } });
  await assert.rejects(() => missingSession(item), (error) => error.code === 'SYNC_SESSION_REQUIRED');
  assert.equal(requests, 0);

  const mismatch = createLoopbackSyncTransport({
    tokenProvider: async () => 'B'.repeat(43),
    fetchImpl: async () => ({ ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ results: [] }) })
  });
  await assert.rejects(() => mismatch(item), (error) => error.code === 'SYNC_RESPONSE_INVALID');

  const rejected = createLoopbackSyncTransport({
    tokenProvider: async () => 'B'.repeat(43),
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      return { ok: false, headers: { get: () => null }, text: async () => JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }) };
    }
  });
  await assert.rejects(() => rejected(item), (error) => error.code === 'UNAUTHENTICATED' && !error.message.includes('Bearer'));
});

test('encrypted local queue worker sends through authenticated V3 HTTP loopback and applies a real database receipt', async (t) => {
  const db = new PGlite();
  const server = createServer(createApiHandler(apiEnv, createV3ApiIntegrations(db)));
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
    await seedSystemAuthorization(db);
    await createFirstAdmin(db, {
      login: 'sync.transport.admin',
      password: 'synthetic-loopback-sync-password',
      passwordConfirmation: 'synthetic-loopback-sync-password',
      installationId: 'synthetic-loopback-sync-device'
    });
    const loggedIn = await createSession(db, {
      login: 'sync.transport.admin', password: 'synthetic-loopback-sync-password', appCode: 'web',
      platform: 'web', installationId: 'synthetic-loopback-sync-device'
    });
    try {
      await new Promise((resolveListen, rejectListen) => {
        const onError = (error) => {
          server.off('listening', onListening);
          rejectListen(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolveListen();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(4174, '127.0.0.1');
      });
    } catch (error) {
      if (error?.code === 'EADDRINUSE') {
        t.skip('V3 loopback port 4174 is occupied; refusing to contact an existing process');
        return;
      }
      throw error;
    }
    const repository = new MemoryQueueRepository();
    const operationId = randomUUID();
    const draft = {
      command: 'directory.client.create',
      envelope: {
        operationId, entityType: 'client', entityId: randomUUID(), baseVersion: null,
        schemaVersion: 1, occurredAt: new Date().toISOString()
      },
      payload: { clientCode: 'QUEUE-SYNC-01', name: 'Synthetic Queue Client' }
    };
    await enqueueOperation(repository, { userId: loggedIn.userId, deviceId: loggedIn.deviceId }, draft, { connectivity: 'offline', now: 1000 });
    const worker = await syncReadyOperations(repository, {
      connectivity: 'online', now: 1100,
      transport: createLoopbackSyncTransport({ tokenProvider: async () => loggedIn.accessToken })
    });
    assert.deepEqual(worker, [{ operationId, status: 'applied' }]);
    assert.equal((await repository.state.operations.get(operationId)).receipt.status, 'applied');
    const created = await db.query("SELECT name FROM clients WHERE client_code='QUEUE-SYNC-01'");
    assert.deepEqual(created.rows, [{ name: 'Synthetic Queue Client' }]);
  } finally {
    if (server.listening) {
      const closing = new Promise((resolveClose) => server.close(() => resolveClose()));
      server.closeAllConnections?.();
      await closing;
    }
    await db.close();
  }
});
