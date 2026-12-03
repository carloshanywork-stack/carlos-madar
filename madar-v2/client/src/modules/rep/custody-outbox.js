export function createCustodyOperationId(cryptoProvider = globalThis.crypto) {
  if (cryptoProvider?.randomUUID) return cryptoProvider.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    return (character === 'x' ? random : (random & 0x3) | 0x8).toString(16);
  });
}

export function custodyQueueKey(repId) {
  return `madar-rep-custody:${Number(repId)}:pending`;
}

export function readCustodyOutbox(storage, key) {
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeCustodyOutbox(storage, key, operations) {
  try {
    storage.setItem(key, JSON.stringify(operations));
    return true;
  } catch {
    return false;
  }
}
