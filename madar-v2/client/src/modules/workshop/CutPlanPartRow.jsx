import Button from '../../components/ui/Button.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';
import { formatMoney } from '../../lib/format.js';

export function displayDimensionFromMm(value, unit) {
  if (value === '' || value == null) return '';
  const displayValue = Number(value) / (unit === 'cm' ? 10 : 1);
  return Number.isInteger(displayValue) ? String(displayValue) : String(Number(displayValue.toFixed(1)));
}

export function profileDimensions(material) {
  const isProfile = String(material.item_kind ?? material.type ?? '').toLowerCase() === 'profile'
    || String(material.family ?? '').toLowerCase() === 'profile';
  if (!isProfile) return null;
  const spec = String(material.specification ?? '');
  const match = /([0-9]+(?:\.[0-9]+)?)\s*[×xX]\s*([0-9]+(?:\.[0-9]+)?)\s*[×xX]\s*([0-9]+(?:\.[0-9]+)?)\s*مم(?:\s*[؛;]\s*طول العود\s*([0-9]+(?:\.[0-9]+)?)\s*مم)?/u.exec(spec);
  if (!match) return null;
  const lengthMm = material.dimensions?.heightMm ?? (match[4] ? Number(match[4]) : null);
  if (!lengthMm) return null;
  return {
    sectionWidthMm: Number(match[1]),
    sectionHeightMm: Number(match[2]),
    thicknessMicrons: Math.round(Number(match[3]) * 1000),
    lengthMm: Number(lengthMm),
  };
}

export function materialDimensionsLabel(material, unit) {
  const dimensions = material?.dimensions ?? {};
  const profile = profileDimensions(material ?? {});
  if (profile) {
    return `مقطع ${profile.sectionWidthMm}×${profile.sectionHeightMm} مم · طول العود ${displayDimensionFromMm(profile.lengthMm, unit)} ${unit === 'cm' ? 'سم' : 'مم'}`;
  }
  if (dimensions.widthMm && dimensions.heightMm) {
    return `${displayDimensionFromMm(dimensions.widthMm, unit)}×${displayDimensionFromMm(dimensions.heightMm, unit)} ${unit === 'cm' ? 'سم' : 'مم'}`;
  }
  return 'مقاس غير مسجل';
}

export function costForMaterial(material) {
  const weightedAverage = Number(material?.weighted_average_cost_cents ?? 0);
  const unitCost = Number(material?.unit_cost_cents ?? 0);
  const value = weightedAverage > 0 ? weightedAverage : unitCost;
  return value > 0 ? value : null;
}

function referencePriceSummary(material) {
  const listLabels = { consumer: 'المستهلك', economic: 'اقتصادي', glass_alternative: 'بدائل الزجاج' };
  return (material.reference_prices ?? []).map((reference) => ({
    label: `${listLabels[reference.list_key] ?? reference.list_key} · ${reference.effective_date}`,
    unit: reference.price_unit || 'لوح كامل',
    grades: [reference.grade_1_price_cents, reference.grade_2_price_cents, reference.grade_3_price_cents],
  }));
}

function MaterialDetailsSection({
  index,
  part,
  material,
  profile,
  dimensionUnit,
  canViewFinance,
  onUpdatePart,
}) {
  const materialFixed = material.face_orientation === 'fixed';
  const availableStock = material.stock == null
    ? null : Math.max(0, Number(material.stock) - Number(material.reserved_stock ?? 0));
  const actualCost = costForMaterial(material);
  const references = referencePriceSummary(material);

  function copySheetDimensions() {
    onUpdatePart(index, 'widthMm', displayDimensionFromMm(material.dimensions.widthMm, dimensionUnit));
    onUpdatePart(index, 'heightMm', displayDimensionFromMm(material.dimensions.heightMm, dimensionUnit));
  }

  return (
    <div className="madar-cut-part-details">
      <Input label="السمك (مم)" type="number" min="0" step="0.1" value={part.thicknessMm}
        onChange={(event) => onUpdatePart(index, 'thicknessMm', event.target.value)} />
      <Input label="اللون" value={part.color}
        onChange={(event) => onUpdatePart(index, 'color', event.target.value)} />
      <Input label="التشطيب" value={part.finish}
        onChange={(event) => onUpdatePart(index, 'finish', event.target.value)} />
      {!profile && (
        <Select label="اتجاه القطعة" value={materialFixed ? 'fixed' : part.faceOrientation}
          disabled={materialFixed} onChange={(event) => onUpdatePart(index, 'faceOrientation', event.target.value)}>
          <option value="none">يمكن تدويرها</option>
          <option value="fixed">اتجاه ثابت</option>
        </Select>
      )}
      {materialFixed && <div className="madar-small madar-alert madar-alert-warning">اللف ممنوع: اتجاه الخامة ثابت حسب بطاقة المخزون.</div>}
      <div className="madar-cut-material-summary">
        <strong>مقاس الخامة المسجل: {materialDimensionsLabel(material, dimensionUnit)}</strong>
        {!profile && (
          <Button size="small" variant="secondary" onClick={copySheetDimensions}>
            نسخ مقاس اللوح لأبعاد القطعة
          </Button>
        )}
        <span>الرصيد المتاح: {availableStock == null ? 'غير متاح' : `${availableStock} ${material.unit}`}</span>
        {canViewFinance && <span>تكلفة المخزون الفعلية: {actualCost == null ? 'غير مسجلة' : `${formatMoney(actualCost)} / ${material.unit}`}</span>}
        {canViewFinance && references.map((reference) => (
          <span key={reference.label}>
            سعر مرجعي ({reference.label} · {reference.unit}): {reference.grades.map((price, gradeIndex) => `الدرجة ${['الأولى', 'الثانية', 'الثالثة'][gradeIndex]} ${price == null ? '—' : formatMoney(price)}`).join(' · ')}
          </span>
        ))}
      </div>
    </div>
  );
}

export default function CutPlanPartRow({
  index,
  part,
  material,
  selectableMaterials,
  dimensionUnit,
  canViewFinance,
  canRemove,
  onUpdatePart,
  onRemove,
}) {
  const profile = material ? profileDimensions(material) : null;
  const unitLabel = dimensionUnit === 'cm' ? 'سم' : 'مم';
  const dimStep = dimensionUnit === 'cm' ? '0.1' : '1';

  return (
    <div className="madar-cut-plan-part-row">
      <Input className="madar-cut-part-name" label="اسم القطعة" value={part.name}
        onChange={(event) => onUpdatePart(index, 'name', event.target.value)} />
      <Select className="madar-cut-part-material" label="الصنف / الخامة" value={part.materialCode}
        onChange={(event) => onUpdatePart(index, 'materialCode', event.target.value)}>
        <option value="">اختر الصنف...</option>
        {selectableMaterials.map((option) => {
          const available = option.stock == null
            ? 'الرصيد غير متاح'
            : `متاح ${Math.max(0, Number(option.stock) - Number(option.reserved_stock ?? 0))} ${option.unit}`;
          const reserved = option.reserved_stock == null ? '' : ` · محجوز ${option.reserved_stock} ${option.unit}`;
          const unitCost = option.weighted_average_cost_cents ?? option.unit_cost_cents;
          const price = canViewFinance ? ` · ${unitCost == null ? 'سعر غير مسجل' : formatMoney(unitCost)}` : '';
          const grade = option.grade_label ? ` · ${option.grade_label}` : '';
          return (
            <option key={option.id} value={option.code} title={`${option.catalog_name || option.name}${grade} · SKU ${option.sku || option.code}`}>
              {option.catalog_name || option.name}{grade} · SKU {option.sku || option.code} · {materialDimensionsLabel(option, dimensionUnit)} · {available}{reserved}{price}
            </option>
          );
        })}
      </Select>
      <Input label="العدد" type="number" min="1" step="1" value={part.quantity}
        onChange={(event) => onUpdatePart(index, 'quantity', event.target.value)} />
      <Button className="madar-cut-part-remove" variant="ghost" icon="trash" iconOnly aria-label={`حذف بند ${index + 1}`}
        disabled={!canRemove} onClick={() => onRemove(index)} />
      {profile ? (
        <Input className="madar-cut-part-length" label={`طول القطعة (${unitLabel})`}
          type="number" min={dimensionUnit === 'cm' ? '0.1' : '1'} step={dimStep} value={part.lengthMm}
          onChange={(event) => onUpdatePart(index, 'lengthMm', event.target.value)} />
      ) : (
        <>
          <Input className="madar-cut-part-length" label={`طول القطعة (${unitLabel})`}
            type="number" min="0.1" step={dimStep} value={part.widthMm}
            onChange={(event) => onUpdatePart(index, 'widthMm', event.target.value)} />
          <Input label={`عرض القطعة (${unitLabel})`}
            type="number" min="0.1" step={dimStep} value={part.heightMm}
            onChange={(event) => onUpdatePart(index, 'heightMm', event.target.value)} />
        </>
      )}
      {material && (
        <MaterialDetailsSection
          index={index}
          part={part}
          material={material}
          profile={profile}
          dimensionUnit={dimensionUnit}
          canViewFinance={canViewFinance}
          onUpdatePart={onUpdatePart}
        />
      )}
    </div>
  );
}
