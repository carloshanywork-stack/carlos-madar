import { useEffect, useMemo, useRef, useState } from 'react';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import { Select } from '../../components/ui/Field.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { errorMessage } from '../../lib/format.js';
import { api, apiUrl } from '../../lib/api.js';
import { useApi } from '../../lib/useApi.js';

function statusLabel(status) {
  return ({ in_progress: 'قيد التنفيذ', review: 'بانتظار المراجعة', archived: 'مؤرشف' })[status] ?? status;
}

function downloadExportUrl(downloadUrl) {
  const anchor = document.createElement('a');
  anchor.href = apiUrl(downloadUrl);
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

function createExportId() {
  return window.crypto?.randomUUID?.()
    ?? `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function archiveMonthLabel(month) {
  const date = new Date(`${month}-01T00:00:00.000Z`);
  return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
}

export default function MaintenancePptxExportModal({
  open,
  onClose,
  currentOrder = null,
  archiveMonthFilter = '',
  defaultScope = currentOrder ? 'current' : 'archive',
}) {
  const { data: inProgressOrders, loading: inProgressLoading } = useApi('/api/maintenance/orders?status=in_progress', { enabled: open });
  const { data: reviewOrders, loading: reviewLoading } = useApi('/api/maintenance/orders?status=review', { enabled: open });
  const { data: archivedOrders, loading: archivedLoading, error: archivedError } = useApi('/api/maintenance/orders?status=archived', { enabled: open });
  const { data: reasons, loading: reasonsLoading, error: reasonsError } = useApi('/api/maintenance/reasons', { enabled: open });
  const [scope, setScope] = useState(defaultScope);
  const [selectedOrderIds, setSelectedOrderIds] = useState([]);
  const [selectedArchiveMonths, setSelectedArchiveMonths] = useState([]);
  const [reasonId, setReasonId] = useState('');
  const [area, setArea] = useState('');
  const [groupBy, setGroupBy] = useState('area');
  const [showReasonFooter, setShowReasonFooter] = useState(false);
  const [useFixedLogoOnCover, setUseFixedLogoOnCover] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [liveProgress, setLiveProgress] = useState(null);
  const [error, setError] = useState('');
  const [pdfReport, setPdfReport] = useState(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const archiveMonthsInitializedRef = useRef(false);
  const progressPollingRef = useRef(null);
  const ordersLoading = inProgressLoading || reviewLoading || archivedLoading;
  const allOrders = useMemo(() => {
    const byId = new Map();
    for (const order of [...(archivedOrders ?? []), ...(reviewOrders ?? []), ...(inProgressOrders ?? []), ...(currentOrder ? [currentOrder] : [])]) {
      byId.set(order.id, order);
    }
    return [...byId.values()].sort((left, right) => String(right.created_at ?? '').localeCompare(String(left.created_at ?? '')) || right.id - left.id);
  }, [archivedOrders, currentOrder, inProgressOrders, reviewOrders]);
  const areas = useMemo(() => [...new Set(allOrders.map((order) => order.area).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, 'ar')), [allOrders]);
  const archiveMonthOptions = useMemo(() => {
    const counts = new Map();
    for (const order of archivedOrders ?? []) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(order.archive_month ?? '')) continue;
      counts.set(order.archive_month, (counts.get(order.archive_month) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count, label: archiveMonthLabel(value) }))
      .sort((left, right) => right.value.localeCompare(left.value));
  }, [archivedOrders]);
  const unassignedArchiveOrderCount = useMemo(() => (
    (archivedOrders ?? []).filter((order) => !order.archive_month).length
  ), [archivedOrders]);

  useEffect(() => {
    if (!open) return;
    setScope(currentOrder ? defaultScope : 'archive');
    setSelectedOrderIds(currentOrder ? [currentOrder.id] : []);
    setSelectedArchiveMonths([]);
    archiveMonthsInitializedRef.current = false;
    setReasonId('');
    setArea('');
    setGroupBy(currentOrder ? 'area' : 'month');
    setShowReasonFooter(false);
    setUseFixedLogoOnCover(false);
    setExporting(false);
    setLiveProgress(null);
    setError('');
    setPdfReport(null);
    setPdfLoading(false);
    setPdfError('');
  }, [currentOrder?.id, defaultScope, open]);

  useEffect(() => {
    if (!open || archivedLoading || archiveMonthsInitializedRef.current || !Array.isArray(archivedOrders)) return;
    const requestedMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(archiveMonthFilter) ? archiveMonthFilter : '';
    const months = archiveMonthOptions.map((option) => option.value);
    setSelectedArchiveMonths(requestedMonth && months.includes(requestedMonth) ? [requestedMonth] : months);
    archiveMonthsInitializedRef.current = true;
  }, [archiveMonthFilter, archiveMonthOptions, archivedLoading, archivedOrders, open]);

  useEffect(() => () => {
    const polling = progressPollingRef.current;
    if (!polling) return;
    window.clearInterval(polling.intervalId);
    polling.controller.abort();
    progressPollingRef.current = null;
  }, []);

  function stopProgressPolling() {
    const polling = progressPollingRef.current;
    if (!polling) return;
    window.clearInterval(polling.intervalId);
    polling.controller.abort();
    progressPollingRef.current = null;
  }

  function startProgressPolling(exportId) {
    stopProgressPolling();
    const controller = new AbortController();
    let requestPending = false;
    const poll = async () => {
      if (requestPending || controller.signal.aborted) return;
      requestPending = true;
      try {
        const query = new URLSearchParams({ exportId });
        const response = await fetch(`/api/maintenance/export/pptx/progress?${query}`, {
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return;
        const progress = await response.json();
        if (!progress || controller.signal.aborted) return;
        if (progress.error) {
          stopProgressPolling();
          setLiveProgress({ ...progress, active: false });
          setError(progress.error);
          setExporting(false);
          return;
        }
        if (progress.ready && progress.downloadUrl) {
          stopProgressPolling();
          setLiveProgress({ active: false, percent: 100, stage: 'اكتمل التجهيز، جارٍ التنزيل...' });
          downloadExportUrl(progress.downloadUrl);
          setExporting(false);
          onClose?.();
          return;
        }
        setLiveProgress(progress);
      } catch {
        // Keep polling through transient network failures; the start request reports submission errors.
      } finally {
        requestPending = false;
      }
    };
    const intervalId = window.setInterval(() => { void poll(); }, 500);
    progressPollingRef.current = { intervalId, controller };
    void poll();
  }

  function toggleSelectedOrder(orderId) {
    setSelectedOrderIds((current) => current.includes(orderId)
      ? current.filter((id) => id !== orderId)
      : [...current, orderId]);
  }

  function toggleArchiveMonth(month) {
    setSelectedArchiveMonths((current) => current.includes(month)
      ? current.filter((item) => item !== month)
      : [...current, month].sort());
  }

  function buildReportSelection() {
    if (scope === 'archive') {
      if (!selectedArchiveMonths.length) throw new Error('اختر شهرًا واحدًا على الأقل من الأشهر المحددة في الأرشيف.');
      return { scope: 'archive', archiveMonths: selectedArchiveMonths };
    }
    if (scope === 'current') {
      if (!currentOrder?.id) throw new Error('افتح تفاصيل أمر صيانة لاستخدام نطاق الأمر الحالي.');
      return { orderIds: [currentOrder.id] };
    }
    if (!selectedOrderIds.length) throw new Error('حدد أمراً واحداً على الأقل لإنشاء التقرير.');
    return { orderIds: selectedOrderIds };
  }

  function reportFilters() {
    return {
      reasonId: reasonId ? Number(reasonId) : null,
      area: area || null,
      groupBy,
    };
  }

  async function createExport(event) {
    event.preventDefault();
    setError('');
    let selection;
    try { selection = buildReportSelection(); }
    catch (caught) { setError(caught.message); return; }
    if (scope === 'archive' && archivedError) { setError(archivedError); return; }
    if (scope === 'archive' && archivedLoading) { setError('انتظر حتى يكتمل تحميل الأرشيف.'); return; }

    setExporting(true);
    const exportId = createExportId();
    setLiveProgress({ active: true, total: 0, current: 0, percent: 0, stage: 'جارٍ بدء تجهيز التقرير...' });
    startProgressPolling(exportId);
    try {
      const result = await api.post('/api/maintenance/export/pptx', {
        ...selection,
        ...reportFilters(),
        showReasonFooter,
        useFixedLogoOnCover,
        mode: 'async',
        exportId,
      });
      if (result?.status !== 'processing' || result.exportId !== exportId) {
        throw new Error('لم يؤكد الخادم بدء تجهيز ملف PowerPoint.');
      }
    } catch (caught) {
      stopProgressPolling();
      setError(errorMessage(caught));
      setExporting(false);
    }
  }

  async function preparePdfReport() {
    setPdfError('');
    setPdfReport(null);
    let selection;
    try { selection = buildReportSelection(); }
    catch (caught) { setPdfError(caught.message); return; }
    if (scope === 'archive' && archivedError) { setPdfError(archivedError); return; }
    if (scope === 'archive' && archivedLoading) { setPdfError('انتظر حتى يكتمل تحميل الأرشيف.'); return; }

    setPdfLoading(true);
    try {
      const report = await api.post('/api/maintenance/export/archive-report-data', {
        ...selection,
        ...reportFilters(),
      });
      setPdfReport(report);
    } catch (caught) {
      setPdfError(errorMessage(caught));
    } finally {
      setPdfLoading(false);
    }
  }

  async function printPdfReport() {
    const images = [...document.querySelectorAll('.madar-archive-print-report img')];
    await Promise.all(images.map((image) => (
      typeof image.decode === 'function' ? image.decode().catch(() => undefined) : Promise.resolve()
    )));
    window.print();
  }

  function close() {
    if (!exporting && !pdfLoading) {
      setPdfReport(null);
      onClose?.();
    }
  }

  return (
    <Modal
      open={open}
      onClose={close}
      title={pdfReport ? 'معاينة تقرير الأرشيف' : 'تصدير تقارير الصيانة'}
      description={pdfReport ? `${pdfReport.entries.length} بطاقة صيانة · ${pdfReport.reportPeriod || 'الفترة المحددة'}` : 'اختر نطاق الأوامر والأشهر وطريقة ترتيب التقرير.'}
      wide
    >
      {pdfReport ? <>
        <div className="madar-report-actions">
          <Alert tone="info">من نافذة الطباعة اختر «حفظ كـ PDF» لتنزيل التقرير.</Alert>
          <Button icon="printer" variant="primary" onClick={printPdfReport}>طباعة / حفظ PDF</Button>
          <Button variant="secondary" onClick={() => setPdfReport(null)}>رجوع للإعدادات</Button>
        </div>
        <ArchivePrintReport report={pdfReport} />
      </> : <form className="madar-form-stack madar-pptx-export-form" onSubmit={createExport}>
        {error && <Alert tone="error">{error}</Alert>}
        {pdfError && <Alert tone="error">{pdfError}</Alert>}
        {reasonsError && <Alert tone="error">تعذر تحميل أسباب الصيانة: {reasonsError}</Alert>}
        {scope === 'archive' && archivedError && <Alert tone="error">تعذر تحميل أرشيف الصيانة: {archivedError}</Alert>}

        <fieldset className="madar-export-fieldset">
          <legend>نطاق الأوامر</legend>
          <div className="madar-export-scope-options">
            {currentOrder && <label className="madar-export-radio-option">
              <input type="radio" name="pptx-scope" value="current" checked={scope === 'current'} onChange={() => setScope('current')} />
              <span><strong>الأمر الحالي فقط</strong><small>{currentOrder.order_code} · {currentOrder.client_name}</small></span>
            </label>}
            <label className="madar-export-radio-option">
              <input type="radio" name="pptx-scope" value="archive" checked={scope === 'archive'} onChange={() => setScope('archive')} />
              <span><strong>أرشيف الصيانة حسب الشهر</strong><small>اختر شهرًا أو عدة أشهر لتصدير جميع أوامرها المؤرشفة</small></span>
            </label>
            <label className="madar-export-radio-option">
              <input type="radio" name="pptx-scope" value="selected" checked={scope === 'selected'} onChange={() => setScope('selected')} />
              <span><strong>تحديد أوامر محددة</strong><small>اختر حتى 20 أمر صيانة</small></span>
            </label>
          </div>
          {scope === 'archive' && <fieldset className="madar-export-fieldset madar-export-month-picker">
            <legend>أشهر الأرشيف</legend>
            <div className="madar-inline-wrap">
              <Button type="button" size="small" variant="secondary" disabled={archivedLoading || !archiveMonthOptions.length}
                onClick={() => setSelectedArchiveMonths(archiveMonthOptions.map((option) => option.value))}>تحديد كل الشهور</Button>
              <Button type="button" size="small" variant="secondary" disabled={!selectedArchiveMonths.length}
                onClick={() => setSelectedArchiveMonths([])}>إلغاء تحديد الشهور</Button>
              <span className="madar-small madar-muted">{selectedArchiveMonths.length} شهر محدد</span>
            </div>
            {archivedLoading ? <LoadingState label="جارٍ تحميل أشهر الأرشيف" /> : archiveMonthOptions.length ? <div className="madar-export-month-options">
              {archiveMonthOptions.map((option) => <label className="madar-export-radio-option madar-export-month-option" key={option.value}>
                <input className="madar-checkbox" type="checkbox" checked={selectedArchiveMonths.includes(option.value)} onChange={() => toggleArchiveMonth(option.value)} />
                <span><strong>{option.label}</strong><small>{option.count.toLocaleString('ar-EG-u-nu-latn')} أمر</small></span>
              </label>)}
            </div> : <p className="madar-muted madar-small">لا توجد أوامر مؤرشفة لها شهر مسجل.</p>}
            {unassignedArchiveOrderCount > 0 && <Alert tone="warning">يوجد {unassignedArchiveOrderCount.toLocaleString('ar-EG-u-nu-latn')} أمرًا بلا شهر أرشيف. عيّن الشهر من صفحة الأرشيف ليظهر ضمن التقرير.</Alert>}
            {!archivedLoading && selectedArchiveMonths.length > 0 && <p className="madar-small madar-muted">
              سيشمل التقرير {(archivedOrders ?? []).filter((order) => selectedArchiveMonths.includes(order.archive_month)).length.toLocaleString('ar-EG-u-nu-latn')} أمرًا من الأشهر المحددة.
            </p>}
          </fieldset>}
          {scope === 'selected' && <div className="madar-export-order-picker" aria-label="الأوامر المتاحة للتحديد">
            {ordersLoading ? <LoadingState label="جارٍ تحميل أوامر الصيانة" /> : allOrders.length ? allOrders.map((order) => (
              <label className="madar-export-order-option" key={order.id}>
                <input className="madar-checkbox" type="checkbox" checked={selectedOrderIds.includes(order.id)} onChange={() => toggleSelectedOrder(order.id)} />
                <span className="madar-code">{order.order_code}</span>
                <strong>{order.client_name}</strong>
                <small>{order.area || 'منطقة غير محددة'} · {statusLabel(order.status)}</small>
              </label>
            )) : <p className="madar-muted madar-small">لا توجد أوامر متاحة.</p>}
          </div>}
        </fieldset>

        <div className="madar-export-filter-grid">
          <Select label="تصنيف وتصفية الأعطال" value={reasonId} disabled={reasonsLoading} onChange={(event) => setReasonId(event.target.value)}>
            <option value="">جميع الأعطال والأعمال (شامل)</option>
            {(reasons ?? []).filter((r) => r.active !== 0 && r.active !== false).map((reason) => <option key={reason.id} value={reason.id}>{reason.name}</option>)}
          </Select>
          <Select label="تصفية المنطقة" value={area} onChange={(event) => setArea(event.target.value)}>
            <option value="">كل المناطق</option>
            {areas.map((item) => <option key={item} value={item}>{item}</option>)}
          </Select>
        </div>

        <fieldset className="madar-export-fieldset">
          <legend>ترتيب الشرائح</legend>
          <div className="madar-export-group-options">
            {[
              ['month', 'تجميع حسب الشهر'],
              ['reason', 'تجميع حسب سبب الصيانة'],
              ['area', 'تجميع حسب المنطقة'],
              ['none', 'تسلسلي عادي'],
            ].map(([value, label]) => <label className="madar-export-radio-option madar-export-radio-inline" key={value}>
              <input type="radio" name="pptx-group-by" value={value} checked={groupBy === value} onChange={() => setGroupBy(value)} />
              <span><strong>{label}</strong></span>
            </label>)}
          </div>
          <label className="madar-export-radio-option madar-export-radio-inline madar-export-footer-option">
            <input type="checkbox" checked={showReasonFooter} onChange={(event) => setShowReasonFooter(event.target.checked)} />
            <span><strong>إظهار سبب الصيانة فقط كتذييل لشريحة الماكينة</strong><small>عند التفعيل ينتقل السبب من بيانات الشريحة إلى التذييل، مع بقاء الصور ومعلومات الماكينة في محتوى الشريحة.</small></span>
          </label>
          <label className="madar-export-radio-option madar-export-radio-inline madar-export-footer-option">
            <input type="checkbox" checked={useFixedLogoOnCover} onChange={(event) => setUseFixedLogoOnCover(event.target.checked)} />
            <span><strong>استخدام الشعار الثابت على غلاف التقرير أيضاً</strong><small>يظهر الشعار الثابت على شرائح الماكينات دائماً؛ عند تفعيل هذا الخيار يظهر على الغلاف بدلاً من شعار العميل.</small></span>
          </label>
          <Alert tone="info">بنود الفحص وإجراءاتها وملاحظاتها تظهر تلقائيًا في التقرير. الملاحظات الداخلية والمتابعات القادمة لا تُصدّر.</Alert>
        </fieldset>

        {exporting && <div className="madar-export-progress-card" role="status" aria-live="polite">
          <div className="madar-export-progress-header">
            <div className="madar-export-progress-machine">
              <strong>{liveProgress?.machineName
                ? `📍 جارٍ معالجة: ${liveProgress.machineName}${liveProgress.machineCode ? ` · ${liveProgress.machineCode}` : ''}`
                : liveProgress?.stage || 'جارٍ بدء تجهيز التقرير...'}</strong>
              {liveProgress?.machineNameEn && <small>{liveProgress.machineNameEn}</small>}
              {liveProgress?.area && <small>{liveProgress.area}</small>}
            </div>
            <span className="madar-export-progress-percent">{liveProgress?.percent ?? 0}٪</span>
          </div>
          <progress value={liveProgress?.percent ?? 0} max="100" aria-label="تقدم إنشاء وتنزيل PowerPoint" />
          <div className="madar-export-progress-details">
            <span>{liveProgress?.total > 0
              ? `(${liveProgress.current ?? 0} من ${liveProgress.total} ماكينة)`
              : 'جارٍ تجهيز قائمة الماكينات...'}</span>
            <span>{typeof liveProgress?.estimatedSeconds === 'number'
              ? `⏱️ الوقت المتبقي التقريبي: ${liveProgress.estimatedSeconds} ثانية`
              : '⏱️ جارٍ تقدير الوقت...'}</span>
            {liveProgress?.speedSecPerMachine && <span>⚡ السرعة: {liveProgress.speedSecPerMachine} ث/ماكينة</span>}
          </div>
        </div>}
        <div className="madar-form-actions">
          <Button variant="secondary" disabled={exporting || pdfLoading} onClick={close}>إلغاء</Button>
          <Button type="button" variant="secondary" icon="printer" disabled={exporting || pdfLoading || reasonsLoading || (scope === 'archive' && (archivedLoading || !selectedArchiveMonths.length)) || (scope === 'selected' && (ordersLoading || !selectedOrderIds.length))} onClick={preparePdfReport}>
            {pdfLoading ? 'جارٍ تجهيز معاينة PDF…' : 'معاينة / حفظ PDF'}
          </Button>
          <Button type="submit" icon="presentation" disabled={exporting || pdfLoading || reasonsLoading || (scope === 'archive' && (archivedLoading || !selectedArchiveMonths.length)) || (scope === 'selected' && (ordersLoading || !selectedOrderIds.length))}>
            {exporting ? 'جارٍ إنشاء العرض…' : 'إنشاء وتنزيل ملف PowerPoint'}
          </Button>
        </div>
      </form>}
    </Modal>
  );
}

function ArchivePrintReport({ report }) {
  const byMonth = new Map();
  for (const entry of report.entries ?? []) {
    const month = entry.archiveMonth || 'unassigned';
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(entry);
  }
  const monthGroups = report.groupBy === 'month'
    ? [...byMonth.entries()].sort(([left], [right]) => (left === 'unassigned' ? 1 : right === 'unassigned' ? -1 : left.localeCompare(right)))
      .map(([month, entries]) => ({ month, entries }))
    : [{ month: null, entries: report.entries ?? [] }];

  return <div className="madar-print-report madar-archive-print-report">
    <header className="madar-report-heading">
      <div className="madar-report-wordmark">MADAR</div>
      <div><span>تقرير صيانة ميدانية</span><h2>{report.title}</h2><p>فترة التقرير: {report.reportPeriod || 'غير محددة'}</p></div>
    </header>
    {monthGroups.map((monthGroup) => {
      const orders = new Map();
      for (const entry of monthGroup.entries) {
        const orderKey = `${entry.orderId}:${entry.orderCode}`;
        const order = orders.get(orderKey) ?? { ...entry, entries: [] };
        order.entries.push(entry);
        orders.set(orderKey, order);
      }
      return <section className="madar-archive-print-month" key={monthGroup.month ?? 'all'}>
        {monthGroup.month && <h2 className="madar-archive-print-month-title">{monthGroup.month === 'unassigned' ? 'غير محدد الشهر' : archiveMonthLabel(monthGroup.month)}</h2>}
        {[...orders.values()].map((order) => (
          <section className="madar-archive-print-order" key={`${order.orderId}:${order.orderCode}`}>
          <header className="madar-archive-print-order-heading">
            <h3>{order.clientName || 'العميل'} · {order.orderCode}</h3>
            <p>شهر الأرشيف: {order.archiveMonth ? archiveMonthLabel(order.archiveMonth) : 'غير محدد الشهر'}</p>
          </header>
          {order.entries.map((entry) => <article className="madar-report-machine madar-archive-print-machine" key={`${entry.orderId}:${entry.machineCode}`}>
            <h3>{entry.machineName} · {entry.machineCode}</h3>
            <p>{entry.area || 'منطقة غير محددة'}</p>
            <div className="madar-report-photo-columns">
              <PrintPhotoColumn title="قبل الصيانة" urls={entry.beforePhotoUrls} />
              <PrintPhotoColumn title="بعد الصيانة" urls={entry.afterPhotoUrls} />
            </div>
            {entry.inspectionEntries?.length > 0 && <div className="madar-archive-print-inspection">
              <h4>بنود الفحص الفني</h4>
              <ul>{entry.inspectionEntries.map((item, index) => <li key={`${item.label}-${index}`}>
                <strong>{item.label}</strong>{item.note ? ` · ${item.note}` : ''}
              </li>)}</ul>
            </div>}
          </article>)}
          </section>
        ))}
      </section>;
    })}
  </div>;
}

function PrintPhotoColumn({ title, urls }) {
  const safeUrls = Array.isArray(urls) ? urls : [];
  return <div><h4>{title}</h4>{safeUrls.length ? <div className="madar-report-photos">{safeUrls.map((url, index) => (
    <img src={url} alt={`${title} ${index + 1}`} key={`${url}-${index}`} />
  ))}</div> : <p className="madar-muted madar-small">لا توجد صور</p>}</div>;
}
