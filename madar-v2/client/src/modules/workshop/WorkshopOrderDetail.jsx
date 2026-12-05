import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { errorMessage, formatDate, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Toast from '../../components/ui/Toast.jsx';
import { Input } from '../../components/ui/Field.jsx';
import OrderTraceStepper from './OrderTraceStepper.jsx';
import ProductionPreparationPanel from './ProductionPreparationPanel.jsx';
import WorkshopServiceCostControl from './WorkshopServiceCostControl.jsx';
import './workshop.css';

function escapeTravelerText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

const travelerMachineLabels = { cnc_router: 'CNC Router', laser: 'Laser', both: 'CNC والليزر', manual: 'يدوي' };

function closeoutAmount(line) {
  if (!line || line.status === 'not_applicable') return 'لا ينطبق';
  return Number.isSafeInteger(line.amountCents) ? formatMoney(line.amountCents) : 'غير مكتمل';
}

function closeoutStatus(line) {
  if (!line || line.status === 'not_applicable') return 'غير مطلوب';
  if (line.status === 'incomplete') return 'ينتظر مستندًا فعليًا';
  if (line.status === 'confirmed-issue-movements') return 'من حركات المخزن';
  if (line.status === 'confirmed-machine-time') return 'من زمن الماكينة ومعدل الاعتماد';
  if (line.status === 'confirmed-machine-operation') return 'من عملية الماكينة المعتمدة';
  if (line.status === 'confirmed-service-expenses') return 'من سندات خزينة فعلية مرتبطة';
  if (line.status === 'confirmed-no-expense') return 'صفر مؤكد من المالية';
  return 'تقدير مثبت';
}

function financialAmount(value) {
  return value === null || value === undefined ? 'غير متاح' : formatMoney(value);
}

export default function WorkshopOrderDetail({ canMutate = false, canViewFinance = false }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data: order, loading, error, reload } = useApi(`/api/workshop/orders/${id}`);
  const { data: trace, loading: traceLoading, error: traceError, reload: reloadTrace } = useApi(`/api/workshop/orders/${id}/trace`);
  const { data: traveler, reload: reloadTraveler } = useApi(`/api/workshop/orders/${id}/traveler`);
  const { data: costing, reload: reloadCosting } = useApi(canViewFinance ? `/api/workshop/orders/${id}/costing` : null);
  const { data: cutOffcutStatus, reload: reloadCutOffcutStatus } = useApi(
    order?.quotation_id ? `/api/workshop/orders/${id}/cut-plan-offcuts` : null,
  );

  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [deliveryMonth, setDeliveryMonth] = useState('');
  const [actualReturns, setActualReturns] = useState([]);
  const [invoiceDetails, setInvoiceDetails] = useState(null);
  const [invoiceLoading, setInvoiceLoading] = useState(false);
  const [invoiceError, setInvoiceError] = useState('');
  const { notice, showToast, clearToast } = useToast();

  useEffect(() => {
    setActualReturns((cutOffcutStatus?.plannedReturns ?? []).map((row) => ({
      offcutId: row.offcutId,
      remnants: (row.expected ?? []).map((remnant) => ({ widthMm: String(remnant.widthMm), heightMm: String(remnant.heightMm) })),
    })));
  }, [cutOffcutStatus]);

  const uploadDesign = useCallback(async (files) => {
    const file = files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    setSaving(true);
    try {
      await api.upload(`/api/workshop/orders/${id}/designs`, form);
      await reload();
      await reloadTrace();
      showToast('تم رفع ملف التصميم المتجهي.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }, [id, reload, reloadTrace, showToast]);

  async function markReady() {
    setSaving(true);
    try {
      await api.post(`/api/workshop/orders/${id}/ready`, { offcuts: [] });
      await reload();
      await reloadTrace();
      if (canViewFinance) await reloadCosting();
      showToast('تم تحويل الأمر إلى جاهز للتسليم.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function confirmCutPlanOffcuts() {
    setSaving(true);
    try {
      await api.post(`/api/workshop/orders/${id}/confirm-cut-plan-offcuts`, {});
      await Promise.all([reload(), reloadTrace(), reloadCutOffcutStatus(), reloadTraveler()]);
      showToast('تم صرف البواقي المحجوزة مرة واحدة وتسجيل حركات المخزن.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function confirmCutPlanReturns() {
    setSaving(true);
    try {
      const returns = actualReturns.map((entry) => ({
        offcutId: Number(entry.offcutId),
        remnants: entry.remnants.map((remnant) => ({ widthMm: Number(remnant.widthMm), heightMm: Number(remnant.heightMm) })),
      }));
      await api.post(`/api/workshop/orders/${id}/confirm-cut-plan-returns`, { returns });
      await Promise.all([reload(), reloadTrace(), reloadCutOffcutStatus(), reloadTraveler(), ...(canViewFinance ? [reloadCosting()] : [])]);
      showToast('تم حفظ المقاسات الفعلية وربطها بالمصدر. الإرجاع للمخزن ينتظر اعتماد التقييم الحالي.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function printTraveler() {
    const popup = window.open('', '_blank');
    if (!popup) { showToast('اسمح بفتح نافذة الطباعة لعرض ورقة التشغيل.', 'error'); return; }
    popup.opener = null;
    popup.document.write('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>ورقة التشغيل</title></head><body>جارٍ تجهيز ورقة التشغيل…</body></html>');
    popup.document.close();
    try {
      const traveler = await api.get(`/api/workshop/orders/${id}/traveler`);
      const plan = traveler.approvedCutPlan;
      const rows = (plan?.items ?? []).map((item) => `<tr><td>${escapeTravelerText(item.name)}</td><td>${escapeTravelerText(item.code)}</td><td>${item.widthMm ?? '—'}×${item.heightMm ?? '—'} مم</td><td>${item.quantity}</td><td>${escapeTravelerText([item.color, item.thicknessMm ? `${item.thicknessMm} مم` : '', item.finish].filter(Boolean).join(' · '))}</td></tr>`).join('');
      const profileRows = (plan?.profiles ?? []).map((item) => `<tr><td>${escapeTravelerText(item.name)}</td><td>${escapeTravelerText(item.code)}</td><td>${item.lengthMm ?? '—'} مم</td><td>${item.quantity}</td><td>${escapeTravelerText([item.sectionWidthMm && item.sectionHeightMm ? `${item.sectionWidthMm}×${item.sectionHeightMm} مم` : '', item.thicknessMm ? `${item.thicknessMm} مم` : '', item.color, item.finish].filter(Boolean).join(' · '))}</td></tr>`).join('');
      const cutRows = (plan?.placements ?? []).map((cut) => `<tr><td>${escapeTravelerText(cut.partCode)}</td><td>${escapeTravelerText(cut.sourceCode)}</td><td>${cut.widthMm}×${cut.heightMm} مم</td><td>${cut.xMm}، ${cut.yMm} مم</td><td>${escapeTravelerText(cut.rotation)}</td></tr>`).join('');
      const profileBars = (plan?.profileBars ?? []).map((bar) => `<li>${escapeTravelerText(bar.code)} · ${escapeTravelerText(bar.sourceType)} · عود ${bar.stockLengthMm} مم · المتبقي المتوقع ${bar.remainingLengthMm} مم — ${(bar.parts ?? []).map((part) => `${escapeTravelerText(part.code)} ${part.lengthMm} مم`).join('، ')}</li>`).join('');
      const operations = [
        'التصميم واعتماد الرسم',
        ...(traveler.order.machine_type === 'manual' ? [] : [traveler.order.machine_type === 'both' ? 'عمليات CNC والليزر' : `القص باستخدام ${travelerMachineLabels[traveler.order.machine_type] ?? traveler.order.machine_type}`]),
        'الثني والتجميع',
        ...(plan?.finishing?.quantity > 0 || plan?.finishing?.instructions?.length ? [`التشطيب: ${plan.finishing.name || plan.finishing.instructions.join('، ')}`] : []),
        'فحص الجودة',
        ...(plan?.installationRequired ? ['التركيب الميداني حسب العرض المعتمد'] : []),
      ].map((operation, index) => `<li><strong>${index + 1}.</strong> ${escapeTravelerText(operation)}</li>`).join('');
      const finishNotes = [...new Set([...(plan?.finishing?.instructions ?? []), ...(plan?.profiles ?? []).map((item) => item.finish), ...(plan?.items ?? []).map((item) => item.finish)].filter(Boolean))];
      popup.document.open();
      popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeTravelerText(traveler.order.order_code)} · ورقة التشغيل</title><style>
        body{font-family:Arial,sans-serif;color:#17263c;background:#fff;margin:0;padding:24px}main{max-width:1000px;margin:auto}header{border-bottom:2px solid #187b68;padding-bottom:16px;margin-bottom:18px}h1{margin:0 0 8px;font-size:24px}.meta{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}section{margin:20px 0;break-inside:avoid}h2{font-size:17px;margin:0 0 10px;color:#116754}table{width:100%;border-collapse:collapse}th,td{border:1px solid #dce4e8;padding:7px;text-align:right;font-size:12px}th{background:#f3f7f5}ol,ul{margin:0;padding-right:22px;line-height:1.9}.note{color:#596b74;font-size:12px}.actions{margin:20px 0}.actions button{padding:10px 18px;background:#187b68;border:0;border-radius:6px;color:#fff;font-weight:bold}@media print{body{padding:0}.actions{display:none}section{break-inside:avoid}}
        </style></head><body><main><header><h1>ورقة تشغيل · MADAR</h1><div class="meta"><span>أمر التشغيل: <strong>${escapeTravelerText(traveler.order.order_code)}</strong></span><span>المنتج: <strong>${escapeTravelerText(traveler.order.product_name)}</strong></span><span>العميل: <strong>${escapeTravelerText(traveler.order.client_name)}</strong></span><span>الآلة: <strong>${escapeTravelerText(machineLabels[traveler.order.machine_type] ?? traveler.order.machine_type)}</strong></span><span>موعد التسليم: <strong>${escapeTravelerText(formatDate(traveler.order.target_delivery_date))}</strong></span><span>المسؤولون: <strong>${escapeTravelerText(traveler.technicians.join('، ') || 'غير معيّنين')}</strong></span></div><p>${traveler.designFile?.approved ? 'الرسم المعتمد' : 'الرسم الحالي غير معتمد'}: ${escapeTravelerText(traveler.designFile?.original_name ?? 'لا يوجد رسم مرفوع')}${plan ? ` · إصدار خطة القص المعتمدة ${escapeTravelerText(plan.version)}` : ''}${traveler.designFile?.downloadPath ? ` · <a href="${escapeTravelerText(traveler.designFile.downloadPath)}">فتح الرسم</a>` : ''}</p></header>
        <section><h2>القطع المطلوبة</h2>${rows ? `<table><thead><tr><th>القطعة</th><th>الصنف</th><th>المقاس</th><th>العدد</th><th>اللون والسمك والتشطيب</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="note">لا توجد بنود ألواح محفوظة في عرض معتمد.</p>'}${profileRows ? `<h3>القطاعات</h3><table><thead><tr><th>القطعة</th><th>الصنف</th><th>الطول</th><th>العدد</th><th>المقطع والإنهاء</th></tr></thead><tbody>${profileRows}</tbody></table>` : ''}</section>
        <section><h2>ترتيب العمليات</h2><ol>${operations}</ol>${(plan?.operations ?? []).length ? `<p class="note">زمن الماكينة المخطط: ${plan.operations.map((operation) => `${escapeTravelerText(operation.code)} · ${operation.minutes} دقيقة`).join('، ')}</p>` : ''}</section>
        <section><h2>خطة القص</h2>${cutRows ? `<table><thead><tr><th>القطعة</th><th>مصدر اللوح</th><th>المقاس</th><th>الموضع س، ص</th><th>الدوران</th></tr></thead><tbody>${cutRows}</tbody></table>` : '<p class="note">لا توجد مواضع قص ألواح محفوظة للخطة.</p>'}${profileBars ? `<h3>خطة القطاعات</h3><ul>${profileBars}</ul>` : ''}</section>
        <section><h2>تعليمات التشطيب والجودة</h2><p>${escapeTravelerText(finishNotes.join(' · ') || 'اتبع مواصفات الرسم المعتمد.')}</p><p class="note">آخر فحص: ${escapeTravelerText(traveler.latestInspection?.decision ?? 'لم يسجل')} · ${escapeTravelerText(traveler.latestInspection?.notes ?? '')}</p></section>
        ${traveler.blockers.length ? `<section><h2>عائق التجهيز</h2><ul>${traveler.blockers.map((item) => `<li>${escapeTravelerText(item)}</li>`).join('')}</ul></section>` : ''}<div class="actions"><button onclick="window.print()">طباعة / حفظ PDF</button></div></main></body></html>`);
      popup.document.close();
      popup.focus();
    } catch (caught) {
      popup.close();
      showToast(errorMessage(caught), 'error');
    }
  }

  async function loadLinkedInvoice() {
    if (!canViewFinance || !order?.salesInvoice?.id) return null;
    setInvoiceLoading(true);
    setInvoiceError('');
    try {
      const invoice = await api.get(`/api/workshop/orders/${id}/invoice`);
      setInvoiceDetails(invoice);
      return invoice;
    } catch (caught) {
      setInvoiceError(errorMessage(caught));
      showToast(errorMessage(caught), 'error');
      return null;
    } finally { setInvoiceLoading(false); }
  }

  async function printLinkedInvoice() {
    if (!canViewFinance || !order?.salesInvoice?.id) return;
    const popup = window.open('', '_blank');
    if (!popup) { showToast('اسمح بفتح نافذة مستقلة لطباعة الفاتورة.', 'error'); return; }
    popup.opener = null;
    popup.document.write('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>الفاتورة</title><body>جارٍ تحميل الفاتورة المرتبطة…</body></html>');
    try {
      const invoice = await api.get(`/api/workshop/orders/${id}/invoice`);
      setInvoiceDetails(invoice);
      const lines = (invoice.salesLines ?? []).map((line) => `<tr><td>${escapeTravelerText(line.description)}</td><td>${escapeTravelerText(line.quantity)}</td><td>${escapeTravelerText(line.unit)}</td><td>${escapeTravelerText(formatMoney(line.unit_price_cents))}</td><td>${escapeTravelerText(formatMoney(line.line_total_cents))}</td></tr>`).join('');
      popup.document.open();
      popup.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeTravelerText(invoice.code)} · فاتورة</title><style>body{font-family:Arial,sans-serif;color:#17263c;margin:0;padding:28px}main{max-width:900px;margin:auto}header{border-bottom:2px solid #187b68;padding-bottom:14px}h1{margin:0 0 10px}table{width:100%;border-collapse:collapse;margin:20px 0}th,td{padding:8px;border:1px solid #dce4e8;text-align:right}th{background:#f3f7f5}.totals{display:grid;gap:8px;max-width:350px;margin-right:auto}.totals div{display:flex;justify-content:space-between}.grand{font-size:18px;border-top:2px solid #187b68;padding-top:8px}@media print{body{padding:0}}</style></head><body><main><header><h1>فاتورة بيع · MADAR</h1><div>رقم الفاتورة: <strong>${escapeTravelerText(invoice.code)}</strong></div><div>أمر التشغيل: <strong>${escapeTravelerText(invoice.workshop_order_code ?? order.order_code)}</strong></div><div>العميل: <strong>${escapeTravelerText(invoice.client_name ?? order.client?.name)}</strong></div><div>التاريخ: <strong>${escapeTravelerText(formatDate(invoice.created_at))}</strong></div></header><table><thead><tr><th>البيان</th><th>الكمية</th><th>الوحدة</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead><tbody>${lines || '<tr><td colspan="5">لا توجد بنود مفصلة مسجلة.</td></tr>'}</tbody></table><div class="totals"><div><span>الصافي</span><strong>${escapeTravelerText(formatMoney(invoice.subtotal_cents))}</strong></div><div><span>الضريبة المسجلة</span><strong>${escapeTravelerText(formatMoney(invoice.tax_cents))}</strong></div><div class="grand"><span>الإجمالي</span><strong>${escapeTravelerText(formatMoney(invoice.total_cents))}</strong></div></div></main></body></html>`);
      popup.document.close();
      popup.focus();
      popup.print();
    } catch (caught) {
      popup.close();
      showToast(errorMessage(caught), 'error');
    }
  }

  async function handleQAReview(decision) {
    setSaving(true);
    try {
      await api.post(`/api/workshop/orders/${id}/qa-review`, {
        decision,
        notes: decision === 'approved' ? 'معتمد من مشرف الجودة.' : 'يحتاج إعادة ضبط وتشطيب.',
      });
      await reload();
      await reloadTrace();
      if (canViewFinance) await reloadCosting();
      showToast(decision === 'approved' ? 'تم اعتماد الجودة بنجاح وتحويل الأمر إلى جاهز.' : 'تم إرجاع الأمر للتصنيع لإعادة الضبط.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function deliver() {
    if (!deliveryMonth) { showToast('اختر شهر الأرشيف قبل التسليم.', 'error'); return; }
    if (!window.confirm(`تأكيد تسليم ${order.order_code} وأرشفته في شهر ${deliveryMonth} وإصدار فاتورة البيع؟`)) return;
    setSaving(true);
    try {
      const result = await api.post(`/api/workshop/orders/${id}/deliver`, { archiveMonth: deliveryMonth });
      await reload();
      await reloadTrace();
      if (canViewFinance) await reloadCosting();
      showToast(canViewFinance && result.invoice
        ? `تم التسليم والأرشفة. رقم الفاتورة ${result.invoice.code}؛ يُسجّل التحصيل من المالية.`
        : 'تم التسليم والأرشفة وإصدار فاتورة البيع.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  // Missing-Rate Surfacing calculation
  const missingLaborRates = useMemo(() => {
    const logs = trace?.production?.stageLogs || [];
    return logs.filter((log) => !log.technician_hourly_rate_cents || Number(log.technician_hourly_rate_cents) <= 0);
  }, [trace]);

  const missingMaterialCosts = useMemo(() => {
    const materials = costing?.materialsUsed || trace?.production?.materialMovements || order?.materialConsumption || [];
    return materials.filter(
      (m) => (m.kind === 'issue' || !m.kind) && (m.stamped_unit_cost_cents ?? m.unit_cost_cents) == null
    );
  }, [costing, trace, order]);

  const hasMissingRates = missingLaborRates.length > 0 || missingMaterialCosts.length > 0;

  if (loading && !order) return <LoadingState label="جارٍ تحميل أمر الورشة ومسار التتبع..." />;
  if (error) {
    return (
      <>
        <PageHeader title="أمر الورشة" actions={<Button variant="secondary" onClick={() => navigate('/workshop')}>العودة للقائمة</Button>} />
        <Alert tone="error">
          {error}
          <div style={{ marginTop: 8 }}>
            <Button size="small" variant="secondary" icon="refresh" onClick={reload}>إعادة المحاولة</Button>
          </div>
        </Alert>
      </>
    );
  }

  return (
    <>
      <PageHeader
        kicker="تفاصيل الإنتاج"
        title={order.order_code}
        description="مواصفات المنتج وملفات التصميم ومسار التسليم والتكاليف الفعلية."
        actions={
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="secondary" icon="arrow" onClick={() => navigate('/workshop')}>
              كل أوامر الورشة
            </Button>
            <Button variant="secondary" icon="file" onClick={printTraveler}>ورقة التشغيل</Button>
            {canMutate && (
              <Link to={`/workshop?tab=procurement`}>
                <Button variant="ghost" icon="boxes">
                  المشتريات والتوريدات
                </Button>
              </Link>
            )}
          </div>
        }
      />

      {canMutate && order.status === 'in_production' && order.production_gate_version === 1
        && !order.production_started_at && (
        <ProductionPreparationPanel
          key={order.id}
          order={order}
          reservations={trace?.reservations ?? []}
          onSaved={() => Promise.all([reload(), reloadTrace()])}
        />
      )}

      {/* Hero Section */}
      <section className="madar-panel madar-order-hero">
        <div>
          <div className="madar-inline">
            <h2 className="madar-order-client">{order.product_name}</h2>
            <Badge status={order.status} />
            {hasMissingRates && (
              <span className="madar-badge madar-badge-warning" title="يوجد نقص في أجور الفنيين أو تكاليف الخامات">
                تنبيه: أجور أو خامات غير مسعرة
              </span>
            )}
          </div>
          <div className="madar-order-meta">
            <span>العميل <strong>{order.client?.name}</strong></span>
            <span>الآلة <strong>{travelerMachineLabels[order.machine_type] ?? order.machine_type}</strong></span>
            <span>موعد التسليم <strong>{formatDate(order.target_delivery_date)}</strong></span>
            {canViewFinance && <span>السعر <strong className="madar-money">{formatMoney(order.sale_price_cents)}</strong></span>}
            <span>الفنيون <strong>{order.technicians?.map((item) => item.name).join('، ') || 'غير معيّنين'}</strong></span>
          </div>
          {order.description && <p className="madar-order-notes">{order.description}</p>}
        </div>
        <div className="madar-inline-wrap">
          {order.production_gate_version === 1 && !order.production_started_at && (
            <Alert variant="info">بانتظار جاهزية الإنتاج.</Alert>
          )}
          {order.productionPreparation?.cutPlanStale && <Alert tone="error">خطة القص تغيّرت؛ يلزم تحديث العرض واعتماده قبل حجز البواقي.</Alert>}
          {canMutate && order.status === 'in_production' && (
            <>
              {order.quotation_id && cutOffcutStatus?.canConfirm
                && (order.production_gate_version !== 1 || order.production_started_at) && (
                <Button variant="secondary" icon="boxes" disabled={saving} onClick={confirmCutPlanOffcuts}>
                  تأكيد صرف البواقي المعتمدة
                </Button>
              )}
              {order.quotation_id && cutOffcutStatus?.allIssued && (
                <Alert tone="success">تم تسجيل صرف بواقي خطة القص المعتمدة.</Alert>
              )}
              {order.quotation_id && cutOffcutStatus?.canConfirmReturns && (
                <section className="madar-panel madar-stack" aria-label="تأكيد البواقي الفعلية">
                  <strong>البواقي المتوقعة ثم المقاس الفعلي بعد القص</strong>
                  <small>يسجل هذا القياس للمراجعة فقط؛ لن تُنشأ حركة مخزن قبل اعتماد قيمة الباقي وفق سياسة التقييم الحالية.</small>
                  {cutOffcutStatus.plannedReturns.map((source) => {
                    const current = actualReturns.find((entry) => entry.offcutId === source.offcutId);
                    return <div key={source.offcutId} className="madar-stack">
                      <span>{source.tagCode} · {source.code} — المتوقع: {source.expected.map((piece) => `${piece.widthMm}×${piece.heightMm}مم`).join('، ') || 'لا يوجد باقي قابل لإعادة الاستخدام'}</span>
                      {(current?.remnants ?? []).map((remnant, index) => <div key={index} className="madar-inline-wrap">
                        <Input label="العرض الفعلي (مم)" type="number" min="1" value={remnant.widthMm}
                          onChange={(event) => setActualReturns((all) => all.map((entry) => entry.offcutId !== source.offcutId ? entry : {
                            ...entry, remnants: entry.remnants.map((item, position) => position === index ? { ...item, widthMm: event.target.value } : item),
                          }))} />
                        <Input label="الطول الفعلي (مم)" type="number" min="1" value={remnant.heightMm}
                          onChange={(event) => setActualReturns((all) => all.map((entry) => entry.offcutId !== source.offcutId ? entry : {
                            ...entry, remnants: entry.remnants.map((item, position) => position === index ? { ...item, heightMm: event.target.value } : item),
                          }))} />
                        <Button variant="ghost" onClick={() => setActualReturns((all) => all.map((entry) => entry.offcutId !== source.offcutId ? entry : {
                          ...entry, remnants: entry.remnants.filter((_, position) => position !== index),
                        }))}>حذف باقي</Button>
                      </div>)}
                      {source.materialKind === 'sheet' && <Button variant="secondary" size="small" onClick={() => setActualReturns((all) => all.map((entry) => entry.offcutId !== source.offcutId ? entry : {
                        ...entry, remnants: [...entry.remnants, { widthMm: '', heightMm: '' }],
                      }))}>إضافة باقي فعلي</Button>}
                    </div>;
                  })}
                  <Button variant="secondary" disabled={saving} onClick={confirmCutPlanReturns}>تسجيل المقاس الفعلي للمراجعة</Button>
                </section>
              )}
              {cutOffcutStatus?.allReturnsMeasured && <Alert>تم تسجيل المقاسات الفعلية مرة واحدة. الإرجاع للمخزن والطباعة ينتظران اعتماد التقييم؛ لا توجد حركة إرجاع حتى ذلك الحين.</Alert>}
              {!(order.production_gate_version === 1 && !order.production_started_at) && (
                <Button icon="check" disabled={saving} onClick={markReady}>جاهز للتسليم</Button>
              )}
              <Button variant="secondary" icon="shield" disabled={saving} onClick={() => handleQAReview('approved')}>اعتماد الجودة</Button>
            </>
          )}
          {canMutate && order.status === 'ready' && (
            <>
              <Input label="شهر الأرشيف" type="month" required value={deliveryMonth} onChange={(event) => setDeliveryMonth(event.target.value)} />
              <Button icon="arrow" disabled={saving} onClick={deliver}>تسليم وأرشفة</Button>
            </>
          )}
        </div>
      </section>

      {order.status === 'delivered_archived' && <section className="madar-panel madar-section madar-archive-order-history">
        <div className="madar-panel-header"><div><h2>السجل التاريخي لأمر التشغيل</h2><p>قراءة فقط من البيانات التي سُجلت وقت التنفيذ والتسليم.</p></div></div>
        <div className="madar-panel-body madar-stack">
          <div className="madar-archive-order-meta">
            <span>رقم الأمر <strong className="madar-code">{order.order_code}</strong></span>
            <span>العميل <strong>{order.client?.name ?? 'غير مسجل'}</strong></span>
            <span>تاريخ التسليم <strong>{order.delivered_at ? formatDate(order.delivered_at) : 'غير مسجل في السجل التاريخي'}</strong></span>
            <span>المسؤول عند الإنشاء <strong>{order.created_by_name || 'غير مسجل في السجل التاريخي'}</strong></span>
            <span>موعد التسليم المحدد <strong>{order.target_delivery_date ? formatDate(order.target_delivery_date) : 'غير مسجل'}</strong></span>
            <span>الموظفون المعيّنون <strong>{order.technicians?.map((employee) => employee.name).join('، ') || 'غير مسجل في الأمر القديم'}</strong></span>
          </div>
          <div>
            <h3>منفذو مراحل العمل</h3>
            {traceLoading ? <LoadingState label="جارٍ تحميل سجل المراحل" /> : trace?.production?.stageLogs?.length ? (
              <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>المرحلة</th><th>الإجراء</th><th>نفّذها</th><th>التاريخ</th><th>المدة</th><th>الملاحظة</th></tr></thead><tbody>
                {trace.production.stageLogs.map((log) => <tr key={log.id}><td>{log.stage_name || 'غير مسجل'}</td><td>{log.action || 'غير مسجل'}</td><td>{log.employee_name || 'غير مسجل'}</td><td>{log.created_at ? formatDate(log.created_at) : 'غير مسجل'}</td><td>{log.duration_minutes == null ? 'غير مسجل' : `${log.duration_minutes} دقيقة`}</td><td>{log.notes || '—'}</td></tr>)}
              </tbody></table></div>
            ) : <p className="madar-small madar-muted">لا يوجد سجل مراحل محفوظ لهذا الأمر؛ لم تُستنتج أسماء من سجلات أخرى.</p>}
          </div>
          <div>
            <h3>الخامات المخصصة</h3>
            {order.productionPreparation?.materials?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>الصنف</th><th>الكمية المطلوبة</th></tr></thead><tbody>
              {order.productionPreparation.materials.map((material) => <tr key={material.materialId}><td>{material.materialCode} · {material.materialName}</td><td>{material.quantity}</td></tr>)}
            </tbody></table></div> : <p className="madar-small madar-muted">لا توجد تخصيصات خامات مسجلة لهذا الأمر التاريخي.</p>}
          </div>
          <div>
            <h3>الصرف والمرتجعات</h3>
            {order.materialConsumption?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>الحركة</th><th>الخامة</th><th>الكمية</th><th>المخزن</th><th>التاريخ</th><th>المرجع</th><th>ملف التشغيل المرتبط</th></tr></thead><tbody>
              {order.materialConsumption.map((movement) => <tr key={movement.id}><td>{movement.kind === 'return' ? 'مرتجع' : movement.kind === 'issue' ? 'مصروف' : movement.kind || 'غير مسجل'}</td><td>{movement.material_name || 'غير مسجل'} · {movement.material_code ?? '—'}</td><td>{movement.quantity == null ? 'غير مسجل' : `${movement.quantity} ${movement.unit || ''}`}</td><td>{movement.warehouse === 'main' ? 'رئيسي' : movement.warehouse === 'secondary' ? 'ثانوي' : 'غير مسجل'}</td><td>{movement.created_at ? formatDate(movement.created_at) : 'غير مسجل'}</td><td>{movement.reference || 'غير مسجل'}</td><td>{movement.design_file_id ? <a href={`/api/workshop/designs/${movement.design_file_id}/download`}>{movement.design_file_name || `ملف ${movement.design_file_id}`}</a> : 'لا يوجد ربط محفوظ'}</td></tr>)}
            </tbody></table></div> : <p className="madar-small madar-muted">لا توجد حركات صرف أو إرجاع مسجلة؛ لا يُفترض أن ذلك يعني صفرًا.</p>}
          </div>
          <div>
            <h3>البواقي الناتجة</h3>
            {order.offcuts?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>الباقي</th><th>المقاس</th><th>الكمية</th><th>تاريخ التسجيل</th><th>المرجع</th></tr></thead><tbody>
              {order.offcuts.map((offcut) => <tr key={offcut.id}><td>{offcut.name} · {offcut.material_code || 'صنف غير مرتبط'}</td><td>{offcut.dimensions || 'غير مسجل'}</td><td>{offcut.quantity == null ? 'غير مسجل' : `${offcut.quantity} ${offcut.unit || ''}`}</td><td>{offcut.created_at ? formatDate(offcut.created_at) : 'غير مسجل'}</td><td>{offcut.tag_code || `باقي #${offcut.id}`}</td></tr>)}
            </tbody></table></div> : <p className="madar-small madar-muted">لا توجد بواقي مرتبطة مسجلة لهذا الأمر.</p>}
          </div>
        </div>
      </section>}

      {/* Missing-Rate Surfacing Warning Banner */}
      {hasMissingRates && (
        <div className="madar-missing-rate-alert madar-section" role="alert">
          <div className="madar-missing-rate-header">
            <Icon name="alert" size={20} />
            <span>تنبيه تسعير وتشغيل: تم رصد بنود تفتقر لبيانات التكلفة المعتمدة (Missing Rates)</span>
          </div>
          <p style={{ margin: '0 0 8px 0', fontSize: '0.9rem' }}>
            النظام يستخدم معدلات حسابية افتراضية مؤقتة. لتفادي انحراف التكاليف وهامش ربح الأمر، يُرجى استكمال البيانات التالية:
          </p>
          <ul className="madar-missing-rate-list">
            {missingLaborRates.map((log) => (
              <li key={log.id}>
                <strong>أجر فني غير محدد:</strong> الفني "{log.employee_name || 'فني ورشة'}" في مرحلة "{log.stage_name}" بدون أجر ساعي مسجل (يتم احتساب الافتراضي 100 ج.م/ساعة).
              </li>
            ))}
            {missingMaterialCosts.map((mat, idx) => (
              <li key={mat.id || idx}>
                <strong>قيمة دفترية غير مسجلة:</strong> الخامة "{mat.material_name || 'خامة'}" ({mat.material_code || '—'}) منصرفة من دون قيمة وقت الحركة؛ لن تدخل في إجمالي التكلفة حتى تُراجع بياناتها.
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Visual Order Lifecycle Trace Stepper */}
      <OrderTraceStepper
        trace={trace}
        installationRequired={traveler?.approvedCutPlan?.installationRequired === true}
        canViewFinance={canViewFinance}
        onReload={async () => {
          await reload();
          await reloadTrace();
          if (canViewFinance) await reloadCosting();
        }}
      />

      {/* Finance & Job Costing Panel */}
      {canViewFinance && costing && !costing.closeout?.enabled && (
        <section className="madar-panel madar-section madar-job-costing-panel">
          <div className="madar-panel-header">
            <div>
              <h2>التكاليف الفعلية وربحية الأمر</h2>
              <p>حساب تكلفة الخامات المنصرفة، خصم الفضلات، ساعات التشغيل، وهامش الربح.</p>
            </div>
          </div>
          <div className="madar-panel-body">
            <div className="madar-job-costing-grid">
              <div className="madar-job-costing-card">
                <small>تكلفة الخامات الصافية</small>
                <div style={{ fontWeight: 700, fontSize: '1.05rem', marginTop: 4 }}>{financialAmount(costing.materialCostCents)}</div>
                {costing.offcutCreditsCents > 0 && <small className="madar-job-costing-credit">خصم فضلات: -{formatMoney(costing.offcutCreditsCents)}</small>}
              </div>
              <div className="madar-job-costing-card">
                <small>أجور عمالة الفنيين</small>
                <div style={{ fontWeight: 700, fontSize: '1.05rem', marginTop: 4 }}>{financialAmount(costing.laborCostCents)}</div>
                <small>{costing.totalLaborMinutes === null ? 'غير متاح' : `${Math.round(costing.totalLaborMinutes / 60 * 10) / 10} ساعة`}</small>
              </div>
              <div className="madar-job-costing-card">
                <small>تشغيل ماكينات CNC</small>
                <div style={{ fontWeight: 700, fontSize: '1.05rem', marginTop: 4 }}>{financialAmount(costing.machineCostCents)}</div>
                <small>{costing.totalMachineMinutes === null ? 'غير متاح' : `${Math.round(costing.totalMachineMinutes / 60 * 10) / 10} ساعة`}</small>
              </div>
              <div className="madar-job-costing-card">
                <small>إجمالي التكلفة الفعلية</small>
                <div className="madar-job-costing-value-danger">{financialAmount(costing.totalCostCents)}</div>
              </div>
              <div className="madar-job-costing-card">
                <small>صافي ربح الأمر (الهامش)</small>
                <div className="madar-job-costing-value-success">
                  {financialAmount(costing.grossProfitCents)} ({costing.marginPercent === null ? 'الهامش غير متاح' : `${costing.marginPercent}%`})
                </div>
              </div>
            </div>

            {/* Approved vs Actual Variance Analysis */}
            {costing.variance && !costing.closeout?.enabled && (
              <div className="madar-job-variance-panel">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <strong style={{ fontSize: '0.95rem' }}>تحليل الانحراف مقارنة بعرض السعر المعتمد (Variance Breakdown)</strong>
                  <span className={costing.variance.varianceCents > 0 ? 'madar-job-variance-negative' : 'madar-job-variance-positive'}>
                    فرق التكلفة: {costing.variance.varianceCents > 0 ? '+' : ''}{formatMoney(costing.variance.varianceCents)}
                  </span>
                </div>
                <div className="madar-job-variance-grid">
                  <div className="madar-job-variance-item">
                    <span>التكلفة المعتمدة: </span>
                    <strong>{formatMoney(costing.variance.estimatedTotalCostCents)}</strong>
                  </div>
                  <div className="madar-job-variance-item">
                    <span>التكلفة الفعلية: </span>
                    <strong>{formatMoney(costing.variance.actualTotalCostCents)}</strong>
                  </div>
                  <div className="madar-job-variance-item">
                    <span>الهامش المستهدف: </span>
                    <strong>{costing.variance.estimatedMarginPercent}%</strong>
                  </div>
                  <div className="madar-job-variance-item">
                    <span>الهامش الفعلي: </span>
                    <strong className={costing.variance.actualMarginPercent >= 20 ? 'madar-job-variance-positive' : 'madar-job-variance-negative'}>
                      {costing.variance.actualMarginPercent}%
                    </strong>
                  </div>
                </div>
              </div>
            )}

            {costing.closeout?.enabled && (() => {
              const report = costing.closeout;
              const actualByCode = new Map(report.actual.lines.map((line) => [line.code, line]));
              return <section className="madar-job-closeout">
                <div className="madar-panel-header">
                  <div>
                    <h3>مقارنة إغلاق التكلفة · قبل أجر العامل</h3>
                    <p>التقرير {report.reportVersion} · لقطة اعتماد {report.snapshot.version} · سجل اعتماد المستخدم {report.snapshot.approvedByUserId ?? 'غير متاح'} · {formatDate(report.snapshot.approvedAt ?? report.snapshot.createdAt)}</p>
                  </div>
                  <Badge status={report.actual.complete ? 'approved' : 'pending'}>{report.actual.complete ? 'فعلي مكتمل' : report.actual.closed ? 'إغلاق غير مكتمل' : 'قيد التشغيل'}</Badge>
                </div>
                <div className="madar-table-wrap"><table className="madar-table madar-closeout-table">
                  <thead><tr><th>البند</th><th>المرجعي بخامة جديدة</th><th>التقدير المثبت عند الاعتماد</th><th>الفعلي المسجل</th></tr></thead>
                  <tbody>
                    {report.reference.lines.map((referenceLine) => {
                      const estimateLine = report.estimate.lines.find((line) => line.code === referenceLine.code);
                      const actualLine = actualByCode.get(referenceLine.code);
                      return <tr key={referenceLine.code}>
                        <th scope="row">{referenceLine.label}</th>
                        <td><strong>{closeoutAmount(referenceLine)}</strong><small>{closeoutStatus(referenceLine)}</small></td>
                        <td><strong>{closeoutAmount(estimateLine)}</strong><small>{closeoutStatus(estimateLine)}{referenceLine.code === 'materials' && Number.isSafeInteger(estimateLine?.offcutBookValueCents) ? ` · قيمة البواقي ${formatMoney(estimateLine.offcutBookValueCents)}` : ''}</small></td>
                        <td>
                          <strong>{closeoutAmount(actualLine)}</strong>
                          <small>{closeoutStatus(actualLine)}{actualLine?.reason ? ` · ${actualLine.reason}` : ''}</small>
                          {['finishing', 'transport', 'installation'].includes(referenceLine.code) && actualLine && (
                            <WorkshopServiceCostControl orderId={id} line={actualLine} onSaved={reloadCosting} />
                          )}
                        </td>
                      </tr>;
                    })}
                    <tr className="madar-closeout-total"><th scope="row">الإجمالي قبل أجر العامل</th><td>{closeoutAmount({ amountCents: report.reference.totalCents, status: report.reference.totalCents === null ? 'incomplete' : 'confirmed-estimate' })}</td><td>{closeoutAmount({ amountCents: report.estimate.totalCents, status: report.estimate.totalCents === null ? 'incomplete' : 'confirmed-estimate' })}</td><td>{closeoutAmount({ amountCents: report.actual.totalCents, status: report.actual.complete ? 'confirmed-issue-movements' : 'incomplete' })}</td></tr>
                  </tbody>
                </table></div>
                {!report.actual.complete && <Alert tone="info">الفعلي غير مكتمل؛ لا يُنسخ أي رقم تقديري مكانه. البنود الناقصة: {report.actual.missing.join('، ') || 'لم يُغلق الأمر بعد'}.</Alert>}
                <div className="madar-closeout-price-grid">
                  <div><small>سعر البيع المقترح</small><strong>{closeoutAmount({ amountCents: report.estimate.suggestedNetPriceCents, status: report.estimate.suggestedNetPriceCents === null ? 'incomplete' : 'confirmed-estimate' })}</strong></div>
                  <div><small>صافي عرض السعر المعتمد</small><strong>{closeoutAmount({ amountCents: report.estimate.approvedQuoteNetCents, status: report.estimate.approvedQuoteNetCents === null ? 'incomplete' : 'confirmed-estimate' })}</strong></div>
                  <div><small>صافي الفاتورة قبل الضريبة</small><strong>{closeoutAmount({ amountCents: report.invoiceNetSalesCents, status: report.invoiceNetSalesCents === null ? 'incomplete' : 'confirmed-estimate' })}</strong></div>
                  <div><small>نتيجة التشغيل قبل الأجور</small><strong>{closeoutAmount({ amountCents: report.operatingResultCents, status: report.operatingResultCents === null ? 'incomplete' : 'confirmed-estimate' })}</strong></div>
                  <div><small>هامش التشغيل قبل الأجور</small><strong>{report.operatingMarginBps === null ? 'غير متاح حتى اكتمال التكلفة وصافي البيع' : `${(report.operatingMarginBps / 100).toFixed(2)}%`}</strong></div>
                  <div><small>المحصّل على الفاتورة</small><strong>{closeoutAmount({ amountCents: report.invoiceCollectedCents, status: report.invoiceCollectedCents === null ? 'not_applicable' : 'confirmed-estimate' })}</strong></div>
                  <div><small>المتبقي على الفاتورة</small><strong>{closeoutAmount({ amountCents: report.invoiceRemainingCents, status: report.invoiceRemainingCents === null ? 'not_applicable' : 'confirmed-estimate' })}</strong></div>
                  <div><small>فرق التقدير عن الفعلي</small><strong>{closeoutAmount({ amountCents: report.estimateToActualVarianceCents, status: report.estimateToActualVarianceCents === null ? 'incomplete' : 'confirmed-estimate' })}</strong></div>
                  <div><small>صافي وفر البواقي من اللقطة المعتمدة</small><strong>{closeoutAmount({ amountCents: report.offcutSavingsCents, status: report.offcutSavingsCents === null ? 'not_applicable' : 'confirmed-estimate' })}</strong></div>
                </div>
              </section>;
            })()}
          </div>
        </section>
      )}

      {canViewFinance && order.salesInvoice && (
        <div className="madar-alert madar-alert-success madar-section madar-invoice-linked">
          <div><Icon name="file" size={15} /> فاتورة البيع <strong className="madar-code">{order.salesInvoice.code}</strong> · الإجمالي {formatMoney(order.salesInvoice.total_cents)} · المحصّل {formatMoney(order.salesInvoice.paid_total_cents)} · المتبقي {formatMoney(order.salesInvoice.remaining_cents)} · <Badge status={order.salesInvoice.payment_status} /></div>
          <div className="madar-inline-wrap">
            <Button size="small" variant="secondary" disabled={invoiceLoading} onClick={() => void loadLinkedInvoice()}>{invoiceLoading ? 'جارٍ التحميل…' : 'عرض الفاتورة'}</Button>
            <Button size="small" variant="primary" disabled={invoiceLoading} onClick={() => void printLinkedInvoice()}>طباعة الفاتورة</Button>
          </div>
        </div>
      )}
      {canViewFinance && order.status === 'delivered_archived' && !order.salesInvoice && (
        <div className="madar-alert madar-alert-info madar-section">لا توجد فاتورة مرتبطة مسجلة لهذا الأمر التاريخي. فتح الأمر لا ينشئ فاتورة.</div>
      )}
      {invoiceError && canViewFinance && <div className="madar-section"><Alert tone="error">{invoiceError}</Alert></div>}
      {canViewFinance && <Modal open={invoiceDetails !== null} onClose={() => setInvoiceDetails(null)} title="فاتورة البيع المرتبطة" description={invoiceDetails ? `${invoiceDetails.code} · ${invoiceDetails.workshop_order_code ?? order.order_code}` : ''} wide>
        {invoiceDetails && <div className="madar-stack">
          <div className="madar-inline-wrap"><span>العميل: <strong>{invoiceDetails.client_name ?? order.client?.name ?? 'غير مسجل'}</strong></span><span>التاريخ: <strong>{formatDate(invoiceDetails.created_at)}</strong></span><Badge status={invoiceDetails.payment_status} /></div>
          {invoiceDetails.salesLines?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>البند</th><th>الكمية</th><th>الوحدة</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead><tbody>{invoiceDetails.salesLines.map((line) => <tr key={line.id}><td>{line.description}</td><td>{line.quantity}</td><td>{line.unit || '—'}</td><td>{formatMoney(line.unit_price_cents)}</td><td>{formatMoney(line.line_total_cents)}</td></tr>)}</tbody></table></div> : <EmptyState icon="file" title="لا توجد بنود مفصلة" description="الفاتورة التاريخية لا تحتوي على بنود مبيعات مفصلة مسجلة." />}
          <div className="madar-invoice-totals"><span>الصافي <strong>{formatMoney(invoiceDetails.subtotal_cents)}</strong></span><span>الضريبة <strong>{formatMoney(invoiceDetails.tax_cents)}</strong></span><span>الإجمالي <strong>{formatMoney(invoiceDetails.total_cents)}</strong></span></div>
          <Button variant="primary" icon="printer" onClick={() => void printLinkedInvoice()}>طباعة الفاتورة</Button>
        </div>}
      </Modal>}

      {/* Linked Procurement Section */}
      {(trace?.procurement?.requests?.length > 0 || trace?.procurement?.purchaseOrders?.length > 0) && (
        <section className="madar-panel madar-section">
          <div className="madar-panel-header">
            <div>
              <h2>المشتريات والتوريدات المرتبطة بالأمر</h2>
              <p>متابعة طلبات وأوامر الشراء الواردة لتغطية خامات هذا الأمر.</p>
            </div>
            <Link to={`/workshop?tab=procurement`}>
              <Button size="small" variant="secondary" icon="boxes">
                إدارة المشتريات العامة
              </Button>
            </Link>
          </div>
          <div className="madar-panel-body">
            {trace.procurement.requests?.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <strong style={{ display: 'block', marginBottom: 6 }}>طلبات الشراء الصادرة:</strong>
                <div className="madar-table-wrap">
                  <table className="madar-table">
                    <thead><tr><th>كود الطلب</th><th>الخامة</th><th>الكمية المطلوبة</th><th>الحالة</th></tr></thead>
                    <tbody>
                      {trace.procurement.requests.map((pr) => (
                        <tr key={pr.id}>
                          <td className="madar-code">{pr.request_code}</td>
                          <td>{pr.material_name} ({pr.material_code})</td>
                          <td><strong>{pr.requested_quantity}</strong></td>
                          <td><Badge status={pr.status} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {trace.procurement.purchaseOrders?.length > 0 && (
              <div>
                <strong style={{ display: 'block', marginBottom: 6 }}>أوامر الشراء والتوريد:</strong>
                <div className="madar-table-wrap">
                  <table className="madar-table">
                    <thead><tr><th>أمر الشراء</th><th>المورّد</th><th>موعد التوريد</th><th>الحالة</th><th>الأذون المستلمة</th></tr></thead>
                    <tbody>
                      {trace.procurement.purchaseOrders.map((po) => (
                        <tr key={po.id}>
                          <td className="madar-code">{po.po_code}</td>
                          <td>{po.supplier}</td>
                          <td>{formatDate(po.expected_date)}</td>
                          <td><Badge status={po.status} /></td>
                          <td>{po.receipts?.length || 0} إذن استلام</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Vector Design Files */}
      <section className="madar-panel madar-section">
        <div className="madar-panel-header">
          <div>
            <h2>ملفات التصميم المتجهي</h2>
            <p>ملفات جاهزة للتنزيل لمشغلي CNC وLaser · DXF, CDR, AI, PDF</p>
          </div>
          {order.status !== 'delivered_archived' && <span className="madar-badge madar-badge-info">حد أقصى 40 MB</span>}
        </div>
        <div className="madar-panel-body madar-stack">
          {order.designFiles?.length ? (
            <div className="madar-file-list">
              {order.designFiles.map((file) => (
                <a className="madar-file-link" href={file.download_url} key={file.id}>
                  <span className="madar-file-type">{file.extension?.slice(1).toUpperCase()}</span>
                  <span className="madar-file-copy">
                    <strong>{file.original_name}</strong>
                    <small>{(file.byte_size / 1024 / 1024).toFixed(2)} MB · {formatDate(file.created_at)}</small>
                  </span>
                  <Icon name="download" size={15} />
                </a>
              ))}
            </div>
          ) : (
            <EmptyState icon="file" title="لا توجد ملفات تصميم" description="ارفع ملف الرسم المتجهي المرتبط بهذا الأمر." />
          )}
          {canMutate && order.status !== 'delivered_archived'
            && (order.production_gate_version !== 1 || order.status === 'in_production') && (
            <label
              className={`madar-upload-zone ${dragging ? 'dragging' : ''}`}
              onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => { event.preventDefault(); setDragging(false); uploadDesign(event.dataTransfer.files); }}
            >
              <input
                className="madar-visually-hidden"
                type="file"
                accept=".dxf,.cdr,.ai,.pdf,application/pdf"
                onChange={(event) => { uploadDesign(event.target.files); event.target.value = ''; }}
                disabled={saving}
              />
              <span>
                <Icon name="upload" size={22} />
                <strong>{saving ? 'جارٍ رفع الملف…' : 'اسحب ملف التصميم هنا أو اختر ملفاً'}</strong>
                <small>الامتدادات المسموحة: .dxf · .cdr · .ai · .pdf</small>
              </span>
            </label>
          )}
        </div>
      </section>

      {/* Material Movements */}
      {order.materialConsumption?.length > 0 && (
        <section className="madar-panel madar-section">
          <div className="madar-panel-header">
            <div>
              <h2>حركة المواد والخامات</h2>
              <p>مصدر الصرف ومخزون الورشة</p>
            </div>
          </div>
          <div className="madar-table-wrap">
            <table className="madar-table">
              <thead><tr><th>نوع الحركة</th><th>المادة</th><th>الكمية</th><th>المخزن</th><th>ملف التشغيل المرتبط</th><th>المرجع</th><th>التاريخ</th></tr></thead>
              <tbody>
                {order.materialConsumption.map((movement) => (
                  <tr key={movement.id}>
                    <td>{movement.kind === 'return' ? 'مرتجع' : movement.kind === 'issue' ? 'مصروف' : movement.kind || 'غير مسجل'}</td>
                    <td>{movement.material_name} · {movement.material_code ?? ''}</td>
                    <td>{movement.quantity == null ? 'غير مسجل' : `${movement.quantity} ${movement.unit || ''}`}</td>
                    <td>{movement.warehouse === 'main' ? 'رئيسي' : 'ثانوي'}</td>
                    <td>{movement.design_file_id
                      ? <a href={`/api/workshop/designs/${movement.design_file_id}/download`} target="_blank" rel="noreferrer">
                        {movement.design_file_name || `نسخة ${movement.design_file_id}`}
                      </a>
                      : 'غير مسجل في الحركات التاريخية'}</td>
                    <td className="madar-code">{movement.reference}</td>
                    <td>{formatDate(movement.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}
