import { DomainError } from '../core/api-errors.mjs';

const SYNC_ENDPOINT = 'http://127.0.0.1:4174/api/v3/sync/push';
const ACCESS_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_RESPONSE_BYTES = 64 * 1024;

async function readBoundedJson(response) {
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new DomainError('SYNC_RESPONSE_TOO_LARGE', 502, 'رد المزامنة أكبر من الحد المحلي.');
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
    throw new DomainError('SYNC_RESPONSE_TOO_LARGE', 502, 'رد المزامنة أكبر من الحد المحلي.');
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid response');
    return value;
  } catch {
    throw new DomainError('SYNC_RESPONSE_INVALID', 502, 'رد المزامنة مش بصيغة متوقعة.');
  }
}

export function createLoopbackSyncTransport({ tokenProvider, fetchImpl = globalThis.fetch } = {}) {
  if (typeof tokenProvider !== 'function' || typeof fetchImpl !== 'function') {
    throw new TypeError('loopback sync transport requires a token provider and fetch implementation');
  }
  return async function sendQueuedOperation(operation, { signal } = {}) {
    if (!operation || typeof operation !== 'object' || typeof operation.command !== 'string'
        || !operation.envelope || typeof operation.envelope !== 'object' || !operation.payload || typeof operation.payload !== 'object') {
      throw new DomainError('SYNC_OPERATION_INVALID', 400, 'العملية المحلية مش بصيغة صالحة للإرسال.');
    }
    const token = await tokenProvider();
    if (typeof token !== 'string' || !ACCESS_TOKEN_RE.test(token)) {
      throw new DomainError('SYNC_SESSION_REQUIRED', 401, 'جلسة V3 المحلية مش متاحة للمزامنة.');
    }
    const response = await fetchImpl(SYNC_ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ operations: [{ command: operation.command, envelope: operation.envelope, payload: operation.payload }] }),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal
    });
    const body = await readBoundedJson(response);
    if (!response.ok) {
      const code = /^[A-Z][A-Z0-9_]{1,63}$/.test(body.error?.code ?? '') ? body.error.code : 'SYNC_HTTP_REJECTED';
      const error = new Error('تعذر إرسال عملية V3 المحلية.');
      error.code = code;
      throw error;
    }
    if (!Array.isArray(body.results) || body.results.length !== 1 || body.results[0]?.operationId !== operation.operationId
        || !body.results[0]?.response || body.results[0].response.operationId !== operation.operationId) {
      throw new DomainError('SYNC_RESPONSE_INVALID', 502, 'رد المزامنة مش مطابق للعملية المحلية.');
    }
    return body.results[0].response;
  };
}
