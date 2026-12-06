import { useState } from 'react';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage } from '../../lib/format.js';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

function dimensionStep(unit, field) {
  if (field === 'thickness') return unit === 'mm' ? '0.001' : unit === 'cm' ? '0.0001' : '0.000001';
  return unit === 'mm' ? '1' : unit === 'cm' ? '0.1' : '0.001';
}

export default function MaterialGradeForm({ catalog, canViewFinancialDetails, onCancel, onCreated }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const hasPriceList = canViewFinancialDetails;

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    const form = new FormData(event.currentTarget);
    try {
      const price = form.get('referencePrice');
      const listKey = form.get('referencePriceListKey') || '';
      await api.post(`/api/warehouse/materials/catalogs/${catalog.id}/grades`, {
        gradeLabel: form.get('gradeLabel'),
        code: form.get('code'),
        sku: form.get('sku') || undefined,
        barcode: form.get('barcode') || undefined,
        specification: form.get('specification') || undefined,
        minStock: Number(form.get('minStock') || 0),
        customAttributes: Object.fromEntries((catalog.custom_field_definitions ?? []).map((field) => {
          const value = form.get(field.key);
          return [field.key, field.type === 'boolean'
            ? (value === '' || value === null ? '' : value === 'true')
            : value ?? ''];
        }).filter(([, value]) => value !== '')),
        ...(catalog.tracks_length ? { length: form.get('length') } : {}),
        ...(catalog.tracks_width ? { width: form.get('width') } : {}),
        ...(catalog.tracks_thickness ? { thickness: form.get('thickness') } : {}),
        ...(catalog.tracks_color ? { color: form.get('color') } : {}),
        ...(catalog.tracks_finish ? { finish: form.get('finish') } : {}),
        ...(listKey ? {
          referencePriceListKey: listKey,
          referencePriceEffectiveDate: form.get('referencePriceEffectiveDate'),
          referencePriceUnit: form.get('referencePriceUnit') || catalog.stock_unit,
          ...(price === '' ? {} : { referencePriceCents: egpToCents(price, { allowZero: true }) }),
        } : {}),
      });
      await onCreated();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  const dimensionUnit = catalog.dimension_unit || 'mm';
  return (
    <form onSubmit={submit}>
      <div className="madar-form-grid">
        <Input label="اسم الدرجة *" name="gradeLabel" required maxLength={80} placeholder="ثانية، تجاري، ممتاز..." />
        <Input label="كود الصنف *" name="code" required maxLength={64} placeholder="ACR-WHITE-G2" />
        <Input label="SKU" name="sku" maxLength={64} />
        <Input label="باركود" name="barcode" maxLength={64} />
        {catalog.tracks_length === 1 && <Input label={`الطول (${dimensionUnit}) *`} name="length" type="number" min={dimensionStep(dimensionUnit, 'length')} step={dimensionStep(dimensionUnit, 'length')} required />}
        {catalog.tracks_width === 1 && <Input label={`العرض (${dimensionUnit}) *`} name="width" type="number" min={dimensionStep(dimensionUnit, 'width')} step={dimensionStep(dimensionUnit, 'width')} required />}
        {catalog.tracks_thickness === 1 && <Input label={`السمك (${dimensionUnit}) *`} name="thickness" type="number" min={dimensionStep(dimensionUnit, 'thickness')} step={dimensionStep(dimensionUnit, 'thickness')} required />}
        {catalog.tracks_color === 1 && <Input label="اللون *" name="color" required maxLength={80} />}
        {catalog.tracks_finish === 1 && <Input label="التشطيب *" name="finish" required maxLength={80} />}
        {(catalog.custom_field_definitions ?? []).map((field) => (
          field.type === 'boolean'
            ? <Select key={field.key} label={`${field.label}${field.required ? ' *' : ''}`} name={field.key} required={field.required} defaultValue=""><option value="">بدون تحديد</option><option value="true">نعم</option><option value="false">لا</option></Select>
            : field.type === 'select'
              ? <Select key={field.key} label={`${field.label}${field.required ? ' *' : ''}`} name={field.key} required={field.required} defaultValue=""><option value="">اختر</option>{field.options.map((option) => <option key={option} value={option}>{option}</option>)}</Select>
              : <Input key={field.key} label={`${field.label}${field.unit ? ` (${field.unit})` : ''}${field.required ? ' *' : ''}`} name={field.key} type={field.type === 'number' ? 'number' : 'text'} step={field.type === 'number' ? 'any' : undefined} required={field.required} maxLength={field.type === 'text' ? 500 : undefined} />
        ))}
        <Input className="madar-form-full" label="مواصفة إضافية" name="specification" maxLength={1000} placeholder={catalog.item_kind === 'profile' ? 'للقص: 20×20×2 مم؛ طول العود 6000 مم' : ''} hint={catalog.item_kind === 'profile' ? 'لقص القطاع، اكتب عرض المقطع × ارتفاعه × سمكه بالملليمتر.' : undefined} />
        <Input label="حد إعادة الطلب" name="minStock" type="number" min="0" step="1" defaultValue="0" />
        {hasPriceList && <Select label="قائمة السعر المرجعي" name="referencePriceListKey" defaultValue="">
          <option value="">بدون سعر مرجعي</option><option value="consumer">أسعار المستهلك</option>
          <option value="economic">أسعار اقتصادي</option><option value="glass_alternative">بدائل الزجاج</option>
        </Select>}
        {hasPriceList && <Input label="السعر المرجعي (جنيه)" name="referencePrice" type="text" inputMode="decimal" />}
        {hasPriceList && <Input label="تاريخ السعر المرجعي" name="referencePriceEffectiveDate" type="date" defaultValue={new Date().toISOString().slice(0, 10)} />}
        {hasPriceList && <Input label="وحدة السعر" name="referencePriceUnit" maxLength={40} defaultValue={catalog.stock_unit} />}
      </div>
      {error && <div className="madar-form-error"><Alert tone="error">{error}</Alert></div>}
      <p className="madar-catalog-note">يُنشأ رصيد الدرجة صفرًا. سجّل الاستلام والتكلفة من المشتريات أو حركة المخزون.</p>
      <div className="madar-form-actions"><Button variant="secondary" disabled={saving} onClick={onCancel}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'إضافة الدرجة'}</Button></div>
    </form>
  );
}
