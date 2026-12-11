import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatDate, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import Checkbox from '../../components/ui/Checkbox.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import Toast from '../../components/ui/Toast.jsx';
import MaterialCatalogForm from './MaterialCatalogForm.jsx';
import MaterialCategoryManager from './MaterialCategoryManager.jsx';
import MaterialGradeForm from './MaterialGradeForm.jsx';

const inventoryTabs = [
  { value: 'materials', label: 'المخزن الرئيسي' },
  { value: 'offcuts', label: 'المخزن الثانوي' },
  { value: 'movements', label: 'حركة المخزون' },
];

const referencePriceLists = {
  consumer: 'المستهلك',
  economic: 'اقتصادي',
  glass_alternative: 'بدائل الزجاج',
};

export default function WarehousePage({ canMutate = false, canViewFinancialDetails = false }) {
  const [tab, setTab] = useState('materials');
  const { data: categories, loading: categoriesLoading, error: categoriesError, reload: reloadCategories } = useApi('/api/warehouse/material-categories');
  const { data: materials, loading: materialsLoading, error: materialsError, reload: reloadMaterials } = useApi('/api/warehouse/materials');
  const { data: offcuts, loading: offcutsLoading, error: offcutsError, reload: reloadOffcuts } = useApi('/api/warehouse/offcuts?status=available');
  const { data: movements, loading: movementsLoading, error: movementsError, reload: reloadMovements } = useApi('/api/warehouse/movements');
  const { data: productionOrders } = useApi('/api/workshop/orders?status=in_production');
  const [modal, setModal] = useState('');
  const [gradeCatalog, setGradeCatalog] = useState(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [sourceWarehouse, setSourceWarehouse] = useState('main');
  const [issueQuantity, setIssueQuantity] = useState('');
  const [selectedOffcutIds, setSelectedOffcutIds] = useState([]);
  const [stockCount, setStockCount] = useState(null);
  const [countValues, setCountValues] = useState({});
  const [search, setSearch] = useState('');
  const { notice, showToast, clearToast } = useToast();

  const filteredMaterials = useMemo(() => (materials ?? []).filter((item) =>
    `${item.code} ${item.catalog_name ?? item.name} ${item.catalog_category ?? ''} ${item.grade_label ?? ''} ${item.specification ?? ''} ${item.color ?? ''} ${JSON.stringify(item.custom_attributes ?? {})}`
      .toLowerCase().includes(search.toLowerCase())), [materials, search]);
  const filteredOffcuts = useMemo(() => (offcuts ?? []).filter((item) =>
    `${item.name} ${item.material_code ?? ''} ${item.dimensions} ${item.origin_workshop_order_code ?? ''}`.toLowerCase().includes(search.toLowerCase())), [offcuts, search]);

  const refreshInventory = useCallback(async () => {
    await Promise.all([reloadMaterials(), reloadOffcuts(), reloadMovements()]);
  }, [reloadMaterials, reloadMovements, reloadOffcuts]);

  async function afterCatalogCreated() {
    setModal('');
    await refreshInventory();
    showToast('تم إنشاء مجموعة المادة ودرجاتها.');
  }

  async function afterGradeCreated() {
    setGradeCatalog(null);
    await refreshInventory();
    showToast('تمت إضافة الدرجة برصيد صفر.');
  }

  async function createOffcut(event) {
    event.preventDefault();
    setSaving(true);
    setFormError('');
    const form = new FormData(event.currentTarget);
    try {
      await api.post('/api/warehouse/offcuts', {
        name: form.get('name'), dimensions: form.get('dimensions'), quantity: Number(form.get('quantity')),
        unit: form.get('unit'), materialId: form.get('materialId') ? Number(form.get('materialId')) : undefined,
        unitCostCents: egpToCents(form.get('unitCost') || '0', { allowZero: true }), notes: form.get('notes') || undefined,
      });
      setModal('');
      await refreshInventory();
      showToast('تم تسجيل الباقي في المخزن الثانوي.');
    } catch (caught) { setFormError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function issueMaterial(event) {
    event.preventDefault();
    setSaving(true);
    setFormError('');
    const form = new FormData(event.currentTarget);
    const payload = {
      workshopOrderId: Number(form.get('workshopOrderId')),
      sourceWarehouse,
      quantity: Number(form.get('quantity')),
      notes: form.get('notes') || undefined,
    };
    if (sourceWarehouse === 'main') {
      payload.materialId = Number(form.get('materialId'));
      if (!Number.isInteger(payload.quantity)) {
        payload.mainWithdrawalMode = form.get('mainWithdrawalMode');
        payload.offcutName = form.get('offcutName');
        payload.offcutDimensions = form.get('offcutDimensions');
      }
    }
    else payload.offcutId = Number(form.get('offcutId'));
    try {
      const result = await api.post('/api/warehouse/issue', payload);
      setModal('');
      await refreshInventory();
      showToast(result.offcutMovement
        ? `تم صرف ${result.requested_quantity} وتسجيل المتبقي (${result.remainder_quantity}) في المخزن الثانوي.`
        : 'تم صرف المادة وربط الحركة بأمر الورشة.');
    } catch (caught) { setFormError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function sellScrap(event) {
    event.preventDefault();
    setSaving(true);
    setFormError('');
    const form = new FormData(event.currentTarget);
    try {
      const totalSaleAmountCents = egpToCents(form.get('totalSaleAmount'), { allowZero: false });
      await api.post('/api/warehouse/offcuts/scrap-sales', {
        offcutIds: selectedOffcutIds,
        totalSaleAmountCents,
        buyerName: form.get('buyerName') || undefined,
      });
      setModal('');
      setSelectedOffcutIds([]);
      await refreshInventory();
      showToast('سُجل بيع الخردة وأُضيف المبلغ للخزينة.');
    } catch (caught) { setFormError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function startCount() {
    setFormError('');
    try {
      const session = await api.post('/api/warehouse/stock-counts/start', {});
      const initial = {};
      for (const row of session.lines.main) initial[`main:${row.material_id}`] = String(row.snapshot_quantity);
      for (const row of session.lines.offcuts) initial[`offcut:${row.offcut_id}`] = String(row.snapshot_quantity);
      setStockCount(session);
      setCountValues(initial);
      setModal('count');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
  }

  async function reconcileCount(event) {
    event.preventDefault();
    if (!stockCount) return;
    setSaving(true);
    setFormError('');
    const main = stockCount.lines.main.map((row) => ({ materialId: row.material_id, countedQuantity: Number(countValues[`main:${row.material_id}`]) }));
    const countOffcuts = stockCount.lines.offcuts.map((row) => ({ offcutId: row.offcut_id, countedQuantity: Number(countValues[`offcut:${row.offcut_id}`]) }));
    try {
      await api.post(`/api/warehouse/stock-counts/${stockCount.id}/reconcile`, { main, offcuts: countOffcuts });
      setModal('');
      setStockCount(null);
      await refreshInventory();
      showToast('أُغلقت جلسة الجرد وسُجلت الفروقات.');
    } catch (caught) { setFormError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  const currentError = tab === 'materials' ? materialsError : tab === 'offcuts' ? offcutsError : movementsError;
  const currentLoading = tab === 'materials' ? materialsLoading : tab === 'offcuts' ? offcutsLoading : movementsLoading;

  return (
    <>
      <PageHeader kicker="المواد · المخازن" title="المخزون والمواد" description="متابعة رصيد المواد والدرجات والقصاصات بين المخزن الرئيسي والثانوي." actions={<>{canViewFinancialDetails && <Button variant="secondary" icon="download" onClick={() => { window.location.href = '/api/warehouse/export.xlsx'; }}>تصدير Excel</Button>}{canMutate && <><Button variant="secondary" icon="check" onClick={startCount}>جلسة جرد</Button>{tab === 'materials' ? <><Button variant="secondary" onClick={() => setModal('categories')}>إدارة الفئات</Button><Button icon="plus" disabled={categoriesLoading || !categories?.length} onClick={() => { setFormError(''); setModal('material'); }}>مادة جديدة</Button></> : <Button icon="plus" onClick={() => { setFormError(''); setModal('offcut'); }}>تسجيل باقي</Button>}</>}</>} />
      <div className="madar-warehouse-toolbar madar-section">
        <Tabs items={inventoryTabs} value={tab} onChange={(value) => { setTab(value); setSearch(''); }} ariaLabel="أقسام المخزون" />
        <label className="madar-field madar-search"><Icon name="search" size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="بحث في سجل المخزون" aria-label="بحث المخزون" /></label>
        <div className="madar-inline-wrap">
          {canMutate && tab !== 'movements' && <Button variant="secondary" size="small" icon="arrow" onClick={() => { setFormError(''); setSourceWarehouse('main'); setIssueQuantity(''); setModal('issue'); }}>صرف لأمر ورشة</Button>}
          {canMutate && tab === 'offcuts' && <Button variant="secondary" size="small" icon="wallet" onClick={() => { setSelectedOffcutIds([]); setFormError(''); setModal('scrap'); }}>بيع خردة محددة</Button>}
        </div>
      </div>
      {currentError && <div className="madar-section"><Alert tone="error">{currentError}</Alert></div>}
      {categoriesError && tab === 'materials' && <div className="madar-section"><Alert tone="error">{categoriesError}</Alert></div>}
      {canMutate && tab === 'materials' && !categoriesLoading && !categories?.length && <div className="madar-section"><Alert tone="info">ابدأ بإنشاء فئة خامة، ثم أضف الأصناف والدرجات التابعة لها.</Alert><Button onClick={() => setModal('categories')}>إنشاء أول فئة</Button></div>}
      <section className="madar-panel madar-section">
        {currentLoading ? <LoadingState label="جارٍ تحميل سجل المخزون" /> : tab === 'materials' ? (
          filteredMaterials.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>كود الصنف</th><th>المادة والفئة والدرجة</th><th>الخصائص والمقاس</th><th>الرصيد</th><th>حد الطلب</th>{canViewFinancialDetails && <><th>السعر المرجعي</th><th>تكلفة المخزون</th></>}<th>الحالة</th>{canMutate && <th>إجراء</th>}</tr></thead><tbody>{filteredMaterials.map((item) => {
            const prices = item.catalog_reference_prices ?? [];
            const visiblePrices = item.grade_label ? prices.filter((price) => price.grade_label === item.grade_label) : prices;
            return <tr key={item.id}>
              <td className="madar-code">{item.code}<small className="madar-block madar-table-muted">{item.sku || '—'}</small></td>
              <td><div className="madar-table-primary">{item.catalog_name || item.name}</div><small className="madar-table-muted">{item.catalog_category || item.family || 'مواد عامة'}</small>{item.grade_label && <div><Badge tone="info">{item.grade_label}</Badge></div>}{item.specification && <small className="madar-table-muted madar-block">{item.specification}</small>}</td>
              <td>{formatMaterialDimensions(item)}{item.color && <small className="madar-table-muted madar-block">اللون: {item.color}</small>}{item.finish && <small className="madar-table-muted madar-block">التشطيب: {item.finish}</small>}{(item.custom_field_definitions ?? []).filter((field) => Object.hasOwn(item.custom_attributes ?? {}, field.key)).map((field) => <small className="madar-table-muted madar-block" key={field.key}>{field.label}: {String(item.custom_attributes[field.key])}{field.unit ? ` ${field.unit}` : ''}</small>)}</td>
              <td><strong>{item.stock}</strong> {item.unit}</td><td>{item.min_stock} {item.unit}</td>
              {canViewFinancialDetails && <><td>{visiblePrices.length ? visiblePrices.map((price) => <div key={`${price.grade_label}-${price.list_key}-${price.effective_date}`}><small>{price.grade_label} · {referencePriceLists[price.list_key] || price.list_key} · {price.effective_date}</small><div className="madar-money">{formatMoney(price.price_cents)} / {price.price_unit}</div></div>) : '—'}</td><td className="madar-money">{formatMoney(item.unit_cost_cents)}</td></>}
              <td>{item.is_low_stock ? <Badge tone="warning">مخزون منخفض</Badge> : <Badge tone="success">متاح</Badge>}</td>
              {canMutate && <td>{item.has_grades === 1 && materials?.find((candidate) => candidate.catalog_id === item.catalog_id)?.id === item.id && <Button size="small" variant="secondary" disabled={saving} onClick={() => { setGradeCatalog(item); setModal('grade'); }}>إضافة درجة</Button>}</td>}
            </tr>;
          })}</tbody></table></div> : <EmptyState icon="boxes" title="لا توجد مواد مسجلة" description="أنشئ مجموعة مادة وحدد خصائصها ودرجاتها، ثم أضف الرصيد من فاتورة الشراء." action={canMutate && <Button icon="plus" onClick={() => setModal('material')}>إضافة مادة</Button>} />
        ) : tab === 'offcuts' ? (
          filteredOffcuts.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>الباقي</th><th>الأبعاد</th><th>الكمية</th><th>المادة المرتبطة</th><th>مصدره</th><th>تاريخ التسجيل</th></tr></thead><tbody>{filteredOffcuts.map((item) => <tr key={item.id}><td><div className="madar-table-primary">{item.name}</div><small className="madar-code">#{item.id}</small></td><td>{item.dimensions}</td><td>{item.quantity} {item.unit}</td><td>{item.material_code || 'غير مصنف'}</td><td>{item.origin_workshop_order_code ? <Link className="madar-code madar-table-link" to={`/workshop/${item.origin_workshop_order_id}`}>{item.origin_workshop_order_code}</Link> : 'تسجيل يدوي'}</td><td>{formatDate(item.created_at)}</td></tr>)}</tbody></table></div> : <EmptyState icon="boxes" title="المخزن الثانوي فارغ" description="سجل بواقي الإنتاج القابلة لإعادة الاستخدام من أوامر الورشة أو يدوياً." action={canMutate && <Button icon="plus" onClick={() => setModal('offcut')}>تسجيل باقي</Button>} />
        ) : (
          movements?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>التاريخ</th><th>المادة</th><th>نوع الحركة</th><th>الكمية</th><th>المخزن</th><th>المرجع</th><th>ملاحظات</th></tr></thead><tbody>{movements.filter((movement) => `${movement.material_code ?? ''} ${movement.material_name ?? ''} ${movement.reference ?? ''}`.toLowerCase().includes(search.toLowerCase())).map((movement) => <tr key={movement.id}><td>{formatDate(movement.created_at)}</td><td>{movement.material_name ?? 'باقي خامة'}<small className="madar-code madar-block">{movement.material_code ?? ''}</small></td><td><MovementBadge kind={movement.kind} /></td><td>{movement.quantity}</td><td>{movement.warehouse === 'main' ? 'رئيسي' : 'ثانوي'}</td><td>{movement.workshop_order_code ? <Link className="madar-code madar-table-link" to={`/workshop/${movement.source_id}`}>{movement.workshop_order_code}</Link> : <span className="madar-code">{movement.reference || '—'}</span>}</td><td>{movement.notes || '—'}</td></tr>)}</tbody></table></div> : <EmptyState icon="chart" title="لا توجد حركات مخزون" description="تظهر هنا المشتريات والصرف والجرد وبيع الخردة." />
        )}
      </section>

      <Modal open={modal === 'categories'} onClose={() => setModal('')} title="قوالب فئات الخامات" description="اضبط خصائص الفئة مرة واحدة. الإعدادات الجديدة تطبق على الأصناف التي تنشئها لاحقًا." wide>
        <MaterialCategoryManager categories={categories ?? []} onCancel={() => setModal('')} onChanged={reloadCategories} />
      </Modal>

      <Modal open={modal === 'material'} onClose={() => setModal('')} title="إضافة مجموعة مادة" description="اختر فئة ليظهر قالبها، ثم خصص خصائص هذه المجموعة عند الحاجة." wide>
        <MaterialCatalogForm categories={categories ?? []} canViewFinancialDetails={canViewFinancialDetails} onCancel={() => setModal('')} onCreated={afterCatalogCreated} />
      </Modal>

      <Modal open={modal === 'grade' && Boolean(gradeCatalog)} onClose={() => { setModal(''); setGradeCatalog(null); }} title={`إضافة درجة — ${gradeCatalog?.catalog_name || ''}`} description="ستتبع الدرجة خصائص المجموعة ووحدة المخزون ووحدة الأبعاد نفسها." wide>
        {gradeCatalog && <MaterialGradeForm catalog={gradeCatalog} canViewFinancialDetails={canViewFinancialDetails} onCancel={() => { setModal(''); setGradeCatalog(null); }} onCreated={afterGradeCreated} />}
      </Modal>

      <Modal open={modal === 'offcut'} onClose={() => setModal('')} title="تسجيل باقي خامة" description="تبقى القصاصات في المخزن الثانوي ويمكن صرفها جزئياً لأمر ورشة.">
        <form onSubmit={createOffcut}><div className="madar-form-grid">
          <Input label="اسم الباقي *" name="name" required maxLength={200} />
          <Input label="الأبعاد أو الوصف *" name="dimensions" required maxLength={200} />
          <Input label="الكمية *" name="quantity" type="number" step="any" min="0.000001" required />
          <Input label="الوحدة *" name="unit" required maxLength={50} />
          <Select className="madar-form-full" label="المادة المرتبطة (اختياري)" name="materialId" defaultValue=""><option value="">بدون ربط</option>{(materials ?? []).map((item) => <option key={item.id} value={item.id}>{item.code} · {item.catalog_name || item.name}{item.grade_label ? ` · ${item.grade_label}` : ''}</option>)}</Select>
          <Input label="تكلفة الوحدة (جنيه)" name="unitCost" type="text" inputMode="decimal" defaultValue="0.00" />
          <Textarea className="madar-form-full" label="ملاحظات" name="notes" maxLength={2000} />
        </div>{formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ التسجيل…' : 'تسجيل الباقي'}</Button></div></form>
      </Modal>

      <Modal open={modal === 'issue'} onClose={() => setModal('')} title="صرف خامة لأمر ورشة" description="يُسجل الصرف على أمر في مرحلة الإنتاج فقط.">
        <form onSubmit={issueMaterial}><div className="madar-form-stack">
          <Select label="أمر الورشة *" name="workshopOrderId" required defaultValue=""><option value="" disabled>اختر أمر الإنتاج</option>{(productionOrders ?? []).map((order) => <option key={order.id} value={order.id}>{order.order_code} · {order.product_name} · {order.client_name}</option>)}</Select>
          <Select label="طريقة الصرف *" value={sourceWarehouse} onChange={(event) => setSourceWarehouse(event.target.value)}><option value="main">وحدات كاملة من الرئيسي (تقريب لأعلى وتسجيل المتبقي كباقٍ)</option><option value="secondary">باقٍ جزئي موجود في المخزن الثانوي</option></Select>
          {sourceWarehouse === 'main' ? <Select label="المادة / الدرجة *" name="materialId" required defaultValue=""><option value="" disabled>اختر المادة والدرجة</option>{(materials ?? []).map((item) => <option key={item.id} value={item.id}>{item.code} · {item.catalog_name || item.name}{item.grade_label ? ` · ${item.grade_label}` : ''} ({item.stock} {item.unit})</option>)}</Select> : <Select label="الباقي *" name="offcutId" required defaultValue=""><option value="" disabled>اختر الباقي</option>{(offcuts ?? []).map((item) => <option key={item.id} value={item.id}>{item.name} · {item.quantity} {item.unit}</option>)}</Select>}
          <Input label="الكمية المطلوبة *" name="quantity" type="number" min="0.000001" step="any" required value={issueQuantity} onChange={(event) => setIssueQuantity(event.target.value)} />
          {sourceWarehouse === 'main' && Number(issueQuantity) > 0 && !Number.isInteger(Number(issueQuantity)) && <>
            <Alert tone="info">سيُسحب العدد الكامل التالي من المخزن الرئيسي؛ سيُحفظ الفرق كباقٍ قابل لإعادة الاستخدام في المخزن الثانوي.</Alert>
            <Input label="اسم الباقي المسجل *" name="offcutName" required maxLength={200} placeholder="مثال: لوح أكريليك شفاف 3 مم — باقي" />
            <Input label="الأبعاد أو وصف الباقي *" name="offcutDimensions" required maxLength={200} placeholder="مثال: 30×20 سم" />
            <input type="hidden" name="mainWithdrawalMode" value="round_up" />
          </>}
          <Textarea label="ملاحظات" name="notes" maxLength={2000} />
          {sourceWarehouse === 'secondary' && <Alert tone="info">استخدم هذا الخيار لصرف كمية جزئية من باقٍ مسجل مسبقاً؛ تُحدّث كمية الباقي في المخزن الثانوي.</Alert>}
        </div>{formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving || !productionOrders?.length}>{saving ? 'جارٍ الصرف…' : 'تأكيد الصرف'}</Button></div></form>
      </Modal>

      <Modal open={modal === 'scrap'} onClose={() => setModal('')} title="بيع خردة وبواقي" description="حدد بواقي متاحة، وسيسجل النظام إيراد البيع في الخزينة.">
        <form onSubmit={sellScrap}><div className="madar-form-stack">
          <div className="madar-scrap-picker">{(offcuts ?? []).map((item) => <Checkbox key={item.id} checked={selectedOffcutIds.includes(item.id)} onChange={(event) => setSelectedOffcutIds((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id))} title={item.name} description={`${item.dimensions} · ${item.quantity} ${item.unit}`} />)}</div>
          {!offcuts?.length && <EmptyState icon="boxes" title="لا توجد بواقي متاحة" description="حدد بواقي متاحة للبيع أولاً." />}
          <Input label="إجمالي قيمة البيع (جنيه) *" name="totalSaleAmount" type="text" inputMode="decimal" required placeholder="0.00" />
          <Input label="اسم المشتري" name="buyerName" maxLength={200} />
        </div>{formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving || !selectedOffcutIds.length}>{saving ? 'جارٍ التسجيل…' : 'تأكيد البيع'}</Button></div></form>
      </Modal>

      <Modal open={modal === 'count'} onClose={() => setModal('')} title="جلسة جرد فعلي" description={stockCount ? `جلسة رقم ${stockCount.id} · أدخل الكميات الفعلية ثم أكد التسوية.` : ''} wide>
        {stockCount && <form onSubmit={reconcileCount}><div className="madar-count-sections">
          <CountSection title="المخزن الرئيسي" rows={stockCount.lines.main} keyPrefix="main" countValues={countValues} setCountValues={setCountValues} />
          <CountSection title="المخزن الثانوي" rows={stockCount.lines.offcuts} keyPrefix="offcut" countValues={countValues} setCountValues={setCountValues} />
        </div>{formError && <div className="madar-form-error"><Alert tone="error">{formError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setModal('')}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ التسوية…' : 'حفظ الجرد والتسوية'}</Button></div></form>}
      </Modal>
      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}

function MovementBadge({ kind }) {
  const labels = { purchase: 'شراء / استلام', issue: 'صرف للإنتاج', offcut_return: 'إرجاع باقي للمخزن الثانوي', scrap_sale: 'بيع خردة', variance_gain: 'زيادة جرد', variance_loss: 'نقص جرد' };
  const tones = { purchase: 'success', issue: 'info', offcut_return: 'warning', scrap_sale: 'warning', variance_gain: 'success', variance_loss: 'danger' };
  return <Badge tone={tones[kind] ?? 'info'}>{labels[kind] ?? kind}</Badge>;
}

function formatMaterialDimensions(item) {
  const unit = item.dimension_unit || 'mm';
  const factor = unit === 'm' ? 1000 : unit === 'cm' ? 10 : 1;
  const fmt = (value) => Number(value / factor).toLocaleString('ar-EG-u-nu-latn', { maximumFractionDigits: 3 });
  const pieces = [];
  const tracksLength = item.tracks_length == null ? item.dimensions?.heightMm != null : item.tracks_length === 1;
  const tracksWidth = item.tracks_width == null ? item.dimensions?.widthMm != null : item.tracks_width === 1;
  const tracksThickness = item.tracks_thickness == null
    ? item.dimensions?.thicknessMicrons != null || item.dimensions?.thicknessMm != null
    : item.tracks_thickness === 1;
  if (tracksLength && item.dimensions?.heightMm != null) pieces.push(`طول ${fmt(item.dimensions.heightMm)} ${unit}`);
  if (tracksWidth && item.dimensions?.widthMm != null) pieces.push(`عرض ${fmt(item.dimensions.widthMm)} ${unit}`);
  const thicknessMicrons = item.dimensions?.thicknessMicrons
    ?? (item.dimensions?.thicknessMm == null ? null : Number(item.dimensions.thicknessMm) * 1000);
  if (tracksThickness && thicknessMicrons != null) {
    const thickness = thicknessMicrons / (factor * 1000);
    pieces.push(`سمك ${Number(thickness).toLocaleString('ar-EG-u-nu-latn', { maximumFractionDigits: 3 })} ${unit}`);
  }
  if (!tracksLength && !tracksWidth && !tracksThickness) return 'بدون أبعاد';
  return pieces.length ? pieces.join(' · ') : 'الأبعاد غير مسجلة';
}

function CountSection({ title, rows, keyPrefix, countValues, setCountValues }) {
  return (
    <section className="madar-count-section"><div className="madar-section-head"><h3 className="madar-section-title">{title}</h3><span className="madar-badge">{rows.length}</span></div>
      {rows.length ? <div className="madar-count-list">{rows.map((row) => {
        const rowId = keyPrefix === 'main' ? row.material_id : row.offcut_id;
        const id = `${keyPrefix}:${rowId}`;
        const label = keyPrefix === 'main' ? `${row.material_code} · ${row.material_name}` : `${row.name} · ${row.dimensions}`;
        return <div className="madar-count-row" key={id}><div><strong>{label}</strong><small>الرصيد بالنظام: {row.snapshot_quantity} {row.unit}</small></div><label className="madar-field"><span>المعدود</span><input type="number" min="0" step={keyPrefix === 'main' ? '1' : 'any'} required value={countValues[id] ?? ''} onChange={(event) => setCountValues((current) => ({ ...current, [id]: event.target.value }))} /></label></div>;
      })}</div> : <div className="madar-picker-empty">لا توجد عناصر في هذا المخزن.</div>}
    </section>
  );
}
