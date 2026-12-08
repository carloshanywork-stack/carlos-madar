import { useState, useMemo } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage, formatDate } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import Toast from '../../components/ui/Toast.jsx';

export default function MaintenanceReasonsDirectory() {
  const { data: reasons, loading, error, reload } = useApi('/api/maintenance/reasons?includeInactive=true');
  const { data: categories, loading: categoriesLoading, error: categoriesError, reload: reloadCategories } = useApi('/api/maintenance/reasons/categories?includeInactive=true');
  const { data: actions, loading: actionsLoading, error: actionsError, reload: reloadActions } = useApi('/api/maintenance/reasons/actions?includeInactive=true');
  const [activeTab, setActiveTab] = useState('active');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [reasonCountable, setReasonCountable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [formError, setFormError] = useState('');
  const [catalogEditor, setCatalogEditor] = useState(null);
  const { notice, showToast, clearToast } = useToast();

  const activeReasons = useMemo(() => {
    return (reasons ?? []).filter((r) => r.active !== 0 && r.active !== false);
  }, [reasons]);

  const inactiveReasons = useMemo(() => {
    return (reasons ?? []).filter((r) => r.active === 0 || r.active === false);
  }, [reasons]);

  const displayedReasons = useMemo(() => {
    const list = activeTab === 'active' ? activeReasons : inactiveReasons;
    const categoryFiltered = categoryFilter ? list.filter((reason) => String(reason.categoryGroupId) === categoryFilter) : list;
    if (!searchQuery.trim()) return categoryFiltered;
    const q = searchQuery.trim().toLowerCase();
    return categoryFiltered.filter((r) => r.name?.toLowerCase().includes(q));
  }, [activeTab, activeReasons, categoryFilter, inactiveReasons, searchQuery]);

  function openCreate() {
    setEditing(null);
    setReasonCountable(false);
    setFormError('');
    setModalOpen(true);
  }

  function openEdit(reason) {
    setEditing(reason);
    setReasonCountable(Boolean(reason.countable));
    setFormError('');
    setModalOpen(true);
  }

  async function saveReason(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = form.get('name');
    const categoryGroupId = Number(form.get('categoryGroupId')) || null;
    const countable = form.has('countable');
    const unit = countable ? String(form.get('unit') || 'piece') : null;
    const actionMeaning = String(form.get('actionMeaning') || 'observation');
    setSaving(true);
    setFormError('');
    try {
      const payload = { name, categoryGroupId, countable, unit, actionMeaning };
      if (editing) await api.patch(`/api/maintenance/reasons/${editing.id}`, payload);
      else await api.post('/api/maintenance/reasons', payload);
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

  async function saveCatalogEntry(event) {
    event.preventDefault();
    if (!catalogEditor) return;
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (!name) return;
    const { kind, item } = catalogEditor;
    const isCategory = kind === 'category';
    const endpoint = isCategory ? '/api/maintenance/reasons/categories' : '/api/maintenance/reasons/actions';
    const reloadCatalog = isCategory ? reloadCategories : reloadActions;
    setSaving(true);
    setFormError('');
    try {
      if (item) await api.patch(`${endpoint}/${item.id}`, { name });
      else await api.post(endpoint, { name });
      await reloadCatalog();
      setCatalogEditor(null);
      showToast(item ? 'تم تحديث الاسم.' : 'تمت الإضافة بنجاح.');
    } catch (caught) {
      setFormError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function toggleCatalogActive(kind, item) {
    const isCategory = kind === 'category';
    const endpoint = isCategory ? '/api/maintenance/reasons/categories' : '/api/maintenance/reasons/actions';
    const reloadCatalog = isCategory ? reloadCategories : reloadActions;
    try {
      await api.patch(`${endpoint}/${item.id}`, { active: !item.active });
      await reloadCatalog();
      showToast(item.active ? 'تم إيقاف العنصر عن الاختيارات الجديدة.' : 'تمت إعادة تفعيل العنصر.');
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    }
  }

  async function deactivate(reason) {
    if (!window.confirm(`سيتم تعطيل سبب «${reason.name}» ومنع اختياره في الكروت الجديدة. ستظل الكروت والتقارير القديمة محتفظة به. متابعة؟`)) return;
    try {
      await api.delete(`/api/maintenance/reasons/${reason.id}`);
      await reload();
      showToast('تم تعطيل السبب من الاختيارات الجديدة، مع الاحتفاظ بسجله التاريخي.');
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

  async function deletePermanently(reason) {
    if (deletingId) return;
    if (!window.confirm(`هل تريد حذف سبب «${reason.name}» نهائياً من النظام؟ لا يمكن التراجع عن هذا الإجراء.`)) return;
    setDeletingId(reason.id);
    try {
      await api.delete(`/api/maintenance/reasons/${reason.id}?permanent=true`);
      await reload();
      showToast('تم حذف سبب العطل نهائياً من النظام.');
    } catch (caught) {
      if (caught?.status === 409 && caught?.payload?.code === 'REASON_IN_USE') {
        const confirmForce = window.confirm(
          `${caught.message}\n\nهل تريد المتابعة وحذفه نهائياً من قاعدة البيانات ومن جميع البطاقات والزيارات المرتبطة به؟`,
        );
        if (confirmForce) {
          try {
            await api.delete(`/api/maintenance/reasons/${reason.id}?permanent=true&force=true`);
            await reload();
            showToast('تم حذف سبب العطل نهائياً وإزالته من البطاقات المرتبطة.');
          } catch (forceError) {
            showToast(errorMessage(forceError), 'error');
          }
        }
      } else {
        showToast(errorMessage(caught), 'error');
      }
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <>
      <div className="madar-list-toolbar madar-section madar-reasons-toolbar">
        <div>
          <strong>قاعدة أسباب الأعطال</strong>
          <div className="madar-section-note">إدارة تصنيفات وأسباب وإجراءات الفحص. التعطيل يمنع الاختيار الجديد ويحافظ على الاسم والتفاصيل المسجلة في الكروت والتقارير التاريخية.</div>
        </div>
        <div className="madar-inline-wrap">
          <Button variant="secondary" icon="plus" onClick={() => { setFormError(''); setCatalogEditor({ kind: 'category', item: null }); }}>إضافة تصنيف</Button>
          <Button variant="secondary" icon="plus" onClick={() => { setFormError(''); setCatalogEditor({ kind: 'action', item: null }); }}>إضافة إجراء</Button>
          <Button icon="plus" onClick={openCreate}>إضافة سبب فحص</Button>
        </div>
      </div>

      {(categoriesError || actionsError) && <div className="madar-section"><Alert tone="error">{categoriesError || actionsError}</Alert><Button variant="secondary" onClick={() => { void reloadCategories(); void reloadActions(); }}>إعادة المحاولة</Button></div>}
      <div className="madar-section madar-panel" style={{ display: 'grid', gap: '12px' }}>
        <strong>التصنيفات والإجراءات المتاحة</strong>
        {categoriesLoading || actionsLoading ? <LoadingState label="جارٍ تحميل دليل التصنيفات والإجراءات" /> : <div className="madar-inline-wrap">
          {(categories ?? []).map((category) => <Badge key={category.id} tone={category.active ? 'info' : 'warning'}>
            {category.name}{!category.active && ' · معطّل'}
            <button type="button" aria-label={`تعديل ${category.name}`} onClick={() => { setFormError(''); setCatalogEditor({ kind: 'category', item: category }); }}>✎</button>
            <button type="button" aria-label={`${category.active ? 'تعطيل' : 'تفعيل'} ${category.name}`} onClick={() => void toggleCatalogActive('category', category)}>{category.active ? ' ×' : ' ↻'}</button>
          </Badge>)}
          {(actions ?? []).map((action) => <Badge key={action.id} tone={action.active ? 'success' : 'warning'}>
            {action.name}{!action.active && ' · معطّل'}
            <button type="button" aria-label={`تعديل ${action.name}`} onClick={() => { setFormError(''); setCatalogEditor({ kind: 'action', item: action }); }}>✎</button>
            <button type="button" aria-label={`${action.active ? 'تعطيل' : 'تفعيل'} ${action.name}`} onClick={() => void toggleCatalogActive('action', action)}>{action.active ? ' ×' : ' ↻'}</button>
          </Badge>)}
        </div>}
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
        <div className="madar-inline-wrap">
          <Select aria-label="تصفية أسباب الأعطال حسب التصنيف" value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
            <option value="">كل التصنيفات</option>
            {(categories ?? []).map((category) => <option key={category.id} value={String(category.id)}>{category.name}{!category.active ? ' · معطّل' : ''}</option>)}
          </Select>
          <div style={{ maxWidth: '280px', flex: '1 1 200px' }}>
          <Input
            placeholder="بحث في أسباب الأعطال…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          </div>
        </div>
      </div>

      {error && <div className="madar-section"><Alert tone="error">{error}</Alert><Button variant="secondary" onClick={() => void reload()}>إعادة المحاولة</Button></div>}

      <section className="madar-panel madar-section">
        {loading ? (
          <LoadingState label="جارٍ تحميل أسباب الأعطال" />
        ) : displayedReasons.length ? (
          <div className="madar-table-wrap">
            <table className="madar-table">
              <thead>
                <tr>
                  <th>التصنيف</th>
                  <th>سبب العطل</th>
                  <th>الكمية</th>
                  <th>الحالة</th>
                  <th>تاريخ الإضافة</th>
                  <th>الإجراءات</th>
                </tr>
              </thead>
              <tbody>
                {displayedReasons.map((reason) => (
                  <tr key={reason.id}>
                    <td>{reason.categoryGroupName || 'ملاحظات عامة'}</td>
                    <td><strong>{reason.name}</strong></td>
                    <td>{reason.countable ? `يتطلب كمية · ${reason.unit === 'set' ? 'طقم' : 'قطعة'}` : 'بلا كمية'}</td>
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
                        <Button
                          variant="ghost"
                          size="small"
                          icon="trash"
                          disabled={deletingId === reason.id}
                          style={{ color: 'var(--madar-danger)' }}
                          onClick={() => deletePermanently(reason)}
                        >
                          حذف نهائي
                        </Button>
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
            <Select label="التصنيف الرئيسي *" name="categoryGroupId" required defaultValue={editing?.categoryGroupId ?? (categories ?? []).find((category) => category.active)?.id ?? ''}>
              <option value="">اختر تصنيفًا...</option>
              {(categories ?? []).filter((category) => category.active || category.id === editing?.categoryGroupId)
                .map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
            </Select>
            <Select label="دلالة السبب" name="actionMeaning" defaultValue={editing?.actionMeaning ?? 'observation'}>
              <option value="observation">ملاحظة</option>
              <option value="assessment">فحص وتقييم</option>
              <option value="required_work">يتطلب تنفيذ عمل</option>
              <option value="executed_work">عمل تم تنفيذه</option>
              <option value="blocker">عائق</option>
            </Select>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" name="countable" checked={reasonCountable} onChange={(event) => setReasonCountable(event.target.checked)} />
              هذا السبب يحتاج كمية
            </label>
            {reasonCountable && <Select label="وحدة الكمية" name="unit" defaultValue={editing?.unit ?? 'piece'}>
              <option value="piece">قطعة</option>
              <option value="set">طقم</option>
            </Select>}
            {formError && <Alert tone="error">{formError}</Alert>}
          </div>
          <div className="madar-form-actions">
            <Button variant="secondary" disabled={saving} onClick={() => { setModalOpen(false); setEditing(null); }}>إلغاء</Button>
            <Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ'}</Button>
          </div>
        </form>
      </Modal>
      <Modal open={Boolean(catalogEditor)} onClose={() => { if (!saving) setCatalogEditor(null); }}
        title={catalogEditor?.kind === 'category' ? (catalogEditor.item ? 'تعديل التصنيف' : 'إضافة تصنيف رئيسي') : (catalogEditor?.item ? 'تعديل الإجراء' : 'إضافة إجراء')}>
        <form onSubmit={saveCatalogEntry}>
          <div className="madar-form-stack">
            <Input label={catalogEditor?.kind === 'category' ? 'اسم التصنيف *' : 'اسم الإجراء *'} name="name" required maxLength={120} defaultValue={catalogEditor?.item?.name ?? ''} autoFocus />
            {formError && <Alert tone="error">{formError}</Alert>}
          </div>
          <div className="madar-form-actions">
            <Button type="button" variant="secondary" disabled={saving} onClick={() => setCatalogEditor(null)}>إلغاء</Button>
            <Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ'}</Button>
          </div>
        </form>
      </Modal>
      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}
