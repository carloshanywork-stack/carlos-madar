import { useState, useMemo } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage, formatDate } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input } from '../../components/ui/Field.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import Toast from '../../components/ui/Toast.jsx';

export default function MaintenanceReasonsDirectory() {
  const { data: reasons, loading, error, reload } = useApi('/api/maintenance/reasons?includeInactive=true');
  const [activeTab, setActiveTab] = useState('active');
  const [searchQuery, setSearchQuery] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const { notice, showToast, clearToast } = useToast();

  const activeReasons = useMemo(() => {
    return (reasons ?? []).filter((r) => r.active !== 0 && r.active !== false);
  }, [reasons]);

  const inactiveReasons = useMemo(() => {
    return (reasons ?? []).filter((r) => r.active === 0 || r.active === false);
  }, [reasons]);

  const displayedReasons = useMemo(() => {
    const list = activeTab === 'active' ? activeReasons : inactiveReasons;
    if (!searchQuery.trim()) return list;
    const q = searchQuery.trim().toLowerCase();
    return list.filter((r) => r.name?.toLowerCase().includes(q));
  }, [activeTab, activeReasons, inactiveReasons, searchQuery]);

  function openCreate() {
    setEditing(null);
    setFormError('');
    setModalOpen(true);
  }

  function openEdit(reason) {
    setEditing(reason);
    setFormError('');
    setModalOpen(true);
  }

  async function saveReason(event) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get('name');
    setSaving(true);
    setFormError('');
    try {
      if (editing) await api.patch(`/api/maintenance/reasons/${editing.id}`, { name });
      else await api.post('/api/maintenance/reasons', { name });
      setModalOpen(false);
      setEditing(null);
      await reload();
      showToast(editing ? 'تم تحديث سبب العطل.' : 'تمت إضافة سبب العطل.');
    } catch (caught) {
      setFormError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function deactivate(reason) {
    if (!window.confirm(`سيتم تعطيل سبب «${reason.name}» وإخفاؤه من القائمة والتقارير. متابعة؟`)) return;
    try {
      await api.delete(`/api/maintenance/reasons/${reason.id}`);
      await reload();
      showToast('تم تعطيل سبب العطل وإخفاؤه من القائمة والتقارير.');
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    }
  }

  async function reactivate(reason) {
    try {
      await api.patch(`/api/maintenance/reasons/${reason.id}`, { active: true });
      await reload();
      showToast('تمت إعادة تفعيل سبب العطل وعودته للقائمة والتقارير.');
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    }
  }

  return (
    <>
      <div className="madar-list-toolbar madar-section madar-reasons-toolbar">
        <div>
          <strong>قاعدة أسباب الأعطال</strong>
          <div className="madar-section-note">إدارة أسباب الأعطال المتاحة لبطاقات فحص الصيانة والتقارير. تعطيل السبب يخفيه تلقائياً من القائمة النشطة ومن كافة التقارير.</div>
        </div>
        <Button icon="plus" onClick={openCreate}>إضافة سبب عطل جديد</Button>
      </div>

      <div className="madar-section" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
        <Tabs
          ariaLabel="حالة أسباب الأعطال"
          value={activeTab}
          onChange={setActiveTab}
          items={[
            { value: 'active', label: 'الأسباب النشطة', count: activeReasons.length },
            { value: 'inactive', label: 'الأسباب المعطلة (المخفية)', count: inactiveReasons.length },
          ]}
        />
        <div style={{ maxWidth: '280px', flex: '1 1 200px' }}>
          <Input
            placeholder="بحث في أسباب الأعطال…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
      </div>

      {error && <div className="madar-section"><Alert tone="error">{error}</Alert></div>}

      <section className="madar-panel madar-section">
        {loading ? (
          <LoadingState label="جارٍ تحميل أسباب الأعطال" />
        ) : displayedReasons.length ? (
          <div className="madar-table-wrap">
            <table className="madar-table">
              <thead>
                <tr>
                  <th>سبب العطل</th>
                  <th>الحالة</th>
                  <th>تاريخ الإضافة</th>
                  <th>الإجراءات</th>
                </tr>
              </thead>
              <tbody>
                {displayedReasons.map((reason) => (
                  <tr key={reason.id}>
                    <td><strong>{reason.name}</strong></td>
                    <td>
                      <Badge tone={reason.active ? 'success' : 'warning'}>
                        {reason.active ? 'نشط' : 'معطّل (مخفي)'}
                      </Badge>
                    </td>
                    <td>{formatDate(reason.created_at)}</td>
                    <td>
                      <div className="madar-inline-wrap">
                        <Button variant="ghost" size="small" icon="settings" onClick={() => openEdit(reason)}>تعديل</Button>
                        {reason.active ? (
                          <Button variant="ghost" size="small" icon="close" onClick={() => deactivate(reason)}>تعطيل</Button>
                        ) : (
                          <Button variant="ghost" size="small" icon="check" onClick={() => reactivate(reason)}>إعادة التفعيل</Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            icon="wrench"
            title={searchQuery ? 'لا توجد نتائج مطابقة للبحث' : (activeTab === 'active' ? 'لا توجد أسباب أعطال نشطة' : 'لا توجد أسباب أعطال معطلة')}
            description={
              searchQuery
                ? 'جرّب البحث بكلمات أخرى.'
                : activeTab === 'active'
                ? 'أضف الأسباب التي تظهر في بطاقات فحص الصيانة والتقارير.'
                : 'جميع أسباب الأعطال المسجلة نشطة وتظهر في القائمة والتقارير.'
            }
            action={activeTab === 'active' && !searchQuery ? <Button icon="plus" onClick={openCreate}>إضافة سبب عطل جديد</Button> : null}
          />
        )}
      </section>

      <Modal open={modalOpen} onClose={() => { if (!saving) { setModalOpen(false); setEditing(null); } }} title={editing ? 'تعديل سبب العطل' : 'إضافة سبب عطل جديد'}>
        <form onSubmit={saveReason}>
          <div className="madar-form-stack">
            <Input label="اسم سبب العطل *" name="name" required maxLength={200} defaultValue={editing?.name ?? ''} autoFocus />
            {formError && <Alert tone="error">{formError}</Alert>}
          </div>
          <div className="madar-form-actions">
            <Button variant="secondary" disabled={saving} onClick={() => { setModalOpen(false); setEditing(null); }}>إلغاء</Button>
            <Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ'}</Button>
          </div>
        </form>
      </Modal>
      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}