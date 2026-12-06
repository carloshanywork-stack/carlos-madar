import { useState } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/format.js';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

const emptyCategory = {
  name: '', itemKind: 'panel', stockUnit: 'لوح', hasGrades: false,
  tracksLength: true, tracksWidth: true, tracksThickness: false,
  tracksColor: false, tracksFinish: false, dimensionUnit: 'cm', customFields: [],
};

function toFormCategory(category) {
  if (!category) return { ...emptyCategory };
  return {
    name: category.name,
    itemKind: category.item_kind,
    stockUnit: category.stock_unit,
    hasGrades: category.has_grades === 1,
    tracksLength: category.tracks_length === 1,
    tracksWidth: category.tracks_width === 1,
    tracksThickness: category.tracks_thickness === 1,
    tracksColor: category.tracks_color === 1,
    tracksFinish: category.tracks_finish === 1,
    dimensionUnit: category.dimension_unit,
    customFields: category.custom_fields ?? [],
  };
}

function CategoryEditor({ category, onCancel, onSaved }) {
  const [form, setForm] = useState(() => toFormCategory(category));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function setField(key, value) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function setCustomField(index, key, value) {
    setForm((current) => ({
      ...current,
      customFields: current.customFields.map((field, position) => (
        position === index
          ? { ...field, [key]: value, ...(key === 'type' && value !== 'number' ? { unit: '' } : {}) }
          : field
      )),
    }));
  }

  function changeKind(itemKind) {
    setForm((current) => itemKind === 'consumable'
      ? { ...current, itemKind, stockUnit: 'قطعة', tracksLength: false, tracksWidth: false, tracksThickness: false, tracksColor: false, tracksFinish: false }
      : itemKind === 'panel'
        ? { ...current, itemKind, stockUnit: 'لوح', tracksLength: true, tracksWidth: true }
        : itemKind === 'profile'
          ? { ...current, itemKind, stockUnit: 'عود', tracksLength: true, tracksWidth: false }
          : { ...current, itemKind });
  }

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    const payload = {
      ...form,
      name: form.name.trim(),
      stockUnit: form.stockUnit.trim(),
      customFields: form.customFields.map((field) => ({
        ...field,
        label: field.label.trim(),
        key: field.key.trim().toLowerCase(),
        options: field.type === 'select'
          ? String(field.optionsText ?? field.options?.join(',') ?? '').split(',').map((option) => option.trim()).filter(Boolean)
          : [],
      })),
    };
    payload.customFields.forEach((field) => delete field.optionsText);
    try {
      if (category) await api.patch(`/api/warehouse/material-categories/${category.id}`, payload);
      else await api.post('/api/warehouse/material-categories', payload);
      await onSaved();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <div className="madar-form-grid">
        <Input label="اسم الفئة *" value={form.name} onChange={(event) => setField('name', event.target.value)} required maxLength={100} placeholder="ألواح الأكريليك، مسامير، لواصق" />
        <Select label="نوع الصنف *" value={form.itemKind} onChange={(event) => changeKind(event.target.value)}>
          <option value="panel">ألواح وخامات مسطحة</option>
          <option value="profile">قطاعات وخامات طولية</option>
          <option value="consumable">مستهلكات</option>
          <option value="other">أخرى</option>
        </Select>
        <Input label="وحدة المخزون الافتراضية *" value={form.stockUnit} onChange={(event) => setField('stockUnit', event.target.value)} required maxLength={50} placeholder="لوح، قطعة، علبة، لتر" />
        <Select label="وحدة إدخال الأبعاد" value={form.dimensionUnit} onChange={(event) => setField('dimensionUnit', event.target.value)}>
          <option value="mm">ملليمتر (مم)</option><option value="cm">سنتيمتر (سم)</option><option value="m">متر</option>
        </Select>
      </div>
      <div className="madar-catalog-property-list madar-category-flags">
        <label><input type="checkbox" checked={form.hasGrades} onChange={(event) => setField('hasGrades', event.target.checked)} /> درجات متعددة</label>
        {form.itemKind !== 'consumable' && <>
          <label><input type="checkbox" checked={form.tracksLength} disabled={form.itemKind === 'panel'} onChange={(event) => setField('tracksLength', event.target.checked)} /> الطول</label>
          <label><input type="checkbox" checked={form.tracksWidth} disabled={form.itemKind === 'panel'} onChange={(event) => setField('tracksWidth', event.target.checked)} /> العرض</label>
          <label><input type="checkbox" checked={form.tracksThickness} onChange={(event) => setField('tracksThickness', event.target.checked)} /> السمك</label>
          <label><input type="checkbox" checked={form.tracksColor} onChange={(event) => setField('tracksColor', event.target.checked)} /> اللون</label>
          <label><input type="checkbox" checked={form.tracksFinish} onChange={(event) => setField('tracksFinish', event.target.checked)} /> التشطيب</label>
        </>}
      </div>
      <section className="madar-category-custom-fields">
        <div className="madar-section-head"><div><h3 className="madar-section-title">خصائص إضافية للفئة</h3><small>مثال: نوع رأس المسمار، المقاس التجاري، نوع اللاصق.</small></div>
          <Button type="button" variant="secondary" onClick={() => setForm((current) => {
            let number = 1;
            while (current.customFields.some((field) => field.key === `field_${number}`)) number += 1;
            return { ...current, customFields: [...current.customFields, { key: `field_${number}`, label: '', type: 'text', required: false, options: [] }] };
          })}>إضافة خاصية</Button>
        </div>
        {form.customFields.map((field, index) => (
          <fieldset className="madar-catalog-variant" key={index}>
            <div className="madar-form-grid">
              <Input label="اسم الخاصية *" value={field.label} onChange={(event) => setCustomField(index, 'label', event.target.value)} required maxLength={80} placeholder="نوع الرأس" />
              <small className="madar-muted">المعرّف الداخلي {field.key}، يُستخدم لحفظ القيمة وربطها بهذه الخاصية.</small>
              <Select label="نوع القيمة" value={field.type} onChange={(event) => setCustomField(index, 'type', event.target.value)}>
                <option value="text">نص</option><option value="number">رقم</option><option value="select">اختيار من قائمة</option><option value="boolean">نعم / لا</option>
              </Select>
              {field.type === 'number' && <Input label="وحدة الخاصية (اختياري)" value={field.unit ?? ''} onChange={(event) => setCustomField(index, 'unit', event.target.value)} maxLength={20} placeholder="مم، كجم، رقم تجاري" />}
              {field.type === 'select' && <Input className="madar-form-full" label="الخيارات، افصل بينها بفاصلة *" value={field.optionsText ?? field.options?.join(', ') ?? ''} onChange={(event) => setCustomField(index, 'optionsText', event.target.value)} required placeholder="صليبة، عادي، ألن" />}
              <label className="madar-catalog-property"><input type="checkbox" checked={field.required} onChange={(event) => setCustomField(index, 'required', event.target.checked)} /> مطلوب عند تسجيل الصنف</label>
            </div>
            <Button type="button" variant="ghost" size="small" onClick={() => setForm((current) => ({ ...current, customFields: current.customFields.filter((_, position) => position !== index) }))}>حذف الخاصية</Button>
          </fieldset>
        ))}
      </section>
      {error && <div className="madar-form-error"><Alert tone="error">{error}</Alert></div>}
      <div className="madar-form-actions"><Button type="button" variant="secondary" disabled={saving} onClick={onCancel}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : category ? 'حفظ إعدادات الفئة' : 'إنشاء الفئة'}</Button></div>
    </form>
  );
}

export default function MaterialCategoryManager({ categories = [], onCancel, onChanged }) {
  const [editingCategory, setEditingCategory] = useState(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [message, setMessage] = useState('');

  async function saved() {
    await onChanged();
    setMessage('تم حفظ قالب الفئة. سيستخدم الإعداد الجديد عند إنشاء خامات لاحقة.');
    setEditorOpen(false);
    setEditingCategory(null);
  }

  if (editorOpen) {
    return <CategoryEditor key={editingCategory?.id ?? 'new'} category={editingCategory} onCancel={() => setEditorOpen(false)} onSaved={saved} />;
  }

  return (
    <div>
      {message && <div className="madar-form-error"><Alert tone="success">{message}</Alert></div>}
      <div className="madar-category-list">
        {categories.map((category) => (
          <div className="madar-category-row" key={category.id}>
            <div><strong>{category.name}</strong><small>{category.item_kind} · {category.stock_unit} · {(category.custom_fields ?? []).length} خصائص إضافية</small></div>
            <Button variant="secondary" size="small" onClick={() => { setEditingCategory(category); setEditorOpen(true); }}>تعديل القالب</Button>
          </div>
        ))}
        {!categories.length && <p className="madar-muted">لا توجد فئات حتى الآن.</p>}
      </div>
      <div className="madar-form-actions"><Button variant="secondary" onClick={onCancel}>إغلاق</Button><Button onClick={() => { setEditingCategory(null); setEditorOpen(true); }}>إنشاء فئة</Button></div>
    </div>
  );
}
