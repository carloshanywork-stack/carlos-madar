// Reload only once per build and only while online. Durable queues are untouched.
const CHUNK_ERROR_PATTERN = /(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading(?: CSS)? chunk [\w-]+ failed|Unable to preload CSS|ChunkLoadError)/i;

export function isChunkLoadError(error) {
  const message = `${error?.name ?? ''} ${error?.message ?? ''}`;
  return CHUNK_ERROR_PATTERN.test(message);
}

export function recoverFromChunkError(target = typeof window !== 'undefined' ? window : null) {
  if (!target || target.navigator?.onLine === false) return false;
  const version = typeof __MADAR_BUILD_VERSION__ !== 'undefined' ? __MADAR_BUILD_VERSION__ : 'dev';
  const key = `madar-chunk-recovery:${version}`;
  try {
    if (target.sessionStorage.getItem(key)) return false;
    target.sessionStorage.setItem(key, '1');
  } catch {
    return false; // No reload loop when browser storage is unavailable.
  }
  target.location.reload();
  return true;
}

export async function hardReloadWithCacheReset(target = typeof window !== 'undefined' ? window : null) {
  if (!target) return;
  try {
    if (target.navigator?.onLine !== false && 'caches' in target) {
      const names = await target.caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith('madar-rep-shell-'))
          .map((name) => target.caches.delete(name)),
      );
    }
    if (target.navigator?.onLine !== false && 'serviceWorker' in target.navigator) {
      const registrations = await target.navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.update().catch(() => {})));
    }
  } catch {
    // Proceed with standard reload even if Cache Storage APIs are restricted.
  }
  target.location.reload();
}

export function installChunkRecovery(target) {
  target.addEventListener('vite:preloadError', (event) => {
    if (!recoverFromChunkError(target)) return;
    event.preventDefault?.();
  });
}
