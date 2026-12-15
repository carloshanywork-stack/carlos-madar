import { randomUUID } from 'node:crypto';
import { DomainError, toApiError } from '../core/api-errors.mjs';
import { applyOperation } from './operation-engine.mjs';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function prepareRegistry(registry) {
  if (!isRecord(registry)) throw new TypeError('operation registry must be a plain object');
  const routes = new Map();
  for (const [command, descriptor] of Object.entries(registry)) {
    if (!/^[a-z][a-z0-9_.-]{1,95}$/.test(command)
        || !isRecord(descriptor)
        || typeof descriptor.requiredPermission !== 'string'
        || !/^[a-z][a-z0-9_.:-]{1,95}$/.test(descriptor.requiredPermission)
        || typeof descriptor.handle !== 'function') {
      throw new TypeError('operation registry contains an invalid server route');
    }
    routes.set(command, Object.freeze({
      requiredPermission: descriptor.requiredPermission,
      handle: descriptor.handle
    }));
  }
  return routes;
}

export function createOperationDispatcher(db, registry, { maxOperations = 50 } = {}) {
  const routes = prepareRegistry(registry);
  if (!Number.isSafeInteger(maxOperations) || maxOperations < 1 || maxOperations > 100) {
    throw new TypeError('maxOperations must be between 1 and 100');
  }

  return async function dispatchOperations(principal, operations) {
    if (!Array.isArray(operations) || operations.length > maxOperations) {
      throw new DomainError('INVALID_SYNC_BATCH', operations?.length > maxOperations ? 413 : 400, 'دفعة المزامنة مش بصيغة صالحة أو أكبر من الحد المسموح.');
    }
    const requestId = randomUUID();
    const results = [];
    for (const [index, item] of operations.entries()) {
      try {
        if (!isRecord(item) || typeof item.command !== 'string' || !isRecord(item.envelope) || !isRecord(item.payload)) {
          throw new DomainError('INVALID_OPERATION_REQUEST', 400, 'بيانات العملية مش كاملة.');
        }
        const route = routes.get(item.command);
        if (!route) throw new DomainError('UNSUPPORTED_OPERATION', 422, 'نوع العملية ده لسه مش مدعوم.');
        const wrappedPayload = { command: item.command, data: item.payload };
        const response = await applyOperation(
          db,
          principal,
          item.envelope,
          wrappedPayload,
          route.requiredPermission,
          (transaction, actor, payload) => route.handle(transaction, actor, payload.data)
        );
        results.push(Object.freeze({ index, operationId: item.envelope.operationId, response }));
      } catch (error) {
        const safe = toApiError(error, requestId);
        results.push(Object.freeze({ index, status: safe.status, error: safe.body.error }));
      }
    }
    return Object.freeze({ requestId, results: Object.freeze(results) });
  };
}
