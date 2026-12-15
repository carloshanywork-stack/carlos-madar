const PUBLIC_DETAIL_KEYS = new Set(['fieldNames', 'expectedVersion', 'currentVersion', 'retryable', 'conflictId']);

export class DomainError extends Error {
  constructor(code, status, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function toApiError(error, requestId) {
  const known = error instanceof DomainError;
  const validCode = known && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code);
  const validStatus = known && Number.isSafeInteger(error.status) && error.status >= 400 && error.status <= 599;
  const code = validCode ? error.code : (known ? 'APPLICATION_ERROR' : 'INTERNAL_ERROR');
  const status = validStatus ? error.status : (known ? 500 : 500);
  const message = validCode && validStatus && typeof error.message === 'string'
    ? error.message
    : 'حصل خطأ غير متوقع. جرّب تاني، ولو استمر أرسل رقم المتابعة للدعم.';
  const safeDetails = {};
  if (known && error.details && typeof error.details === 'object') {
    for (const key of PUBLIC_DETAIL_KEYS) {
      const value = error.details[key];
      if (value === undefined) continue;
      if (key === 'fieldNames' && Array.isArray(value)) {
        safeDetails[key] = [...new Set(value.filter((item) => typeof item === 'string')
          .map((item) => /^[A-Za-z][A-Za-z0-9_.]{0,127}$/.test(item) ? item : 'unrecognized_field'))].slice(0, 12);
      }
      else if (key === 'retryable' && typeof value === 'boolean') safeDetails[key] = value;
      else if (['expectedVersion', 'currentVersion'].includes(key) && Number.isSafeInteger(value)) safeDetails[key] = value;
      else if (key === 'conflictId' && typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value)) safeDetails[key] = value;
    }
  }
  return Object.freeze({
    status,
    body: Object.freeze({
      error: Object.freeze({
        code,
        message,
        requestId: typeof requestId === 'string' ? requestId : 'unknown',
        ...(Object.keys(safeDetails).length ? { details: Object.freeze(safeDetails) } : {})
      })
    })
  });
}
