import { useEffect, useMemo, useState } from 'react';
import PaymentTermsPreview from './PaymentTermsPreview.jsx';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatDate, formatMoney } from '../../lib/format.js';
import { clearPendingSettlementOperation, createFinanceOperationId, markSettlementVerificationRequired, planSettlementVerification, resolveSettlementAttempt } from './finance-operation-id.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import Toast from '../../components/ui/Toast.jsx';

const tabs = [
  { value: 'treasury', label: 'الخزينة' },
  { value: 'sales', label: 'فواتير المبيعات' },
  { value: 'purchase', label: 'فواتير المشتريات' },
];

const SETTLEMENT_STORAGE_ERROR = 'تعذر حفظ معرف إعادة المحاولة على هذا المتصفح (التخزين المحلي معطّل أو ممتلئ). لن يُسجَّل السند حتى يمكن ضمان عدم تكراره؛ فعّل التخزين المحلي أو أفرغ مساحة ثم أعد المحاولة.';

export default function FinancePage() {
  const [tab, setTab] = useState('treasury');
  const { data: treasury, loading: treasuryLoading, error: treasuryError, reload: reloadTreasury } = useApi('/api/finance/treasury');
  const { data: salesInvoices, loading: salesLoading, error: salesError, reload: reloadSales } = useApi('/api/finance/invoices?kind=sales');
  const { data: purchaseInvoices, loading: purchaseLoading, error: purchaseError, reload: reloadPurchases } = useApi('/api/finance/invoices?kind=purchase');
  const { data: materials } = useApi('/api/warehouse/materials');
  const { data: employees } = useApi('/api/employees');
  const { data: authStatus } = useApi('/api/auth/status');
  const [modal, setModal] = useState('');
  const [selectedInvoice, setSelectedInvoice] = useState(null);
  const [purchaseLines, setPurchaseLines] = useState([{ materialId: '', quantity: '1', unitCost: '0.00' }]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  // Set only when a conflicted identifier could not be written back to storage.
  // It keeps the form from starting a fresh operation after a reload-less retry.
  const [unverifiedOperation, setUnverifiedOperation] = useState(null);
  const [search, setSearch] = useState('');
  const { notice, showToast, clearToast } = useToast();

  const currentInvoices = tab === 'sales' ? salesInvoices : purchaseInvoices;
  const currentLoading = tab === 'sales' ? salesLoading : purchaseLoading;
  const currentError = tab === 'sales' ? salesError : purchaseError;
  const filteredInvoices = useMemo(() => (currentInvoices ?? []).filter((invoice) =>
    `${invoice.code} ${invoice.client_name ?? ''} ${invoice.supplier ?? ''} ${invoice.workshop_order_code ?? ''}`.toLowerCase().includes(search.toLowerCase())), [currentInvoices, search]);

  async function createTreasuryEntry(event) {
    event.preventDefault();
    setSaving(true);
    setFormError('');
    if (!navigator.onLine) {
      setFormError('المعاملات المالية وأوامر الشراء تتطلب اتصالاً مباشراً بالخادم لحماية الأرصدة وتفادي تضارب الحسابات.');
      setSaving(false);
      return;
    }
    const form = new FormData(event.currentTarget);
    const amountCents = egpToCents(form.get('amount'), { allowZero: false });
    const payload = {
      kind: form.get('kind'),
      category: form.get('category'),
      amountCents,
      employeeId: form.get('employeeId') ? Number(form.get('employeeId')) : undefined,
      reference: form.get('reference') || undefined,
      notes: form.get('notes') || undefined,
    };

    try {
      await api.post('/api/finance/treasury/entries', payload);
      setModal('');
      await reloadTreasury();
      showToast('تم تسجيل الحركة النقدية وتحديث الرصيد.');
    } catch (caught) {
      if (!caught?.status || caught.status === 0) {
        setFormError('تعذر الاتصال بالخادم. تتطلب المعاملات المالية اتصالاً مباشراً بالخادم لحماية الأرصدة.');
      } else {
        setFormError(errorMessage(caught));
      }
    } finally {
      setSaving(false);
    }
  }

  function updateLine(index, field, value) {
    setPurchaseLines((lines) => lines.map((line, lineIndex) => lineIndex === index ? { ...line, [field]: value } : line));
  }

  function appendPurchaseLine() {
    setPurchaseLines((lines) => [...lines, { materialId: '', quantity: '1', unitCost: '0.00' }]);
  }

  async function createPurchase(event) {
    event.preventDefault();
    setSaving(true);
    setFormError('');
    if (!navigator.onLine) {
      setFormError('المعاملات المالية وأوامر الشراء تتطلب اتصالاً مباشراً بالخادم لحماية الأرصدة وتفادي تضارب الحسابات.');
      setSaving(false);
      return;
    }
    const form = new FormData(event.currentTarget);
    const items = purchaseLines.map((line) => ({
      materialId: Number(line.materialId),
      quantity: Number(line.quantity),
      unitCostCents: egpToCents(line.unitCost, { allowZero: true }),
    }));
    const payload = {
      supplier: form.get('supplier'),
      employeeId: form.get('employeeId') ? Number(form.get('employeeId')) : undefined,
      items,
      notes: form.get('notes') || undefined,
    };
    const actorId = authStatus?.user?.id;
    if (!Number.isSafeInteger(actorId) || actorId < 1) {
      setFormError('تعذر تحديد المستخدم الحالي بعد. انتظر تحميل الصفحة ثم أعد المحاولة؛ لم تُنشأ فاتورة.');
      setSaving(false);
      return;
    }
    const pendingPurchaseKey = `madar.finance.purchase.pending.v1:${actorId}`;
    let operationId;
    try {
      const fingerprint = JSON.stringify(payload);
      const pending = JSON.parse(localStorage.getItem(pendingPurchaseKey) || 'null');
      const reusable = typeof pending?.operationId === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pending.operationId);
      if (reusable && pending.fingerprint !== fingerprint) {
        try {
          const recorded = await api.get(`/api/finance/purchase-invoice-operations/${pending.operationId}`);
          try { localStorage.removeItem(pendingPurchaseKey); } catch { /* Keep the server result authoritative if browser cleanup fails. */ }
          setModal('');
          await reloadPurchases();
          showToast(`الفاتورة السابقة ${recorded?.invoice?.code ?? ''} مسجلة؛ لم تُنشأ فاتورة ثانية.`);
          setSaving(false);
          return;
        } catch (caught) {
          if (caught?.status !== 404) {
            setFormError('تعذر التحقق من محاولة الفاتورة السابقة. أعد المحاولة بعد عودة الاتصال؛ لم تُرسل فاتورة جديدة.');
            setSaving(false);
            return;
          }
        }
      }
      operationId = reusable ? pending.operationId : createFinanceOperationId();
      localStorage.setItem(pendingPurchaseKey, JSON.stringify({ operationId, fingerprint }));
    } catch {
      setFormError('تعذر حفظ معرف إعادة المحاولة على هذا المتصفح. فعّل التخزين المحلي أو أفرغ مساحة ثم أعد المحاولة؛ لم تُنشأ فاتورة.');
      setSaving(false);
      return;
    }
    payload.operationId = operationId;

    try {
      await api.post('/api/finance/invoices/purchase', payload);
      try {
        const pending = JSON.parse(localStorage.getItem(pendingPurchaseKey) || 'null');
        if (pending?.operationId === operationId) localStorage.removeItem(pendingPurchaseKey);
      } catch { /* The next submission can safely replay the pinned server operation. */ }
      setModal('');
      setPurchaseLines([{ materialId: '', quantity: '1', unitCost: '0.00' }]);
      await reloadPurchases();
      showToast('تم إنشاء فاتورة الشراء وتحديث المخزون.');
    } catch (caught) {
      if (!caught?.status || caught.status === 0) {
        setFormError('تعذر الاتصال بالخادم. تتطلب المعاملات المالية اتصالاً مباشراً بالخادم لحماية الأرصدة.');
      } else {
        setFormError(errorMessage(caught));
      }
    } finally {
      setSaving(false);
    }
  }

  async function lookupSettlement(operationId) {
    try {
      return { verification: 'recorded', recorded: await api.get(`/api/finance/settlement-operations/${operationId}`) };
    } catch (caught) {
      return { verification: caught?.status === 404 ? 'missing' : 'unavailable', recorded: null };
    }
  }

  async function settleInvoice(event) {
    event.preventDefault();
    if (!selectedInvoice) return;
    setSaving(true);
    setFormError('');
    if (!navigator.onLine) {
      setFormError('المعاملات المالية وأوامر الشراء تتطلب اتصالاً مباشراً بالخادم لحماية الأرصدة وتفادي تضارب الحسابات.');
      setSaving(false);
      return;
    }
    const form = new FormData(event.currentTarget);
    const isPurchase = selectedInvoice.kind === 'purchase';
    const operationType = isPurchase ? 'purchase_payment' : 'sales_receipt';
    const amountCents = egpToCents(form.get('amount'), { allowZero: false });
    const notes = String(form.get('notes') || '').trim() || null;
    const endpoint = `/api/finance/invoices/${selectedInvoice.id}/${isPurchase ? 'payment' : 'receipt'}`;
    const label = isPurchase ? 'سند الصرف' : 'سند القبض';
    const actorId = authStatus?.user?.id;

    if (!Number.isSafeInteger(actorId) || actorId < 1) {
      // Without the actor the retry key would be scoped to nobody, so a reload
      // could forget an attempt that already reached the server.
      setFormError('تعذر تحديد المستخدم الحالي بعد. انتظر تحميل الصفحة ثم أعد المحاولة؛ لم يُسجَّل أي سند.');
      setSaving(false);
      return;
    }

    if (unverifiedOperation
      && unverifiedOperation.invoiceId === selectedInvoice.id
      && unverifiedOperation.operationType === operationType) {
      // Storage refused the write-back after a conflict, so the identifier only
      // survives in memory. Verify it before allowing any new operation.
      const { verification, recorded } = await lookupSettlement(unverifiedOperation.operationId);
      if (verification === 'recorded') {
        setUnverifiedOperation(null);
        await Promise.all([reloadSales(), reloadPurchases(), reloadTreasury()]);
        setFormError(`تم التحقق: العملية السابقة مسجلة بمبلغ ${recorded?.amountCents ? formatMoney(recorded.amountCents) : 'غير معروف'} ولم يُسجَّل مبلغ جديد.`);
        setSaving(false);
        return;
      }
      if (verification === 'missing') {
        setUnverifiedOperation(null);
      } else {
        setFormError('توجد عملية سابقة غير مؤكدة وتعذر التحقق منها الآن. لم يُسجَّل أي مبلغ جديد؛ أعد المحاولة عند استقرار الاتصال.');
        setSaving(false);
        return;
      }
    }

    let attempt;
    try {
      // Reads the attempt pinned by a previous submit, so a retry never starts a
      // second operation with a fresh identifier while money may have moved.
      attempt = resolveSettlementAttempt({
        userId: actorId,
        invoiceId: selectedInvoice.id,
        operationType,
        amountCents,
        notes,
      });
    } catch (caught) {
      setFormError(errorMessage(caught));
      setSaving(false);
      return;
    }

    if (attempt.status === 'fresh' && !attempt.durable) {
      setFormError(SETTLEMENT_STORAGE_ERROR);
      setSaving(false);
      return;
    }

    if (attempt.status === 'mismatch' || attempt.status === 'verify') {
      // A previous attempt ended without a definite answer and the operator is
      // now sending different content (or the server already flagged this
      // identifier). Ask the server whether that attempt was recorded before
      // anything else is allowed to move money.
      const { verification, recorded } = await lookupSettlement(attempt.operationId);
      const pendingAmount = attempt.pending?.amountCents;
      const pendingAmountText = pendingAmount ? formatMoney(pendingAmount) : 'غير محدد';
      const decision = planSettlementVerification({ attempt, verification, amountCents, notes });
      if (decision.action === 'resolved') {
        clearPendingSettlementOperation(attempt.key, attempt.operationId);
        await Promise.all([reloadSales(), reloadPurchases(), reloadTreasury()]);
        setFormError(`تم التحقق: المحاولة السابقة بمبلغ ${recorded?.amountCents ? formatMoney(recorded.amountCents) : pendingAmountText} مسجلة فعلاً ولم تُضف مرة أخرى. حُدّثت الفاتورة بالمتبقي الحالي؛ أعد إرسال أي مبلغ إضافي كمعاملة جديدة منفصلة.`);
        setSaving(false);
        return;
      }
      if (decision.action === 'reset') {
        clearPendingSettlementOperation(attempt.key, attempt.operationId);
        await Promise.all([reloadSales(), reloadPurchases(), reloadTreasury()]);
        setFormError('معرّف المحاولة السابقة مرتبط بعملية مالية خارج هذا الحساب، وأُلغي بأمان دون أي حركة على الفاتورة. أعد الإرسال ليُسجَّل المبلغ بمعرّف جديد.');
        setSaving(false);
        return;
      }
      if (decision.action === 'block') {
        setFormError(decision.reason === 'storage'
          ? SETTLEMENT_STORAGE_ERROR
          : `توجد محاولة سابقة غير مؤكدة بمبلغ ${pendingAmountText} وتعذر التحقق منها الآن. أعد إرسال نفس المبلغ والملاحظات، أو أعد المحاولة عند استقرار الاتصال.`);
        setSaving(false);
        return;
      }
      // decision.action === 'send': the identifier was verified as unused and is
      // now pinned to this new payload, so a late original request cannot settle
      // a second time under a different identifier.
    }

    try {
      const result = await api.post(endpoint, {
        amountCents,
        notes: notes || undefined,
        operationId: attempt.operationId,
      });
      clearPendingSettlementOperation(attempt.key, attempt.operationId);
      setModal('');
      setSelectedInvoice(null);
      await Promise.all([reloadSales(), reloadPurchases(), reloadTreasury()]);
      showToast(result.idempotent
        ? `تم تأكيد ${label} السابق دون خصم جديد. الرصيد المتبقي ${formatMoney(result.invoice.remaining_cents)}.`
        : `تم تسجيل ${label}. الرصيد المتبقي ${formatMoney(result.invoice.remaining_cents)}.`);
    } catch (caught) {
      if (caught?.payload?.code === 'FINANCE_OPERATION_ID_CONFLICT') {
        // The identifier is already known to the server, so an earlier attempt
        // under it may have moved money. Never drop it: verify right away and
        // only clear it once the outcome is known.
        const kept = markSettlementVerificationRequired(attempt.key, attempt.operationId);
        if (!kept) {
          // Storage refused the write-back; hold the identifier in memory so the
          // next submit in this page cannot silently start a new operation.
          setUnverifiedOperation({
            invoiceId: selectedInvoice.id,
            operationType,
            operationId: attempt.operationId,
          });
        }
        const { verification, recorded } = await lookupSettlement(attempt.operationId);
        const decision = planSettlementVerification({
          attempt: { ...attempt, status: 'verify' }, verification, amountCents, notes,
        });
        await Promise.all([reloadSales(), reloadPurchases(), reloadTreasury()]);
        if (decision.action === 'resolved') {
          clearPendingSettlementOperation(attempt.key, attempt.operationId);
          setUnverifiedOperation(null);
          setFormError(`تم التحقق: هذا المعرّف مرتبط بعملية مسجلة بمبلغ ${recorded?.amountCents ? formatMoney(recorded.amountCents) : 'غير معروف'} في هذا الحساب، ولم يُسجَّل مبلغ جديد الآن. راجع الفاتورة والخزينة قبل أي إرسال آخر.`);
        } else if (decision.action === 'reset') {
          clearPendingSettlementOperation(attempt.key, attempt.operationId);
          setUnverifiedOperation(null);
          setFormError('هذا المعرّف مرتبط بعملية مالية خارج هذا الحساب، ولم تتحرك أموال على هذه الفاتورة. أعد الإرسال ليُسجَّل المبلغ بمعرّف جديد.');
        } else {
          setFormError(kept
            ? 'المعرّف مرتبط بعملية مالية مختلفة على الخادم ولم تُسجَّل حركة جديدة. أعد المحاولة للتحقق من العملية المسجلة قبل أي إرسال آخر.'
            : SETTLEMENT_STORAGE_ERROR);
        }
      } else if (!caught?.status || caught.status === 0 || caught.status >= 500) {
        // Keep the pinned record: the server may have committed before the
        // connection dropped, and the retry must replay or verify it.
        setFormError('تعذر إتمام الاتصال قبل تأكيد العملية. أعد الإرسال بنفس المبلغ والملاحظات؛ سيُعاد استخدام نفس معرف العملية ولن تُخصم مرتين.');
      } else {
        // The server definitively rejected this attempt, but the identifier stays
        // pending: the next attempt verifies it first instead of silently
        // generating a new one.
        setFormError(errorMessage(caught));
      }
    } finally {
      setSaving(false);
    }
  }

  const invoiceCount = (salesInvoices?.length ?? 0) + (purchaseInvoices?.length ?? 0);

  return (
    <>
      <PageHeader kicker="الماليات · رقابة النقد" title="الخزينة والفواتير" description="رصيد النقدية لحظياً، مدفوعات المشتريات، وفواتير البيع والتحصيلات المرتبطة بها." actions={<><Button variant="secondary" icon="plus" onClick={() => { setFormError(''); setModal('treasury'); }}>حركة خزينة</Button><Button icon="plus" onClick={() => { setFormError(''); setPurchaseLines([{ materialId: '', quantity: '1', unitCost: '0.00' }]); setModal('purchase'); }}>فاتورة شراء</Button></>} />

      <section className="madar-finance-balance madar-panel">
        <div className="madar-finance-balance-copy"><span className="madar-page-kicker">الرصيد النقدي الحالي</span><strong className="madar-money">{treasuryLoading && !treasury ? '—' : formatMoney(treasury?.cashBalanceCents)}</strong><span>يُحتسب من إجمالي الإيرادات مطروحاً منه المصروفات المسجلة.</span></div>
        <div className="madar-finance-balance-icon"><Icon name="wallet" size={25} /></div>
        <div className="madar-finance-mini-stats"><div><strong>{treasury?.entries?.length ?? 0}</strong><span>آخر حركة ظاهرة</span></div><div><strong>{invoiceCount}</strong><span>فاتورة بيع وشراء</span></div></div>
      </section>
      <div className="madar-section madar-finance-switch"><Tabs items={tabs.map((item) => ({ ...item, count: item.value === 'sales' ? salesInvoices?.length : item.value === 'purchase' ? purchaseInvoices?.length : undefined }))} value={tab} onChange={(value) => { setTab(value); setSearch(''); }} ariaLabel="أقسام الشؤون المالية" />{tab !== 'treasury' && <label className="madar-field madar-search"><Icon name="search" size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="بحث برقم الفاتورة أو العميل" aria-label="بحث الفواتير" /></label>}</div>
      {tab === 'treasury' ? <section className="madar-panel madar-section"><div className="madar-panel-header"><div><h2>آخر حركات الخزينة</h2><p>حتى 100 حركة، مع مرجع الفاتورة أو أمر العمل</p></div><Button variant="secondary" size="small" icon="refresh" onClick={reloadTreasury}>تحديث</Button></div>{treasuryError && <div className="madar-panel-body"><Alert tone="error">{treasuryError}</Alert></div>}{treasuryLoading && !treasury ? <LoadingState /> : treasury?.entries?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>التاريخ</th><th>نوع الحركة</th><th>التصنيف</th><th>المبلغ</th><th>الموظف</th><th>مرجع الفاتورة / الطلب</th><th>المستخدم</th></tr></thead><tbody>{treasury.entries.map((entry) => <tr key={entry.id}><td>{formatDate(entry.created_at)}</td><td><Badge tone={entry.kind === 'income' ? 'success' : 'danger'}>{entry.kind === 'income' ? 'إيراد' : 'مصروف'}</Badge></td><td>{entry.category}</td><td className="madar-money"><strong>{formatMoney(entry.amount_cents)}</strong></td><td>{entry.employee_name || '—'}</td><td>{entry.invoice_code ? <Link className="madar-code madar-table-link" to="/finance">{entry.invoice_code}</Link> : entry.maintenance_order_code ? <Link className="madar-code madar-table-link" to={`/maintenance`}>{entry.maintenance_order_code}</Link> : entry.workshop_order_code || entry.reference || '—'}</td><td>{entry.created_by_name || '—'}</td></tr>)}</tbody></table></div> : <EmptyState icon="wallet" title="لا توجد حركات مالية" description="سجّل رأس المال الافتتاحي أو أنشئ فاتورة مشتريات أو قبضاً." action={<Button icon="plus" onClick={() => setModal('treasury')}>تسجيل حركة</Button>} />}</section> : <section className="madar-panel madar-section"><div className="madar-panel-header"><div><h2>{tab === 'sales' ? 'فواتير المبيعات' : 'فواتير المشتريات'}</h2><p>{tab === 'sales' ? 'تظهر فاتورة الورشة برقم أمر التشغيل المرتبط.' : 'فواتير الشراء تزيد المخزون وتُسجل التزاماً؛ سدادها بسند صرف مستقل.'}</p></div></div>{currentError && <div className="madar-panel-body"><Alert tone="error">{currentError}</Alert></div>}{currentLoading ? <LoadingState label="جارٍ تحميل الفواتير" /> : filteredInvoices.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr>{tab === 'sales' ? <><th>رقم الفاتورة</th><th>العميل</th><th>رقم أمر التشغيل</th><th>تاريخ الفاتورة</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي</th><th>حالة السداد</th><th>تحصيل</th></> : <><th>رقم الفاتورة</th><th>المورد</th><th>تاريخ الفاتورة</th><th>الأصناف</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي</th><th>الحالة</th><th>سداد</th></>}</tr></thead><tbody>{filteredInvoices.map((invoice) => <tr key={invoice.id}>{tab === 'sales' ? <><td className="madar-code">{invoice.code}</td><td>{invoice.client_name || '—'}</td><td>{invoice.workshop_order_code ? <Link className="madar-code madar-table-link" to={`/workshop/${invoice.workshop_order_id}`}>{invoice.workshop_order_code}</Link> : '—'}</td><td>{formatDate(invoice.created_at)}</td><td className="madar-money">{formatMoney(invoice.total_cents)}</td><td className="madar-money">{formatMoney(invoice.paid_total_cents)}</td><td className="madar-money">{formatMoney(invoice.remaining_cents)}</td><td><Badge status={invoice.payment_status} /></td><td>{invoice.remaining_cents > 0 ? <Button size="small" variant="secondary" icon="wallet" onClick={() => { setSelectedInvoice(invoice); setFormError(''); setModal('receipt'); }}>سند قبض</Button> : <Badge tone="success">مكتمل</Badge>}</td></> : <><td className="madar-code">{invoice.code}</td><td>{invoice.supplier || '—'}</td><td>{formatDate(invoice.created_at)}</td><td>{invoice.item_count ?? '—'}</td><td className="madar-money">{formatMoney(invoice.total_cents)}</td><td className="madar-money">{formatMoney(invoice.paid_total_cents)}</td><td className="madar-money">{formatMoney(invoice.remaining_cents)}</td><td><Badge status={invoice.payment_status} /></td><td>{invoice.remaining_cents > 0 ? <Button size="small" variant="secondary" icon="wallet" onClick={() => { setSelectedInvoice(invoice); setFormError(''); setModal('payment'); }}>سند صرف</Button> : <Badge tone="success">مكتمل</Badge>}</td></>}</tr>)}</tbody></table></div> : <EmptyState icon="file" title={tab === 'sales' ? 'لا توجد فواتير مبيعات' : 'لا توجد فواتير مشتريات'} description={tab === 'sales' ? 'تصدر الفاتورة تلقائياً عند تسليم أمر الورشة.' : 'سجل فاتورة شراء لزيادة أرصدة المواد.'} action={tab === 'purchase' && <Button icon="plus" onClick={() => setModal('purchase')}>فاتورة شراء</Button>} />}</section>}

      <Modal open={modal === 'treasury'} onClose={() => setModal('')} title="تسجيل حركة خزينة" description="يُسجل المبلغ كعدد صحيح من السنتات. المصروفات تتطلب رصيداً كافياً.">
        <form onSubmit={createTreasuryEntry}><div className="madar-form-stack"><Select label="نوع الحركة *" name="kind" required defaultValue="income"><option value="income">إيراد / إيداع</option><option value="expense">مصروف نقدي</option></Select><Input label="التصنيف *" name="category" required maxLength={200} placeholder="رأس مال افتتاحي، مصروف تشغيل…" /><Input label="المبلغ (جنيه) *" name="amount" type="text" inputMode="decimal" required placeholder="0.00" /><Select label="توقيع الموظف (اختياري)" name="employeeId" defaultValue=""><option value="">بدون توقيع موظف</option>{(employees ?? []).map((employee) => <option key={employee.id} value={employee.id}>{employee.name} · {employee.department}</option>)}</Select><Input label="المرجع" name="reference" maxLength={300} /><Textarea label="ملاحظات" name="notes" maxLength={2000} /></div>{formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'تسجيل الحركة'}</Button></div></form>
      </Modal>

      <Modal open={modal === 'purchase'} onClose={() => setModal('')} title="فاتورة مشتريات" description="الفاتورة تزيد رصيد المواد وتُسجل التزاماً على الخزينة؛ سدادها يتم بسند صرف مستقل." wide>
        <form onSubmit={createPurchase}><div className="madar-form-grid"><Input label="اسم المورد *" name="supplier" required maxLength={200} /><Select label="الموظف" name="employeeId" defaultValue=""><option value="">بدون توقيع موظف</option>{(employees ?? []).map((employee) => <option key={employee.id} value={employee.id}>{employee.name} · {employee.department}</option>)}</Select></div>
          <div className="madar-purchase-lines">
            {purchaseLines.map((line, index) => <div className="madar-purchase-line" key={`purchase-${index}`}>
              <Select label={`المادة ${index + 1} *`} value={line.materialId} onChange={(event) => updateLine(index, 'materialId', event.target.value)} required><option value="" disabled>اختر المادة</option>{(materials ?? []).map((material) => <option key={material.id} value={material.id}>{material.code} · {material.catalog_name || material.name}{material.grade_label ? ` · ${material.grade_label}` : ''} (الرصيد {material.stock})</option>)}</Select>
              <Input label="الكمية *" type="number" min="1" step="1" required value={line.quantity} onChange={(event) => updateLine(index, 'quantity', event.target.value)} />
              <Input label="تكلفة الوحدة (جنيه) *" type="text" inputMode="decimal" required value={line.unitCost} onChange={(event) => updateLine(index, 'unitCost', event.target.value)} />
              {purchaseLines.length > 1 && <Button className="madar-remove-line" variant="ghost" icon="close" iconOnly aria-label="حذف الصنف" onClick={() => setPurchaseLines((lines) => lines.filter((_, lineIndex) => lineIndex !== index))} />}
            </div>)}
            <Button variant="secondary" size="small" icon="plus" onClick={appendPurchaseLine}>إضافة صنف</Button>
          </div>
          <Textarea className="madar-form-full madar-purchase-notes" label="ملاحظات" name="notes" maxLength={2000} />
          <Alert tone="info">تُحسب الإجماليات في الخادم بدقة صحيحة؛ أي سطر ينتج جزءاً من سنت يُرفض قبل حفظ الفاتورة.</Alert>
          {formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}
          <div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving || !materials?.length}>{saving ? 'جارٍ تسجيل الفاتورة…' : 'حفظ الفاتورة'}</Button></div>
        </form>
      </Modal>

      <Modal open={modal === 'receipt' || modal === 'payment'} onClose={() => { setModal(''); setSelectedInvoice(null); }} title={modal === 'payment' ? 'سند صرف' : 'سند قبض'} description={selectedInvoice ? `${selectedInvoice.code} · ${selectedInvoice.kind === 'purchase' ? selectedInvoice.supplier : selectedInvoice.client_name}` : ''}>
        {selectedInvoice && <form onSubmit={settleInvoice}><div className="madar-form-stack"><PaymentTermsPreview key={selectedInvoice.id} invoice={selectedInvoice} /><div className="madar-receipt-due"><span>المبلغ المتبقي</span><strong className="madar-money">{formatMoney(selectedInvoice.remaining_cents)}</strong></div><Input label={modal === 'payment' ? 'المبلغ المصروف (جنيه) *' : 'المبلغ المستلم (جنيه) *'} name="amount" type="text" inputMode="decimal" required placeholder="0.00" /><Textarea label={modal === 'payment' ? 'ملاحظات سند الصرف' : 'ملاحظات سند القبض'} name="notes" maxLength={2000} /></div>{formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ التسجيل…' : modal === 'payment' ? 'تسجيل سند الصرف' : 'تسجيل سند القبض'}</Button></div></form>}
      </Modal>

      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}
