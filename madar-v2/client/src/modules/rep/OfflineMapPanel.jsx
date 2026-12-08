import { useEffect, useMemo, useRef, useState } from 'react';
import { apiUrl } from '../../lib/api.js';
import { deleteOfflineMapPack, getOfflineMapTile, listOfflineMapPacks, listOfflineMapTileKeys, saveOfflineMapPack, saveOfflineMapTiles } from './offline-store.js';
import { OFFLINE_MAP_PACKS } from './map-utils.js';
import { getNativeAuthorizationHeaders } from './native-session.js';
import OfflineRouteMap from './OfflineRouteMap.jsx';

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  return value >= 1024 * 1024
    ? `${(value / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.ceil(value / 1024)} KB`;
}

async function fetchWithTimeout(path, { signal, binary = false, timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(apiUrl(path), {
      credentials: 'include',
      cache: 'no-store',
      headers: await getNativeAuthorizationHeaders(),
      signal: controller.signal,
    });
    if (!response.ok) {
      let message = `تعذر تنزيل بيانات الخريطة (${response.status}).`;
      try {
        const payload = await response.json();
        message = payload.message || payload.error || message;
      } catch { /* Keep the status-based message for non-JSON responses. */ }
      throw new Error(message);
    }
    const result = binary ? await response.blob() : await response.json();
    if (binary && (!result.size || result.size < 1)) throw new Error('أعاد الخادم بلاطة خريطة فارغة.');
    return result;
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw new Error(`انتهت مهلة تنزيل بلاطة الخريطة بعد ${Math.round(timeoutMs / 1000)} ثوانٍ.`);
    if (signal?.aborted) throw new Error('تم إيقاف تنزيل الخريطة؛ يمكن استكمالها لاحقاً.');
    throw error;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

async function fetchTileWithRetries(packId, tile, signal) {
  let lastError;
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    if (signal.aborted) throw new Error('تم إيقاف تنزيل الخريطة؛ يمكن استكمالها لاحقاً.');
    try {
      const blob = await fetchWithTimeout(`/api/rep/map/tiles/${packId}/${tile.z}/${tile.x}/${tile.y}`, {
        signal,
        binary: true,
        timeoutMs: 6000,
      });
      return { ...tile, blob };
    } catch (error) {
      lastError = error;
      if (signal.aborted || attempt === 3) break;
      await new Promise((resolve) => window.setTimeout(resolve, 250 * (2 ** attempt)));
    }
  }
  throw lastError ?? new Error('تعذر تنزيل بلاطة الخريطة بعد إعادة المحاولة.');
}

export default function OfflineMapPanel({ route, filteredMachines = null, gps, online, offlineOnly, focusMachine = null, onMachineSelect }) {
  const [selectedId, setSelectedId] = useState(OFFLINE_MAP_PACKS[0].id);
  const [catalog, setCatalog] = useState([]);
  const [installed, setInstalled] = useState([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [error, setError] = useState('');
  const [packsOpen, setPacksOpen] = useState(false);
  const [showFilteredOnly, setShowFilteredOnly] = useState(true);
  const downloadController = useRef(null);

  const selectedDefinition = OFFLINE_MAP_PACKS.find((pack) => pack.id === selectedId) ?? OFFLINE_MAP_PACKS[0];
  const selectedCatalogPack = catalog.find((pack) => pack.id === selectedId);
  const selectedInstalledPack = installed.find((pack) => pack.packId === selectedId);
  const selectedMapUnavailable = online && !offlineOnly && !catalogLoading && selectedCatalogPack && !selectedCatalogPack.available;
  const mapPackageMissing = selectedMapUnavailable && /لا توجد حزمة MBTiles/.test(selectedCatalogPack.reason || '');
  const mapRegionMissing = selectedMapUnavailable && /لا توجد بلاطات محلية ضمن نطاق/.test(selectedCatalogPack.reason || '');
  const allRouteMachines = useMemo(() => (route?.regions ?? []).flatMap((region) =>
    (region.machines ?? []).map((machine) => ({ ...machine, regionName: region.regionName }))), [route]);
  const mapMachines = useMemo(() => {
    if (showFilteredOnly && Array.isArray(filteredMachines)) return filteredMachines;
    return allRouteMachines;
  }, [allRouteMachines, filteredMachines, showFilteredOnly]);

  async function refreshInstalled() {
    const packs = await listOfflineMapPacks();
    setInstalled(packs);
    return packs;
  }

  useEffect(() => {
    let active = true;
    try {
      const saved = window.localStorage.getItem('madar-rep-offline-map-pack');
      if (OFFLINE_MAP_PACKS.some((pack) => pack.id === saved)) setSelectedId(saved);
    } catch { /* A private browsing context can disable localStorage. */ }
    void refreshInstalled().catch((caught) => { if (active) setError(caught.message || 'تعذر فتح مخزن الخرائط المحلي.'); });
    return () => {
      active = false;
      downloadController.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!online || offlineOnly) return undefined;
    let active = true;
    setCatalogLoading(true);
    fetchWithTimeout('/api/rep/map/packs')
      .then((result) => { if (active) setCatalog(result.packs ?? []); })
      .catch((caught) => { if (active) setError(caught.message || 'تعذر فحص حزم الخرائط على الخادم.'); })
      .finally(() => { if (active) setCatalogLoading(false); });
    return () => { active = false; };
  }, [offlineOnly, online]);

  function choosePack(packId) {
    setSelectedId(packId);
    setError('');
    try { window.localStorage.setItem('madar-rep-offline-map-pack', packId); } catch { /* The selection remains available for this session. */ }
  }

  async function downloadPack() {
    if (!online || offlineOnly || downloading) return;
    const controller = new AbortController();
    downloadController.current = controller;
    setDownloading(true);
    setError('');
    try {
      const { pack } = await fetchWithTimeout(`/api/rep/map/packs/${selectedId}/manifest`, { signal: controller.signal });
      if (!pack?.available || !Array.isArray(pack.tiles) || !pack.tiles.length) {
        throw new Error(pack?.reason || 'لا توجد حزمة خرائط جاهزة لهذا النطاق على الخادم.');
      }
      const allTileKeys = new Set(pack.tiles.map((tile) => `${tile.z}/${tile.x}/${tile.y}`));
      const savedTileKeys = new Set((await listOfflineMapTileKeys(selectedId)).filter((key) => allTileKeys.has(key)));
      let completed = savedTileKeys.size;
      let downloadedBytes = pack.tiles
        .filter((tile) => savedTileKeys.has(`${tile.z}/${tile.x}/${tile.y}`))
        .reduce((total, tile) => total + (Number(tile.sizeBytes) || 0), 0);
      setProgress({ completed, total: pack.tiles.length });
      const localPack = {
        ...pack,
        packId: selectedId,
        status: 'downloading',
        downloadedCount: completed,
        downloadedBytes,
      };
      await saveOfflineMapPack(localPack);
      await refreshInstalled();

      const remainingTiles = pack.tiles.filter((tile) => !savedTileKeys.has(`${tile.z}/${tile.x}/${tile.y}`));
      let failedTiles = 0;
      for (let index = 0; index < remainingTiles.length; index += 6) {
        if (controller.signal.aborted) throw new Error('تم إيقاف تنزيل الخريطة. يمكنك استكمال الحزمة لاحقاً.');
        const batch = remainingTiles.slice(index, index + 6);
        const settled = await Promise.allSettled(batch.map((tile) => fetchTileWithRetries(selectedId, tile, controller.signal)));
        const downloaded = settled.filter((result) => result.status === 'fulfilled').map((result) => result.value);
        failedTiles += settled.filter((result) => result.status === 'rejected').length;
        await saveOfflineMapTiles(selectedId, downloaded);
        completed += downloaded.length;
        downloadedBytes += downloaded.reduce((total, tile) => total + tile.blob.size, 0);
        setProgress({ completed, total: pack.tiles.length });
        await saveOfflineMapPack({ ...localPack, downloadedCount: completed, downloadedBytes, status: 'downloading' });
        if (controller.signal.aborted) throw new Error('تم إيقاف تنزيل الخريطة. يمكنك استكمال الحزمة لاحقاً.');
      }
      const complete = completed === pack.tiles.length && failedTiles === 0;
      const finalStatus = complete ? 'ready' : 'partial';
      await saveOfflineMapPack({ ...localPack, status: finalStatus, downloadedCount: completed, downloadedBytes });
      await refreshInstalled();
      if (!complete) setError(`حُفظت الحزمة جزئياً؛ تعذر تنزيل ${failedTiles} بلاطة بعد 3 محاولات. اضغط «استكمال التنزيل» عند استقرار الاتصال.`);
    } catch (caught) {
      const message = caught.message || 'تعذر تنزيل حزمة الخريطة.';
      setError(message);
      const savedPack = (await listOfflineMapPacks().catch(() => [])).find((pack) => pack.packId === selectedId);
      if (savedPack && savedPack.status !== 'ready') {
        await saveOfflineMapPack({ ...savedPack, status: 'partial', lastError: message }).catch(() => undefined);
        await refreshInstalled().catch(() => undefined);
      }
    } finally {
      if (downloadController.current === controller) downloadController.current = null;
      setDownloading(false);
    }
  }

  async function removePack() {
    if (!selectedInstalledPack) return;
    if (!window.confirm(`حذف خريطة «${selectedDefinition.name}» من ذاكرة هذا الهاتف؟`)) return;
    try {
      await deleteOfflineMapPack(selectedId);
      await refreshInstalled();
    } catch (caught) {
      setError(caught.message || 'تعذر حذف الخريطة المحلية.');
    }
  }

  const downloadAllowed = Boolean(selectedCatalogPack?.available && online && !offlineOnly);
  const onlineNow = online && !offlineOnly;
  const hasLocalPack = ['ready', 'partial'].includes(selectedInstalledPack?.status);
  const canRenderMap = hasLocalPack || onlineNow;
  const effectiveMapPack = hasLocalPack
    ? selectedInstalledPack
    : { ...selectedDefinition, ...(selectedCatalogPack ?? {}), packId: selectedId };

  const loadMapTile = useMemo(() => async (pack, tile) => {
    const localBlob = await getOfflineMapTile(pack.packId, tile.z, tile.x, tile.y).catch(() => null);
    if (localBlob) return localBlob;
    if (onlineNow && selectedCatalogPack?.available && tile.z >= selectedCatalogPack.minZoom && tile.z <= selectedCatalogPack.maxZoom) {
      try {
        return await fetchWithTimeout(`/api/rep/map/tiles/${selectedCatalogPack.id}/${tile.z}/${tile.x}/${tile.y}`, {
          binary: true,
          timeoutMs: 6000,
        });
      } catch {
        return null;
      }
    }
    return null;
  }, [onlineNow, selectedCatalogPack]);

  const locatedCount = mapMachines.filter((m) => Number.isFinite(m.latitude) && Number.isFinite(m.longitude)).length;

  return (
    <section className="rep-offline-map-panel" aria-label="خريطة ماكينات اليوم">
      <div className="rep-offline-map-panel-head">
        <div>
          <span className="rep-eyebrow">خريطة الماكينات التفاعلية · {locatedCount} محددة الموقع من {mapMachines.length}</span>
          <h3>خريطة الماكينات والمسار</h3>
        </div>
        <div className="rep-map-head-controls">
          {Array.isArray(filteredMachines) && (
            <button
              type="button"
              className={`rep-map-chip-btn ${showFilteredOnly ? 'active' : ''}`}
              onClick={() => setShowFilteredOnly((value) => !value)}
              title="التبديل بين الماكينات المصفّاة حالياً وكل ماكينات اليوم"
            >
              {showFilteredOnly ? `حسب التصفية (${filteredMachines.length})` : `كل الماكينات (${allRouteMachines.length})`}
            </button>
          )}
          <button
            type="button"
            className={`rep-map-chip-btn ${packsOpen ? 'active' : ''}`}
            onClick={() => setPacksOpen((value) => !value)}
          >
            {hasLocalPack ? 'أوفلاين ✓' : 'تنزيل أوفلاين'} {packsOpen ? '▴' : '▾'}
          </button>
          <span className={`rep-map-network ${onlineNow ? 'online' : ''}`}>{onlineNow
            ? hasLocalPack ? 'متصل · محفوظة أوفلاين' : 'متصل · خريطة مباشرة'
            : selectedInstalledPack?.status === 'ready' ? 'أوفلاين · خريطة محفوظة' : 'أوفلاين · بلا خريطة'}</span>
        </div>
      </div>

      {canRenderMap && (
        <OfflineRouteMap
          pack={effectiveMapPack}
          machines={mapMachines}
          gps={gps}
          selectedMachine={focusMachine}
          tileLoader={loadMapTile}
          enableClustering={mapMachines.length > 25}
          onMachineSelect={onMachineSelect}
        />
      )}

      {(packsOpen || (!canRenderMap && !onlineNow)) && (
        <div className="rep-map-packs-drawer">
          <div className="rep-map-pack-row">
            <label>
              <span>اختر حزمة المنطقة للعمل دون إنترنت</span>
              <select value={selectedId} onChange={(event) => choosePack(event.target.value)} disabled={downloading}>
                {OFFLINE_MAP_PACKS.map((pack) => <option key={pack.id} value={pack.id}>{pack.name}</option>)}
              </select>
            </label>
            <div className="rep-map-pack-actions">
              <button type="button" className="rep-button rep-button-primary" onClick={() => void downloadPack()} disabled={!downloadAllowed || downloading}>
                {downloading ? `جارٍ التنزيل ${progress.completed}/${progress.total}` : selectedInstalledPack?.status === 'partial' ? 'استكمال التنزيل' : selectedInstalledPack?.status === 'ready' ? 'تحديث الحزمة' : 'تحميل الخريطة'}
              </button>
              {selectedInstalledPack && <button type="button" className="rep-button rep-button-light" onClick={() => void removePack()} disabled={downloading}>حذف من الهاتف</button>}
              {downloading && <button type="button" className="rep-button rep-button-danger-light" onClick={() => downloadController.current?.abort()}>إيقاف</button>}
            </div>
          </div>
          {downloading && <div className="rep-map-progress" role="progressbar" aria-valuemin="0" aria-valuemax={progress.total} aria-valuenow={progress.completed}>
            <span style={{ width: `${progress.total ? (progress.completed / progress.total) * 100 : 0}%` }} />
          </div>}
          <div className="rep-map-pack-summary" role="status">
            {selectedInstalledPack?.status === 'ready'
              ? `محفوظة محلياً · ${formatSize(selectedInstalledPack.sizeBytes)} · ${Number(selectedInstalledPack.tileCount).toLocaleString('ar-EG')} بلاطة${selectedInstalledPack.attribution ? ` · ${selectedInstalledPack.attribution}` : ''}`
              : selectedInstalledPack?.status === 'partial'
                ? `تنزيل جزئي: ${Number(selectedInstalledPack.downloadedCount ?? 0).toLocaleString('ar-EG')} بلاطة محفوظة؛ يمكنك الاستكمال عند توفر الخادم.`
                : selectedCatalogPack?.available
                  ? `${selectedCatalogPack.sourceName || 'خريطة الخادم'} · ${formatSize(selectedCatalogPack.sizeBytes)} · ${Number(selectedCatalogPack.tileCount).toLocaleString('ar-EG')} بلاطة · التكبير ${selectedCatalogPack.minZoom}–${selectedCatalogPack.maxZoom}`
                  : catalogLoading
                    ? 'جارٍ فحص الحزم المحلية على الخادم…'
                    : selectedCatalogPack?.reason || (online ? 'تعذر التحقق من حزمة المنطقة.' : 'لا توجد نسخة محلية من هذه المنطقة بعد؛ اتصل بالخادم لتنزيلها أولاً.')}
          </div>
          {selectedMapUnavailable && <aside className="rep-map-warning rep-map-provisioning" role="status">
            <strong>{mapPackageMissing ? 'بيانات الخريطة غير مهيأة على خادم MADAR' : mapRegionMissing ? 'حزمة الخريطة لا تغطي هذه المنطقة' : 'لا توجد حزمة قابلة للتنزيل لهذه المنطقة حالياً'}</strong>
            <span>{mapPackageMissing
              ? 'يمكنك عرض الخريطة المباشرة أثناء الاتصال بالإنترنت؛ أوفر حزمة MBTiles للعمل بلا إنترنت.'
              : mapRegionMissing
                ? 'ملف MBTiles موجود، لكنه لا يحتوي بلاطات للمنطقة أو مستويات التكبير المطلوبة.'
                : selectedCatalogPack.reason || 'تحقق من صيغة ملف MBTiles وحدود الحجم والتغطية.'}</span>
          </aside>}
        </div>
      )}
      {!catalog.length && !online && !hasLocalPack && <p className="rep-map-warning">لا يمكن تنزيل خرائط جديدة أثناء انقطاع الاتصال. نزّل الحزمة المطلوبة مسبقاً عند توفر الإنترنت.</p>}
      {error && <p className="rep-map-error" role="alert">{error}</p>}
      <p className="rep-map-disclaimer">اضغط على أي دبوس على الخريطة لمعاينة الماكينة وفتح الزيارة أو التوجيه عبر GPS.</p>
    </section>
  );
}
