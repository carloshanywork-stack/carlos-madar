import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage } from '../../lib/format.js';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

const emptyVariant = () => ({
  code: '', gradeLabel: '', sku: '', barcode: '', specification: '',
  color: '', finish: '', length: '', width: '', thickness: '', minStock: '0', referencePrice: '',
});

function dimensionStep(unit, field) {
  if (field === 'thickness') return unit === 'mm' ? '0.001' : unit === 'cm' ? '0.0001' : '0.000001';
  return unit === 'mm' ? '1' : unit === 'cm' ? '0.1' : '0.001';
}

function checked(label, value, onChange, disabled = false) {
  return (
    <label className="madar-catalog-property">
      <input type="checkbox" checked={value} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

export default function MaterialCatalogForm({ categories = [], canViewFinancialDetails, onCancel, onCreated }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [hasGrades, setHasGrades] = useState(false);
  const [itemKind, setItemKind] = useState('panel');
  const [stockUnit, setStockUnit] = useState('لوح');
  const [tracks, setTracks] = useState({ length: true, width: true, thickness: false, color: false, finish: false });
  const [dimensionUnit, setDimensionUnit] = useState('cm');
  const [variants, setVariants] = useState([emptyVariant()]);
  const [referencePriceListKey, setReferencePriceListKey] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const selectedCategory = categories.find((category) => String(category.id) === String(categoryId));

  useEffect(() => {
    if (categoryId || !categories.length) return;
    const category = categories[0];
    setCategoryId(String(category.id));
    setItemKind(category.item_kind);
    setStockUnit(category.stock_unit);
    setHasGrades(category.has_grades === 1);
    setTracks({
      length: category.tracks_length === 1,
      width: category.tracks_width === 1,
      thickness: category.tracks_thickness === 1,
      color: category.tracks_color === 1,
      finish: category.tracks_finish === 1,
    });
    setDimensionUnit(category.dimension_unit);
  }, [categories, categoryId]);

  function chooseCategory(value) {
    setCategoryId(value);
    const category = categories.find((entry) => String(entry.id) === String(value));
    if (!category) return;
    const categoryHasGrades = category.has_grades === 1;
    setItemKind(category.item_kind);
    setStockUnit(category.stock_unit);
    setHasGrades(categoryHasGrades);
    setTracks({
      length: category.tracks_length === 1,
      width: category.tracks_width === 1,
      thickness: category.tracks_thickness === 1,
      color: category.tracks_color === 1,
      finish: category.tracks_finish === 1,
    });
    setDimensionUnit(category.dimension_unit);
    setVariants((current) => {
      const rows = categoryHasGrades
        ? (current.length > 1 ? current : [...current, emptyVariant()])
        : current.slice(0, 1);
      return rows.map((variant) => ({
        ...variant,
        gradeLabel: categoryHasGrades ? variant.gradeLabel : '',
        customAttributes: {},
      }));
    });
  }

  function updateVariant(index, key, value) {
    setVariants((current) => current.map((variant, position) => (
      position === index ? { ...variant, [key]: value } : variant
    )));
  }

  function toggleGrades(enabled) {
    setHasGrades(enabled);
    if (enabled && variants.length === 1) setVariants([{ ...variants[0], gradeLabel: '' }, { ...emptyVariant(), code: '', minStock: '0' }]);
    if (!enabled) setVariants((current) => [{ ...current[0], gradeLabel: '' }]);
  }

  function changeItemKind(value) {
    setItemKind(value);
    if (value === 'panel') setStockUnit('لوح');
    if (value === 'profile') setStockUnit('عود');
    if (value === 'consumable') setStockUnit('قطعة');
    if (value === 'panel') setTracks((current) => ({ ...current, length: true, width: true }));
    if (value === 'profile') setTracks((current) => ({ ...current, length: true }));
    if (value === 'consumable') setTracks({ length: false, width: false, thickness: false, color: false, finish: false });
  }

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    const form = new FormData(event.currentTarget);
    try {
      const normalizedVariants = variants.map((variant, index) => {
        const item = {
          code: variant.code.trim(),
          ...(hasGrades ? { gradeLabel: variant.gradeLabel.trim() } : {}),
          ...(variant.sku.trim() ? { sku: variant.sku.trim() } : {}),
          ...(variant.barcode.trim() ? { barcode: variant.barcode.trim() } : {}),
          ...(variant.specification.trim() ? { specification: variant.specification.trim() } : {}),
          minStock: Number(variant.minStock || 0),
          ...(tracks.length ? { length: variant.length } : {}),
          ...(tracks.width ? { width: variant.width } : {}),
          ...(tracks.thickness ? { thickness: variant.thickness } : {}),
          ...(tracks.color ? { color: variant.color.trim() } : {}),
          ...(tracks.finish ? { finish: variant.finish.trim() } : {}),
          customAttributes: Object.fromEntries((selectedCategory?.custom_fields ?? []).map((field) => [
            field.key,
            field.type === 'boolean'
              ? (variant.customAttributes?.[field.key] === '' || variant.customAttributes?.[field.key] === undefined
                ? '' : variant.customAttributes[field.key] === true || variant.customAttributes[field.key] === 'true')
              : variant.customAttributes?.[field.key] ?? '',
          ]).filter(([, value]) => value !== '')),
        };
        if (!item.code) throw new Error(`أدخل كود الدرجة/الصنف رقم ${index + 1}.`);
        if (hasGrades && !item.gradeLabel) throw new Error(`أدخل اسم الدرجة رقم ${index + 1}.`);
        if (tracks.length && !variant.length) throw new Error(`أدخل الطول للصنف رقم ${index + 1}.`);
        if (tracks.width && !variant.width) throw new Error(`أدخل العرض للصنف رقم ${index + 1}.`);
        if (tracks.thickness && !variant.thickness) throw new Error(`أدخل السمك للصنف رقم ${index + 1}.`);
        if (tracks.color && !item.color) throw new Error(`أدخل اللون للصنف رقم ${index + 1}.`);
        if (tracks.finish && !item.finish) throw new Error(`أدخل التشطيب للصنف رقم ${index + 1}.`);
        if (variant.referencePrice !== '') {
          if (!referencePriceListKey) throw new Error('اختر قائمة السعر المرجعي قبل إدخال الأسعار.');
          item.referencePriceCents = egpToCents(variant.referencePrice, { allowZero: true });
        }
        return item;
      });
      const response = await api.post('/api/warehouse/materials/catalogs', {
        name: String(form.get('name') ?? '').trim(),
        categoryId: Number(categoryId),
        category: selectedCategory?.name ?? 'مواد عامة',
        itemKind,
        stockUnit: stockUnit.trim(),
        hasGrades,
        tracksLength: tracks.length,
        tracksWidth: tracks.width,
        tracksThickness: tracks.thickness,
        tracksColor: tracks.color,
        tracksFinish: tracks.finish,
        dimensionUnit,
        ...(referencePriceListKey ? {
          referencePriceListKey,
          referencePriceEffectiveDate: form.get('referencePriceEffectiveDate'),
          referencePriceUnit: form.get('referencePriceUnit') || form.get('stockUnit'),
        } : {}),
        variants: normalizedVariants,
      });
      await onCreated(response);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <div className="madar-form-grid">
        <Input label="اسم المادة أو المجموعة *" name="name" required maxLength={200} placeholder="مثال: أكريليك أبيض صيني" />
        <Select label="الفئة *" value={categoryId} required onChange={(event) => chooseCategory(event.target.value)}>
          <option value="" disabled>اختر الفئة</option>
          {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
        </Select>
        <Select label="طبيعة الصنف *" value={itemKind} onChange={(event) => changeItemKind(event.target.value)}>
          <option value="panel">لوح/خامة مسطحة للقص</option>
          <option value="profile">قطاع أو خامة طولية</option>
          <option value="consumable">مستهلكات مثل المسامير واللزق</option>
          <option value="other">صنف آخر</option>
        </Select>
        {selectedCategory && <small className="madar-muted madar-form-full">الخصائص الافتراضية مأخوذة من «{selectedCategory.name}». يمكنك تخصيصها لهذه المجموعة قبل الحفظ.</small>}
        <Input label="وحدة الصرف من المخزن *" name="stockUnit" required maxLength={50} placeholder="لوح، قطعة، عبوة، كجم..." value={stockUnit} onChange={(event) => setStockUnit(event.target.value)} />
        <div className="madar-catalog-property-set">
          {checked('للخامة درجات متعددة', hasGrades, toggleGrades)}
          <small>كل درجة لها كود ورصيد وحركات مخزون مستقلة. الدرجة الجديدة تبدأ برصيد صفر.</small>
        </div>
        <div className="madar-form-full madar-catalog-property-set">
          <strong>الخصائص التي تتبعها هذه المجموعة</strong>
          <div className="madar-catalog-property-list">
            {checked('الطول', tracks.length, (value) => setTracks((current) => ({ ...current, length: value })), itemKind === 'panel' || itemKind === 'consumable')}
            {checked('العرض', tracks.width, (value) => setTracks((current) => ({ ...current, width: value })), itemKind === 'panel' || itemKind === 'consumable')}
            {checked('السمك', tracks.thickness, (value) => setTracks((current) => ({ ...current, thickness: value })), itemKind === 'consumable')}
            {checked('اللون', tracks.color, (value) => setTracks((current) => ({ ...current, color: value })), itemKind === 'consumable')}
            {checked('التشطيب', tracks.finish, (value) => setTracks((current) => ({ ...current, finish: value })), itemKind === 'consumable')}
          </div>
          <small>الأبعاد تُحفظ داخليًا بالملليمتر. وحدة العرض والإدخال تختارها هنا.</small>
        </div>
        {(tracks.length || tracks.width || tracks.thickness) && (
          <Select label="وحدة إدخال الأبعاد *" value={dimensionUnit} onChange={(event) => setDimensionUnit(event.target.value)}>
            <option value="mm">ملليمتر (مم)</option>
            <option value="cm">سنتيمتر (سم)</option>
            <option value="m">متر</option>
          </Select>
        )}
        {canViewFinancialDetails && <>
          <Select label="قائمة السعر المرجعي" value={referencePriceListKey} onChange={(event) => setReferencePriceListKey(event.target.value)}>
            <option value="">بدون سعر مرجعي</option>
            <option value="consumer">أسعار المستهلك</option>
            <option value="economic">أسعار اقتصادي</option>
            <option value="glass_alternative">بدائل الزجاج</option>
          </Select>
          {referencePriceListKey && <Input label="تاريخ السعر المرجعي" name="referencePriceEffectiveDate" type="date" required defaultValue={new Date().toISOString().slice(0, 10)} />}
          {referencePriceListKey && <Input label="السعر المرجعي محسوب على" name="referencePriceUnit" maxLength={40} placeholder="لوح كامل، قطعة..." defaultValue="لوح كامل" />}
        </>}
      </div>

      <section className="madar-catalog-variants" aria-label="درجات أو أصناف المجموعة">
        <div className="madar-section-head"><div><h3 className="madar-section-title">{hasGrades ? 'الدرجات' : 'بيانات الصنف'}</h3><small>كل صف هنا يمثل صنفًا له كود ورصيد مستقل.</small></div>
          {hasGrades && <Button variant="secondary" size="small" onClick={() => setVariants((current) => [...current, emptyVariant()])}>إضافة درجة</Button>}
        </div>
        {variants.map((variant, index) => (
          <fieldset className="madar-catalog-variant" key={index}>
            <legend>{hasGrades ? `درجة ${index + 1}` : 'الصنف'}</legend>
            <div className="madar-form-grid">
              {hasGrades && <Input label="اسم الدرجة *" required maxLength={80} value={variant.gradeLabel} onChange={(event) => updateVariant(index, 'gradeLabel', event.target.value)} placeholder="أولى، تجاري، ممتاز..." />}
              <Input label="كود الصنف *" required maxLength={64} value={variant.code} onChange={(event) => updateVariant(index, 'code', event.target.value)} placeholder="ACR-WHITE-G1" />
              <Input label="SKU" maxLength={64} value={variant.sku} onChange={(event) => updateVariant(index, 'sku', event.target.value)} />
              <Input label="باركود" maxLength={64} value={variant.barcode} onChange={(event) => updateVariant(index, 'barcode', event.target.value)} />
              {tracks.length && <Input label={`الطول (${dimensionUnit}) *`} type="number" min={dimensionStep(dimensionUnit, 'length')} step={dimensionStep(dimensionUnit, 'length')} required value={variant.length} onChange={(event) => updateVariant(index, 'length', event.target.value)} />}
              {tracks.width && <Input label={`العرض (${dimensionUnit}) *`} type="number" min={dimensionStep(dimensionUnit, 'width')} step={dimensionStep(dimensionUnit, 'width')} required value={variant.width} onChange={(event) => updateVariant(index, 'width', event.target.value)} />}
              {tracks.thickness && <Input label={`السمك (${dimensionUnit}) *`} type="number" min={dimensionStep(dimensionUnit, 'thickness')} step={dimensionStep(dimensionUnit, 'thickness')} required value={variant.thickness} onChange={(event) => updateVariant(index, 'thickness', event.target.value)} />}
              {tracks.color && <Input label="اللون *" required maxLength={80} value={variant.color} onChange={(event) => updateVariant(index, 'color', event.target.value)} />}
              {tracks.finish && <Input label="التشطيب *" required maxLength={80} value={variant.finish} onChange={(event) => updateVariant(index, 'finish', event.target.value)} />}
              {(selectedCategory?.custom_fields ?? []).map((field) => (
                field.type === 'boolean'
                  ? <Select key={field.key} label={`${field.label}${field.required ? ' *' : ''}`} value={variant.customAttributes?.[field.key] ?? ''} required={field.required} onChange={(event) => updateVariant(index, 'customAttributes', { ...(variant.customAttributes ?? {}), [field.key]: event.target.value })}><option value="">بدون تحديد</option><option value="true">نعم</option><option value="false">لا</option></Select>
                  : field.type === 'select'
                    ? <Select key={field.key} label={`${field.label}${field.required ? ' *' : ''}`} value={variant.customAttributes?.[field.key] ?? ''} required={field.required} onChange={(event) => updateVariant(index, 'customAttributes', { ...(variant.customAttributes ?? {}), [field.key]: event.target.value })}><option value="">اختر</option>{field.options.map((option) => <option key={option} value={option}>{option}</option>)}</Select>
                    : <Input key={field.key} label={`${field.label}${field.unit ? ` (${field.unit})` : ''}${field.required ? ' *' : ''}`} type={field.type === 'number' ? 'number' : 'text'} step={field.type === 'number' ? 'any' : undefined} value={variant.customAttributes?.[field.key] ?? ''} required={field.required} onChange={(event) => updateVariant(index, 'customAttributes', { ...(variant.customAttributes ?? {}), [field.key]: event.target.value })} />
              ))}
              <Input className="madar-form-full" label="مواصفة إضافية" maxLength={1000} value={variant.specification} onChange={(event) => updateVariant(index, 'specification', event.target.value)} placeholder={itemKind === 'profile' ? 'للقص: 20×20×2 مم؛ طول العود 6000 مم' : ''} hint={itemKind === 'profile' ? 'لقص القطاع، اكتب عرض المقطع × ارتفاعه × سمكه بالملليمتر. الطول يُقرأ من خانة الطول أعلاه.' : undefined} />
              <Input label="حد إعادة الطلب" type="number" min="0" step="1" value={variant.minStock} onChange={(event) => updateVariant(index, 'minStock', event.target.value)} />
              {canViewFinancialDetails && referencePriceListKey && <Input label="السعر المرجعي (جنيه)" type="text" inputMode="decimal" value={variant.referencePrice} onChange={(event) => updateVariant(index, 'referencePrice', event.target.value)} />}
            </div>
            {hasGrades && variants.length > 1 && <Button className="madar-catalog-remove-grade" variant="ghost" size="small" disabled={saving} onClick={() => setVariants((current) => current.filter((_, position) => position !== index))}>حذف الدرجة من النموذج</Button>}
          </fieldset>
        ))}
      </section>

      {error && <div className="madar-form-error"><Alert tone="error">{error}</Alert></div>}
      <p className="madar-catalog-note">الرصيد لكل درجة صفر عند التسجيل. أضف الكميات والتكلفة الفعلية من فاتورة الشراء أو حركة المخزون. وحدة المخزون مستقلة عن وحدة قياس الأبعاد، ولا يوجد تحويل تلقائي بينها.</p>
      <div className="madar-form-actions"><Button variant="secondary" disabled={saving} onClick={onCancel}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ مجموعة المادة'}</Button></div>
    </form>
  );
}

