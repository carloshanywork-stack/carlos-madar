import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { errorMessage, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

function emptyPart() {
  return { name: '', materialCode: '', widthMm: '', heightMm: '', lengthMm: '', quantity: '1', thicknessMm: '', color: '', finish: '', faceOrientation: 'none' };
}

function readDimensionUnit() {
  try {
    return localStorage.getItem('madar-dimension-unit') === 'mm' ? 'mm' : 'cm';
  } catch {
    return 'cm';
  }
}

function displayDimensionFromMm(value, unit) {
  if (value === '' || value == null) return '';
  const displayValue = Number(value) / (unit === 'cm' ? 10 : 1);
  return Number.isInteger(displayValue) ? String(displayValue) : String(Number(displayValue.toFixed(1)));
}

function dimensionToMm(value, unit) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return NaN;
  return numericValue * (unit === 'cm' ? 10 : 1);
}

function exactMaterialThicknessMm(material) {
  const microns = material?.dimensions?.thicknessMicrons ?? material?.thickness_microns;
  if (microns != null) return Number(microns) / 1000;
  return material?.dimensions?.thicknessMm ?? material?.thickness_mm ?? '';
}

function referencePriceSummary(material) {
  const listLabels = { consumer: 'المستهلك', economic: 'اقتصادي', glass_alternative: 'بدائل الزجاج' };
  return (material.reference_prices ?? []).map((reference) => ({
    label: `${listLabels[reference.list_key] ?? reference.list_key} · ${reference.effective_date}`,
    unit: reference.price_unit || 'لوح كامل',
    grades: [reference.grade_1_price_cents, reference.grade_2_price_cents, reference.grade_3_price_cents],
  }));
}

function costForMaterial(material) {
  const weightedAverage = Number(material?.weighted_average_cost_cents ?? 0);
  const unitCost = Number(material?.unit_cost_cents ?? 0);
  const value = weightedAverage > 0 ? weightedAverage : unitCost;
  return value > 0 ? value : null;
}

function materialDimensionsLabel(material, unit) {
  const dimensions = material?.dimensions ?? {};
  const profile = profileDimensions(material ?? {});
  if (profile) return `مقطع ${profile.sectionWidthMm}×${profile.sectionHeightMm} مم · طول العود ${displayDimensionFromMm(profile.lengthMm, unit)} ${unit === 'cm' ? 'سم' : 'مم'}`;
  if (dimensions.widthMm && dimensions.heightMm) {
    return `${displayDimensionFromMm(dimensions.widthMm, unit)}×${displayDimensionFromMm(dimensions.heightMm, unit)} ${unit === 'cm' ? 'سم' : 'مم'}`;
  }
  return 'مقاس غير مسجل';
}

function profileDimensions(material) {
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

function materialThicknessMm(material) {
  const thickness = material?.dimensions?.thicknessMm;
  if (thickness !== null && thickness !== undefined) return thickness;
  const profile = profileDimensions(material);
  return profile ? profile.thicknessMicrons / 1000 : null;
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
    weightedAverageCostCents: costForMaterial(material),
    stock: availableStock,
  };
}

export default function CutPlanPreviewModal({ open, onClose, materials = [], canViewFinance = false, canManageTemplates = false, canManageCatalog = false, onUsePlan }) {
  const { data: offcutsData } = useApi('/api/warehouse/offcuts', { enabled: open });
  const { data: templatesData, reload: reloadTemplates } = useApi('/api/workshop/job-templates', { enabled: open });
  const { data: managedTemplatesData, reload: reloadManagedTemplates } = useApi(
    canManageTemplates ? '/api/workshop/job-templates/manage' : null,
    { enabled: open },
  );
  const offcuts = Array.isArray(offcutsData) ? offcutsData : [];
  const templates = templatesData?.templates ?? [];
  const managedTemplates = managedTemplatesData?.templates ?? [];
  const [parts, setParts] = useState([emptyPart()]);
  const [dimensionUnit, setDimensionUnit] = useState(readDimensionUnit);
  const [materialFilters, setMaterialFilters] = useState({ category: '', color: '', thickness: '', grade: '' });
  const cuttableMaterials = useMemo(() => materials.filter((material) => {
    if (profileDimensions(material)) return true;
    if (material.item_kind === 'profile') return false;
    return Boolean(material.dimensions?.widthMm && material.dimensions?.heightMm);
  }), [materials]);
  const categoryOptions = useMemo(() => [...new Set(cuttableMaterials.map((material) => material.catalog_category || material.family || 'مواد عامة'))].sort(), [cuttableMaterials]);
  const categoryMaterials = useMemo(() => cuttableMaterials.filter((material) =>
    !materialFilters.category || (material.catalog_category || material.family || 'مواد عامة') === materialFilters.category),
  [cuttableMaterials, materialFilters.category]);
  const colorOptions = useMemo(() => [...new Set(categoryMaterials.map((material) => material.color).filter(Boolean))].sort(), [categoryMaterials]);
  const colorMaterials = useMemo(() => categoryMaterials.filter((material) =>
    !materialFilters.color || material.color === materialFilters.color), [categoryMaterials, materialFilters.color]);
  const thicknessOptions = useMemo(() => [...new Set(colorMaterials.map((material) => {
    const thickness = materialThicknessMm(material);
    return thickness == null ? null : String(thickness);
  }).filter(Boolean))].sort((first, second) => Number(first) - Number(second)), [colorMaterials]);
  const thicknessMaterials = useMemo(() => colorMaterials.filter((material) => {
    if (!materialFilters.thickness) return true;
    const thickness = materialThicknessMm(material);
    return thickness != null && String(thickness) === materialFilters.thickness;
  }), [colorMaterials, materialFilters.thickness]);
  const gradeOptions = useMemo(() => [...new Set(thicknessMaterials.map((material) => material.grade_label).filter(Boolean))].sort(), [thicknessMaterials]);
  const filteredMaterials = useMemo(() => {
    const selectedCodes = new Set(parts.map((part) => part.materialCode).filter(Boolean));
    return cuttableMaterials.filter((material) => selectedCodes.has(material.code)
      || ((!materialFilters.category || (material.catalog_category || material.family || 'مواد عامة') === materialFilters.category)
        && (!materialFilters.color || material.color === materialFilters.color)
        && (!materialFilters.thickness || String(materialThicknessMm(material)) === materialFilters.thickness)
        && (!materialFilters.grade || material.grade_label === materialFilters.grade)));
  }, [cuttableMaterials, materialFilters, parts]);
  const materialByCode = useMemo(() => new Map(cuttableMaterials.map((material) => [material.code, material])), [cuttableMaterials]);
  const selectableMaterials = filteredMaterials;
  const [kerfMm, setKerfMm] = useState('3');
  const [rotationAllowed, setRotationAllowed] = useState('no');
  const [templateCode, setTemplateCode] = useState('manual');
  const [templateSnapshot, setTemplateSnapshot] = useState(null);
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
  const [templateMessage, setTemplateMessage] = useState('');
  const [selectedOffcutIds, setSelectedOffcutIds] = useState([]);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function updatePart(index, field, value) {
    setPreview(null);
    if (field === 'materialCode') setSelectedOffcutIds([]);
    setParts((current) => current.map((part, position) => {
      if (position !== index) return part;
      if (field !== 'materialCode') return { ...part, [field]: value };
      if (!value) return {
        ...part, name: part.name === materialByCode.get(part.materialCode)?.name ? '' : part.name,
        materialCode: '', widthMm: '', heightMm: '', lengthMm: '',
        thicknessMm: '', color: '', finish: '', faceOrientation: 'none',
      };
      const material = materialByCode.get(value);
      const previousMaterial = materialByCode.get(part.materialCode);
      const profile = material ? profileDimensions(material) : null;
      return {
        ...part,
        materialCode: value,
        name: !part.name || part.name === previousMaterial?.name ? material?.name || '' : part.name,
        widthMm: !profile && material?.dimensions?.widthMm
          ? displayDimensionFromMm(material.dimensions.widthMm, dimensionUnit) : '',
        heightMm: !profile && material?.dimensions?.heightMm
          ? displayDimensionFromMm(material.dimensions.heightMm, dimensionUnit) : '',
        lengthMm: profile ? displayDimensionFromMm(profile.lengthMm, dimensionUnit) : '',
        familyFilter: undefined,
        typeFilter: undefined,
        colorFilter: undefined,
        thicknessFilter: undefined,
        thicknessMm: exactMaterialThicknessMm(material) || (profile ? profile.thicknessMicrons / 1000 : ''),
        color: material?.color ?? '',
        finish: material?.finish ?? '',
      };
    }));
  }

  function updateDimensionUnit(nextUnit) {
    if (nextUnit === dimensionUnit) return;
    const conversion = dimensionUnit === 'cm' ? 10 : 0.1;
    setParts((current) => current.map((part) => ({
      ...part,
      widthMm: part.widthMm === '' ? '' : String(Number(part.widthMm) * conversion),
      heightMm: part.heightMm === '' ? '' : String(Number(part.heightMm) * conversion),
      lengthMm: part.lengthMm === '' ? '' : String(Number(part.lengthMm) * conversion),
    })));
    setPreview(null);
    setDimensionUnit(nextUnit);
    try { localStorage.setItem('madar-dimension-unit', nextUnit); } catch { /* Storage may be disabled by the browser. */ }
  }

  function templatePayloadSnapshot() {
    const families = new Set(parts.filter((part) => part.materialCode)
      .map((part) => profileDimensions(materialByCode.get(part.materialCode)) ? 'profile' : 'sheet'));
    const family = families.size > 1 ? 'mixed' : families.values().next().value ?? 'free';
    return {
      family, kerfMm: kerfMm === '' ? '' : Number(kerfMm), rotationAllowed: rotationAllowed === 'yes',
      dimensionUnit: 'mm',
      parts: parts.map((part) => ({
        ...part,
        widthMm: part.widthMm === '' ? '' : dimensionToMm(part.widthMm, dimensionUnit),
        heightMm: part.heightMm === '' ? '' : dimensionToMm(part.heightMm, dimensionUnit),
        lengthMm: part.lengthMm === '' ? '' : dimensionToMm(part.lengthMm, dimensionUnit),
      })),
    };
  }

  function hasEnteredValues() {
    return kerfMm !== '3' || rotationAllowed !== 'no' || selectedOffcutIds.length > 0
      || parts.some((part) => Object.entries(part).some(([key, value]) => {
        if (key === 'quantity') return value !== '1';
        return value !== '' && value !== 'none';
      }));
  }

  function applyTemplate(code, { confirmReplace = true } = {}) {
    if (code === 'manual') {
      setTemplateCode('manual');
      setTemplateSnapshot(null);
      setTemplateMessage('بدون قالب — إدخال يدوي. لم يتغير أي حقل.');
      return true;
    }
    const template = templates.find((entry) => entry.code === code && entry.active);
    if (!template) return false;
    if (confirmReplace && hasEnteredValues()
        && !window.confirm(`اختيار «${template.label}» سيستبدل البنود وإعدادات القص الحالية. هل تريد المتابعة؟`)) return false;
    const payload = template.payload ?? {};
    const nextParts = (payload.parts ?? []).map((saved) => {
      const requestedMaterial = String(saved.materialCode ?? '');
      const material = materialByCode.get(requestedMaterial);
      const savedPart = Object.fromEntries(Object.entries(saved).filter(([key]) => key !== 'faceOrientation'));
      return {
        ...emptyPart(), ...savedPart,
        materialCode: material ? requestedMaterial : '',
        widthMm: saved.widthMm === '' || saved.widthMm == null
          ? (!profileDimensions(material ?? {}) && material?.dimensions?.widthMm ? displayDimensionFromMm(material.dimensions.widthMm, dimensionUnit) : '')
          : displayDimensionFromMm(saved.widthMm, dimensionUnit),
        heightMm: saved.heightMm === '' || saved.heightMm == null
          ? (!profileDimensions(material ?? {}) && material?.dimensions?.heightMm ? displayDimensionFromMm(material.dimensions.heightMm, dimensionUnit) : '')
          : displayDimensionFromMm(saved.heightMm, dimensionUnit),
        lengthMm: saved.lengthMm === '' || saved.lengthMm == null
          ? (profileDimensions(material ?? {}) ? displayDimensionFromMm(profileDimensions(material).lengthMm, dimensionUnit) : '')
          : displayDimensionFromMm(saved.lengthMm, dimensionUnit),
        familyFilter: material ? materialFamily(material) : '',
        typeFilter: material ? materialType(material) : '',
        colorFilter: material ? materialColor(material) : '',
        thicknessFilter: material ? materialThickness(material) : '',
        thicknessMm: saved.thicknessMm ?? exactMaterialThicknessMm(material),
        color: saved.color ?? (material ? materialColor(material) : ''),
        finish: saved.finish ?? material?.finish ?? '',
      };
    });
    setParts(nextParts.length ? nextParts : [emptyPart()]);
    if (payload.kerfMm !== '' && payload.kerfMm !== undefined) setKerfMm(String(payload.kerfMm));
    setRotationAllowed(payload.rotationAllowed === true ? 'yes' : 'no');
    setSelectedOffcutIds([]);
    setPreview(null);
    setTemplateCode(template.code);
    setTemplateSnapshot(template);
    const filled = [];
    if (nextParts.some((part) => part.name)) filled.push('اسم القطعة');
    if (nextParts.some((part) => part.materialCode)) filled.push('الخامة');
    if (nextParts.some((part) => part.widthMm || part.heightMm || part.lengthMm)) filled.push('الأبعاد');
    if (nextParts.some((part) => part.quantity)) filled.push('العدد');
    if (nextParts.some((part) => part.thicknessMm !== '' || part.color || part.finish)) filled.push('السمك واللون والتشطيب');
    if (payload.kerfMm !== '' && payload.kerfMm !== undefined) filled.push('عرض القطع (Kerf)');
    if (payload.rotationAllowed !== undefined) filled.push(`خيار اللف 90° (${payload.rotationAllowed ? 'مفعّل' : 'مغلق'})`);
    const missingCodes = [...new Set((payload.parts ?? []).map((part) => part.materialCode).filter((materialCode) => materialCode && !materialByCode.has(materialCode)))];
    setTemplateMessage(`حُمّل القالب «${template.label}» إصدار ${template.version}. الحقول المعبأة: ${filled.join('، ') || 'لا توجد؛ القالب يترك البنود فارغة'}.${missingCodes.length ? ` أصناف غير متاحة في الكتالوج تُركت فارغة: ${missingCodes.join('، ')}.` : ''}`);
  }

  async function saveCurrentAsTemplate() {
    const label = window.prompt('اسم قالب الشغل الجديد:');
    if (!label?.trim()) return;
    setBusy(true);
    try {
      const saved = await api.post('/api/workshop/job-templates', { label: label.trim(), payload: templatePayloadSnapshot() });
      await Promise.all([reloadTemplates(), reloadManagedTemplates()]);
      setTemplateCode(saved.code);
      setTemplateSnapshot(saved);
      setTemplateMessage(`تم حفظ «${saved.label}» في النظام كإصدار ${saved.version}.`);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  }

  async function saveTemplateVersion() {
    const current = managedTemplates.find((template) => template.code === templateCode && template.active);
    if (!current) return;
    setBusy(true);
    try {
      const saved = await api.post(`/api/workshop/job-templates/${encodeURIComponent(current.code)}/versions`, {
        label: current.label, payload: templatePayloadSnapshot(),
      });
      await Promise.all([reloadTemplates(), reloadManagedTemplates()]);
      setTemplateSnapshot(saved);
      setTemplateMessage(`حُفظت التعديلات كإصدار ${saved.version} من «${saved.label}».`);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  }

  async function duplicateTemplate(template) {
    const label = window.prompt('اسم النسخة الجديدة:', `${template.label} — نسخة`);
    if (!label?.trim()) return;
    setBusy(true);
    try {
      const saved = await api.post(`/api/workshop/job-templates/${encodeURIComponent(template.code)}/duplicate`, { label: label.trim() });
      await Promise.all([reloadTemplates(), reloadManagedTemplates()]);
      setTemplateMessage(`تم نسخ القالب إلى «${saved.label}» بإصدار مستقل.`);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  }

  async function deactivateTemplate(template) {
    if (!window.confirm(`سيُخفى «${template.label}» من الاختيارات الجديدة مع الاحتفاظ بإصداراته التاريخية. تعطيله؟`)) return;
    setBusy(true);
    try {
      await api.post(`/api/workshop/job-templates/${encodeURIComponent(template.code)}/deactivate`, {});
      await Promise.all([reloadTemplates(), reloadManagedTemplates()]);
      if (templateCode === template.code) {
        setTemplateCode('manual');
        setTemplateSnapshot(null);
      }
      setTemplateMessage(`تم تعطيل «${template.label}»؛ الإصدارات المرتبطة بالعروض القديمة محفوظة.`);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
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
        const lengthMm = dimensionToMm(part.lengthMm, dimensionUnit);
        if (!Number.isSafeInteger(lengthMm) || lengthMm < 1) throw new Error('أدخل طول قص صحيحًا للقطاع.');
        profileLines.push({ code: material.code, sku: material.code, name: part.name || material.name, lengthMm, quantity, lineOrder: index + 1,
          color: part.color || material.color || '', finish: part.finish || material.finish || '',
          profile: { ...profile, thicknessMicrons: part.thicknessMm !== '' ? Math.round(Number(part.thicknessMm) * 1000) : profile.thicknessMicrons } });
      } else {
        const widthMm = dimensionToMm(part.widthMm, dimensionUnit);
        const heightMm = dimensionToMm(part.heightMm, dimensionUnit);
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
      templateSnapshot: templateSnapshot ? {
        code: templateSnapshot.code,
        version: templateSnapshot.version,
        label: templateSnapshot.label,
        payload: templateSnapshot.payload,
      } : {
        code: null, version: null, label: 'بدون قالب — إدخال يدوي', payload: templatePayloadSnapshot(),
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
  const unpricedMaterials = [...new Map(parts.map((part) => materialByCode.get(part.materialCode))
    .filter(Boolean).map((material) => [material.code, material])).values()]
    .filter((material) => costForMaterial(material) == null);
  const selectedSheetCodes = new Set(parts.map((part) => materialByCode.get(part.materialCode))
    .filter((material) => material && !profileDimensions(material)).map((material) => material.code));
  const compatibleOffcuts = offcuts.filter((offcut) => selectedSheetCodes.has(offcut.material_code));
  const usableOffcuts = compatibleOffcuts.filter((offcut) => offcut.valuation_status === 'documented'
    && offcut.material_kind === 'sheet' && Number(offcut.available_quantity ?? offcut.quantity) > 0);
  const reviewOffcuts = compatibleOffcuts.filter((offcut) => offcut.valuation_status !== 'documented'
    || offcut.material_kind === 'unknown');

  return (
    <>
    <Modal open={open} title="معاينة خطة القص (قراءة فقط)" onClose={onClose} wide>
      <div className="madar-stack">
        {error && <div className="madar-alert madar-alert-error">{error}</div>}
        <div className="madar-cut-plan-note">
          المعاينة لا تحجز ولا تصرف ولا تنشئ فواتير. تُجمَّد المدخلات مع عرض السعر؛ وتُحسب القطاعات طولياً مع kerf وطول العود.
        </div>

        {!selectableMaterials.length && (
          <div className="madar-alert madar-alert-warning">
            لا توجد خامات قص ذات مقاس موثّق في الكتالوج؛ لذلك عُطّلت المعاينة. لن نخمّن الأبعاد.
            {canManageCatalog && <> <Link className="madar-table-link" to="/warehouse">افتح المخزون لإكمال بيانات الصنف ومقاسه.</Link></>}
          </div>
        )}
        {!!materials.filter((material) => material.dimension_review_required).length && selectableMaterials.length > 0 && (
          <div className="madar-small madar-muted">هناك {materials.filter((material) => material.dimension_review_required).length} صنفًا يحتاج مراجعة مقاسه في المخزون، ولن يظهر في قائمة القص حتى توثيق أبعاده.
            {canManageCatalog && <> <Link className="madar-table-link" to="/warehouse">إكمال بيانات المخزون</Link></>}
          </div>
        )}

        <div className="madar-cut-plan-controls">
          <Select label="قالب الشغل" value={templateCode} onChange={(event) => applyTemplate(event.target.value)}>
            <option value="manual">بدون قالب — إدخال يدوي</option>
            {templates.map((template) => <option key={`${template.code}-${template.version}`} value={template.code}>{template.label} — إصدار {template.version}</option>)}
          </Select>
          <Select label="وحدة إدخال المقاسات" value={dimensionUnit} onChange={(event) => updateDimensionUnit(event.target.value)}>
            <option value="cm">سنتيمتر</option><option value="mm">مليمتر</option>
          </Select>
          {canManageTemplates && <div className="madar-inline-wrap madar-cut-template-actions">
            <Button size="small" variant="secondary" onClick={() => setTemplateManagerOpen(true)}>إدارة قوالب الشغل</Button>
            <Button size="small" variant="ghost" disabled={busy} onClick={saveCurrentAsTemplate}>حفظ قالب من الإدخال الحالي</Button>
          </div>}
        </div>
        {templateMessage && <div className="madar-alert madar-alert-info" role="status">{templateMessage}</div>}

        <div className="madar-cut-material-filters" aria-label="تصفية خامات القص">
          <Select label="الفئة" value={materialFilters.category} onChange={(event) => setMaterialFilters({ category: event.target.value, color: '', thickness: '', grade: '' })}>
            <option value="">كل الفئات</option>{categoryOptions.map((category) => <option key={category} value={category}>{category}</option>)}
          </Select>
          <Select label="اللون" value={materialFilters.color} onChange={(event) => setMaterialFilters((current) => ({ ...current, color: event.target.value, thickness: '', grade: '' }))}>
            <option value="">كل الألوان</option>{colorOptions.map((color) => <option key={color} value={color}>{color}</option>)}
          </Select>
          <Select label="السمك (مم)" value={materialFilters.thickness} onChange={(event) => setMaterialFilters((current) => ({ ...current, thickness: event.target.value, grade: '' }))}>
            <option value="">كل السماكات</option>{thicknessOptions.map((thickness) => <option key={thickness} value={thickness}>{thickness}</option>)}
          </Select>
          <Select label="الدرجة" value={materialFilters.grade} onChange={(event) => setMaterialFilters((current) => ({ ...current, grade: event.target.value }))}>
            <option value="">كل الدرجات</option>{gradeOptions.map((grade) => <option key={grade} value={grade}>{grade}</option>)}
          </Select>
        </div>
        <div className="madar-cut-plan-parts">
          {parts.map((part, index) => {
            const material = materialByCode.get(part.materialCode);
            const profile = material ? profileDimensions(material) : null;
            const materialFixed = material?.face_orientation === 'fixed';
            const availableStock = material?.stock == null ? null
              : Math.max(0, Number(material.stock) - Number(material.reserved_stock ?? 0));
            const actualCost = material ? costForMaterial(material) : null;
            const references = material ? referencePriceSummary(material) : [];
            return (
              <div key={index} className="madar-cut-plan-part-row">
                <Input className="madar-cut-part-name" label="اسم القطعة" value={part.name}
                  onChange={(event) => updatePart(index, 'name', event.target.value)} />
                <Select className="madar-cut-part-material" label="الصنف / الخامة" value={part.materialCode}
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
                    const grade = option.grade_label ? ` · ${option.grade_label}` : '';
                    return <option key={option.id} value={option.code} title={`${option.catalog_name || option.name}${grade} · SKU ${option.sku || option.code}`}>{option.catalog_name || option.name}{grade} · SKU {option.sku || option.code} · {materialDimensionsLabel(option, dimensionUnit)} · {available}{reserved}{price}</option>;
                  })}
                </Select>
                <Input label="العدد" type="number" min="1" step="1" value={part.quantity}
                  onChange={(event) => updatePart(index, 'quantity', event.target.value)} />
                <Button className="madar-cut-part-remove" variant="ghost" icon="trash" iconOnly aria-label={`حذف بند ${index + 1}`} disabled={parts.length === 1}
                  onClick={() => { setPreview(null); setParts((current) => current.filter((_, position) => position !== index)); }} />
                {profile ? (
                  <Input className="madar-cut-part-length" label={`طول القطعة (${dimensionUnit === 'cm' ? 'سم' : 'مم'})`}
                    type="number" min={dimensionUnit === 'cm' ? '0.1' : '1'} step={dimensionUnit === 'cm' ? '0.1' : '1'} value={part.lengthMm} onChange={(event) => updatePart(index, 'lengthMm', event.target.value)} />
                ) : (
                  <>
                    <Input className="madar-cut-part-length" label={`طول القطعة (${dimensionUnit === 'cm' ? 'سم' : 'مم'})`} type="number" min="0.1" step={dimensionUnit === 'cm' ? '0.1' : '1'} value={part.widthMm}
                      onChange={(event) => updatePart(index, 'widthMm', event.target.value)} />
                    <Input label={`عرض القطعة (${dimensionUnit === 'cm' ? 'سم' : 'مم'})`} type="number" min="0.1" step={dimensionUnit === 'cm' ? '0.1' : '1'} value={part.heightMm}
                      onChange={(event) => updatePart(index, 'heightMm', event.target.value)} />
                  </>
                )}
                {material && <div className="madar-cut-part-details">
                  <Input label="السمك (مم)" type="number" min="0" step="0.1" value={part.thicknessMm}
                    onChange={(event) => updatePart(index, 'thicknessMm', event.target.value)} />
                  <Input label="اللون" value={part.color}
                    onChange={(event) => updatePart(index, 'color', event.target.value)} />
                  <Input label="التشطيب" value={part.finish}
                    onChange={(event) => updatePart(index, 'finish', event.target.value)} />
                  {!profile && <Select label="اتجاه القطعة" value={materialFixed ? 'fixed' : part.faceOrientation}
                    disabled={materialFixed} onChange={(event) => updatePart(index, 'faceOrientation', event.target.value)}>
                    <option value="none">يمكن تدويرها</option><option value="fixed">اتجاه ثابت</option>
                  </Select>}
                  {materialFixed && <div className="madar-small madar-alert madar-alert-warning">اللف ممنوع: اتجاه الخامة ثابت حسب بطاقة المخزون.</div>}
                  <div className="madar-cut-material-summary">
                    <strong>مقاس الخامة المسجل: {materialDimensionsLabel(material, dimensionUnit)}</strong>
                    {!profile && <Button size="small" variant="secondary" onClick={() => {
                      updatePart(index, 'widthMm', displayDimensionFromMm(material.dimensions.widthMm, dimensionUnit));
                      updatePart(index, 'heightMm', displayDimensionFromMm(material.dimensions.heightMm, dimensionUnit));
                    }}>نسخ مقاس اللوح لأبعاد القطعة</Button>}
                    <span>الرصيد المتاح: {availableStock == null ? 'غير متاح' : `${availableStock} ${material.unit}`}</span>
                    {canViewFinance && <span>تكلفة المخزون الفعلية: {actualCost == null ? 'غير مسجلة' : `${formatMoney(actualCost)} / ${material.unit}`}</span>}
                    {canViewFinance && references.map((reference) => <span key={reference.label}>
                      سعر مرجعي ({reference.label} · {reference.unit}): {reference.grades.map((price, gradeIndex) => `الدرجة ${['الأولى', 'الثانية', 'الثالثة'][gradeIndex]} ${price == null ? '—' : formatMoney(price)}`).join(' · ')}
                    </span>)}
                  </div>
                </div>}
              </div>
            );
          })}
          <div><Button variant="secondary" size="small" onClick={() => { setPreview(null); setParts((current) => [...current, emptyPart()]); }}>إضافة مجموعة قطع</Button></div>
        </div>

        {parts.some((part) => {
          const material = materialByCode.get(part.materialCode);
          return material && !profileDimensions(material);
        }) && <details className="madar-cut-advanced">
          <summary>إعدادات القص المتقدمة</summary>
          <div className="madar-cut-plan-controls">
            <Input label="عرض القطع (Kerf مم)" type="number" min="0" value={kerfMm} onChange={(event) => { setPreview(null); setKerfMm(event.target.value); }} />
            <label className="madar-cut-rotation-setting">
              <span>السماح بلف القطعة 90° على اللوح</span>
              <select value={rotationAllowed} onChange={(event) => { setPreview(null); setRotationAllowed(event.target.value); }}>
                <option value="no">بدون لف — الوضع الافتراضي</option>
                <option value="yes">السماح باللف 90°</option>
              </select>
              <small>ممكن يوفر خامة. اقفله لو اتجاه النقشة أو عروق الخشب لازم يفضل ثابت</small>
            </label>
          </div>
        </details>}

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
                    onChange={(event) => {
                      setPreview(null);
                      setSelectedOffcutIds((current) => event.target.checked
                        ? [...current, Number(offcut.id)] : current.filter((id) => id !== Number(offcut.id)));
                    }} />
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
            {canViewFinance && <div className="madar-cut-plan-breakdown">
              تكلفة المعاينة: {unpricedMaterials.length ? 'غير مكتملة' : formatMoney(plan.breakdown?.costCents)}
              {unpricedMaterials.length > 0 && <div className="madar-alert madar-alert-warning madar-cut-cost-warning">
                لا تُعامل الخامات كأنها مجانية. سجّل تكلفة شراء فعلية لهذه الأصناف أولًا: {unpricedMaterials.map((material) => material.code).join('، ')}. الأسعار المرجعية حسب الدرجة ظاهرة منفصلة ولا تدخل في تكلفة المخزون.
              </div>}
            </div>}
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
    {canManageTemplates && <Modal open={templateManagerOpen} title="إدارة قوالب الشغل"
      description="كل تعديل يُحفظ كإصدار جديد؛ الإصدارات المستخدمة في عروض قديمة تظل محفوظة."
      onClose={() => setTemplateManagerOpen(false)} wide>
      <div className="madar-stack">
        {templateMessage && <div className="madar-alert madar-alert-info" role="status">{templateMessage}</div>}
        {managedTemplates.length ? <div className="madar-template-list">
          {managedTemplates.map((template) => <article className="madar-template-card" key={template.code}>
            <div>
              <strong>{template.label}</strong>
              <small>{template.code} · إصدار {template.version} · {template.active ? 'نشط' : 'معطّل'}</small>
              <small>{template.payload?.parts?.length ?? 0} بند محفوظ · {template.payload?.rotationAllowed ? 'اللف مفعّل في القالب' : 'بدون لف'}</small>
            </div>
            <div className="madar-inline-wrap">
              {template.active && <Button size="small" variant="secondary" disabled={busy} onClick={() => {
                if (applyTemplate(template.code)) setTemplateManagerOpen(false);
              }}>تحميل للتعديل</Button>}
              <Button size="small" variant="ghost" disabled={busy} onClick={() => void duplicateTemplate(template)}>تكرار</Button>
              {template.active && <Button size="small" variant="ghost" disabled={busy} onClick={() => void deactivateTemplate(template)}>تعطيل</Button>}
            </div>
          </article>)}
        </div> : <div className="madar-empty-state">لا توجد قوالب محفوظة بعد. استخدم «حفظ قالب من الإدخال الحالي» بعد تجهيز البنود.</div>}
        <div className="madar-inline-wrap">
          <Button variant="secondary" disabled={busy} onClick={() => void saveCurrentAsTemplate()}>حفظ الإدخال الحالي كقالب جديد</Button>
          {templateCode !== 'manual' && managedTemplates.some((template) => template.code === templateCode && template.active)
            && <Button variant="primary" disabled={busy} onClick={() => void saveTemplateVersion()}>حفظ التعديلات كإصدار جديد</Button>}
        </div>
      </div>
    </Modal>}
    </>
  );
}
