import { useEffect, useState } from 'react';
import Button from '../../components/ui/Button.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/format.js';

function statusLabel(status) {
  return ({ open: 'مفتوحة', completed: 'مكتملة', cancelled: 'ملغاة' })[status] ?? status;
}

function localDate() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export default function MaintenanceCardFollowUps({ orderId, card, canManage, disabled = false, onToast, onChange }) {
  const [items, setItems] = useState(card.follow_ups ?? []);
  const [assignees, setAssignees] = useState([]);
  const [assigneeLoading, setAssigneeLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [assigneesLoaded, setAssigneesLoaded] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState({ note: '', dueDate: localDate(), employeeId: '' });

  const endpoint = `/api/maintenance/orders/${orderId}/cards/${card.id}/follow-ups`;

  async function reload() {
    const next = await api.get(endpoint);
    setItems(next);
    onChange?.(card.id, next);
    return next;
  }

  useEffect(() => {
    setItems(card.follow_ups ?? []);
  }, [card.id, card.follow_ups]);

  async function loadAssignees() {
    if (!canManage || assigneesLoaded) return true;
    setAssigneeLoading(true);
    try {
      setAssignees(await api.get('/api/maintenance/follow-up-assignees'));
      setAssigneesLoaded(true);
      return true;
    } catch (error) {
      onToast?.(errorMessage(error), 'error');
      return false;
    } finally { setAssigneeLoading(false); }
  }

  async function openCreate() {
    if (!await loadAssignees()) return;
    setEditingId(null);
    setDraft({ note: '', dueDate: localDate(), employeeId: '' });
    setFormOpen(true);
  }

  async function openEdit(item) {
    if (!await loadAssignees()) return;
    setEditingId(item.id);
    setDraft({ note: item.note, dueDate: item.dueDate, employeeId: String(item.employeeId) });
    setFormOpen(true);
  }

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    try {
      if (editingId) await api.patch(`${endpoint}/${editingId}`, draft);
      else await api.post(endpoint, draft);
      await reload();
      setFormOpen(false);
      setEditingId(null);
      onToast?.(editingId ? 'تم تحديث المتابعة الداخلية.' : 'تمت إضافة المتابعة الداخلية.');
    } catch (error) {
      onToast?.(errorMessage(error), 'error');
    } finally { setSaving(false); }
  }

  async function transition(item, action, message) {
    setSaving(true);
    try {
      await api.post(`${endpoint}/${item.id}/${action}`);
      await reload();
      onToast?.(message);
    } catch (error) {
      onToast?.(errorMessage(error), 'error');
    } finally { setSaving(false); }
  }

  return (
    <section className="madar-panel madar-section" aria-label="متابعات الصيانة الداخلية"
      style={{ padding: '16px', borderColor: 'rgba(245, 158, 11, 0.42)', background: 'linear-gradient(135deg, rgba(245,158,11,.08), var(--madar-panel, #151f2c) 46%)' }}>
      <div className="madar-inline-wrap" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div>
          <h3 className="madar-section-title" style={{ margin: 0 }}>متابعة داخلية للماكينة</h3>
          <small style={{ color: 'var(--madar-muted)' }}>ملاحظات للأعمال القادمة؛ لا تظهر في تقارير الصيانة.</small>
        </div>
        <span className="madar-badge madar-badge-warning">داخلي · لا يظهر في التقرير</span>
        {canManage && !disabled && <Button variant="secondary" icon="plus" disabled={saving} onClick={openCreate}>إضافة متابعة</Button>}
      </div>

      {items.length === 0 ? <div style={{ marginTop: 12, padding: '14px', border: '1px dashed var(--madar-border)', borderRadius: 10, color: 'var(--madar-muted)' }}>
          لا توجد متابعة داخلية مجدولة لهذه الماكينة.
        </div>
          : <div style={{ display: 'grid', gap: 10, marginTop: 14 }}>
            {items.map((item) => (
              <article key={item.id} style={{ border: '1px solid var(--madar-border)', borderRadius: 10, padding: 12, background: 'var(--madar-surface, rgba(8,15,24,.38))' }}>
                <div className="madar-inline-wrap" style={{ justifyContent: 'space-between', alignItems: 'start', gap: 10 }}>
                  <div style={{ minWidth: 0, flex: '1 1 300px' }}>
                    <div className="madar-inline-wrap" style={{ gap: 8, alignItems: 'center' }}>
                      <strong>{item.note}</strong>
                      <span className={`madar-badge ${item.status === 'completed' ? 'madar-badge-success' : item.status === 'cancelled' ? 'madar-badge-info' : item.overdue ? 'madar-badge-danger' : 'madar-badge-info'}`}>
                        {item.overdue ? 'متأخرة' : statusLabel(item.status)}
                      </span>
                    </div>
                    <small style={{ display: 'block', marginTop: 7, color: 'var(--madar-muted)' }}>
                      الموعد: {item.dueDate} · المسؤول: {item.employeeName} · تذكير مرة واحدة الساعة 9 صباحًا
                      {item.reminderSentAt ? ' · أُرسل التذكير' : ''}
                    </small>
                  </div>
                  <div className="madar-inline-wrap" style={{ gap: 6, justifyContent: 'end' }}>
                    {item.canManage && !disabled && <Button size="small" variant="secondary" disabled={saving} onClick={() => openEdit(item)}>تعديل</Button>}
                    {item.canComplete && <Button size="small" disabled={saving} onClick={() => void transition(item, 'complete', 'تم إكمال المتابعة.')}>إكمال</Button>}
                    {item.canReopen && <Button size="small" variant="secondary" disabled={saving} onClick={() => void transition(item, 'reopen', 'أُعيد فتح المتابعة.')}>إعادة فتح</Button>}
                    {item.canCancel && !disabled && <Button size="small" variant="danger" disabled={saving} onClick={() => void transition(item, 'cancel', 'تم إلغاء المتابعة.')}>إلغاء</Button>}
                  </div>
                </div>
              </article>
            ))}
          </div>}

      {formOpen && <form onSubmit={save} className="madar-panel" style={{ marginTop: 14, padding: 14, display: 'grid', gap: 12, borderColor: 'rgba(245, 158, 11, 0.32)' }}>
        <div className="madar-grid madar-grid-2">
          <Textarea label="الملاحظة الداخلية" value={draft.note} maxLength={3000} required rows={3}
            placeholder="مثال: مراجعة المحول وتغيير الجزء المتضرر الشهر القادم"
            onChange={(event) => setDraft((current) => ({ ...current, note: event.target.value }))} />
          <div style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
            <Input label="تاريخ المتابعة" type="date" value={draft.dueDate} required
              onChange={(event) => setDraft((current) => ({ ...current, dueDate: event.target.value }))} />
            <Select label="الموظف المسؤول" value={draft.employeeId} required
              onChange={(event) => setDraft((current) => ({ ...current, employeeId: event.target.value }))}>
              <option value="">اختر موظفًا...</option>
              {assignees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}{employee.department ? ` · ${employee.department}` : ''}</option>)}
            </Select>
          </div>
        </div>
        <div className="madar-inline-wrap" style={{ justifyContent: 'end' }}>
          <Button type="submit" disabled={saving || assigneeLoading || disabled || !assignees.length}>{saving ? 'جارٍ الحفظ...' : assigneeLoading ? 'جارٍ تحميل الموظفين...' : editingId ? 'حفظ التعديل' : 'حفظ المتابعة'}</Button>
          <Button type="button" variant="secondary" disabled={saving} onClick={() => { setFormOpen(false); setEditingId(null); }}>إلغاء</Button>
        </div>
        {!assignees.length && <small style={{ color: 'var(--madar-muted)' }}>لا يوجد موظفون نشطون مرتبطون بحسابات مستخدمين نشطة لتكليفهم.</small>}
      </form>}
    </section>
  );
}
