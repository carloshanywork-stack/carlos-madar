import { AsyncLocalStorage } from 'node:async_hooks';

function assertPool(pool) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('PostgreSQL adapter requires an injected pool with query() and connect()');
  }
}

export function createPostgresTransactionAdapter(pool) {
  assertPool(pool);
  const context = new AsyncLocalStorage();
  let savepointNumber = 0;

  const adapter = Object.freeze({
    query(text, values) {
      if (typeof text !== 'string' || text.length === 0) throw new TypeError('query text must be a non-empty string');
      const active = context.getStore();
      return active ? active.client.query(text, values) : pool.query(text, values);
    },

    exec(text) {
      if (typeof text !== 'string' || text.length === 0) throw new TypeError('SQL text must be a non-empty string');
      const active = context.getStore();
      return active ? active.client.query(text) : pool.query(text);
    },

    async transaction(callback) {
      if (typeof callback !== 'function') throw new TypeError('transaction callback must be a function');
      const active = context.getStore();
      if (active) {
        const savepoint = 'madar_nested_' + (++savepointNumber);
        await active.client.query('SAVEPOINT ' + savepoint);
        try {
          const result = await callback(adapter);
          await active.client.query('RELEASE SAVEPOINT ' + savepoint);
          return result;
        } catch (error) {
          try {
            await active.client.query('ROLLBACK TO SAVEPOINT ' + savepoint);
            await active.client.query('RELEASE SAVEPOINT ' + savepoint);
          } catch {
            // Keep the original failure; the outer transaction will roll back too.
          }
          throw error;
        }
      }

      const client = await pool.connect();
      if (!client || typeof client.query !== 'function' || typeof client.release !== 'function') {
        client?.release?.();
        throw new TypeError('PostgreSQL pool returned an invalid transaction client');
      }

      let began = false;
      try {
        await client.query('BEGIN');
        began = true;
        const result = await context.run({ client }, () => callback(adapter));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        if (began) {
          try {
            await client.query('ROLLBACK');
          } catch {
            // Preserve the first error while the client is released below.
          }
        }
        throw error;
      } finally {
        client.release();
      }
    }
  });

  return adapter;
}
