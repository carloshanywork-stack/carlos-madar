import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { regionAccessLabel } from '../../lib/regions.js';
import './supervisor-radar.css';
import LocationReviews from './LocationReviews.jsx';
import SupervisorRadarMap from './SupervisorRadarMap.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';
import Alert from '../../components/ui/Alert.jsx';
import OperationalImageViewer from '../../components/ui/OperationalImageViewer.jsx';

const STATUS = {
  active: { label: 'على المسار', color: '#168569' },
  onsite: { label: 'في موقع صيانة', color: '#d3931b' },
  stationary: { label: 'في الوردية · ثابت', color: '#2563eb' },
  offline: { label: 'خارج الوردية / أوفلاين', color: '#88939d' },
};

function formatTime(value) {
  if (!value) return 'لا توجد إشارة مسجلة';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return 'غير معروف';
  return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return 'غير متاح';
  if (seconds < 60) return `${seconds} ثانية`;
  const minutes = Math.floor(seconds / 60);
  return `${Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)} س ` : ''}${minutes % 60} د`;
}

function formatSpeed(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} كم/س` : 'غير متاحة';
}

function locationAge(value) {
  const timestamp = Date.parse(value ?? '');
  return Number.isFinite(timestamp) ? formatDuration(Math.max(0, Math.floor((Date.now() - timestamp) / 1000))) : 'غير متاح';
}

function currentLocalDate() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).filter((part) => part.type !== 'literal').map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shiftLocalDate(baseDate, offsetDays) {
  const [year, month, day] = baseDate.split('-').map(Number);
  const utc = Date.UTC(year, month - 1, day + offsetDays);
  return new Date(utc).toISOString().slice(0, 10);
}

export default function SupervisorRadarPage() {
  const [radar, setRadar] = useState(null);
  const [mapSettings, setMapSettings] = useState(null);
  const [visits, setVisits] = useState([]);
  const [overdueAttendance, setOverdueAttendance] = useState([]);
  const [activeTab, setActiveTab] = useState('route');
  const [selectedRep, setSelectedRep] = useState(null);
  const [rangeMode, setRangeMode] = useState('today'); // 'today' | 'last7' | 'custom'
  const [routeDate, setRouteDate] = useState(currentLocalDate);
  const [routeFrom, setRouteFrom] = useState(currentLocalDate);
  const [routeTo, setRouteTo] = useState(currentLocalDate);
  const manuallySelectedRouteDate = useRef(false);
  const routeRequestSeqRef = useRef(0);
  const [selectedRoute, setSelectedRoute] = useState(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeRevision, setRouteRevision] = useState(0);
  const [selectedVisit, setSelectedVisit] = useState(null);
  const [reviewNotes, setReviewNotes] = useState({});
  const [loading, setLoading] = useState(true);
  const [busyVisit, setBusyVisit] = useState(null);
  const [selectedBulkIds, setSelectedBulkIds] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [radarData, queueData, attendanceData, mapSettingsData] = await Promise.all([
        api.get('/api/supervisor/radar'),
        api.get('/api/supervisor/qa/queue'),
        api.get('/api/attendance/today').catch(() => null),
        api.get('/api/supervisor/map/status').catch(() => null),
      ]);
      setRadar(radarData);
      setMapSettings(mapSettingsData);
      const nextVisits = queueData.visits ?? [];
      const nextIds = new Set(nextVisits.map((visit) => Number(visit.id)));
      setSelectedBulkIds((current) => new Set([...current].filter((id) => nextIds.has(id))));
      setVisits(nextVisits);
      setOverdueAttendance(attendanceData?.overdue ?? []);
      setRouteRevision((revision) => revision + 1);
      setError('');
    } catch (requestError) {
      setError(requestError.message || 'تعذر تحميل بيانات الرادار والمراجعة.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // The authenticated app shell owns one SSE connection; this refresh reconciles reconnect gaps.
    const timer = window.setInterval(refresh, 60_000);
    const onOperationsEvent = (message) => {
      const event = message.detail;
      if (['system.reconcile-required', 'rep.machine.location-requested', 'rep.machine.location-reviewed', 'rep.machine.correction-submitted', 'rep.tracking.updated', 'rep.visit.submitted', 'rep.visit.reviewed', 'attendance.changed', 'overtime.pending'].includes(event?.type)) {
        void refresh();
      }
    };
    window.addEventListener('madar:operations-event', onOperationsEvent);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('madar:operations-event', onOperationsEvent);
    };
  }, [refresh]);

  const representatives = radar?.representatives ?? [];

  useEffect(() => {
    if (radar?.businessDate && !manuallySelectedRouteDate.current) {
      setRouteDate(radar.businessDate);
      if (rangeMode === 'today') {
        setRouteFrom(radar.businessDate);
        setRouteTo(radar.businessDate);
      } else if (rangeMode === 'last7') {
        setRouteFrom(shiftLocalDate(radar.businessDate, -6));
        setRouteTo(radar.businessDate);
      }
    }
  }, [radar?.businessDate, rangeMode]);

  useEffect(() => {
    const seq = ++routeRequestSeqRef.current;
    if (!selectedRep) {
      setSelectedRoute(null);
      setRouteLoading(false);
      return undefined;
    }
    let active = true;
    const controller = new AbortController();
    setRouteLoading(true);
    const query = rangeMode === 'today'
      ? `date=${encodeURIComponent(routeDate)}`
      : `from=${encodeURIComponent(routeFrom)}&to=${encodeURIComponent(routeTo)}`;
    api.get(`/api/supervisor/reps/${selectedRep}/route?${query}`, { signal: controller.signal })
      .then((result) => {
        if (active && seq === routeRequestSeqRef.current) {
          setSelectedRoute(result);
        }
      })
      .catch((requestError) => {
        if (requestError?.name === 'AbortError') return;
        if (active && seq === routeRequestSeqRef.current) {
          setError(requestError.message || 'تعذر تحميل خط سير المندوب.');
        }
      })
      .finally(() => {
        if (active && seq === routeRequestSeqRef.current) {
          setRouteLoading(false);
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [rangeMode, routeDate, routeFrom, routeTo, routeRevision, selectedRep]);

  const review = async (visit, action) => {
    const reviewNote = reviewNotes[visit.id] ?? '';
    setBusyVisit(visit.id);
    setError('');
    try {
      const reviewPath = visit.source === 'office' ? `/api/supervisor/card-photos/${visit.cardId}/review` : `/api/supervisor/visits/${visit.id}/review`;
      const result = await api.post(reviewPath, {
        action,
        ...(visit.source === 'office' ? { revision: visit.revision } : {}),
        note: action === 'reshoot' ? reviewNote.trim() : reviewNote.trim() || undefined,
      });
      setVisits((current) => current.filter((item) => item.id !== visit.id));
      setSelectedBulkIds((current) => { const next = new Set(current); next.delete(Number(visit.id)); return next; });
      setReviewNotes((current) => { const next = { ...current }; delete next[visit.id]; return next; });
      setSelectedVisit(null);
      setNotice(result.status === 'approved' ? `اعتُمدت زيارة الماكينة ${visit.machineCode}.` : `أُرسل طلب إعادة التصوير للمندوب ${visit.repName}.`);
      window.setTimeout(() => setNotice(''), 4500);
      void refresh();
    } catch (requestError) {
      setError(requestError.message || 'تعذر حفظ قرار المراجعة.');
    } finally {
      setBusyVisit(null);
    }
  };

  const approveDisplayedVisits = async () => {
    const visibleIds = visits.map((visit) => Number(visit.id));
    const visitIds = visibleIds.filter((id) => selectedBulkIds.has(id));
    if (!visitIds.length) {
      setError('حدد زيارة واحدة على الأقل من العناصر الظاهرة في طابور المراجعة.');
      return;
    }
    const confirmed = window.confirm(`اعتماد ${visitIds.length} زيارة محددة من القائمة الظاهرة؟\nسيتم الاعتماد ذرياً؛ إذا تعذر أحد المتطلبات فلن يُعتمد أي عنصر. لن تُؤرشف أوامر الصيانة.`);
    if (!confirmed) return;
    setBulkBusy(true);
    setError('');
    try {
      const selected = visits.filter((visit) => visitIds.includes(Number(visit.id)));
      const repVisitIds = selected.filter((visit) => visit.source !== 'office').map((visit) => Number(visit.id));
      const cardReviews = selected.filter((visit) => visit.source === 'office').map((visit) => ({ cardId: visit.cardId, revision: visit.revision }));
      const result = await api.post('/api/supervisor/visits/approve-all', { visitIds: repVisitIds, cardReviews });
      if (!result?.success || !Array.isArray(result.visitIds)
          || result.visitIds.some((id) => !repVisitIds.includes(Number(id)))
          || (result.cardIds ?? []).some((id) => !cardReviews.some((item) => item.cardId === Number(id)))) {
        throw new Error('استجابة الاعتماد لا تطابق الزيارات التي اخترتها. حدّث القائمة للتحقق من الحالة.');
      }
      const approvedCount = Number(result.approvedCount) || 0;
      const alreadyApprovedCount = Number(result.alreadyApprovedCount) || 0;
      setNotice(`اكتمل اعتماد ${approvedCount} زيارة جديدة${alreadyApprovedCount ? `؛ ${alreadyApprovedCount} كانت معتمدة سابقاً` : ''}. لم تُؤرشف أوامر الصيانة.`);
      setSelectedVisit(null);
      setSelectedBulkIds((current) => new Set([...current].filter((id) => !visitIds.includes(id))));
      await refresh();
    } catch (requestError) {
      const prerequisiteMessage = requestError.status === 409
        ? `لم يُعتمد أي عنصر؛ راجع متطلبات الزيارات المحددة (مثل وجود طلب إعادة تصوير أو أكثر من زيارة للبطاقة نفسها). ${requestError.message || ''}`
        : requestError.message || 'تعذر اعتماد الزيارات المحددة؛ لم يتم اعتماد أي زيارة بحسب الاستجابة.';
      setError(prerequisiteMessage);
      await refresh();
    } finally {
      setBulkBusy(false);
    }
  };

  const visibleRoute = useMemo(() => {
    if (!selectedRoute || selectedRoute?.representative?.id !== selectedRep) return null;
    if (rangeMode === 'today') {
      return selectedRoute.date === routeDate ? selectedRoute : null;
    }
    return selectedRoute.from === routeFrom && selectedRoute.to === routeTo ? selectedRoute : null;
  }, [rangeMode, routeDate, routeFrom, routeTo, selectedRep, selectedRoute]);

  const routeSummary = useMemo(() => {
    if (!visibleRoute) return { points: 0, emptyDays: [] };
    if (Array.isArray(visibleRoute.days)) {
      const points = visibleRoute.days.reduce((sum, day) => sum + (day.polyline?.length ?? 0), 0);
      const emptyDays = visibleRoute.days.filter((day) => !(day.polyline?.length)).map((day) => day.date);
      return { points, emptyDays };
    }
    const points = visibleRoute.polyline?.length ?? 0;
    return { points, emptyDays: points === 0 && visibleRoute.date ? [visibleRoute.date] : [] };
  }, [visibleRoute]);

  const applyTodayRange = () => {
    const today = radar?.businessDate || currentLocalDate();
    manuallySelectedRouteDate.current = true;
    setRangeMode('today');
    setRouteDate(today);
    setRouteFrom(today);
    setRouteTo(today);
  };

  const applyLast7Range = () => {
    const today = radar?.businessDate || currentLocalDate();
    manuallySelectedRouteDate.current = true;
    setRangeMode('last7');
    setRouteFrom(shiftLocalDate(today, -6));
    setRouteTo(today);
  };

  return (
    <div className="supervisor-page" dir="rtl">
      <PageHeader
        kicker="FIELD OPERATIONS · SUPERVISOR"
        title="رادار الإشراف الميداني"
        description="متابعة مسارات المندوبين على الخريطة ومراجعة واعتماد صور الزيارات."
        actions={
          <div className="supervisor-head-actions">
            <a className="supervisor-export" href="/api/supervisor/reports/approved-visits.xlsx">تنزيل Excel المعتمد ↓</a>
            <Button variant="secondary" onClick={() => { setLoading(true); void refresh(); }}>تحديث الرادار ↻</Button>
          </div>
        }
      />

      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {overdueAttendance.length > 0 && (
        <Alert tone="warning">
          <strong>تنبيه انصراف متأخر: </strong>
          <span>{overdueAttendance.map((record) => `${record.name} · تجاوز موعد الانصراف بـ ${record.overdue_hours} ساعة`).join('　 |　 ')}</span>
        </Alert>
      )}

      <div className="supervisor-mobile-tabs" style={{ display: 'flex', marginBottom: '1rem' }} role="tablist" aria-label="أقسام الإشراف">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'route'}
          className={`supervisor-mobile-tab ${activeTab === 'route' ? 'active' : ''}`}
          onClick={() => setActiveTab('route')}
        >
          🗺️ الخريطة ومسارات المندوبين
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'reviews'}
          className={`supervisor-mobile-tab ${activeTab === 'reviews' ? 'active' : ''}`}
          onClick={() => setActiveTab('reviews')}
        >
          📋 المراجعات والتصحيحات ({visits.length})
        </button>
      </div>

      {activeTab === 'route' ? (
        <section className="supervisor-panel radar-panel">
          <div className="radar-route-controls" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end', marginBottom: '12px' }}>
            <label>المندوب<select value={selectedRep ?? ''} onChange={(event) => setSelectedRep(event.target.value ? Number(event.target.value) : null)}>
              <option value="">كل المندوبين · نظرة عامة</option>
              {representatives.map((rep) => <option key={rep.id} value={rep.id}>{rep.fullName}</option>)}
            </select></label>
            <div className="madar-inline-wrap" style={{ gap: '6px' }}>
              <Button variant={rangeMode === 'today' ? 'primary' : 'secondary'} size="small" onClick={applyTodayRange}>النهارده</Button>
              <Button variant={rangeMode === 'last7' ? 'primary' : 'secondary'} size="small" onClick={applyLast7Range}>آخر 7 أيام</Button>
              <Button variant={rangeMode === 'custom' ? 'primary' : 'secondary'} size="small" onClick={() => { manuallySelectedRouteDate.current = true; setRangeMode('custom'); }}>من–إلى</Button>
            </div>
            {rangeMode === 'custom' && (
              <div className="madar-inline-wrap" style={{ gap: '8px' }}>
                <label>من<input type="date" value={routeFrom} max={routeTo} onChange={(event) => { manuallySelectedRouteDate.current = true; setRouteFrom(event.target.value); }} /></label>
                <label>إلى<input type="date" value={routeTo} min={routeFrom} onChange={(event) => { manuallySelectedRouteDate.current = true; setRouteTo(event.target.value); }} /></label>
              </div>
            )}
            {selectedRep !== null && <button type="button" className="radar-overview-button" onClick={() => setSelectedRep(null)}>كل المندوبين</button>}
            <span>{selectedRep === null ? `${representatives.length} مندوب على الخريطة` : routeLoading ? 'جارٍ تحميل المسار…' : `${routeSummary.points} نقطة GPS مسجلة`}</span>
          </div>
          {selectedRep !== null && !routeLoading && routeSummary.emptyDays.length > 0 && (
            <div style={{ marginBottom: '10px' }}>
              <Alert tone="info">
                {routeSummary.points === 0
                  ? 'لا توجد نقاط GPS مسجلة للمندوب في الفترة المحددة.'
                  : `أيام بدون نقاط GPS: ${routeSummary.emptyDays.join('، ')}`}
              </Alert>
            </div>
          )}
          <SupervisorRadarMap representatives={representatives} selectedId={selectedRep} onSelect={setSelectedRep} selectedRoute={visibleRoute} showHeatmap={false} mapSettings={mapSettings} />
          {loading && <div className="supervisor-loading">جارٍ تحديث بيانات المندوبين…</div>}
        </section>
      ) : (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <LocationReviews />
          <section className="supervisor-panel qa-panel">
          <div className="supervisor-panel-head">
            <div><span className="supervisor-eyebrow">QUALITY ASSURANCE · BEFORE REPORTS</span><h2>طابور اعتماد الزيارات</h2></div>
            <span className="queue-count">{visits.length}</span>
          </div>
          {!visits.length ? <div className="supervisor-qa-empty"><span>✓</span><strong>لا توجد زيارات تنتظر المراجعة</strong><small>ستظهر هنا الزيارات بعد مزامنتها من تطبيق المندوب.</small></div> : (
            <>
            <div className="qa-bulk-toolbar">
              <label><input type="checkbox" checked={visits.length > 0 && visits.every((visit) => selectedBulkIds.has(Number(visit.id)))} onChange={(event) => setSelectedBulkIds(event.target.checked ? new Set(visits.map((visit) => Number(visit.id))) : new Set())} /> تحديد كل الزيارات الظاهرة ({visits.length})</label>
              <button type="button" className="qa-approve-all" disabled={bulkBusy || !visits.some((visit) => selectedBulkIds.has(Number(visit.id)))} onClick={() => void approveDisplayedVisits()}>
                {bulkBusy ? 'جارٍ اعتماد المحدد…' : `اعتماد كل الزيارات المحددة (${visits.filter((visit) => selectedBulkIds.has(Number(visit.id))).length})`}
              </button>
              <small>يرسل المعرفات المحددة الظاهرة فقط. الاعتماد ذري ولا يؤرشف أوامر الصيانة.</small>
            </div>
            <div className="qa-visit-list">
              {visits.map((visit) => {
                const beforePhotos = visit.beforePhotos ?? (visit.beforePhotoUrl ? [{ url: visit.beforePhotoUrl }] : []);
                const afterPhotos = visit.afterPhotos ?? (visit.afterPhotoUrl ? [{ url: visit.afterPhotoUrl }] : []);
                return <article className="qa-visit-card" key={visit.id}>
                <div className="qa-visit-heading">
                  <div><span className="qa-machine-code" dir="ltr">{visit.machineCode}</span><h3>{visit.machineName}</h3><p>{visit.regionName} · {visit.orderCode}</p></div>
                  <div className="qa-visit-selection"><label><input type="checkbox" checked={selectedBulkIds.has(Number(visit.id))} onChange={(event) => setSelectedBulkIds((current) => { const next = new Set(current); if (event.target.checked) next.add(Number(visit.id)); else next.delete(Number(visit.id)); return next; })} /> ضمن الاعتماد الجماعي</label><Badge tone="warning">بانتظار الاعتماد</Badge></div>
                </div>
                <div className="qa-photo-pair">
                  {beforePhotos.map((photo, index) => <button key={`before-${index}`} type="button" onClick={() => setSelectedVisit({ ...visit, zoomPhoto: 'before', zoomPhotoIndex: index })} aria-label={`تكبير صورة قبل الصيانة ${index + 1}`}><img src={photo.thumbnailUrl || photo.url} loading="lazy" decoding="async" alt={`قبل الصيانة ${visit.machineCode} ${index + 1}`} /><span>قبل الصيانة · {index + 1} ↗</span></button>)}
                  {afterPhotos.length
                    ? afterPhotos.map((photo, index) => <button key={`after-${index}`} type="button" onClick={() => setSelectedVisit({ ...visit, zoomPhoto: 'after', zoomPhotoIndex: index })} aria-label={`تكبير صورة بعد الصيانة ${index + 1}`}><img src={photo.thumbnailUrl || photo.url} loading="lazy" decoding="async" alt={`بعد الصيانة ${visit.machineCode} ${index + 1}`} /><span>بعد الصيانة · {index + 1} ↗</span></button>)
                    : <div className="qa-photo-missing" role="note"><strong>لا توجد صور بعد الصيانة</strong><small>توثيق هذه المرحلة اختياري للمندوب.</small></div>}
                </div>
                <div className="qa-visit-meta">
                  <span>{visit.source === 'office' ? 'رفع من السيستم بواسطة' : 'المندوب'} <b>{visit.repName}</b></span>
                  <span>حالة الماكينة <b>{visit.machineCondition === 'faulty' ? 'عطلانة' : visit.machineCondition === 'preventive_maintenance' ? 'صيانة وقائية' : 'تعمل'}</b></span>
                  <span>المدة بين الصورتين <b>{formatDuration(visit.siteDurationSeconds)}</b></span>
                  <span>الرفع <b>{formatTime(visit.capturedAt)}</b></span>
                </div>
                <div className="qa-reasons"><strong>أسباب الصيانة</strong><span>{visit.reasonNames.length ? visit.reasonNames.join('، ') : 'لم يُحدد سبب'}</span></div>
                {visit.maintenanceLines?.length > 0 && (
                  <div className="qa-reasons qa-quantities" style={{ marginTop: '4px' }}>
                    <strong>القطع المستبدلة والكميات</strong>
                    <span style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
                      {visit.maintenanceLines.map((line) => (
                        <span
                          key={line.reasonId}
                          style={{
                            background: '#e0f2fe',
                            color: '#0369a1',
                            padding: '2px 8px',
                            borderRadius: '6px',
                            fontSize: '12px',
                            fontWeight: 600,
                          }}
                        >
                          {line.label} (العدد: {line.quantity} {line.unit === 'piece' ? 'قطعة' : line.unit === 'set' ? 'طقم' : (line.unit || 'قطعة')})
                        </span>
                      ))}
                    </span>
                  </div>
                )}
                {visit.notes && <p className="qa-rep-note"><strong>ملاحظة المندوب:</strong> {visit.notes}</p>}
                <label className="qa-review-note"><span>ملاحظة المراجعة <small>مطلوبة عند طلب إعادة التصوير</small></span><textarea value={reviewNotes[visit.id] ?? ''} onChange={(event) => setReviewNotes((current) => ({ ...current, [visit.id]: event.target.value }))} placeholder="مثال: أعد تصوير اللوحة من زاوية أوضح مع إضاءة كافية" maxLength={1000} rows={2} /></label>
                <div className="qa-actions">
                  <Button variant="primary" className="qa-approve" disabled={busyVisit === visit.id} onClick={() => void review(visit, 'approve')}>اعتماد الزيارة ✓</Button>
                  <Button variant="secondary" className="qa-reshoot" disabled={busyVisit === visit.id || !(reviewNotes[visit.id] ?? '').trim()} onClick={() => void review(visit, 'reshoot')}>طلب إعادة تصوير ↻</Button>
                </div>
                </article>;
              })}
            </div>
            </>
          )}
        </section>
        </div>
      )}

      {selectedVisit?.zoomPhoto && (() => {
        const beforePhotos = selectedVisit.beforePhotos ?? (selectedVisit.beforePhotoUrl ? [{ url: selectedVisit.beforePhotoUrl, capturedAt: selectedVisit.beforeCapturedAt }] : []);
        const afterPhotos = selectedVisit.afterPhotos ?? (selectedVisit.afterPhotoUrl ? [{ url: selectedVisit.afterPhotoUrl, capturedAt: selectedVisit.afterCapturedAt }] : []);
        const allPhotos = [
          ...beforePhotos.map((p, i) => ({ ...p, phase: 'قبل الصيانة', phaseLabel: 'قبل الصيانة', title: `قبل الصيانة (${i + 1} من ${beforePhotos.length})` })),
          ...afterPhotos.map((p, i) => ({ ...p, phase: 'بعد الصيانة', phaseLabel: 'بعد الصيانة', title: `بعد الصيانة (${i + 1} من ${afterPhotos.length})` })),
        ];
        const startIndex = selectedVisit.zoomPhoto === 'before'
          ? (selectedVisit.zoomPhotoIndex ?? 0)
          : beforePhotos.length + (selectedVisit.zoomPhotoIndex ?? 0);
        const activeIndex = selectedVisit.activePhotoIndex ?? startIndex;
        const activePhoto = allPhotos[activeIndex] || allPhotos[0];

        return (
          <OperationalImageViewer
            isOpen={Boolean(selectedVisit?.zoomPhoto)}
            onClose={() => setSelectedVisit(null)}
            photos={allPhotos}
            currentIndex={activeIndex}
            onIndexChange={(newIdx) => setSelectedVisit((prev) => ({ ...prev, activePhotoIndex: newIdx }))}
            machineCode={selectedVisit.machineCode}
            title={`ماكينة ${selectedVisit.machineCode} · ${selectedVisit.machineName}`}
            subtitle={`${formatTime(activePhoto?.capturedAt || selectedVisit.capturedAt)} · المندوب: ${selectedVisit.repName}`}
            phaseLabel={activePhoto?.phaseLabel}
          />
        );
      })()}
    </div>
  );
}
