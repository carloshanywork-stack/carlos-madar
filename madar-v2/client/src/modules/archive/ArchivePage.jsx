import { Component, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { errorMessage, formatDate } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import MaintenanceAreaAnalysis from './MaintenanceAreaAnalysis.jsx';
import MaintenancePptxExportModal from '../maintenance/MaintenancePptxExportModal.jsx';
import { Input } from '../../components/ui/Field.jsx';
import OperationalImageViewer from '../../components/ui/OperationalImageViewer.jsx';

const EMPTY_LIST = [];

function asList(value, key = 'orders') {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object');
  if (key && value && typeof value === 'object' && Array.isArray(value[key])) {
    return value[key].filter((item) => item && typeof item === 'object');
  }
  return EMPTY_LIST;
}

function asPhotoUrls(value) {
  if (!Array.isArray(value)) return EMPTY_LIST;
  return value.map((photo) => (typeof photo === 'string' ? photo : photo?.url))
    .filter((url) => typeof url === 'string' && url.length > 0);
}

function archiveAreas(order) {
  const source = order?.areas;
  const values = Array.isArray(source)
    ? source
    : typeof source === 'string' && source.trim()
      ? source.split(/[,،•]/)
      : [order?.area];
  return [...new Set(values.map((value) => {
    if (value && typeof value === 'object') return String(value.name ?? value.area ?? value.label ?? '').trim();
    return String(value ?? '').trim();
  }).filter(Boolean))];
}

function ArchivePageContent({ isAdmin = false }) {
  const [tab, setTab] = useState('maintenance');
  const [month, setMonth] = useState('');
  const monthQuery = month ? `&month=${encodeURIComponent(month)}` : '';
  const { data: maintenance, loading: maintenanceLoading, error: maintenanceError, reload: reloadMaintenance } = useApi(`/api/maintenance/orders?status=archived${monthQuery}`);
  const { data: workshop, loading: workshopLoading, error: workshopError, reload: reloadWorkshop } = useApi(`/api/workshop/orders?status=delivered_archived${monthQuery}`);
  const [monthOrder, setMonthOrder] = useState(null);
  const [monthDraft, setMonthDraft] = useState('');
  const [monthSaving, setMonthSaving] = useState(false);
  const [monthError, setMonthError] = useState('');
  const [reportOrder, setReportOrder] = useState(null);
  const [report, setReport] = useState(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState('');
  const [activeArchivePhoto, setActiveArchivePhoto] = useState(null);
  const [pptxExportOpen, setPptxExportOpen] = useState(false);
  const [pptxExportOrder, setPptxExportOrder] = useState(null);
  const orders = tab === 'maintenance'
    ? asList(maintenance)
    : tab === 'workshop' ? asList(workshop) : EMPTY_LIST;
  const loading = tab === 'maintenance' ? maintenanceLoading : workshopLoading;
  const error = tab === 'maintenance' ? maintenanceError : workshopError;

  async function openPhotoReport(order) {
    setReportOrder(order);
    setReport(null);
    setReportError('');
    setReportLoading(true);
    try { setReport(await api.get(`/api/maintenance/orders/${order.id}`)); }
    catch (caught) { setReportError(errorMessage(caught)); }
    finally { setReportLoading(false); }
  }

  function openPptxExport(order = null) {
    setPptxExportOrder(order);
    setPptxExportOpen(true);
  }

  async function saveMonth(event) {
    event.preventDefault();
    setMonthSaving(true); setMonthError('');
    try {
      await api.patch(`/api/${monthOrder.kind}/orders/${monthOrder.id}/archive-month`, { archiveMonth: monthDraft || null });
      await (monthOrder.kind === 'maintenance' ? reloadMaintenance() : reloadWorkshop());
      setMonthOrder(null);
    } catch (caught) { setMonthError(errorMessage(caught)); }
    finally { setMonthSaving(false); }
  }

  return (
    <>
      <PageHeader kicker="الأعمال المكتملة · السجل التاريخي" title="الأرشيف والتقارير" description="تصفح أوامر الصيانة المؤرشفة وأوامر الورشة المسلّمة مع الاحتفاظ بسجلها وملفاتها." actions={tab === 'maintenance' && <Button icon="presentation" onClick={() => openPptxExport()}>تصدير أرشيف الصيانة</Button>} />
      <div className="madar-integration-notice"><Alert tone="info">من «تصدير أرشيف الصيانة» اختر أشهرًا متعددة لإنشاء PowerPoint مجمّع شهريًا أو معاينة قابلة للطباعة والحفظ كـ PDF. تصدير الصف يخص الأمر المعروض فقط.</Alert></div>
      <section className="madar-panel madar-panel-pad madar-section">
        <div className="madar-inline-wrap">
          <Input label="شهر الأرشيف · اتركه فارغاً لعرض كل الشهور" type="month" value={month === 'unassigned' ? '' : month} disabled={month === 'unassigned'} onChange={(event) => setMonth(event.target.value)} />
          <label><input type="checkbox" checked={month === 'unassigned'} onChange={(event) => setMonth(event.target.checked ? 'unassigned' : '')} /> غير محدد الشهر</label>
          {month && <Button variant="secondary" onClick={() => setMonth('')}>كل الشهور</Button>}
        </div>
        <p className="madar-small madar-muted">شهر الأرشيف تحدده الإدارة لكل أمر، ويُستخدم في التحليل والتقارير. الأوامر القديمة تظل غير محددة حتى تختار شهرها.</p>
      </section>
      <div className="madar-section"><Tabs items={[
        { value: 'maintenance', label: 'أرشيف الصيانة', count: asList(maintenance).length },
        { value: 'workshop', label: 'أوامر الورشة المسلّمة', count: asList(workshop).length },
        { value: 'analysis', label: 'تحليل الأرشيف والمناطق' },
      ]} value={tab} onChange={setTab} ariaLabel="أقسام الأرشيف" /></div>
      {tab === 'analysis' ? <MaintenanceAreaAnalysis month={month} /> : <>
        {error && <div className="madar-section"><Alert tone="error">{error}</Alert></div>}
        <section className="madar-panel madar-section">
        {loading ? <LoadingState label="جارٍ تحميل الأرشيف" /> : orders.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>رقم الأمر</th><th>العميل</th>{tab === 'maintenance' && <th>المناطق</th>}<th>{tab === 'maintenance' ? 'الآلات' : 'المنتج'}</th><th>تاريخ الإغلاق</th><th>شهر الأرشيف</th><th>الحالة</th><th>عرض / تصدير</th></tr></thead><tbody>{orders.map((order) => {
            const areas = archiveAreas(order);
            return <tr key={order.id}>
              <td className="madar-code">{order.order_code}</td>
              <td>{order.client_name}</td>
              {tab === 'maintenance' && <td>{areas.length ? <div className="madar-inline-wrap" style={{ gap: '4px', maxWidth: '280px', flexWrap: 'wrap' }}>
                {areas.map((areaName) => <span key={areaName} className="madar-badge madar-badge-info" style={{
                  fontSize: '11px', padding: '2px 8px', borderRadius: '6px', background: 'rgba(56, 189, 248, 0.12)',
                  color: '#38bdf8', border: '1px solid rgba(56, 189, 248, 0.25)', fontWeight: 600,
                }}>{areaName}</span>)}
              </div> : <span className="madar-muted">—</span>}</td>}
              <td>{tab === 'maintenance' ? Number(order.card_count ?? 0).toLocaleString('ar-EG-u-nu-latn') : (order.product_name || '—')}</td>
              <td>{formatDate(order.archived_at ?? order.delivered_at)}</td>
              <td><span>{order.archive_month || 'غير محدد الشهر'}</span>{isAdmin && <Button size="small" variant="secondary" onClick={() => { setMonthOrder({ ...order, kind: tab }); setMonthDraft(order.archive_month || ''); setMonthError(''); }}>تحديد الشهر</Button>}</td>
              <td><Badge status={order.status} /></td>
              <td>{tab === 'maintenance' ? <div className="madar-inline-wrap"><Button size="small" variant="secondary" icon="image" onClick={() => openPhotoReport(order)}>معاينة</Button><Button size="small" variant="primary" icon="presentation" onClick={() => openPptxExport(order)}>PowerPoint لهذا الأمر</Button><Button size="small" variant="secondary" icon="file" onClick={() => { window.location.href = `/api/maintenance/orders/${order.id}/export.docx`; }}>Word</Button></div> : <Link className="madar-button madar-button-secondary madar-button-small" to={`/workshop/${order.id}`}>عرض التفاصيل <Icon name="chevron" size={12} /></Link>}</td>
            </tr>;
          })}</tbody></table></div> : <EmptyState icon="archive" title="لا توجد سجلات مؤرشفة" description="ستظهر هنا الطلبات المكتملة مع الاحتفاظ بسجلها التاريخي." />}
        </section>
      </>}
      <Modal open={reportOrder !== null} onClose={() => setReportOrder(null)} title="معاينة تقرير الصيانة" description={reportOrder ? `${reportOrder.order_code} · ${reportOrder.client_name}` : ''} wide>
        <div className="madar-report-actions"><Alert tone="info">يمكنك طباعة هذه المعاينة أو اختيار “حفظ كـ PDF” من نافذة الطباعة.</Alert><Button icon="printer" variant="secondary" onClick={() => window.print()} disabled={!report}>طباعة / حفظ PDF</Button></div>
        {reportLoading ? <LoadingState label="جارٍ تجهيز معاينة الصور" /> : reportError ? <Alert tone="error">{reportError}</Alert> : report && <div className="madar-print-report">
          <div className="madar-report-heading"><div className="madar-report-wordmark">MADAR</div><div><span>تقرير صيانة ميدانية</span><h2>{report.client?.name}</h2><p>{report.order_code} · شهر الأرشيف: {report.archive_month || 'غير محدد الشهر'}</p></div></div>
          {asList(report.cards, null).map((card) => {
            const beforeUrls = asPhotoUrls(card.before_photo_urls);
            const afterUrls = asPhotoUrls(card.after_photo_urls);
            return <section className="madar-report-machine" key={card.id ?? `${card.machine_code}-${card.machine_name_ar}`}>
              <h3>{card.machine_name_ar || 'ماكينة'} · {card.machine_code || '—'}</h3>
              <p>{card.machine_area || 'منطقة غير محددة'}</p>
              <div className="madar-report-photo-columns">
                <ReportPhotoColumn title="قبل الصيانة" urls={beforeUrls} onPhotoClick={(urls, index) => setActiveArchivePhoto({ urls, index, machineCode: card.machine_code, title: `${card.machine_name_ar || 'ماكينة'} · قبل الصيانة`, phaseLabel: 'قبل الصيانة' })} />
                <ReportPhotoColumn title="بعد الصيانة" urls={afterUrls} onPhotoClick={(urls, index) => setActiveArchivePhoto({ urls, index, machineCode: card.machine_code, title: `${card.machine_name_ar || 'ماكينة'} · بعد الصيانة`, phaseLabel: 'بعد الصيانة' })} />
              </div>
            </section>;
          })}
          {asList(report.cards, null).length === 0 && <EmptyState icon="image" title="لا توجد صور مرتبطة" />}
        </div>}
      </Modal>
      <Modal open={monthOrder !== null} onClose={() => !monthSaving && setMonthOrder(null)} title="تحديد شهر الأرشيف" description={monthOrder?.order_code || ''}>
        <form onSubmit={saveMonth}><Input label="شهر وسنة الأرشيف" type="month" value={monthDraft} onChange={(event) => setMonthDraft(event.target.value)} /><p className="madar-small madar-muted">اترك الشهر فارغاً لإعادته إلى غير محدد. لا يغيّر ذلك تاريخ الإغلاق أو التسوية المالية.</p>{monthError && <Alert tone="error">{monthError}</Alert>}<Button type="submit" disabled={monthSaving}>{monthSaving ? 'جارٍ الحفظ…' : 'حفظ الشهر'}</Button></form>
      </Modal>
      <MaintenancePptxExportModal
        open={pptxExportOpen}
        onClose={() => setPptxExportOpen(false)}
        currentOrder={pptxExportOrder}
        defaultScope={pptxExportOrder ? 'current' : 'archive'}
        archiveMonthFilter={month}
      />
      {activeArchivePhoto && (
        <OperationalImageViewer
          isOpen={Boolean(activeArchivePhoto)}
          onClose={() => setActiveArchivePhoto(null)}
          photos={(Array.isArray(activeArchivePhoto.urls) ? activeArchivePhoto.urls : []).map((u, i) => ({
            url: u,
            title: `${activeArchivePhoto.title} (${i + 1} من ${activeArchivePhoto.urls.length})`,
            machineCode: activeArchivePhoto.machineCode,
            phase: activeArchivePhoto.phaseLabel,
          }))}
          currentIndex={activeArchivePhoto.index}
          onIndexChange={(newIdx) => setActiveArchivePhoto((prev) => ({ ...prev, index: newIdx }))}
          machineCode={activeArchivePhoto.machineCode}
          title={activeArchivePhoto.title}
          phaseLabel={activeArchivePhoto.phaseLabel}
        />
      )}
    </>
  );
}

export default function ArchivePage(props) {
  return <ArchivePageErrorBoundary><ArchivePageContent {...props} /></ArchivePageErrorBoundary>;
}

class ArchivePageErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error('Archive page failed to render.', error, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return <>
        <PageHeader kicker="الأعمال المكتملة · السجل التاريخي" title="الأرشيف والتقارير" />
        <section className="madar-panel madar-panel-pad madar-section">
          <Alert tone="error">تعذر عرض بيانات الأرشيف. أعد تحميل القسم؛ لم يتم تغيير أو حذف أي سجل.</Alert>
          <Button variant="secondary" onClick={() => window.location.reload()}>إعادة تحميل الأرشيف</Button>
        </section>
      </>;
    }
    return this.props.children;
  }
}

function ReportPhotoColumn({ title, urls, onPhotoClick }) {
  const safeUrls = Array.isArray(urls) ? urls : [];
  return <div><h4>{title}</h4>{safeUrls.length ? <div className="madar-report-photos">{safeUrls.map((url, index) => (
    <button
      key={`${url}-${index}`}
      type="button"
      onClick={() => onPhotoClick?.(safeUrls, index)}
      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'inherit' }}
      title="معاينة الصورة وتنزيلها بدقة عالية"
      aria-label={`معاينة ${title} ${index + 1}`}
    >
      <img src={url} alt={`${title} ${index + 1}`} />
    </button>
  ))}</div> : <p className="madar-muted madar-small">لا توجد صور</p>}</div>;
}
