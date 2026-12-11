import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatDate, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import Checkbox from '../../components/ui/Checkbox.jsx';
import EmployeeCheckboxList from '../../components/ui/EmployeeCheckboxList.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import Toast from '../../components/ui/Toast.jsx';
import QuotationEstimatorModal from './QuotationEstimatorModal.jsx';
import CutPlanPreviewModal from './CutPlanPreviewModal.jsx';
import ProcurementHub from './ProcurementHub.jsx';
import { deriveWorkshopBoardEntry } from './workshop-board.js';

const stages = [
  { value: 'in_production', label: 'قيد التشغيل' },
  { value: 'ready', label: 'جاهز للتسليم' },
  { value: 'delivered_archived', label: 'تم التسليم ومؤرشف' },
  { value: 'quotations', label: 'عروض الأسعار والتسعير' },
  { value: 'procurement', label: 'المشتريات والتوريدات' },
];
const machineLabels = { cnc_router: 'CNC Router', laser: 'Laser', both: 'Both', manual: 'Manual' };

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export default function WorkshopPage({ canMutate = false, canViewFinance = false, canManageCatalog = false, defaultStage = null }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryTab = searchParams.get('tab');
  const [stage, setStage] = useState(defaultStage || queryTab || 'in_production');
  const isQuotationsTab = stage === 'quotations';
  const isProcurementTab = stage === 'procurement';

  const { data: orders, loading: ordersLoading, error: ordersError, reload: reloadOrders } = useApi(
    isQuotationsTab || isProcurementTab ? null : `/api/workshop/orders?status=${stage}`
  );
  const { data: quotations, loading: quotesLoading, error: quotesError, reload: reloadQuotes } = useApi(
    isQuotationsTab ? '/api/workshop/quotations' : null
  );

  const { data: clients } = useApi('/api/clients');
  const { data: materials } = useApi('/api/warehouse/materials');

  const [createOpen, setCreateOpen] = useState(false);
  const [estimatorOpen, setEstimatorOpen] = useState(false);
  const [cutPlanOpen, setCutPlanOpen] = useState(false);
  const [cutPlanDraft, setCutPlanDraft] = useState(null);
  const [readyOrder, setReadyOrder] = useState(null);
  const [selectedTechnicians, setSelectedTechnicians] = useState([]);
  const [registerOffcut, setRegisterOffcut] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [search, setSearch] = useState('');
  const { notice, showToast, clearToast } = useToast();

  const filteredOrders = useMemo(() => (orders ?? []).filter((order) =>
    `${order.order_code} ${order.client_name} ${order.product_name}`.toLowerCase().includes(search.toLowerCase())), [orders, search]);

  const filteredQuotes = useMemo(() => (quotations ?? []).filter((q) =>
    `${q.quotation_code} ${q.client_name} ${q.title}`.toLowerCase().includes(search.toLowerCase())), [quotations, search]);

  async function printQuotation(quotation) {
    const popup = window.open('', '_blank');
    if (!popup) {
      showToast('اسمح بفتح نافذة الطباعة لعرض مستند السعر وحفظه PDF.', 'error');
      return;
    }
    popup.opener = null;
    popup.document.write('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>عرض السعر</title></head><body>جارٍ تجهيز المستند…</body></html>');
    popup.document.close();
    try {
      const quote = await api.get(`/api/workshop/quotations/${quotation.id}`);
      const invoice = quote.documents?.invoice;
      const subtotalCents = invoice?.subtotal_cents ?? quote.net_sale_price_cents ?? 0;
      const taxCents = invoice?.tax_cents ?? quote.tax_cents ?? 0;
      const totalCents = invoice?.total_cents ?? quote.gross_total_cents ?? subtotalCents + taxCents;
      const taxRateBps = quote.sales_tax_rate_bps ?? 0;
      const productCount = Math.max(1, Number(quote.specifications?.__estimateSnapshot?.productCount ?? 1) || 1);
      const lines = invoice?.salesLines?.length ? invoice.salesLines : [{
        description: quote.title,
        quantity: productCount,
        unit: productCount > 1 ? 'قطعة' : 'مشروع',
        unit_price_cents: productCount > 1 ? Math.round(subtotalCents / productCount) : subtotalCents,
        line_total_cents: subtotalCents,
      }];
      const lineRows = lines.map((line) => `<tr><td>${escapeHtml(line.description)}</td><td>${escapeHtml(line.quantity)}</td><td>${escapeHtml(line.unit)}</td><td>${escapeHtml(formatMoney(line.unit_price_cents))}</td><td>${escapeHtml(formatMoney(line.line_total_cents))}</td></tr>`).join('');
      popup.document.open();
      popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeHtml(quote.quotation_code)} · عرض سعر MADAR</title><style>
        body{font-family:Arial,sans-serif;color:#172a36;margin:0;padding:32px;background:#fff}main{max-width:850px;margin:auto;border:1px solid #d4dee2;border-radius:14px;padding:28px}header{display:flex;justify-content:space-between;gap:24px;align-items:start;border-bottom:2px solid #176b56;padding-bottom:18px;margin-bottom:22px}h1{font-size:25px;margin:0 0 10px}p{margin:5px 0;color:#4f606b;font-size:13px}.code{font-weight:bold;color:#176b56;font-size:16px}table{width:100%;border-collapse:collapse;margin-top:18px}th,td{padding:12px 9px;border-bottom:1px solid #e1e8eb;text-align:right;font-size:13px}th{background:#f3f7f5;color:#42525b}.totals{width:min(100%,360px);margin:18px 0 0 auto}.totals div{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #e1e8eb}.totals .grand{font-size:18px;font-weight:bold;color:#176b56;border-bottom:0}.actions{margin-top:24px;text-align:left}.actions button{padding:10px 18px;border:0;border-radius:8px;background:#176b56;color:white;font-weight:bold;cursor:pointer}@media print{body{padding:0}main{border:0;border-radius:0;padding:12mm}.actions{display:none}}
        </style></head><body><main><header><div><h1>عرض سعر · MADAR</h1><p>العميل: <strong>${escapeHtml(quote.client_name)}</strong></p><p>الموضوع: ${escapeHtml(quote.title)}</p><p>تاريخ العرض: ${escapeHtml(formatDate(quote.created_at))}</p><p>الفاتورة: ${escapeHtml(invoice?.code ?? 'لم تصدر بعد')} · أمر التشغيل: ${escapeHtml(quote.documents?.order?.order_code ?? 'لم يصدر بعد')}</p></div><div class="code">${escapeHtml(quote.quotation_code)}</div></header><table><thead><tr><th>البند</th><th>الكمية</th><th>الوحدة</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead><tbody>${lineRows}</tbody></table><section class="totals"><div><span>الصافي</span><strong>${escapeHtml(formatMoney(subtotalCents))}</strong></div><div><span>ضريبة القيمة المضافة · ${escapeHtml((taxRateBps / 100) + '%')}</span><strong>${escapeHtml(formatMoney(taxCents))}</strong></div><div class="grand"><span>الإجمالي</span><strong>${escapeHtml(formatMoney(totalCents))}</strong></div></section><div class="actions"><button onclick="window.print()">طباعة / حفظ PDF</button></div></main></body></html>`);
      popup.document.close();
      popup.focus();
    } catch (caught) {
      popup.close();
      showToast(errorMessage(caught), 'error');
    }
  }

  async function createOrder(event) {
    event.preventDefault();
    setSaving(true);
    setFormError('');
    const form = new FormData(event.currentTarget);
    try {
      const salePriceCents = egpToCents(form.get('salePrice'), { allowZero: true });
      await api.post('/api/workshop/orders', {
        clientId: Number(form.get('clientId')),
        productName: form.get('productName'),
        description: form.get('description') || undefined,
        machineType: form.get('machineType'),
        targetDeliveryDate: form.get('targetDeliveryDate'),
        salePriceCents,
        technicianIds: selectedTechnicians,
      });
      setCreateOpen(false);
      setSelectedTechnicians([]);
      if (stage !== 'in_production') setStage('in_production');
      else await reloadOrders();
      showToast('تم إنشاء أمر تشغيل جديد.');
    } catch (caught) { setFormError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function markReady(event) {
    event.preventDefault();
    if (!readyOrder) return;
    setSaving(true);
    setFormError('');
    const form = new FormData(event.currentTarget);
    try {
      const offcuts = registerOffcut ? [{
        name: form.get('offcutName'),
        dimensions: form.get('offcutDimensions'),
        quantity: Number(form.get('offcutQuantity')),
        unit: form.get('offcutUnit'),
        materialId: form.get('materialId') ? Number(form.get('materialId')) : undefined,
      }] : [];
      await api.post(`/api/workshop/orders/${readyOrder.id}/ready`, { offcuts });
      setReadyOrder(null);
      setRegisterOffcut(false);
      await reloadOrders();
      showToast('تم تحويل الأمر إلى جاهز للتسليم.');
    } catch (caught) { setFormError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function deliverOrder(order) {
    if (!window.confirm(`تأكيد تسليم ${order.order_code}؟ سيتم إنشاء فاتورة بيع تلقائياً.`)) return;
    setSaving(true);
    try {
      const delivered = await api.post(`/api/workshop/orders/${order.id}/deliver`, {});
      if (stage !== 'delivered_archived') setStage('delivered_archived');
      else await reloadOrders();
      showToast(canViewFinance
        ? `تم التسليم والأرشفة. أُنشئت الفاتورة ${delivered.invoice.code} بقيمة ${formatMoney(delivered.invoice.total_cents)}.`
        : 'تم التسليم وأرشفة الأمر.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function handleApproveQuote(quoteId) {
    setSaving(true);
    try {
      const approved = await api.post(`/api/workshop/quotations/${quoteId}/approve`, {});
      await reloadQuotes();
      if (approved?.documents?.invoice) {
        showToast(`تم الاعتماد وإصدار الفاتورة ${approved.documents.invoice.code} وأمر التشغيل ${approved.documents.order.order_code} بربط فريد.`);
      } else {
        showToast('تم اعتماد عرض السعر وتجميد اللقطة بنجاح.');
      }
    } catch (caught) {
      // A stale cut estimate must never be approved silently: the server reports
      // exactly what changed, and a supervisor may record an explicit override.
      if (caught?.payload?.code === 'QUOTATION_ESTIMATE_STALE') {
        const details = caught.payload?.details ?? {};
        const changed = [
          ...(details.changedPrices ?? []).map((item) => `سعر ${item.code}: ${item.expectedCents} → ${item.actualCents}`),
          ...(details.changedAvailability ?? []).map((item) => `رصيد ${item.code}: ${item.expectedQuantity} → ${item.actualQuantity}`),
          ...(details.missing ?? []).map((code) => `الخامة ${code} لم تعد نشطة`),
        ].join('\n');
        const reason = window.prompt(`تقدير القص قديم، تغيّر بعد المعاينة:\n${changed}\n\nاكتب سبب التجاوز للمتابعة، أو اتركه فارغًا للتحديث:`);
        if (!reason || !reason.trim()) {
          showToast('لم يُعتمد العرض. أعد المعاينة لتحديث التقدير.', 'error');
          return;
        }
        await api.post(`/api/workshop/quotations/${quoteId}/approve`, { overrideReason: reason.trim() });
        await reloadQuotes();
        showToast('تم الاعتماد مع تسجيل سبب تجاوز التقدير القديم.', 'warning');
        return;
      }
      showToast(errorMessage(caught), 'error');
    } finally { setSaving(false); }
  }

  async function handleRejectQuote(quoteId, quoteCode) {
    const reason = window.prompt(`سبب رفض عرض السعر ${quoteCode}؟ (اختياري)`);
    if (reason === null) return;
    setSaving(true);
    try {
      await api.post(`/api/workshop/quotations/${quoteId}/reject`, { reason: reason || undefined });
      await reloadQuotes();
      showToast('تم رفض عرض السعر دون أي أثر مالي.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function handleConvertQuote(quoteId) {
    setSaving(true);
    try {
      const converted = await api.post(`/api/workshop/quotations/${quoteId}/convert-to-order`, {});
      showToast(`تم تحويل عرض السعر بنجاح إلى أمر تشغيل برقم ${converted.orderCode}`);
      setStage('in_production');
      await reloadOrders();
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  const loading = isQuotationsTab ? quotesLoading : ordersLoading;
  const error = isQuotationsTab ? quotesError : ordersError;

  return (
    <>
      <div className="madar-workshop-layout">
      <PageHeader
        kicker="الإنتاج · الورشة"
        title="تشغيل الورشة والتسعير"
        description="تسعير مقايسات اللافتات، اعتماد عروض الأسعار، وإدارة ومتابعة أوامر التشغيل."
        actions={
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="secondary" icon="calculator" onClick={() => setEstimatorOpen(true)}>
              حاسبة تسعير جديدة
            </Button>
            <Button variant="secondary" icon="wrench" onClick={() => setCutPlanOpen(true)}>
              معاينة القص
            </Button>
            {canMutate && (
              <Button icon="plus" onClick={() => { setFormError(''); setSelectedTechnicians([]); setCreateOpen(true); }}>
                إنشاء أمر تشغيل مباشر
              </Button>
            )}
          </div>
        }
      />

      <div className="madar-list-toolbar madar-section">
        <Tabs
          items={stages.map((item) => ({
            ...item,
            count: item.value === 'quotations' ? quotations?.length : (stage === item.value ? orders?.length : undefined),
          }))}
          value={stage}
          onChange={(val) => { setStage(val); setSearchParams({ tab: val }); }}
          ariaLabel="مراحل تشغيل الورشة"
        />
        {!isProcurementTab && (
          <label className="madar-field madar-search">
            <Icon name="search" size={15} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={isQuotationsTab ? 'ابحث برقم العرض أو العميل أو العنوان' : 'ابحث برقم الأمر أو العميل أو المنتج'}
              aria-label="بحث أوامر الورشة"
            />
          </label>
        )}
      </div>

      {isProcurementTab ? (
        <section className="madar-section">
          <ProcurementHub canMutate={canMutate} canViewFinance={canViewFinance} />
        </section>
      ) : (
        <>
          {error && <div className="madar-section"><Alert tone="error">{error}</Alert></div>}

          <section className="madar-panel madar-section">
            {loading ? (
              <LoadingState label={isQuotationsTab ? 'جارٍ تحميل عروض الأسعار' : 'جارٍ تحميل أوامر الورشة'} />
            ) : isQuotationsTab ? (
          filteredQuotes.length ? (
            <div className="madar-table-wrap">
              <table className="madar-table">
                <thead>
                  <tr>
                    <th>كود العرض</th>
                    <th>العميل</th>
                    <th>عنوان المقايسة</th>
                    <th>المنتج</th>
                    {canViewFinance && <th>التكلفة المقدرة</th>}
                    {canViewFinance && <th>صافي سعر البيع</th>}
                    {canViewFinance && <th>الضريبة</th>}
                    {canViewFinance && <th>الإجمالي</th>}
                    {canViewFinance && <th>الهامش</th>}
                    <th>الحالة</th>
                    <th>إجراءات</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredQuotes.map((q) => (
                    <tr key={q.id}>
                      <td className="madar-code" style={{ fontWeight: 700 }}>{q.quotation_code}</td>
                      <td>
                        <div className="madar-table-primary">{q.client_name}</div>
                        <small className="madar-code">{q.client_code}</small>
                      </td>
                      <td>{q.title}</td>
                      <td>{q.product_type === 'channel_letters' ? 'حروف أكريليك مضيئة' : q.product_type}</td>
                      {canViewFinance && <td>{formatMoney(q.estimated_cost_cents)}</td>}
                      {canViewFinance && <td className="madar-money">{formatMoney(q.net_sale_price_cents)}</td>}
                      {canViewFinance && <td>{formatMoney(q.tax_cents ?? 0)}{q.sales_tax_rate_bps ? ` · ${q.sales_tax_rate_bps / 100}%` : ''}</td>}
                      {canViewFinance && <td className="madar-money">{formatMoney(q.gross_total_cents ?? ((q.net_sale_price_cents ?? 0) + (q.tax_cents ?? 0)))}</td>}
                      {canViewFinance && (
                        <td>
                          <span style={{ color: (q.target_margin || 0) >= 0.20 ? '#16a34a' : '#e11d48', fontWeight: 600 }}>
                            {Math.round((q.target_margin || 0) * 100)}%
                          </span>
                        </td>
                      )}
                      <td><Badge status={q.status} /></td>
                      <td>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {canViewFinance && <Button size="small" variant="ghost" disabled={saving} onClick={() => void printQuotation(q)}>طباعة PDF</Button>}
                          {q.status !== 'approved' && q.status !== 'converted_to_order' && q.status !== 'rejected' && (
                            <Button size="small" variant="secondary" disabled={saving} onClick={() => handleApproveQuote(q.id)}>
                              اعتماد
                            </Button>
                          )}
                          {(q.status === 'draft' || q.status === 'pending_approval') && (
                            <Button size="small" variant="ghost" disabled={saving} onClick={() => handleRejectQuote(q.id, q.quotation_code)}>
                              رفض
                            </Button>
                          )}
                          {q.status === 'approved' && (
                            <Button size="small" variant="primary" disabled={saving} onClick={() => handleConvertQuote(q.id)}>
                              تحويل للإنتاج
                            </Button>
                          )}
                          {q.status === 'converted_to_order' && <span className="madar-table-muted">تم التحويل</span>}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              icon="calculator"
              title="لا توجد عروض أسعار"
              description="استخدم حاسبة التسعير لإنشاء مقايسة حروف مضيئة أو لافتات بدقة متناهية."
              action={<Button icon="plus" onClick={() => setEstimatorOpen(true)}>حاسبة تسعير جديدة</Button>}
            />
          )
        ) : filteredOrders.length ? (
          <div className="madar-table-wrap">
            <table className="madar-table madar-workshop-orders-table">
              <thead>
                <tr>
                  <th>أمر التشغيل</th>
                  <th>العميل</th>
                  <th>المنتج</th>
                  <th>نوع الآلة</th>
                  <th>موعد التسليم</th>
                  <th>مرحلة الورشة</th>
                  <th>المسؤول</th>
                  <th>آخر حركة أو عائق</th>
                  {canViewFinance && <th>السعر</th>}
                  <th>إجراء</th>
                </tr>
              </thead>
              <tbody>
                {filteredOrders.map((order) => (
                  <tr key={order.id}>
                    {(() => {
                      const board = deriveWorkshopBoardEntry(order);
                      return <>
                    <td data-label="أمر التشغيل"><Link className="madar-table-link madar-code" to={`/workshop/${order.id}`}>{order.order_code}</Link></td>
                    <td data-label="العميل"><div className="madar-table-primary">{order.client_name}</div><small className="madar-code">{order.client_code}</small></td>
                    <td data-label="المنتج">{order.product_name}</td>
                    <td data-label="نوع الآلة">{machineLabels[order.machine_type] ?? order.machine_type}</td>
                    <td data-label="موعد التسليم">{formatDate(order.target_delivery_date)}</td>
                    <td data-label="مرحلة الورشة"><span className={`madar-workshop-board-stage madar-workshop-board-stage-${board.key}`}>{board.label}</span>
                      {board.installationRequired && <small className="madar-workshop-board-installation">يتضمن تركيبًا</small>}</td>
                    <td data-label="المسؤول">{board.owner}</td>
                    <td className="madar-workshop-board-activity" data-label="آخر حركة أو عائق">
                      {board.activity && <span>{board.activity.label} · {formatDate(board.activity.at)}</span>}
                      {board.blocker && <small className="madar-workshop-board-blocker">{board.blocker}</small>}
                      {!board.activity && !board.blocker && <span className="madar-table-muted">لا توجد حركة مسجلة</span>}
                    </td>
                    {canViewFinance && <td className="madar-money" data-label="السعر">{formatMoney(order.sale_price_cents)}</td>}
                    <td data-label="إجراء">
                      {canMutate && order.status === 'in_production' ? (
                        <Button size="small" variant="secondary" icon="check" onClick={() => { setFormError(''); setReadyOrder(order); }}>جاهز</Button>
                      ) : canMutate && order.status === 'ready' ? (
                        <Button size="small" icon="arrow" disabled={saving} onClick={() => deliverOrder(order)}>تسليم</Button>
                      ) : order.status === 'delivered_archived' ? (
                        <Link className="madar-button madar-button-secondary madar-button-small" to={`/workshop/${order.id}`}>عرض التفاصيل</Link>
                      ) : (
                        <span className="madar-table-muted">—</span>
                      )}
                    </td>
                      </>;
                    })()}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            icon="factory"
            title={search ? 'لا توجد نتائج مطابقة' : 'لا توجد أوامر في هذه المرحلة'}
            description={search ? 'راجع كلمة البحث ثم حاول مرة أخرى.' : canMutate ? 'أنشئ أمر تشغيل لتسجيل المنتج والآلة وموعد التسليم.' : 'لا توجد أوامر تشغيل مسجلة في هذه المرحلة.'}
            action={canMutate && stage === 'in_production' && !search && <Button icon="plus" onClick={() => setCreateOpen(true)}>إنشاء أمر تشغيل</Button>}
          />
        )}
      </section>
      </>
      )}

      </div>

      {/* Estimator Modal */}
      <CutPlanPreviewModal
        open={cutPlanOpen}
        onClose={() => setCutPlanOpen(false)}
        materials={materials ?? []}
        canViewFinance={canViewFinance}
        canManageTemplates={canMutate}
        canManageCatalog={canManageCatalog}
        onUsePlan={(inputs) => {
          setCutPlanDraft(inputs);
          setEstimatorOpen(true);
          showToast('تم تجهيز مدخلات خطة القص؛ احفظها مع عرض السعر لتجميدها.');
        }}
      />

      <QuotationEstimatorModal
        open={estimatorOpen}
        onClose={() => setEstimatorOpen(false)}
        onRequestCutPlan={() => {
          setEstimatorOpen(false);
          setCutPlanOpen(true);
        }}
        clients={clients ?? []}
        materials={materials ?? []}
        cutPlan={cutPlanDraft}
        onClearCutPlan={() => setCutPlanDraft(null)}
        canViewFinance={canViewFinance}
        canMutate={canMutate}
        onCreated={() => {
          setCutPlanDraft(null);
          showToast('تم حفظ المقايسة وعرض السعر بنجاح.');
          if (stage === 'quotations') reloadQuotes();
          else setStage('quotations');
        }}
      />

      {/* Create Order Modal */}
      {canMutate && (
        <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="إنشاء أمر تشغيل مباشر" description="تُحفظ الأسعار بالجنيه إلى سنتات صحيحة، وتُسجل فاتورة البيع عند التسليم." wide>
          <form onSubmit={createOrder}>
            <div className="madar-form-grid">
              <Select className="madar-form-full" label="العميل *" name="clientId" required defaultValue="">
                <option value="" disabled>اختر العميل</option>
                {(clients ?? []).map((client) => <option key={client.id} value={client.id}>{client.name} · {client.code}</option>)}
              </Select>
              <Input label="اسم المنتج *" name="productName" required maxLength={300} placeholder="مثال: حروف أكريليك مضيئة 3D" />
              <Select label="نوع الآلة *" name="machineType" required defaultValue="cnc_router">
                <option value="cnc_router">CNC Router</option>
                <option value="laser">Laser</option>
                <option value="both">Both</option>
                <option value="manual">Manual</option>
              </Select>
              <Input label="موعد التسليم المتوقع *" name="targetDeliveryDate" type="date" required />
              <Input label="سعر البيع (جنيه) *" name="salePrice" type="text" inputMode="decimal" required placeholder="0.00" hint="سعر البيع المتفق عليه قبل الضريبة." />
              <Textarea className="madar-form-full" label="وصف أو مواصفات" name="description" maxLength={10000} />
              <div className="madar-form-full">
                <EmployeeCheckboxList department="Workshop" selectedIds={selectedTechnicians} onChange={setSelectedTechnicians} title="الفنيون المكلّفون (اختياري)" />
              </div>
            </div>
            {formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}
            <div className="madar-form-actions">
              <Button variant="secondary" onClick={() => setCreateOpen(false)}>إلغاء</Button>
              <Button type="submit" disabled={saving || !clients?.length}>{saving ? 'جارٍ الإنشاء…' : 'إنشاء أمر التشغيل'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Ready Order Modal */}
      {canMutate && (
        <Modal open={readyOrder !== null} onClose={() => { setReadyOrder(null); setRegisterOffcut(false); }} title="إنهاء مرحلة التصنيع" description={readyOrder ? `${readyOrder.order_code} · يمكنك تسجيل فضلات الخامة لإعادتها للمخزن الثانوي.` : ''}>
          <form onSubmit={markReady}>
            <div className="madar-form-stack">
              <Checkbox checked={registerOffcut} onChange={(event) => setRegisterOffcut(event.target.checked)} label="تسجيل باقي خامة قابل لإعادة الاستخدام في المخزن" />
              {registerOffcut && (
                <div className="madar-form-grid madar-offcut-form">
                  <Input label="اسم الخامة *" name="offcutName" required maxLength={200} />
                  <Input label="الأبعاد أو الوصف *" name="offcutDimensions" required maxLength={200} />
                  <Input label="الكمية *" name="offcutQuantity" type="number" step="any" min="0.000001" required />
                  <Input label="الوحدة *" name="offcutUnit" required maxLength={50} placeholder="لوح، متر، كجم…" />
                  <Select className="madar-form-full" label="ربط بمادة (اختياري)" name="materialId" defaultValue="">
                    <option value="">بدون ربط</option>
                    {(materials ?? []).map((material) => <option key={material.id} value={material.id}>{material.code} · {material.catalog_name || material.name}{material.grade_label ? ` · ${material.grade_label}` : ''}</option>)}
                  </Select>
                </div>
              )}
            </div>
            {formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}
            <div className="madar-form-actions">
              <Button variant="secondary" onClick={() => setReadyOrder(null)}>إلغاء</Button>
              <Button type="submit" disabled={saving}>{saving ? 'جارٍ التحديث…' : 'تأكيد الجاهزية'}</Button>
            </div>
          </form>
        </Modal>
      )}

      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}
