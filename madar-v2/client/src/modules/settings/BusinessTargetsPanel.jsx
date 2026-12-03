import { useState } from 'react';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Textarea } from '../../components/ui/Field.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';

function currentMonth() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export default function BusinessTargetsPanel() {
  const [month, setMonth] = useState(currentMonth);
  const { data, loading, error, reload } = useApi(`/api/finance/business-targets?month=${encodeURIComponent(month)}`);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');
  const [saved, setSaved] = useState(false);

  async function save(event) {
    event.preventDefault();
    const formElement = event.currentTarget;
    setSaving(true);
    setActionError('');
    setSaved(false);
      const form = new FormData(formElement);
    try {
      const sales = String(form.get('salesTargetEgp') ?? '').trim();
      const fixed = String(form.get('fixedExpenseBudgetEgp') ?? '').trim();
      const payload = { month, notes: form.get('notes') };
      if (sales) payload.salesTargetCents = egpToCents(sales);
      if (fixed) payload.fixedExpenseBudgetCents = egpToCents(fixed);
      await api.post('/api/finance/business-targets', payload);
      formElement.reset();
      setSaved(true);
      await reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="madar-panel madar-section">
      <div className="madar-panel-header">
        <div>
          <h2>الأهداف المالية الشهرية</h2>
          <p>سجّل هدف المبيعات وموازنة المصروفات الثابتة حسب الشهر. لا تُنشأ قيم افتراضية، وكل تعديل يبقى ظاهرًا في السجل.</p>
        </div>
        <Input label="الشهر محل العرض" type="month" value={month} onChange={(event) => setMonth(event.target.value)} />
      </div>
      <div className="madar-panel-body madar-stack">
        {error && <Alert tone="error">{error}</Alert>}
        {actionError && <Alert tone="error">{actionError}</Alert>}
        {saved && <Alert tone="success">تم حفظ القيم للشهر المحدد وتسجيل التغيير في سجل الرقابة.</Alert>}
        <div className="madar-grid madar-grid-2">
          <article className="madar-stat-tile">
            <span>هدف المبيعات الفعّال</span>
            <strong>{data?.current?.salesTargetCents == null ? 'لم يُحدد' : formatMoney(data.current.salesTargetCents)}</strong>
            <small>{data?.current?.salesTargetEffectiveMonth ? `ساري من ${data.current.salesTargetEffectiveMonth}` : 'لا توجد قيمة سابقة لهذا الشهر'}</small>
          </article>
          <article className="madar-stat-tile">
            <span>موازنة المصروفات الثابتة الفعّالة</span>
            <strong>{data?.current?.fixedExpenseBudgetCents == null ? 'لم تُحدد' : formatMoney(data.current.fixedExpenseBudgetCents)}</strong>
            <small>{data?.current?.fixedExpenseEffectiveMonth ? `سارية من ${data.current.fixedExpenseEffectiveMonth}` : 'لا توجد قيمة سابقة لهذا الشهر'}</small>
          </article>
        </div>
        <form onSubmit={save} className="madar-form-stack">
          <p className="madar-small madar-muted">اترك الحقل فارغًا إذا لم ترد تعديل قيمته؛ ستُسجّل الحقول المدخلة فقط كتغيير جديد.</p>
          <div className="madar-grid madar-grid-2">
            <Input label="هدف المبيعات (جنيه)" name="salesTargetEgp" type="text" inputMode="decimal" placeholder="مثال: 250000.00" />
            <Input label="موازنة المصروفات الثابتة (جنيه)" name="fixedExpenseBudgetEgp" type="text" inputMode="decimal" placeholder="مثال: 80000.00" />
          </div>
          <Textarea label="ملاحظات التغيير (اختياري)" name="notes" maxLength={1000} rows={2} />
          <div className="madar-form-actions"><Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ القيم المدخلة'}</Button></div>
        </form>
        <div>
          <h3>سجل التغييرات</h3>
          {loading && !data ? <LoadingState label="جارٍ تحميل الأهداف" /> : data?.history?.length ? (
            <div className="madar-table-wrap"><table className="madar-table">
              <thead><tr><th>ساري من</th><th>هدف المبيعات</th><th>موازنة المصروفات الثابتة</th><th>ملاحظة</th><th>وقت التسجيل</th></tr></thead>
              <tbody>{data.history.map((item) => <tr key={item.id}>
                <td>{item.effective_month}</td>
                <td>{item.sales_target_cents == null ? '—' : formatMoney(item.sales_target_cents)}</td>
                <td>{item.fixed_expense_budget_cents == null ? '—' : formatMoney(item.fixed_expense_budget_cents)}</td>
                <td>{item.notes || '—'}</td>
                <td>{item.created_at}</td>
              </tr>)}</tbody>
            </table></div>
          ) : <EmptyState title="لا توجد أهداف مسجلة" description="أدخل القيم التي اعتمدتها الإدارة لبدء متابعة الأداء." />}
        </div>
      </div>
    </section>
  );
}
