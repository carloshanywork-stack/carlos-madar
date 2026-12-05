import { useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

function emptyPart() {
  return { name: '', materialCode: '', widthMm: '', heightMm: '', lengthMm: '', quantity: '1', thicknessMm: '', color: '', finish: '' };
}

const JOB_TEMPLATES = [
  { code: 'acrylic-sign', version: 1, label: 'لافتة أكريليك', family: 'sheet' },
  { code: 'steel-frame', version: 1, label: 'هيكل حديد', family: 'profile' },
  { code: 'mixed', version: 1, label: 'شغل مختلط', family: 'mixed' },
  { code: 'free', version: 1, label: 'قالب حر', family: 'free' },
];

function profileDimensions(material) {
  if (String(material.family ?? '').toLowerCase() !== 'profile') return null;
  const spec = String(material.specification ?? '');
  const match = /([0-9]+(?:\.[0-9]+)?)\s*[×xX]\s*([0-9]+(?:\.[0-9]+)?)\s*[×xX]\s*([0-9]+(?:\.[0-9]+)?)\s*مم\s*[؛;]\s*طول العود\s*([0-9]+(?:\.[0-9]+)?)\s*مم/u.exec(spec);
  if (!match) return null;
  return {
    sectionWidthMm: Number(match[1]),
    sectionHeightMm: Number(match[2]),
    thicknessMicrons: Math.round(Number(match[3]) * 1000),
    lengthMm: Number(match[4]),
  };
}

function offcutDimensionsMm(dimensions) {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*[×xX*]\s*([0-9]+(?:\.[0-9]+)?)\s*([\p{L}]+)\s*$/u.exec(String(dimensions ?? ''));
  if (!match) return null;
  const unit = match[3].toLowerCase();
  const scale = ['mm', 'مم'].includes(unit) ? 1
    : ['cm', 'سم'].includes(unit) ? 10
      : ['m', 'meter', 'meters', 'م', 'متر'].includes(unit) ? 1000 : null;
  if (!scale) return null;
  const widthMm = Number(match[1]) * scale;
  const heightMm = Number(match[2]) * scale;
  if (![widthMm, heightMm].every((value) => Number.isSafeInteger(value) && value > 0)) return null;
  return { widthMm, heightMm };
}

function catalogEntry(material) {
  const dimensions = material.dimensions ?? {};
  const profile = profileDimensions(material);
  const availableStock = material.stock == null
    ? null : Math.max(0, Number(material.stock) - Number(material.reserved_stock ?? 0));
  return {
    code: material.code,
    name: material.name,
    family: material.family ?? null,
    materialType: material.type ?? null,
    color: material.color ?? null,
    finish: material.finish ?? null,
    thicknessMicrons: dimensions.thicknessMicrons ?? (dimensions.thicknessMm == null ? null : Math.round(dimensions.thicknessMm * 1000)),
    dimensions: dimensions.widthMm && dimensions.heightMm
      ? { widthMm: dimensions.widthMm, heightMm: dimensions.heightMm }
      : undefined,
    ...(profile ? { profile } : {}),
    weightedAverageCostCents: material.weighted_average_cost_cents ?? material.unit_cost_cents ?? null,
    stock: availableStock,
  };
}

export default function CutPlanPreviewModal({ open, onClose, materials = [], canViewFinance = false, onUsePlan }) {
  const { data: offcutsData } = useApi('/api/warehouse/offcuts', { enabled: open });
  const offcuts = Array.isArray(offcutsData) ? offcutsData : [];
  const selectableMaterials = useMemo(() => materials.filter((material) => (
    material.dimensions?.widthMm && material.dimensions?.heightMm
  ) || profileDimensions(material)), [materials]);
  const materialByCode = useMemo(() => new Map(selectableMaterials.map((material) => [material.code, material])), [selectableMaterials]);
  const [kerfMm, setKerfMm] = useState('3');
  const [rotationAllowed, setRotationAllowed] = useState('no');
  const [parts, setParts] = useState([emptyPart()]);
  const [templateCode, setTemplateCode] = useState('free');
  const [selectedOffcutIds, setSelectedOffcutIds] = useState([]);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || parts.some((part) => part.materialCode)) return;
    const first = selectableMaterials.find((material) => material.family !== 'profile') ?? selectableMaterials[0];
    if (first) setParts([{ ...emptyPart(), materialCode: first.code, name: first.name,
      thicknessMm: first.dimensions?.thicknessMm ?? (profileDimensions(first)?.thicknessMicrons / 1000 || ''),
      color: first.color ?? '', finish: first.finish ?? '' }]);
  }, [open, parts, selectableMaterials]);

  function updatePart(index, field, value) {
    setParts((current) => current.map((part, position) => {
      if (position !== index) return part;
      if (field !== 'materialCode') return { ...part, [field]: value };
      const material = materialByCode.get(value);
      const profile = material ? profileDimensions(material) : null;
      return {
        ...part,
        materialCode: value,
        name: part.name || material?.name || '',
        thicknessMm: material?.dimensions?.thicknessMm ?? (profile ? profile.thicknessMicrons / 1000 : ''),
        color: material?.color ?? '',
        finish: material?.finish ?? '',
      };
    }));
  }

  function applyTemplate(code) {
    setTemplateCode(code);
    const template = JOB_TEMPLATES.find((entry) => entry.code === code) ?? JOB_TEMPLATES.at(-1);
    const sheets = selectableMaterials.filter((material) => !profileDimensions(material));
    const profiles = selectableMaterials.filter((material) => profileDimensions(material));
    const acrylic = sheets.find((material) => /acrylic|أكريليك|اكريليك/i.test(`${material.code} ${material.name} ${material.type ?? ''}`)) ?? sheets[0];
    const steel = profiles.find((material) => /steel|حديد|iron/i.test(`${material.code} ${material.name}`)) ?? profiles[0];
    const suggested = template.family === 'sheet' ? [{ material: acrylic, name: 'لوحة أكريليك' }]
      : template.family === 'profile' ? [{ material: steel, name: 'قطاع الهيكل' }]
        : template.family === 'mixed' ? [{ material: acrylic, name: 'لوحة أكريليك' }, { material: steel, name: 'قطاع الهيكل' }]
          : [{ material: null, name: '' }];
    setParts(suggested.map(({ material, name }) => ({
      ...emptyPart(),
      materialCode: material?.code ?? '',
      name: material?.name ? `${name} — ${material.name}` : name,
      thicknessMm: material?.dimensions?.thicknessMm ?? (material ? profileDimensions(material)?.thicknessMicrons / 1000 : ''),
      color: material?.color ?? '',
      finish: material?.finish ?? '',
    })));
    setSelectedOffcutIds([]);
    setPreview(null);
  }

  function buildInputs() {
    const used = new Map();
    const itemLines = [];
    const profileLines = [];
    parts.forEach((part, index) => {
      if (!part.materialCode) return;
      const material = materialByCode.get(part.materialCode);
      if (!material) throw new Error('اختر صنفًا موجودًا في كتالوج المخزن.');
      used.set(material.code, material);
      const quantity = Number(part.quantity);
      if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('عدد القطع يجب أن يكون عددًا صحيحًا موجبًا.');
      const profile = profileDimensions(material);
      if (profile) {
        const lengthMm = Number(part.lengthMm);
        if (!Number.isSafeInteger(lengthMm) || lengthMm < 1) throw new Error('أدخل طول قص صحيحًا للقطاع.');
        profileLines.push({ code: material.code, sku: material.code, name: part.name || material.name, lengthMm, quantity, lineOrder: index + 1,
          color: part.color || material.color || '', finish: part.finish || material.finish || '',
          profile: { ...profile, thicknessMicrons: part.thicknessMm !== '' ? Math.round(Number(part.thicknessMm) * 1000) : profile.thicknessMicrons } });
      } else {
        const widthMm = Number(part.widthMm);
        const heightMm = Number(part.heightMm);
        if (![widthMm, heightMm].every((value) => Number.isSafeInteger(value) && value > 0)) {
          throw new Error('أدخل طولًا وعرضًا صحيحين للمجموعة.');
        }
        itemLines.push({
          lineOrder: index + 1,
          quantity,
          part: {
            code: material.code,
            sku: material.code,
            name: part.name || material.name,
            widthMm,
            heightMm,
            family: material.family ?? '',
            materialType: material.type ?? '',
            thicknessMicrons: part.thicknessMm !== '' ? Math.round(Number(part.thicknessMm) * 1000) : catalogEntry(material).thicknessMicrons ?? 0,
            color: part.color || material.color || '',
            finish: part.finish || material.finish || '',
            faceOrientation: 'none',
          },
        });
      }
    });
    if (!itemLines.length && !profileLines.length) throw new Error('أدخل مجموعة قص واحدة على الأقل.');

    const sheetSources = [...used.values()].filter((material) => !profileDimensions(material)).map((material) => ({
      code: material.code,
      kind: 'sheet',
      dimensions: { widthMm: material.dimensions.widthMm, heightMm: material.dimensions.heightMm },
      availableQuantity: Math.max(0, Number(material.stock ?? 0) - Number(material.reserved_stock ?? 0)),
      unitValueCents: material.weighted_average_cost_cents ?? material.unit_cost_cents ?? null,
    }));
    const selectedOffcuts = offcuts.filter((offcut) => selectedOffcutIds.includes(Number(offcut.id)));
    for (const offcut of selectedOffcuts) {
      const dimensions = Number(offcut.width_mm) > 0 && Number(offcut.length_mm) > 0
        ? { widthMm: Number(offcut.width_mm), heightMm: Number(offcut.length_mm) }
        : offcutDimensionsMm(offcut.dimensions);
      if (!dimensions) throw new Error(`مقاس الباقي ${offcut.name} غير واضح بوحدة قياس؛ لم يُضمّن في الخطة.`);
      if (!used.has(offcut.material_code)) throw new Error(`اختر الصنف ${offcut.material_code} قبل استخدام باقيه.`);
      sheetSources.push({
        code: offcut.material_code,
        kind: 'remnant',
        sourceId: Number(offcut.id),
        barcode: `OFFCUT-${offcut.id}`,
        tagCode: offcut.tag_code,
        materialKind: offcut.material_kind,
        dimensions,
        snapshotDimensions: offcut.dimensions,
        availableQuantity: Number(offcut.available_quantity ?? offcut.quantity),
        unitValueCents: offcut.unit_cost_cents,
        priceReason: offcut.valuation_reason ?? undefined,
        valuationReason: offcut.valuation_reason ?? undefined,
        sourceWorkshopOrderId: offcut.origin_workshop_order_id ?? null,
        sourceWorkshopOrderCode: offcut.origin_workshop_order_code ?? null,
        thicknessMicrons: materialByCode.get(offcut.material_code)?.dimensions?.thicknessMicrons
          ?? (materialByCode.get(offcut.material_code)?.dimensions?.thicknessMm == null
            ? undefined : Math.round(materialByCode.get(offcut.material_code).dimensions.thicknessMm * 1000)),
        color: materialByCode.get(offcut.material_code)?.color ?? null,
      });
    }
    const profileSources = [...used.values()].filter((material) => profileDimensions(material)).map((material) => ({
      code: material.code,
      sourceType: 'stock',
      sourceId: material.id,
      profile: profileDimensions(material),
      color: material.color ?? null,
      finish: material.finish ?? null,
      lengthMm: profileDimensions(material).lengthMm,
      availableQuantity: Math.max(0, Number(material.stock ?? 0) - Number(material.reserved_stock ?? 0)),
      unitValueCents: material.weighted_average_cost_cents ?? material.unit_cost_cents ?? null,
    }));
    const selectedCatalog = [...used.values()].map(catalogEntry);
    return {
      templateSnapshot: {
        code: templateCode,
        version: JOB_TEMPLATES.find((entry) => entry.code === templateCode)?.version ?? 1,
        label: JOB_TEMPLATES.find((entry) => entry.code === templateCode)?.label ?? 'قالب حر',
      },
      catalogSnapshot: {
        cutting: { kerfMm: Number(kerfMm) || 0, rotationAllowed: rotationAllowed === 'yes' },
        materials: selectedCatalog,
      },
      stockSnapshot: { sources: sheetSources, profiles: profileSources },
      itemLines,
      profileLines,
      rateSnapshot: {},
      taxPolicySnapshot: { taxMode: 'exclusive' },
    };
  }

  async function runPreview() {
    setBusy(true);
    setError('');
    setPreview(null);
    try {
      const inputs = buildInputs();
      const result = await api.post('/api/workshop/cut-plan/preview', inputs);
      setPreview({ inputs, result });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  function usePlan() {
    if (!preview) return;
    onUsePlan?.(preview.inputs);
    onClose?.();
  }

  const plan = preview?.result;
  const selectedSheetCodes = new Set(parts.map((part) => materialByCode.get(part.materialCode))
    .filter((material) => material && !profileDimensions(material)).map((material) => material.code));
  const compatibleOffcuts = offcuts.filter((offcut) => selectedSheetCodes.has(offcut.material_code));
  const usableOffcuts = compatibleOffcuts.filter((offcut) => offcut.valuation_status === 'documented'
    && offcut.material_kind === 'sheet' && Number(offcut.available_quantity ?? offcut.quantity) > 0);
  const reviewOffcuts = compatibleOffcuts.filter((offcut) => offcut.valuation_status !== 'documented'
    || offcut.material_kind === 'unknown');

  return (
    <Modal open={open} title="معاينة خطة القص (قراءة فقط)" onClose={onClose} wide>
      <div className="madar-stack">
        {error && <div className="madar-alert madar-alert-error">{error}</div>}
        <div className="madar-cut-plan-note">
          المعاينة لا تحجز ولا تصرف ولا تنشئ فواتير. تُجمَّد المدخلات مع عرض السعر؛ وتُحسب القطاعات طولياً مع kerf وطول العود.
        </div>

        {!selectableMaterials.length && (
          <div className="madar-alert madar-alert-warning">لا توجد خامات ذات مقاس موثق في الكتالوج. لا تُخمّن الأبعاد القديمة.</div>
        )}

        <div className="madar-cut-plan-controls">
          <Select label="قالب الشغل" value={templateCode} onChange={(event) => applyTemplate(event.target.value)}>
            {JOB_TEMPLATES.map((template) => <option key={template.code} value={template.code}>{template.label} — إصدار {template.version}</option>)}
          </Select>
          <Input label="عرض القطع (Kerf مم)" type="number" min="0" value={kerfMm} onChange={(event) => setKerfMm(event.target.value)} />
          <Select label="السماح بالدوران" value={rotationAllowed} onChange={(event) => setRotationAllowed(event.target.value)}>
            <option value="no">بدون دوران</option>
            <option value="yes">دوران مسموح</option>
          </Select>
        </div>

        <div style={{ display: 'grid', gap: 8 }}>
          {parts.map((part, index) => {
            const material = materialByCode.get(part.materialCode);
            const profile = material ? profileDimensions(material) : null;
            return (
              <div key={index} className="madar-cut-plan-part-row">
                <Input label={index === 0 ? 'اسم القطعة' : undefined} value={part.name}
                  onChange={(event) => updatePart(index, 'name', event.target.value)} />
                <Select label={index === 0 ? 'الصنف / الخامة' : undefined} value={part.materialCode}
                  onChange={(event) => updatePart(index, 'materialCode', event.target.value)}>
                  <option value="">اختر الصنف...</option>
                  {selectableMaterials.map((option) => {
                    const available = option.stock == null
                      ? 'الرصيد غير متاح'
                      : `متاح ${Math.max(0, Number(option.stock) - Number(option.reserved_stock ?? 0))} ${option.unit}`;
                    const reserved = option.reserved_stock == null ? '' : ` · محجوز ${option.reserved_stock} ${option.unit}`;
                    const unitCost = option.weighted_average_cost_cents ?? option.unit_cost_cents;
                    const price = canViewFinance
                      ? ` · ${unitCost == null ? 'سعر غير مسجل' : formatMoney(unitCost)}`
                      : '';
                    return <option key={option.id} value={option.code}>{option.name} ({option.code}) · {available}{reserved}{price}</option>;
                  })}
                </Select>
                {profile ? (
                  <Input label={index === 0 ? `طول القص (مم) — مقطع ${profile.sectionWidthMm}×${profile.sectionHeightMm}×${profile.thicknessMicrons / 1000}` : undefined}
                    type="number" min="1" value={part.lengthMm} onChange={(event) => updatePart(index, 'lengthMm', event.target.value)} />
                ) : (
                  <>
                    <Input label={index === 0 ? 'الطول (مم)' : undefined} type="number" min="1" value={part.widthMm}
                      onChange={(event) => updatePart(index, 'widthMm', event.target.value)} />
                    <Input label={index === 0 ? 'العرض (مم)' : undefined} type="number" min="1" value={part.heightMm}
                      onChange={(event) => updatePart(index, 'heightMm', event.target.value)} />
                  </>
                )}
                <Input label={index === 0 ? 'العدد' : undefined} type="number" min="1" value={part.quantity}
                  onChange={(event) => updatePart(index, 'quantity', event.target.value)} />
                {material && <>
                  <Input label={index === 0 ? 'السمك (مم)' : undefined} type="number" min="0" step="0.1" value={part.thicknessMm}
                    onChange={(event) => updatePart(index, 'thicknessMm', event.target.value)} />
                  <Input label={index === 0 ? 'اللون' : undefined} value={part.color}
                    onChange={(event) => updatePart(index, 'color', event.target.value)} />
                  <Input label={index === 0 ? 'التشطيب' : undefined} value={part.finish}
                    onChange={(event) => updatePart(index, 'finish', event.target.value)} />
                </>}
                <Button variant="ghost" icon="trash" iconOnly aria-label="حذف المجموعة" disabled={parts.length === 1}
                  onClick={() => setParts((current) => current.filter((_, position) => position !== index))} />
              </div>
            );
          })}
          <div><Button variant="secondary" size="small" onClick={() => setParts((current) => [...current, emptyPart()])}>إضافة مجموعة قطع</Button></div>
        </div>

        {usableOffcuts.length > 0 && (
          <fieldset className="madar-cut-plan-offcuts">
            <legend>استخدم من البواقي المختارة</legend>
            {usableOffcuts.map((offcut) => {
              const dimensions = Number(offcut.width_mm) > 0 && Number(offcut.length_mm) > 0
                ? { widthMm: Number(offcut.width_mm), heightMm: Number(offcut.length_mm) }
                : offcutDimensionsMm(offcut.dimensions);
              return (
                <label key={offcut.id} className="madar-cut-plan-offcut-row">
                  <input type="checkbox" checked={selectedOffcutIds.includes(Number(offcut.id))}
                    onChange={(event) => setSelectedOffcutIds((current) => event.target.checked
                      ? [...current, Number(offcut.id)] : current.filter((id) => id !== Number(offcut.id)))} />
                  <span>{offcut.tag_code} · {offcut.name} ({offcut.material_code}) — {dimensions ? `${dimensions.widthMm}×${dimensions.heightMm} مم` : `${offcut.dimensions}؛ المقاس غير مؤكد`}</span>
                  <span>{offcut.available_quantity ?? offcut.quantity} {offcut.unit}{canViewFinance && <> — دفتري {formatMoney(offcut.unit_cost_cents)}</>}</span>
                </label>
              );
            })}
          </fieldset>
        )}
        {reviewOffcuts.length > 0 && <div className="madar-alert madar-alert-warning">
          {reviewOffcuts.length} باقيًا متوافقًا يحتاج مراجعة هندسية أو تقييمًا موثقًا؛ لا يدخل المطابقة التلقائية.
        </div>}

        {plan && (
          <div className="madar-cut-plan-result">
            <div style={{ fontWeight: 700, marginBottom: 6 }}>نتيجة خطة الألواح — إصدار {plan.algorithmVersion}</div>
            <div>القطع الموزعة: {plan.cutPlan?.placements?.length ?? 0} — الألواح: {plan.cutPlan?.sources?.length ?? 0}</div>
            <div>البواقي: {(plan.cutPlan?.sources ?? []).reduce((total, source) => total + (source.remnants?.length ?? 0), 0)} — الهالك: {(plan.cutPlan?.sources ?? []).reduce((total, source) => total + (source.scrap?.length ?? 0), 0)}</div>
            {plan.shortages?.length > 0 && <div className="madar-alert madar-alert-warning">قطع أو خامات ناقصة: {plan.shortages.map((shortage) => shortage.code).join('، ')}</div>}
            {plan.blockers?.length > 0 && <div className="madar-alert madar-alert-error">موانع: {plan.blockers.map((blocker) => blocker.code).join('، ')}</div>}
            {preview.inputs.profileLines.length > 0 && <div>القطاعات ستظهر بخطة القص الطولي عند حساب السعر.</div>}
            {canViewFinance && <div className="madar-cut-plan-breakdown">تكلفة المعاينة: {formatMoney(plan.breakdown?.costCents)}</div>}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="secondary" onClick={runPreview} disabled={busy || !selectableMaterials.length}>{busy ? 'جارٍ الحساب…' : 'تشغيل المعاينة'}</Button>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <Button variant="secondary" onClick={onClose}>إغلاق</Button>
          <Button variant="primary" disabled={!preview} onClick={usePlan}>استخدام الخطة في عرض السعر</Button>
        </div>
      </div>
    </Modal>
  );
}
