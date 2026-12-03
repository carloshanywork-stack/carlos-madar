import type { IncomingMessage, ServerResponse } from 'node:http';
import { createDatabase } from '@madar/db';
import { EXECUTION_QUEUE, type ExecutionQueueData } from '@madar/shared';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { buildApp } from './build-app.js';
import { loadConfig } from './config.js';
import type { AppDeps, EventSubscriber, EventSubscriberFactory } from './deps.js';
import { startOutboxDispatcher } from './lib/outbox.js';

const env = loadConfig();
const runsOnVercel = process.env.VERCEL === '1';
const database = createDatabase(env.DATABASE_URL);
const cache = new Redis(env.VALKEY_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

// BullMQ requires its own blocking connection with `maxRetriesPerRequest: null`.
const queueConnection = new Redis(env.VALKEY_URL, { maxRetriesPerRequest: null });
const executionQueue = new Queue<ExecutionQueueData>(EXECUTION_QUEUE, {
  connection: queueConnection,
});

const eventSubscriberFactory: EventSubscriberFactory = () => {
  const subscriber = new Redis(env.VALKEY_URL, { maxRetriesPerRequest: null });
  const wrapper: EventSubscriber = {
    subscribe: async (channel, listener) => {
      subscriber.on('message', (incoming, message) => {
        if (incoming === channel) listener(message);
      });
      return subscriber.subscribe(channel);
    },
    unsubscribe: (channel) => subscriber.unsubscribe(channel),
    quit: () => subscriber.quit(),
  };
  return wrapper;
};

const dependencies: AppDeps = {
  db: database.db,
  pool: database.pool,
  cache,
  env,
  executionQueue: {
    add: (name, data, opts) =>
      executionQueue.add(name, data as unknown as ExecutionQueueData, opts),
    close: () => executionQueue.close(),
  },
  eventSubscriberFactory,
};

const app = await buildApp(dependencies);
const stopOutboxDispatcher = runsOnVercel
  ? undefined
  : startOutboxDispatcher(dependencies);

cache.on('error', (error: Error) => {
  app.log.error({ err: error }, 'Valkey connection error');
});

queueConnection.on('error', (error: Error) => {
  app.log.error({ err: error }, 'Queue Valkey connection error');
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'Shutting down');

  try {
    stopOutboxDispatcher?.();
    await app.close();
    await executionQueue.close();
    await queueConnection.quit();
    await database.close();
    await cache.quit();
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, 'Graceful shutdown failed');
    process.exit(1);
  }
}

export default async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  await app.ready();
  app.server.emit('request', request, response);
}

if (!runsOnVercel || process.env.MADAR_FLOW_LOCAL_LISTEN === '1') {
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  await app.listen({ host: env.HOST, port: env.PORT });
}
