import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { regionAccessLabel } from '../../lib/regions.js';
import './supervisor-radar.css';
import LocationReviews from './LocationReviews.jsx';
import SupervisorRadarMap from './SupervisorRadarMap.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import Icon from '../../components/ui/Icon.jsx';
import Modal from '../../components/ui/Modal.jsx';
import Alert from '../../components/ui/Alert.jsx';
import OperationalImageViewer from '../../components/ui/OperationalImageViewer.jsx';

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

function formatMetric(value, suffix = '') {
  return Number.isFinite(value) ? `${value}${suffix}` : '—';
}

const SIGNAL_LABELS = { fresh: 'إشارة حديثة', delayed: 'إشارة متأخرة', stale: 'إشارة قديمة', none: 'بلا إشارة' };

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
  const [representativeSearch, setRepresentativeSearch] = useState('');
  const [showMaintenanceSites, setShowMaintenanceSites] = useState(false);
  const [focusEvent, setFocusEvent] = useState(null);
  const [selectedVisit, setSelectedVisit] = useState(null);
  const [reviewNotes, setReviewNotes] = useState({});
  const [loading, setLoading] = useState(true);
  const [busyVisit, setBusyVisit] = useState(null);
  const [selectedBulkIds, setSelectedBulkIds] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refreshRadar = useCallback(async () => {
    try {
      const [radarData, attendanceData] = await Promise.all([
        api.get('/api/supervisor/radar'),
        api.get('/api/attendance/today').catch(() => null),
      ]);
      setRadar(radarData);
      setOverdueAttendance(attendanceData?.overdue ?? []);
      setRouteRevision((revision) => revision + 1);
      setError('');
    } catch (requestError) {
      setError(requestError.message || 'تعذر تحميل مواقع المندوبين.');
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshReviews = useCallback(async () => {
    try {
      const queueData = await api.get('/api/supervisor/qa/queue');
      const nextVisits = queueData.visits ?? [];
      const nextIds = new Set(nextVisits.map((visit) => Number(visit.id)));
      setSelectedBulkIds((current) => new Set([...current].filter((id) => nextIds.has(id))));
      setVisits(nextVisits);
    } catch (requestError) {
      setError(requestError.message || 'تعذر تحميل قائمة مراجعة الصور.');
    }
  }, []);

  const refreshMapSettings = useCallback(async () => {
    try {
      setMapSettings(await api.get('/api/supervisor/map/status'));
    } catch {
      setMapSettings(null);
    }
  }, []);

  const refresh = useCallback(() => Promise.all([
    refreshRadar(), refreshReviews(), refreshMapSettings(),
  ]), [refreshMapSettings, refreshRadar, refreshReviews]);

  useEffect(() => {
    void refresh();
    const radarTimer = window.setInterval(refreshRadar, 60_000);
    const reviewsTimer = window.setInterval(refreshReviews, 60_000);
    const onOperationsEvent = (message) => {
      const event = message.detail;
      if (event?.type === 'system.reconcile-required') void refresh();
      else if (['rep.tracking.updated', 'attendance.changed', 'overtime.pending', 'rep.machine.location-reviewed'].includes(event?.type)) void refreshRadar();
      else if (['rep.visit.submitted', 'rep.visit.reviewed'].includes(event?.type)) void refreshReviews();
      else if (event?.type === 'rep.machine.location-requested' || event?.type === 'rep.machine.correction-submitted') void refreshRadar();
      else if (event?.type === 'map.settings.updated') void refreshMapSettings();
    };
    window.addEventListener('madar:operations-event', onOperationsEvent);
    return () => {
      window.clearInterval(radarTimer);
      window.clearInterval(reviewsTimer);
      window.removeEventListener('madar:operations-event', onOperationsEvent);
    };
  }, [refresh, refreshMapSettings, refreshRadar, refreshReviews]);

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
    const days = Array.isArray(visibleRoute.days) ? visibleRoute.days : [visibleRoute];
    const points = days.reduce((sum, day) => sum + (day.polyline?.length ?? 0), 0);
    const emptyDays = days.filter((day) => day.dataStatus === 'no_data' || !(day.polyline?.length)).map((day) => day.date);
    const representative = representatives.find((item) => item.id === selectedRep);
    return {
      points,
      emptyDays,
      days,
      summary: visibleRoute.summary ?? days[0]?.summary ?? null,
      quality: visibleRoute.summary?.quality ?? days[0]?.quality ?? null,
      currentSpeedKmh: representative?.speedKmh ?? null,
    };
  }, [representatives, selectedRep, visibleRoute]);

  const filteredRepresentatives = useMemo(() => {
    const query = representativeSearch.trim().toLocaleLowerCase('ar-EG');
    if (!query) return representatives;
    return representatives.filter((rep) => `${rep.fullName} ${rep.username}`.toLocaleLowerCase('ar-EG').includes(query));
  }, [representativeSearch, representatives]);

  function focusRouteEvent(event) {
    const days = visibleRoute?.days ?? (visibleRoute ? [visibleRoute] : []);
    const allPoints = days.flatMap((day) => day.segments?.length
      ? day.segments.flatMap((segment) => segment.points ?? [])
      : (day.polyline ?? []));
    let point = event.latitude !== undefined && event.longitude !== undefined ? event : null;
    if (!point && event.at && allPoints.length) {
      const targetTime = Date.parse(event.at);
      point = allPoints.reduce((closest, candidate) => {
        if (!closest) return candidate;
        return Math.abs(Date.parse(candidate.recordedAt) - targetTime)
          < Math.abs(Date.parse(closest.recordedAt) - targetTime) ? candidate : closest;
      }, null);
    }
    if (point) setFocusEvent({ ...point, label: event.label, requestId: Date.now() });
  }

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
        kicker="التشغيل الميداني · الإشراف"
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
          <Icon name="map" size={16} /> الخريطة ومسارات المندوبين
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'reviews'}
          className={`supervisor-mobile-tab ${activeTab === 'reviews' ? 'active' : ''}`}
          onClick={() => setActiveTab('reviews')}
        >
          <Icon name="image" size={16} /> المراجعات والتصحيحات ({visits.length})
        </button>
      </div>

      {activeTab === 'route' ? (
        <section className="supervisor-panel radar-panel">
          <div className="radar-route-controls">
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
            {selectedRep !== null && <label className="radar-option-toggle">
              <input type="checkbox" checked={showMaintenanceSites} onChange={(event) => setShowMaintenanceSites(event.target.checked)} />
              مواقع الصيانة
            </label>}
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
          <div className="radar-dashboard" dir="rtl">
            <aside className="radar-representative-panel" aria-label="قائمة المندوبين">
              <div className="radar-list-heading">
                <strong>المندوبون</strong>
                <span>{representatives.length}</span>
              </div>
              <label className="radar-representative-search">
                <span>بحث</span>
                <input value={representativeSearch} onChange={(event) => setRepresentativeSearch(event.target.value)} placeholder="اسم المندوب" />
              </label>
              <div className="radar-representative-list" aria-label="اختيار مندوب على الخريطة">
                {!filteredRepresentatives.length && <div className="radar-list-empty">لا يوجد مندوب مطابق للبحث.</div>}
                {filteredRepresentatives.map((rep) => {
                  const signalLabel = SIGNAL_LABELS[rep.signalStatus] ?? (rep.lastSignal ? 'إشارة مسجلة' : 'بلا إشارة');
                  const motionLabel = rep.motionStatus === 'moving' ? 'متحرك'
                    : rep.motionStatus === 'stationary' ? 'متوقف' : 'الحركة غير معروفة';
                  return <button
                    key={rep.id}
                    type="button"
                    aria-pressed={selectedRep === rep.id}
                    className={`radar-representative-row ${selectedRep === rep.id ? 'selected' : ''}`}
                    onClick={() => setSelectedRep(rep.id)}
                  >
                    <i aria-hidden="true" style={{ '--rep-status': rep.signalStatus === 'fresh' ? 'var(--madar-accent, #168569)' : rep.signalStatus === 'delayed' ? 'var(--madar-warning, #d3931b)' : 'var(--madar-muted, #88939d)' }} />
                    <span className="radar-representative-copy">
                      <strong>{rep.fullName}</strong>
                      <small>{rep.onDuty ? '● في الوردية' : '○ خارج الوردية'} · {signalLabel}</small>
                      <small>{motionLabel} · {rep.lastSignal ? formatTime(rep.lastSignal) : 'لا توجد إشارة'}</small>
                    </span>
                    <b>{formatSpeed(rep.speedKmh)}</b>
                  </button>;
                })}
              </div>
            </aside>

            <div className="radar-map-column">
              <SupervisorRadarMap
                representatives={representatives}
                selectedId={selectedRep}
                onSelect={setSelectedRep}
                selectedRoute={visibleRoute}
                showHeatmap={false}
                showMaintenanceSites={showMaintenanceSites}
                focusEvent={focusEvent}
                mapSettings={mapSettings}
              />
              {selectedRep !== null && (
                <details className="radar-analysis" open>
                  <summary>تحليل المسار والفترة</summary>
                  {routeLoading ? <div className="radar-analysis-empty">جارٍ تحميل بيانات الفترة…</div> : !visibleRoute ? (
                    <div className="radar-analysis-empty">اختر يومًا أو فترة لعرض التحليل.</div>
                  ) : (
                    <>
                      <div className="radar-analysis-metrics">
                        <article><span>المسافة المرصودة</span><strong>{formatMetric(routeSummary.summary?.distanceKm, ' كم')}</strong></article>
                        <article><span>متوسط الحركة</span><strong>{formatSpeed(routeSummary.summary?.movingAverageKmh)}</strong></article>
                        <article><span>السرعة الحالية</span><strong>{formatSpeed(routeSummary.currentSpeedKmh)}</strong></article>
                        <article><span>زمن الحركة</span><strong>{formatMetric(routeSummary.summary?.movingTimeMinutes, ' د')}</strong></article>
                        <article><span>زمن التوقف</span><strong>{formatMetric(routeSummary.summary?.stoppedTimeMinutes, ' د')}</strong></article>
                        <article><span>عدد التوقفات</span><strong>{formatMetric(routeSummary.summary?.stopCount)}</strong></article>
                        <article><span>جودة النقاط المقبولة</span><strong>{formatMetric(routeSummary.quality?.coveragePercent, '%')}</strong></article>
                        <article><span>نقاط بدقة مجهولة</span><strong>{formatMetric(routeSummary.quality?.unknownAccuracyCount)}</strong></article>
                      </div>
                      {routeSummary.quality?.gapCount > 0 && <div className="radar-gap-note" role="status">
                        فجوات إشارة غير مرصودة: {routeSummary.quality.gapCount} · {routeSummary.quality.gapMinutes} دقيقة
                      </div>}
                      <div className="radar-period-days" aria-label="الخط الزمني اليومي">
                        {routeSummary.days.map((day) => {
                          const points = day.segments?.flatMap((segment) => segment.points ?? []) ?? day.polyline ?? [];
                          const first = points[0];
                          const last = points.at(-1);
                          const events = [
                            ...(first ? [{ id: `${day.date}-start`, label: 'بداية المسار', point: first }] : []),
                            ...(day.stops ?? []).map((stop, index) => ({ id: `${day.date}-stop-${index}`, label: `${stop.name || 'توقف'} · ${stop.durationMinutes} د`, point: stop })),
                            ...(day.gaps ?? []).map((gap, index) => ({ id: `${day.date}-gap-${index}`, label: `فجوة ${gap.durationMinutes} د · ${gap.reason === 'impossible_jump' ? 'قفزة مستحيلة' : 'إشارة غير مرصودة'}`, at: gap.endedAt })),
                            ...(last && last !== first ? [{ id: `${day.date}-end`, label: 'نهاية المسار', point: last }] : []),
                          ];
                          return <article key={day.date} className={`radar-period-day ${day.dataStatus === 'no_data' ? 'no-data' : ''}`}>
                            <header><strong>{day.date}</strong><span>{day.dataStatus === 'no_data' ? 'لا توجد بيانات' : `${day.summary?.distanceKm ?? '—'} كم · ${points.length} نقطة`}</span></header>
                            {events.length > 0 ? <div className="radar-timeline-events">{events.map((event) => <button
                              key={event.id}
                              type="button"
                              onClick={() => focusRouteEvent({ ...event.point, at: event.at, label: event.label })}
                            >{event.label}</button>)}</div> : <small>لا توجد أحداث مسجلة لهذا اليوم.</small>}
                          </article>;
                        })}
                      </div>
                    </>
                  )}
                </details>
              )}
            </div>
          </div>
          {loading && <div className="supervisor-loading">جارٍ تحديث بيانات المندوبين…</div>}
        </section>
      ) : (
        <div style={{ display: 'grid', gap: '1rem' }}>
          <LocationReviews />
          <section className="supervisor-panel qa-panel">
          <div className="supervisor-panel-head">
            <div><span className="supervisor-eyebrow">مراجعة الصور قبل التقارير</span><h2>طابور اعتماد الزيارات</h2></div>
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
                {visit.inspectionItems?.length > 0 && (
                  <div className="qa-reasons" style={{ marginTop: '4px' }}>
                    <strong>تفاصيل الصيانة من المندوب</strong>
                    <div style={{ display: 'grid', gap: '4px', marginTop: '3px' }}>
                      {visit.inspectionItems.map((item) => (
                        <div key={item.reasonId} style={{ fontSize: '12px', color: '#334155', background: '#f8fafc', padding: '4px 8px', borderRadius: '6px', border: '1px solid #e2e8f0' }}>
                          <b>{item.reasonLabel}</b>
                          {item.actionName && item.actionName !== 'غير مسجّل' ? ` · الإجراء: ${item.actionName}` : ''}
                          {item.part ? ` · الجزء: ${item.part}` : ''}
                          {item.note ? ` · ${item.note}` : ''}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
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
