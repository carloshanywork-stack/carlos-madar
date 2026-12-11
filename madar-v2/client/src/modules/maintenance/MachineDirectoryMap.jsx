import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/format.js';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { listOfflineMapPacks } from '../rep/offline-store.js';
import OfflineRouteMap from '../rep/OfflineRouteMap.jsx';
import './machine-directory-map.css';

const FALLBACK_BOUNDS = { west: 24.5, south: 21.5, east: 37.2, north: 31.8 };
const EGYPT_CENTER = { latitude: 26.8206, longitude: 30.8025 };

async function fetchLocalServerTile(pack, tile) {
  const endpoint = pack?.serverPackId
    ? `/api/rep/map/tiles/${pack.serverPackId}/${tile.z}/${tile.x}/${tile.y}`
    : `/api/supervisor/map/tiles/${tile.z}/${tile.x}/${tile.y}`;
  const response = await fetch(endpoint, {
    credentials: 'include',
    cache: 'no-store',
  });
  if (response.status === 204) return null;
  if (!response.ok) throw new Error(`تعذر تحميل بلاطة الخريطة المحلية (${response.status}).`);
  return response.blob();
}

export default function MachineDirectoryMap({
  machines = [],
  publicSites = [],
  counts = {},
  governorateCoverage = [],
  locationStatus = 'all',
  selectedMachineId = null,
  onSelectMachine = null,
  onRefreshMap = null,
}) {
  const [packs, setPacks] = useState([]);
  const [packId, setPackId] = useState('');
  const [loading, setLoading] = useState(true);
  const [showPublicSites, setShowPublicSites] = useState(true);
  const [showCoveragePanel, setShowCoveragePanel] = useState(false);
  const [showUnlocatedPanel, setShowUnlocatedPanel] = useState(false);
  const [unlocatedSearch, setUnlocatedSearch] = useState('');

  const [selectedPoint, setSelectedPoint] = useState(null);
  const [latestPhotos, setLatestPhotos] = useState(null);
  const [photosLoading, setPhotosLoading] = useState(false);
  const [routeData, setRouteData] = useState(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState(null);

  // CIB directory import state
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState(null);
  const [importPreview, setImportPreview] = useState(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const [linkMachineId, setLinkMachineId] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([
      listOfflineMapPacks().catch(() => []),
      fetch('/api/supervisor/map/status', { credentials: 'include', cache: 'no-store' })
        .then((response) => response.ok ? response.json() : null)
        .catch(() => null),
      fetch('/api/rep/map/packs', { credentials: 'include', cache: 'no-store' })
        .then((response) => response.ok ? response.json() : null)
        .catch(() => null),
    ]).then(([saved, serverMap, repCatalog]) => {
      if (!active) return;
      const localPacks = saved.filter((pack) => pack.status === 'ready');
      const serverRegionalPacks = (repCatalog?.packs || [])
        .filter((p) => p.available)
        .map((p) => ({
          ...p,
          id: p.id,
          packId: `server-${p.id}`,
          serverPackId: p.id,
          name: p.name,
          tileCount: Number(p.tileCount) || 0,
          minZoom: Number(p.minZoom) || 5,
          maxZoom: Number(p.maxZoom) || 14,
          bounds: p.coverageBounds || p.bounds || FALLBACK_BOUNDS,
          serverSource: true,
        }));
      const fallbackOverview = serverMap?.renderable ? [{
        ...serverMap,
        id: 'server-local',
        packId: 'server-local',
        name: serverMap.name || 'خريطة مصر العامة',
        tileCount: Number(serverMap.tileCount) || 0,
        minZoom: Number(serverMap.minZoom) || 5,
        maxZoom: Number(serverMap.maxZoom) || 11,
        bounds: serverMap.bounds || FALLBACK_BOUNDS,
        serverSource: true,
      }] : [];
      const choices = serverRegionalPacks.length > 0
        ? [...serverRegionalPacks, ...localPacks]
        : [...fallbackOverview, ...localPacks];
      setPacks(choices);
      setPackId((current) => choices.some((pack) => pack.packId === current) ? current : choices[0]?.packId ?? '');
    }).catch(() => {
      if (active) setPacks([]);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const selectedPack = packs.find((pack) => pack.packId === packId);

  const mapMachines = useMemo(() => {
    const points = [];
    for (const machine of machines) {
      const base = {
        id: machine.id,
        machineId: machine.id,
        cardId: `machine-${machine.id}`,
        machineCode: machine.code,
        code: machine.code,
        arabicName: machine.name_ar,
        name_ar: machine.name_ar,
        regionName: machine.area,
        area: machine.area,
        canVisit: true,
        isCompleted: false,
        latest_visit: machine.latest_visit,
        is_location_locked: Boolean(machine.is_location_locked),
        isLocationLocked: Boolean(machine.is_location_locked),
      };
      if (Number.isFinite(machine.latitude) && Number.isFinite(machine.longitude)) {
        points.push({ ...base, ...machine, ...base, isUnverifiedPin: !machine.is_location_locked });
      }
      if (Number.isFinite(machine.correction_latitude) && Number.isFinite(machine.correction_longitude)) {
        points.push({
          ...base,
          id: machine.id,
          machineId: machine.id,
          cardId: `correction-${machine.id}`,
          machineCode: `بلاغ ${machine.correction_reported_code || machine.code}`,
          arabicName: machine.correction_reported_name || 'موقع مقترح من بلاغ مندوب',
          latitude: machine.correction_latitude,
          longitude: machine.correction_longitude,
          isCorrectionPin: true,
        });
      }
    }
    if (showPublicSites) {
      for (const site of publicSites) {
        if (!Number.isFinite(site.latitude) || !Number.isFinite(site.longitude)) continue;
        points.push({
          id: `cib-site-${site.id}`,
          siteId: site.id,
          cardId: `cib-site-${site.id}`,
          machineCode: site.external_id || `CIB-${site.id}`,
          code: site.external_id || `CIB-${site.id}`,
          arabicName: site.name_ar,
          name_ar: site.name_ar,
          regionName: site.governorate || '',
          area: site.governorate || '',
          address: site.address || '',
          latitude: site.latitude,
          longitude: site.longitude,
          isPublicSite: true,
          siteType: site.site_type,
          source: site.source,
          verifiedAt: site.verified_at,
          linkedMachines: site.linkedMachines || [],
        });
      }
    }
    return points;
  }, [machines, publicSites, showPublicSites]);

  const unlocatedMachines = useMemo(() => {
    const q = unlocatedSearch.trim().toLowerCase();
    return machines.filter((m) => {
      const missing = !m.is_location_locked || !Number.isFinite(m.latitude) || !Number.isFinite(m.longitude);
      if (!missing) return false;
      if (!q) return true;
      return String(m.code ?? '').toLowerCase().includes(q)
        || String(m.name_ar ?? '').toLowerCase().includes(q)
        || String(m.area ?? '').toLowerCase().includes(q);
    });
  }, [machines, unlocatedSearch]);

  useEffect(() => {
    if (selectedMachineId) {
      const match = mapMachines.find((m) => !m.isPublicSite && m.id === selectedMachineId && !m.isCorrectionPin);
      if (match) setSelectedPoint(match);
    }
  }, [selectedMachineId, mapMachines]);

  // Fetch latest maintenance photos on demand when a MADAR machine is selected
  useEffect(() => {
    if (!selectedPoint || selectedPoint.isPublicSite || selectedPoint.isCorrectionPin) {
      setLatestPhotos(null);
      setPhotosLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    setPhotosLoading(true);
    fetch(`/api/maintenance/machines/${selectedPoint.id}/latest-photos`, {
      credentials: 'include',
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setLatestPhotos(data))
      .catch(() => { if (!controller.signal.aborted) setLatestPhotos(null); })
      .finally(() => { if (!controller.signal.aborted) setPhotosLoading(false); });
    return () => controller.abort();
  }, [selectedPoint?.id, selectedPoint?.isPublicSite, selectedPoint?.isCorrectionPin]);

  async function loadOptionalRepRoute() {
    if (!selectedPoint || selectedPoint.isPublicSite) return;
    setRouteLoading(true);
    setRouteError(null);
    try {
      const response = await fetch(`/api/maintenance/machines/${selectedPoint.id}/route`, { credentials: 'include' });
      if (!response.ok) {
        if (response.status === 404) { setRouteData(null); return; }
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `تعذر جلب مسار المندوب (${response.status})`);
      }
      setRouteData(await response.json());
    } catch (err) {
      setRouteError(err.message || 'تعذر تحميل مسار المندوب');
    } finally {
      setRouteLoading(false);
    }
  }

  function handlePointSelect(point) {
    setSelectedPoint(point);
    setRouteData(null);
    setRouteError(null);
    setLinkMachineId('');
    if (onSelectMachine && !point?.isPublicSite) {
      onSelectMachine(point ? { id: point.id, code: point.code || point.machineCode } : null);
    }
  }

  function handleClearSelection() {
    setSelectedPoint(null);
    setLatestPhotos(null);
    setRouteData(null);
    setRouteError(null);
    if (onSelectMachine) onSelectMachine(null);
  }

  async function handlePreviewCibImport(event) {
    event.preventDefault();
    if (!importFile) { setImportError('اختر ملف CSV أو Excel أولاً.'); return; }
    setImportBusy(true);
    setImportError('');
    try {
      const formData = new FormData();
      formData.append('file', importFile);
      formData.append('source', 'cib_official');
      const res = await fetch('/api/maintenance/cib-sites/import-preview', {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'تعذر معاينة الملف.');
      setImportPreview(body);
    } catch (err) {
      setImportError(err.message || 'تعذر قراءة الملف.');
    } finally {
      setImportBusy(false);
    }
  }

  async function handleCommitCibImport() {
    if (!importPreview?.preview?.length) return;
    setImportBusy(true);
    setImportError('');
    try {
      await api.post('/api/maintenance/cib-sites/import', {
        source: importPreview.source || 'cib_official',
        rows: importPreview.preview.filter((r) => r.valid),
      });
      setImportOpen(false);
      setImportPreview(null);
      setImportFile(null);
      if (onRefreshMap) await onRefreshMap();
    } catch (err) {
      setImportError(errorMessage(err));
    } finally {
      setImportBusy(false);
    }
  }

  async function handleLinkSiteToMachine() {
    if (!selectedPoint?.siteId || !linkMachineId) return;
    setLinkBusy(true);
    try {
      await api.post(`/api/maintenance/cib-sites/${selectedPoint.siteId}/link`, {
        machineId: Number(linkMachineId),
        matchMethod: 'manual',
      });
      setLinkMachineId('');
      if (onRefreshMap) await onRefreshMap();
    } catch (err) {
      setRouteError(errorMessage(err));
    } finally {
      setLinkBusy(false);
    }
  }

  return (
    <section className="madar-panel madar-section madar-machine-map-section" aria-label="خريطة دليل الماكينات">
      <div className="madar-machine-map-heading" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <strong>خريطة الماكينات ومواقع CIB العامة</strong>
          <small>تُعرض بلاطات الخرائط المحلية فقط؛ مصدر التحقق الرسمي: cibeg.com/arabic/Pages/branchesandatms.aspx</small>
        </div>
        <div className="madar-inline-wrap" style={{ gap: 8 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.85rem' }}>
            <input type="checkbox" checked={showPublicSites} onChange={(e) => setShowPublicSites(e.target.checked)} />
            مواقع CIB العامة في مصر ({publicSites.length})
          </label>
          <Button size="small" variant="secondary" onClick={() => setShowCoveragePanel((v) => !v)}>
            تغطية المحافظات ({governorateCoverage.length})
          </Button>
          <Button size="small" variant="secondary" onClick={() => setShowUnlocatedPanel((v) => !v)}>
            ماكينات تحتاج إحداثيات ({unlocatedMachines.length})
          </Button>
          <Button size="small" variant="secondary" onClick={() => { setImportError(''); setImportPreview(null); setImportOpen(true); }}>
            استيراد مواقع CIB (CSV/Excel)
          </Button>
          {selectedPack && (
            <label className="madar-machine-map-pack">حزمة الخريطة
              <select value={packId} onChange={(event) => setPackId(event.target.value)}>
                {packs.map((pack) => <option key={pack.packId} value={pack.packId}>{pack.name}</option>)}
              </select>
            </label>
          )}
        </div>
      </div>

      {showCoveragePanel && governorateCoverage.length > 0 && (
        <div className="madar-table-wrap" style={{ marginBottom: 12, maxHeight: 220, overflowY: 'auto' }}>
          <table className="madar-table">
            <thead><tr><th>المحافظة / المنطقة</th><th>إجمالي الماكينات</th><th>موقع مثبت</th><th>تحتاج إحداثيات</th><th>مواقع CIB العامة</th></tr></thead>
            <tbody>{governorateCoverage.map((row) => (
              <tr key={row.governorate}>
                <td><strong>{row.governorate}</strong></td>
                <td>{row.total}</td>
                <td>{row.located}</td>
                <td>{row.unlocated}</td>
                <td>{row.publicSitesCount}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      {showUnlocatedPanel && (
        <div style={{ marginBottom: 12, padding: 10, border: '1px solid var(--madar-border)', borderRadius: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <strong>ماكينات تحتاج إحداثيات ({unlocatedMachines.length})</strong>
            <input
              type="search"
              value={unlocatedSearch}
              onChange={(e) => setUnlocatedSearch(e.target.value)}
              placeholder="بحث بالكود أو الاسم أو المنطقة..."
              style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--madar-border)', minWidth: 220 }}
            />
          </div>
          <div style={{ maxHeight: 180, overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 }}>
            {unlocatedMachines.slice(0, 60).map((m) => (
              <div key={m.id} style={{ fontSize: '0.82rem', padding: '4px 8px', background: 'var(--madar-surface-alt)', borderRadius: 6 }}>
                <span className="madar-code">{m.code}</span> · {m.name_ar} <small>({m.area})</small>
              </div>
            ))}
          </div>
        </div>
      )}

      {loading ? <p className="madar-muted">جارٍ فحص حزم الخرائط المحلية…</p> : selectedPack ? <>
        <div className="madar-machine-map-legend">
          <span><i className="machine-pin" style={{ background: '#168267' }} />ماكينات مدار ({counts.located ?? '—'} مثبت)</span>
          <span><i className="machine-pin" style={{ background: '#d97706' }} />مواقع CIB العامة ({publicSites.length})</span>
          <span><i className="correction-pin" />بلاغ تصحيح ({counts.pending_correction ?? 0})</span>
          <small>الإجمالي {counts.total ?? machines.length} · تحتاج إحداثيات {counts.unlocated ?? '—'}{locationStatus !== 'all' ? ` (${locationStatus})` : ''}</small>
        </div>
        {!mapMachines.length && <p className="madar-machine-map-unlocated">لا توجد نقاط بإحداثيات في هذه التصفية.</p>}
        <OfflineRouteMap
          pack={selectedPack}
          machines={mapMachines}
          selectedMachine={selectedPoint}
          routeData={routeData}
          routeLoading={routeLoading}
          gps={null}
          enableClustering
          initialCenter={EGYPT_CENTER}
          initialZoom={6}
          onMachineSelect={handlePointSelect}
          tileLoader={selectedPack.serverSource ? fetchLocalServerTile : undefined}
        />

        {selectedPoint && selectedPoint.isPublicSite && (
          <div className="madar-machine-map-route-panel" role="status">
            <div className="madar-machine-map-route-header">
              <div className="madar-machine-map-route-title">
                <span className="madar-pin-badge unverified">{selectedPoint.siteType === 'branch' ? 'فرع CIB + ATM' : 'ATM CIB مستقلة'}</span>
                <strong><span dir="ltr">{selectedPoint.machineCode}</span> — {selectedPoint.arabicName}</strong>
                <small>({selectedPoint.area || 'غير محدد'})</small>
              </div>
              <button type="button" className="madar-machine-map-reset-btn" onClick={handleClearSelection}>إلغاء التحديد ✕</button>
            </div>
            <div className="madar-machine-map-route-coords">
              <span>العنوان: {selectedPoint.address || 'غير متاح'}</span> ·{' '}
              <span>الإحداثيات: <code>{Number(selectedPoint.latitude).toFixed(6)}, {Number(selectedPoint.longitude).toFixed(6)}</code></span> ·{' '}
              <span>المصدر: {selectedPoint.source} · تاريخ التحقق: {selectedPoint.verifiedAt || '—'}</span>
            </div>
            <div style={{ marginTop: 8 }}>
              <strong>ماكينات مدار المرتبطة ({selectedPoint.linkedMachines?.length ?? 0}):</strong>
              {selectedPoint.linkedMachines?.length ? (
                <ul style={{ margin: '4px 0', paddingInlineStart: 18, fontSize: '0.85rem' }}>
                  {selectedPoint.linkedMachines.map((lm) => (
                    <li key={lm.machineId}>
                      <span className="madar-code">{lm.machineCode}</span> — {lm.machineName} ({lm.matchMethod})
                      {lm.distanceMeters !== null && ` · فرق الإحداثيات عن الدليل: ${lm.distanceMeters} متر`}
                      {lm.isLocationLocked && ' · موقع مدار المثبت محفوظ'}
                    </li>
                  ))}
                </ul>
              ) : <span className="madar-muted" style={{ marginInlineStart: 6 }}>غير مربوط بماكينة مدار بعد.</span>}
              <div className="madar-inline-wrap" style={{ gap: 8, marginTop: 8 }}>
                <select value={linkMachineId} onChange={(e) => setLinkMachineId(e.target.value)} style={{ maxWidth: 280 }}>
                  <option value="">-- اختر ماكينة مدار للربط --</option>
                  {machines.map((m) => <option key={m.id} value={m.id}>{m.code} - {m.name_ar}</option>)}
                </select>
                <Button size="small" disabled={!linkMachineId || linkBusy} onClick={handleLinkSiteToMachine}>
                  {linkBusy ? 'جارٍ الربط...' : 'ربط بماكينة مدار'}
                </Button>
              </div>
            </div>
          </div>
        )}

        {selectedPoint && !selectedPoint.isPublicSite && (
          <div className="madar-machine-map-route-panel" role="status">
            <div className="madar-machine-map-route-header">
              <div className="madar-machine-map-route-title">
                <span className={`madar-pin-badge ${selectedPoint.isCorrectionPin ? 'correction' : selectedPoint.isUnverifiedPin ? 'unverified' : 'locked'}`}>
                  {selectedPoint.isCorrectionPin ? 'موقع مقترح في بلاغ' : selectedPoint.isUnverifiedPin ? 'موقع غير مؤكد' : 'موقع مثبت ومغلق'}
                </span>
                <strong><span dir="ltr">{selectedPoint.machineCode}</span> — {selectedPoint.arabicName}</strong>
                <small>({selectedPoint.regionName || selectedPoint.area})</small>
              </div>
              <div className="madar-inline-wrap" style={{ gap: 6 }}>
                <a
                  href={`https://www.google.com/maps/dir/?api=1&destination=${selectedPoint.latitude},${selectedPoint.longitude}`}
                  target="_blank"
                  rel="noreferrer"
                  className="madar-button madar-button-secondary madar-button-small"
                >
                  فتح الاتجاهات ↗
                </a>
                <Button size="small" variant="secondary" disabled={routeLoading} onClick={loadOptionalRepRoute}>
                  {routeLoading ? 'جارٍ الجلب...' : 'استرجاع مسار المندوب'}
                </Button>
                <button type="button" className="madar-machine-map-reset-btn" onClick={handleClearSelection}>إلغاء التحديد ✕</button>
              </div>
            </div>

            <div className="madar-machine-map-route-coords">
              <span>العنوان / المنطقة: {selectedPoint.area_name || selectedPoint.area || '—'}</span> ·{' '}
              <span>الإحداثيات: <code>{Number(selectedPoint.latitude).toFixed(6)}, {Number(selectedPoint.longitude).toFixed(6)}</code></span>
            </div>

            <div style={{ marginTop: 10 }}>
              <strong>صور أحدث بطاقة صيانة:</strong>
              {photosLoading ? (
                <small className="madar-muted" style={{ marginInlineStart: 8 }}>جارٍ تحميل الصور المصغرة…</small>
              ) : latestPhotos?.hasPhotos ? (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: '0.82rem', marginBottom: 6 }}>
                    أمر الصيانة: <Link className="madar-table-link madar-code" to={`/maintenance/${latestPhotos.orderId}`}>{latestPhotos.orderCode}</Link>{' '}
                    · التاريخ: {latestPhotos.capturedAt ? new Intl.DateTimeFormat('ar-EG-u-nu-latn', { dateStyle: 'medium', timeZone: 'Africa/Cairo' }).format(new Date(latestPhotos.capturedAt)) : '—'}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {latestPhotos.beforeThumbnailUrls.map((thumb, idx) => (
                      <a key={`b-${idx}`} href={latestPhotos.beforePhotoUrls[idx]} target="_blank" rel="noreferrer" title="قبل الصيانة">
                        <img src={thumb} alt={`قبل ${idx + 1}`} style={{ width: 68, height: 68, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--madar-border)' }} />
                      </a>
                    ))}
                    {latestPhotos.afterThumbnailUrls.map((thumb, idx) => (
                      <a key={`a-${idx}`} href={latestPhotos.afterPhotoUrls[idx]} target="_blank" rel="noreferrer" title="بعد الصيانة">
                        <img src={thumb} alt={`بعد ${idx + 1}`} style={{ width: 68, height: 68, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--madar-border)' }} />
                      </a>
                    ))}
                  </div>
                </div>
              ) : (
                <small className="madar-muted" style={{ marginInlineStart: 8 }}>لا توجد صور صيانة مسجلة لهذه الماكينة حتى الآن.</small>
              )}
            </div>

            {routeError && <div className="madar-machine-route-error"><small>{routeError}</small></div>}
            {!routeLoading && routeData?.summary?.hasRoute && (
              <div className="madar-machine-route-summary" style={{ marginTop: 8 }}>
                <div className="madar-machine-route-stats">
                  <div><strong>المندوب:</strong> {routeData.visit?.representative_name || routeData.route?.rep_name || 'مندوب الصيانة'}</div>
                  <div><strong>إجمالي المسافة:</strong> {routeData.summary.totalDistanceKm} كم</div>
                  <div><strong>نقاط الـ GPS:</strong> {routeData.summary.pointCount}</div>
                </div>
              </div>
            )}
          </div>
        )}
      </> : <Alert tone="info">
        لا توجد حزمة MBTiles محلية جاهزة على هذا الجهاز؛ سيظل دليل الماكينات والفلاتر متاحاً دون الخريطة.
      </Alert>}

      <Modal open={importOpen} onClose={() => setImportOpen(false)} title="استيراد مواقع CIB العامة في مصر (CSV / Excel)">
        <div className="madar-stack">
          {importError && <Alert tone="error">{importError}</Alert>}
          <p style={{ fontSize: '0.85rem', color: 'var(--madar-muted)' }}>
            المصدر الرسمي للتحقق: <code>https://www.cibeg.com/arabic/Pages/branchesandatms.aspx</code>. لن تُعدَّل إحداثيات ماكينات مدار المثبتة عند الاستيراد.
          </p>
          <form onSubmit={handlePreviewCibImport} className="madar-inline-wrap" style={{ gap: 8 }}>
            <input type="file" accept=".csv,.xlsx,.xls" onChange={(e) => setImportFile(e.target.files?.[0] ?? null)} />
            <Button type="submit" disabled={importBusy}>{importBusy ? 'جارٍ الفحص...' : 'معاينة قبل الحفظ'}</Button>
          </form>
          {importPreview && (
            <div className="madar-stack">
              <div style={{ fontSize: '0.85rem' }}>
                إجمالي الصفوف: <strong>{importPreview.totalRows}</strong> · صالحة: <strong>{importPreview.validRows}</strong> · تطابق مؤكد بالكود: <strong>{importPreview.confirmedCount}</strong> · مقترحة بالقرب والاسم: <strong>{importPreview.suggestedCount}</strong>
              </div>
              <div className="madar-table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
                <table className="madar-table">
                  <thead><tr><th>الاسم</th><th>النوع</th><th>المحافظة</th><th>التطابق</th></tr></thead>
                  <tbody>{importPreview.preview.slice(0, 50).map((row) => (
                    <tr key={row.rowNumber}>
                      <td>{row.nameAr || '—'}</td>
                      <td>{row.siteType}</td>
                      <td>{row.governorate || '—'}</td>
                      <td>{row.matchStatus === 'confirmed_id' ? `مؤكد: ${row.autoLinkedMachine?.code}` : row.matchStatus === 'suggested' ? `مقترح: ${row.suggestedMatches[0]?.code}` : row.matchStatus}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <Button variant="secondary" onClick={() => setImportPreview(null)}>إلغاء المعاينة</Button>
                <Button variant="primary" disabled={importBusy || !importPreview.validRows} onClick={handleCommitCibImport}>
                  تأكيد وحفظ المواقع ({importPreview.validRows})
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>
    </section>
  );
}
