import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresTransactionAdapter } from '../../src/db/postgres-transaction-adapter.mjs';

function fakePool() {
  const poolCalls = [];
  const clients = [];
  return {
    poolCalls,
    clients,
    async query(text, values) {
      poolCalls.push({ text, values });
      return { rows: [] };
    },
    async connect() {
      const calls = [];
      const client = {
        calls,
        released: false,
        async query(text, values) {
          calls.push({ text, values });
          return { rows: [] };
        },
        release() { this.released = true; }
      };
      clients.push(client);
      return client;
    }
  };
}

test('PostgreSQL transaction adapter pins every async query to one checked-out client', async () => {
  const pool = fakePool();
  const db = createPostgresTransactionAdapter(pool);
  const result = await db.transaction(async (tx) => {
    await tx.query('SELECT inside_one', [1]);
    await Promise.resolve();
    await db.query('SELECT inside_two', [2]);
    await tx.exec('SAVEPOINT apply_domain_operation');
    return 'committed';
  });

  assert.equal(result, 'committed');
  assert.deepEqual(pool.clients[0].calls.map(({ text }) => text), [
    'BEGIN', 'SELECT inside_one', 'SELECT inside_two', 'SAVEPOINT apply_domain_operation', 'COMMIT'
  ]);
  assert.equal(pool.clients[0].released, true);
  assert.deepEqual(pool.poolCalls, []);

  await db.query('SELECT outside_transaction');
  assert.deepEqual(pool.poolCalls.map(({ text }) => text), ['SELECT outside_transaction']);
});

test('PostgreSQL transaction adapter rolls back a failed callback and always releases its client', async () => {
  const pool = fakePool();
  const db = createPostgresTransactionAdapter(pool);
  await assert.rejects(db.transaction(async (tx) => {
    await tx.query('INSERT synthetic row');
    throw new Error('synthetic transaction failure');
  }), /synthetic transaction failure/);

  assert.deepEqual(pool.clients[0].calls.map(({ text }) => text), ['BEGIN', 'INSERT synthetic row', 'ROLLBACK']);
  assert.equal(pool.clients[0].released, true);
  assert.deepEqual(pool.poolCalls, []);
});

test('PostgreSQL transaction adapter isolates nested transactions with savepoints', async () => {
  const pool = fakePool();
  const db = createPostgresTransactionAdapter(pool);
  await db.transaction(async (tx) => {
    await tx.query('SELECT outer_before');
    await assert.rejects(db.transaction(async (nested) => {
      await nested.query('SELECT nested');
      throw new Error('synthetic nested failure');
    }), /synthetic nested failure/);
    await tx.query('SELECT outer_after');
  });

  assert.deepEqual(pool.clients[0].calls.map(({ text }) => text), [
    'BEGIN',
    'SELECT outer_before',
    'SAVEPOINT madar_nested_1',
    'SELECT nested',
    'ROLLBACK TO SAVEPOINT madar_nested_1',
    'RELEASE SAVEPOINT madar_nested_1',
    'SELECT outer_after',
    'COMMIT'
  ]);
  assert.equal(pool.clients[0].released, true);
  assert.deepEqual(pool.poolCalls, []);
});

test('PostgreSQL adapter requires an injected pool and never creates a connection itself', () => {
  assert.throws(() => createPostgresTransactionAdapter({}), /injected pool/);
});
