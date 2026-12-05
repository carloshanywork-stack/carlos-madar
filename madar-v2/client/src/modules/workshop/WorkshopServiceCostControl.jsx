import { useState } from 'react';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatDate, formatMoney } from '../../lib/format.js';
import { createFinanceOperationId } from '../finance/finance-operation-id.js';

const CATEGORY_NAMES = { finishing: 'التشطيب', transport: 'النقل', installation: 'التركيب' };

function pendingKey(orderId, category) {
  return `madar.workshop-service-expense.pending.v1:${orderId}:${category}`;
}

function readPending(key) {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    return value && typeof value.operationId === 'string' && value.request ? value : null;
  } catch {
    return null;
  }
}

function sameRequest(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export default function WorkshopServiceCostControl({ orderId, line, onSaved }) {
  const category = line.code;
  const storageKey = pendingKey(orderId, category);
  const [mode, setMode] = useState('');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [entries, setEntries] = useState([]);
  const [selectedEntry, setSelectedEntry] = useState('');
  const [pending, setPending] = useState(() => readPending(storageKey));
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  async function runOperation(operationType, endpoint, payload) {
    const key = storageKey;
    const current = readPending(key);
    const request = { operationType, ...payload };
    if (current && !sameRequest(current.request, request)) {
      throw new Error('هناك عملية مالية سابقة نتيجتها غير مؤكدة. تحقّق منها أولاً قبل تغيير البيانات أو إعادة التسجيل.');
    }
    const operationId = current?.operationId ?? createFinanceOperationId();
    if (!current) {
      const record = { operationId, request, key };
      try {
        window.localStorage.setItem(key, JSON.stringify(record));
      } catch {
        throw new Error('تعذر حفظ معرف إعادة المحاولة في المتصفح؛ لم يُرسل أي طلب مالي.');
      }
      setPending(record);
    }
    await api.post(endpoint, { ...payload, operationId });
    window.localStorage.removeItem(key);
    setPending(null);
    try { await onSaved(); }
    catch { setMessage('سُجلت العملية المالية، لكن تعذر تحديث التقرير الآن. أعد تحميل الصفحة للتحقق من الرصيد والتكلفة.'); }
  }

  async function verifyPending() {
    const key = pending?.key ?? storageKey;
    const current = readPending(key);
    if (!current) { setPending(null); return; }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await api.get(`/api/finance/workshop-service-expense-operations/${encodeURIComponent(current.operationId)}`);
      window.localStorage.removeItem(key);
      setPending(null);
      setMode('');
      setMessage('العملية السابقة مسجلة. تم تحديث التكلفة من السجل المالي.');
      await onSaved();
    } catch (caught) {
      if (caught?.status === 404) {
        window.localStorage.removeItem(key);
        setPending(null);
        setMessage('لم تُسجل العملية السابقة؛ يمكنك مراجعة البيانات وإرسالها من جديد.');
      } else setError(errorMessage(caught));
    } finally { setSaving(false); }
  }

  async function loadUnlinkedEntries() {
    setMode('link');
    setLoadingEntries(true);
    setError('');
    try {
      const result = await api.get(`/api/finance/workshop-service-expenses/unlinked?orderId=${encodeURIComponent(orderId)}`);
      setEntries(result.entries ?? []);
      setSelectedEntry(String(result.entries?.[0]?.id ?? ''));
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setLoadingEntries(false); }
  }

  async function saveNewExpense(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const payload = {
        orderId: Number(orderId), category, amountCents: egpToCents(amount, { allowZero: false }),
        reference: reference.trim() || null, notes: notes.trim() || null,
      };
      await runOperation('create_expense', '/api/finance/workshop-service-expenses', payload);
      setMode(''); setAmount(''); setReference(''); setNotes('');
      setMessage('سُجل المصروف في الخزينة ورُبط بأمر التشغيل مرة واحدة.');
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function linkExistingExpense() {
    if (!selectedEntry) return;
    setSaving(true); setError(''); setMessage('');
    try {
      await runOperation('link_existing', '/api/finance/workshop-service-expenses/link', {
        orderId: Number(orderId), category, treasuryEntryId: Number(selectedEntry),
      });
      setMode('');
      setMessage('تم ربط سند الخزينة الموجود من دون إنشاء حركة نقدية جديدة.');
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function confirmNoExpense() {
    if (!window.confirm(`تأكيد أن أمر التشغيل لا يتحمل مصروفاً فعلياً في بند ${CATEGORY_NAMES[category]}؟`)) return;
    setSaving(true); setError(''); setMessage('');
    try {
      await runOperation('confirm_no_expense', '/api/finance/workshop-service-expenses/no-expense', {
        orderId: Number(orderId), category,
      });
      setMode('');
      setMessage('سُجل تأكيد عدم وجود مصروف بصلاحية مالية.');
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function reverseLink(source) {
    const reason = window.prompt('اكتب سبب إلغاء ربط السند بهذا الأمر. سيظل سند الخزينة محفوظاً:');
    if (!reason?.trim()) return;
    setSaving(true); setError(''); setMessage('');
    try {
      await runOperation('reverse_link', `/api/finance/workshop-service-expenses/links/${source.linkId}/reverse`, {
        reason: reason.trim(),
      });
      setMessage('أُلغي الربط فقط؛ حركة الخزينة الأصلية لم تتغير.');
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function revokeZero(confirmationId) {
    const reason = window.prompt('اكتب سبب إلغاء تأكيد عدم وجود المصروف:');
    if (!reason?.trim()) return;
    setSaving(true); setError(''); setMessage('');
    try {
      await runOperation('revoke_no_expense', `/api/finance/workshop-service-expenses/no-expense/${confirmationId}/revoke`, {
        reason: reason.trim(),
      });
      setMessage('أُلغي التأكيد، وعاد البند إلى حالة المراجعة.');
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  const hasSource = (line.sources?.length ?? 0) > 0 || line.confirmation;
  if (line.status === 'not_applicable' && !hasSource) return null;

  return <div className="madar-service-cost-control">
    {line.sources?.map((source) => <div className="madar-service-cost-source" key={source.linkId}>
      <span>{source.reference || `سند خزينة #${source.treasuryEntryId}`} · {formatMoney(source.amountCents)} · {formatDate(source.createdAt)}</span>
      <Button size="small" variant="ghost" disabled={saving} onClick={() => reverseLink(source)}>إلغاء الربط</Button>
    </div>)}
    {line.confirmation && <div className="madar-service-cost-source">
      <span>تأكيد عدم وجود مصروف · {formatDate(line.confirmation.confirmedAt)}</span>
      <Button size="small" variant="ghost" disabled={saving} onClick={() => revokeZero(line.confirmation.id)}>إلغاء التأكيد</Button>
    </div>}
    {pending && <Alert tone="warning">
      توجد عملية غير محسومة. افحص نتيجتها قبل إعادة الإرسال.
      <Button size="small" variant="secondary" disabled={saving} onClick={verifyPending}>التحقق من العملية</Button>
    </Alert>}
    {error && <Alert tone="error">{error}</Alert>}
    {message && <Alert tone="success">{message}</Alert>}
    {!line.confirmation && <div className="madar-inline-wrap madar-service-cost-actions">
      <Button size="small" variant="secondary" disabled={saving} onClick={() => { setMode(mode === 'new' ? '' : 'new'); setError(''); }}>
        إضافة مصروف {CATEGORY_NAMES[category]} فعلي
      </Button>
      <Button size="small" variant="ghost" disabled={saving || loadingEntries} onClick={loadUnlinkedEntries}>
        ربط سند خزينة موجود
      </Button>
      {line.status === 'incomplete' && <Button size="small" variant="ghost" disabled={saving} onClick={confirmNoExpense}>
        تأكيد عدم وجود مصروف
      </Button>}
    </div>}
    {mode === 'new' && <form className="madar-service-cost-form" onSubmit={saveNewExpense}>
      <Input label="المبلغ الفعلي بالجنيه" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required />
      <Input label="مرجع الإيصال أو المستند" value={reference} onChange={(event) => setReference(event.target.value)} maxLength={300} />
      <Textarea label="ملاحظة" value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={2000} rows={2} />
      <div className="madar-inline-wrap"><Button type="submit" size="small" disabled={saving}>{saving ? 'جارٍ التسجيل…' : 'تسجيل المصروف وربطه'}</Button>
        <Button size="small" variant="ghost" disabled={saving} onClick={() => setMode('')}>إلغاء</Button></div>
    </form>}
    {mode === 'link' && <div className="madar-service-cost-form">
      {loadingEntries ? <span>جارٍ تحميل سندات الخزينة غير المرتبطة…</span> : entries.length === 0
        ? <span>لا توجد سندات نقدية مؤهلة. مدفوعات الفواتير والصيانة والرواتب مستبعدة.</span>
        : <>
          <Select label="سند خزينة غير مرتبط" value={selectedEntry} onChange={(event) => setSelectedEntry(event.target.value)}>
            {entries.map((entry) => <option value={entry.id} key={entry.id}>
              #{entry.id} · {entry.reference || entry.category} · {formatMoney(entry.amount_cents)} · {formatDate(entry.created_at)}
            </option>)}
          </Select>
          <div className="madar-inline-wrap"><Button size="small" disabled={saving || !selectedEntry} onClick={linkExistingExpense}>ربط السند بهذا البند</Button>
            <Button size="small" variant="ghost" disabled={saving} onClick={() => setMode('')}>إلغاء</Button></div>
        </>}
      {(loadingEntries || entries.length === 0) && <Button size="small" variant="ghost" disabled={saving} onClick={() => setMode('')}>إلغاء</Button>}
    </div>}
  </div>;
}
