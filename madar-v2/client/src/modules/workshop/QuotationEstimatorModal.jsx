import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import Icon from '../../components/ui/Icon.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

const centsToEgp = (cents) => (cents == null ? '' : String(Number(cents) / 100));

const PRICE_SOURCE_LABELS = {
  weighted_average: 'متوسط مرجح من المخزون',
  unit_cost: 'تكلفة بطاقة الصنف',
  manual_override: 'تقدير يدوي مصرح به',
  approved_rate: 'معدل معتمد من النظام',
  missing: 'سعر مطلوب',
};

const BLOCKER_INFO = {
  INCOMPLETE_CUT_COMPONENT: { label: 'استكمل بيانات صف القص أو احذفه', action: 'الذهاب للصف' },
  MATERIAL_NOT_FOUND: { label: 'الخامة غير موجودة في المخزون', action: 'تغيير الخامة' },
  MISSING_MATERIAL_PRICE: { label: 'أدخل سعر شراء تقديري للخامة', action: 'إدخال السعر' },
  MISSING_CONSUMABLE_PRICE: { label: 'أدخل سعر وحدة المستلزم', action: 'إدخال السعر' },
  MISSING_MACHINE_RATE: { label: 'حدد معدل ساعة الماكينة', action: 'مراجعة التشغيل' },
  MISSING_MACHINE_OPERATION_RATE: { label: 'أدخل تكلفة عملية الماكينة', action: 'إدخال التكلفة' },
  MISSING_LABOR_RATE: { label: 'حدد معدل ساعة العمالة في الإعدادات', action: 'مراجعة المعدلات' },
  MISSING_OVERHEAD_RATE: { label: 'حدد المصاريف الشهرية المشتركة', action: 'مراجعة المعدلات' },
  INVALID_CAPACITY: { label: 'سعة الإنتاج الشهرية يجب أن تكون أكبر من صفر', action: 'تعديل السعة' },
  MISSING_FINISHING_RATE: { label: 'أدخل تكلفة وحدة التشطيب', action: 'إدخال التكلفة' },
  MISSING_TRANSPORT_RATE: { label: 'حدد طريقة النقل أو أدخل المبلغ', action: 'تحديد النقل' },
  MISSING_INSTALL_RATE: { label: 'أدخل تكلفة التركيب أو ألغِ تفعيله', action: 'تعديل التركيب' },
  MISSING_MANUAL_SALE_PRICE: { label: 'أدخل صافي سعر البيع اليدوي', action: 'إدخال السعر' },
  OFFCUT_UNAVAILABLE: { label: 'باقي الخامة المختار لم يعد متاحًا', action: 'تعديل البواقي' },
  MISSING_SOURCE_PRICE: { label: 'السعر الدفتري لباقي الخامة مفقود', action: 'تعديل البواقي' },
};

const FINISHING_UNIT_LABELS = { m2: 'م²', m: 'متر طولي', piece: 'قطعة' };
const TRANSPORT_MODE_LABELS = { none: 'بدون نقل', approved_rate: 'بالسعر المعتمد', manual_override: 'يدوي للدفعة', suggested: 'بالسعر المعتمد', manual: 'يدوي للدفعة' };

function emptyCutComponent() {
  return {
    name: '',
    materialCode: '',
    dimensionUnit: 'cm',
    width: '',
    height: '',
    length: '',
    quantityPerProduct: '1',
    faceOrientation: 'none',
    manualUnitCostEgp: '',
  };
}

function emptyConsumable() {
  return {
    name: '',
    materialCode: '',
    pricingBasis: 'per_product',
    quantity: '1',
    unit: 'قطعة',
    manualWastePercent: '0',
    manualUnitCostEgp: '',
  };
}

function emptyOperation() {
  return {
    code: 'cnc',
    label: 'تشغيل CNC',
    mode: 'time',
    minutes: '30',
    laborHours: '0.5',
    kw: '0',
    rateEgpPerHour: '',
    operationCostEgp: '',
  };
}

function materialThicknessMm(material) {
  const thickness = material?.dimensions?.thicknessMm;
  if (thickness !== null && thickness !== undefined) return thickness;
  if (material?.dimensions?.thicknessMicrons != null) return Number(material.dimensions.thicknessMicrons) / 1000;
  return null;
}

function isProfileMaterial(material) {
  return String(material?.item_kind ?? material?.type ?? '').toLowerCase() === 'profile'
    || String(material?.family ?? '').toLowerCase() === 'profile';
}

function materialSheetSummary(material) {
  if (!material) return '';
  const dims = material.dimensions ?? {};
  const stock = Math.max(0, Number(material.stock ?? 0) - Number(material.reserved_stock ?? 0));
  const size = dims.widthMm && dims.heightMm ? `${dims.widthMm}×${dims.heightMm} مم` : 'بدون مقاس لوح';
  return `${size} · المتاح ${stock} ${material.unit || 'وحدة'}`;
}

function focusField(fieldId) {
  if (!fieldId) return;
  const el = document.getElementById(fieldId);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.focus?.();
}

export default function QuotationEstimatorModal({
  open,
  onClose,
  onCreated,
  clients = [],
  materials = [],
  cutPlan = null,
  onClearCutPlan,
  onRequestCutPlan,
  canViewFinance = false,
  canMutate = false,
}) {
  const [productType, setProductType] = useState(cutPlan ? 'dimension_pricing' : 'piece_calculator');
  const [clientId, setClientId] = useState('');
  const [title, setTitle] = useState('');
  const [productCount, setProductCount] = useState('1');
  const [pricingMode, setPricingMode] = useState('markup'); // 'cost_only' | 'markup' | 'margin' | 'manual'
  const [ratePercent, setRatePercent] = useState('25');
  const [manualPriceEgp, setManualPriceEgp] = useState('');
  const [taxRateBps, setTaxRateBps] = useState('0');

  // Piece calculator state
  const [recipeCode, setRecipeCode] = useState('');
  const [recipeLabel, setRecipeLabel] = useState('');
  const [materialFilters, setMaterialFilters] = useState({ category: '', color: '', thickness: '', grade: '' });
  const [cutComponents, setCutComponents] = useState([emptyCutComponent()]);
  const [selectedOffcutIds, setSelectedOffcutIds] = useState([]);
  const [kerfMm, setKerfMm] = useState('3');
  const [rotationAllowed, setRotationAllowed] = useState(false);
  const [consumables, setConsumables] = useState([]);
  const [operations, setOperations] = useState([emptyOperation()]);
  const [extraLaborHours, setExtraLaborHours] = useState('0');

  // Shared / Legacy operation fields
  const [finishingQuantity, setFinishingQuantity] = useState('0');
  const [finishingUnitCostEgp, setFinishingUnitCostEgp] = useState('');
  const [finishingType, setFinishingType] = useState('دهان');
  const [finishingUnit, setFinishingUnit] = useState('m2');
  const [laborHours, setLaborHours] = useState('0');
  const [machineMinutes, setMachineMinutes] = useState('0');
  const [machineHourlyRateEgp, setMachineHourlyRateEgp] = useState('');
  const [machinePricingMode, setMachinePricingMode] = useState('time');
  const [machineOperationCostEgp, setMachineOperationCostEgp] = useState('');
  const [transportMode, setTransportMode] = useState('none');
  const [transportTouched, setTransportTouched] = useState(false);
  const [transportCostEgp, setTransportCostEgp] = useState('');
  const [estimatedTransportCostEgp, setEstimatedTransportCostEgp] = useState('');
  const [installEnabled, setInstallEnabled] = useState(false);
  const [installCostEgp, setInstallCostEgp] = useState('');
  const [overheadCostEgp, setOverheadCostEgp] = useState('');

  // Rates editor state
  const [ratesOpen, setRatesOpen] = useState(false);
  const [rateForm, setRateForm] = useState(null);
  const [ratesSaving, setRatesSaving] = useState(false);

  // Legacy specs
  const [letterHeightCm, setLetterHeightCm] = useState('40');
  const [letterCount, setLetterCount] = useState('10');
  const [depthCm, setDepthCm] = useState('8');
  const [acrylicSheetCost, setAcrylicSheetCost] = useState('1250');
  const [forexSheetCost, setForexSheetCost] = useState('450');
  const [ledModuleCost, setLedModuleCost] = useState('12');
  const [bannerWidth, setBannerWidth] = useState('4');
  const [bannerHeight, setBannerHeight] = useState('2');
  const [bannerQty, setBannerQty] = useState('1');
  const [claddingWidth, setCladdingWidth] = useState('6');
  const [claddingHeight, setCladdingHeight] = useState('3');

  const [preview, setPreview] = useState(null);
  const [previewKey, setPreviewKey] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const previewSeqRef = useRef(0);
  const preparationStartedAtRef = useRef(null);

  const { data: recipesData, reload: reloadRecipes } = useApi('/api/workshop/recipes', { enabled: open });
  const { data: offcutsData } = useApi('/api/warehouse/offcuts?status=available', { enabled: open });
  const { data: ratesData, reload: reloadRates } = useApi('/api/workshop/costing-rates', { enabled: open });

  const recipes = recipesData?.recipes ?? [];
  const offcuts = Array.isArray(offcutsData) ? offcutsData : [];

  useEffect(() => {
    if (cutPlan && open) {
      setProductType('dimension_pricing');
    }
  }, [cutPlan, open]);

  useEffect(() => {
    if (ratesData && !transportTouched && !recipeCode) {
      setTransportMode(ratesData.defaultTransportCents != null ? 'suggested' : 'none');
    }
  }, [ratesData, transportTouched, recipeCode]);

  useEffect(() => {
    if (ratesData && !rateForm) {
      setRateForm({
        laborEgpPerHour: centsToEgp(ratesData.laborCentsPerHour ?? 10000),
        machineEgpPerHour: centsToEgp(ratesData.machineCentsPerHour ?? 20000),
        powerEgpPerKwh: centsToEgp(ratesData.powerCentsPerKwh ?? 0),
        powerIncludedInMachineRate: ratesData.powerIncludedInMachineRate !== false,
        monthlyOverheadEgp: centsToEgp(ratesData.monthlyOverheadCents ?? 0),
        monthlyCapacityHours: String(ratesData.monthlyCapacityHours ?? 160),
        defaultTransportEgp: ratesData.defaultTransportCents == null ? '' : centsToEgp(ratesData.defaultTransportCents),
      });
    }
  }, [ratesData, rateForm]);

  useEffect(() => {
    if (open) {
      if (preparationStartedAtRef.current === null) preparationStartedAtRef.current = performance.now();
    } else {
      preparationStartedAtRef.current = null;
    }
  }, [open]);

  // Cascading material filters
  const cuttableMaterials = useMemo(() => materials.filter((m) =>
    isProfileMaterial(m) || (m.dimensions?.widthMm && m.dimensions?.heightMm)), [materials]);
  const categoryOptions = useMemo(() => [...new Set(cuttableMaterials.map((m) => m.catalog_category || m.family || 'مواد عامة'))].sort(), [cuttableMaterials]);
  const categoryMaterials = useMemo(() => cuttableMaterials.filter((m) =>
    !materialFilters.category || (m.catalog_category || m.family || 'مواد عامة') === materialFilters.category), [cuttableMaterials, materialFilters.category]);
  const colorOptions = useMemo(() => [...new Set(categoryMaterials.map((m) => m.color).filter(Boolean))].sort(), [categoryMaterials]);
  const colorMaterials = useMemo(() => categoryMaterials.filter((m) =>
    !materialFilters.color || m.color === materialFilters.color), [categoryMaterials, materialFilters.color]);
  const thicknessOptions = useMemo(() => [...new Set(colorMaterials.map((m) => {
    const t = materialThicknessMm(m);
    return t == null ? null : String(t);
  }).filter(Boolean))].sort((a, b) => Number(a) - Number(b)), [colorMaterials]);
  const thicknessMaterials = useMemo(() => colorMaterials.filter((m) => {
    if (!materialFilters.thickness) return true;
    const t = materialThicknessMm(m);
    return t != null && String(t) === materialFilters.thickness;
  }), [colorMaterials, materialFilters.thickness]);
  const gradeOptions = useMemo(() => [...new Set(thicknessMaterials.map((m) => m.grade_label).filter(Boolean))].sort(), [thicknessMaterials]);
  const filteredMaterials = useMemo(() => {
    const selectedCodes = new Set(cutComponents.map((c) => c.materialCode).filter(Boolean));
    return cuttableMaterials.filter((m) => selectedCodes.has(m.code)
      || ((!materialFilters.category || (m.catalog_category || m.family || 'مواد عامة') === materialFilters.category)
        && (!materialFilters.color || m.color === materialFilters.color)
        && (!materialFilters.thickness || String(materialThicknessMm(m)) === materialFilters.thickness)
        && (!materialFilters.grade || m.grade_label === materialFilters.grade)));
  }, [cuttableMaterials, materialFilters, cutComponents]);
  const materialByCode = useMemo(() => new Map(materials.map((m) => [m.code, m])), [materials]);

  const compatibleOffcuts = useMemo(() => {
    const selectedCodes = new Set(cutComponents.map((c) => c.materialCode).filter(Boolean));
    return offcuts.filter((o) => selectedCodes.has(o.material_code) && o.valuation_status === 'documented');
  }, [offcuts, cutComponents]);

  function applyRecipe(code) {
    setRecipeCode(code);
    setNotice('');
    if (!code) return;
    const found = recipes.find((r) => r.code === code);
    if (!found) return;
    const p = found.payload ?? {};
    setRecipeLabel(found.label);
    if (!title) setTitle(found.label);
    setProductCount(String(p.productCount ?? 1));
    setKerfMm(String(p.kerfMm ?? 3));
    setRotationAllowed(Boolean(p.rotationAllowed));
    setCutComponents((p.cutComponents ?? []).length ? p.cutComponents.map((c) => ({
      ...emptyCutComponent(),
      ...c,
      width: c.width === '' || c.width == null ? '' : String(c.width),
      height: c.height === '' || c.height == null ? '' : String(c.height),
      length: c.length === '' || c.length == null ? '' : String(c.length),
      quantityPerProduct: String(c.quantityPerProduct ?? 1),
      manualUnitCostEgp: '',
    })) : [emptyCutComponent()]);
    setConsumables((p.consumables ?? []).map((c) => ({
      ...emptyConsumable(),
      ...c,
      quantity: String(c.quantity ?? 1),
      manualWastePercent: String(c.manualWastePercent ?? 0),
      manualUnitCostEgp: c.manualUnitCostCents == null ? '' : centsToEgp(c.manualUnitCostCents),
    })));
    setOperations((p.operations ?? []).length ? p.operations.map((o) => ({
      ...emptyOperation(),
      ...o,
      minutes: String(o.minutes ?? 0),
      laborHours: String(o.laborHours ?? 0),
      kw: String(o.kw ?? 0),
      rateEgpPerHour: o.rateCentsPerHour == null ? '' : centsToEgp(o.rateCentsPerHour),
      operationCostEgp: o.operationCostCents == null ? '' : centsToEgp(o.operationCostCents),
    })) : [emptyOperation()]);
    if (p.finishing) {
      setFinishingType(p.finishing.type || 'دهان');
      setFinishingUnit(p.finishing.unit || 'm2');
      setFinishingQuantity(String(p.finishing.quantity ?? 0));
      setFinishingUnitCostEgp(p.finishing.unitCostCents == null ? '' : centsToEgp(p.finishing.unitCostCents));
    }
    setTransportTouched(true);
    if (p.transport) {
      const mode = p.transport.mode ?? (p.transport.manualCostCents != null ? 'manual' : 'none');
      setTransportMode(mode);
      setTransportCostEgp(p.transport.manualCostCents == null ? '' : centsToEgp(p.transport.manualCostCents));
    } else {
      setTransportMode('none');
      setTransportCostEgp('');
    }
    if (p.installation) {
      setInstallEnabled(Boolean(p.installation.enabled));
      setInstallCostEgp(p.installation.costCents == null ? '' : centsToEgp(p.installation.costCents));
    }
    if (p.pricingMode) setPricingMode(p.pricingMode);
    if (p.targetMargin != null) setRatePercent(String(Math.round(Number(p.targetMargin) * 1000) / 10));
    setNotice(`تم تحميل وصفة «${found.label}» (إصدار ${found.version}).`);
  }

  function buildRecipePayload() {
    return {
      productCount: Math.max(1, Number(productCount) || 1),
      kerfMm: Math.max(0, Number(kerfMm) || 0),
      rotationAllowed,
      cutComponents: cutComponents.filter((c) => c.materialCode).map((c) => ({
        name: c.name,
        materialCode: c.materialCode,
        dimensionUnit: c.dimensionUnit,
        width: c.width,
        height: c.height,
        length: c.length,
        quantityPerProduct: Math.max(1, Number(c.quantityPerProduct) || 1),
      })),
      consumables: consumables.filter((c) => c.name || c.materialCode).map((c) => ({
        name: c.name,
        materialCode: c.materialCode,
        pricingBasis: c.pricingBasis,
        quantity: Math.max(0, Number(c.quantity) || 0),
        unit: c.unit,
        manualWastePercent: Math.max(0, Number(c.manualWastePercent) || 0),
        ...(c.manualUnitCostEgp !== '' ? { manualUnitCostCents: egpToCents(c.manualUnitCostEgp, { allowZero: true }) } : {}),
      })),
      operations: operations.map((o) => ({
        code: o.code || 'op',
        label: o.label || 'تشغيل',
        mode: o.mode,
        minutes: Math.max(0, Number(o.minutes) || 0),
        laborHours: Math.max(0, Number(o.laborHours) || 0),
        kw: Math.max(0, Number(o.kw) || 0),
        ...(o.rateEgpPerHour !== '' ? { rateCentsPerHour: egpToCents(o.rateEgpPerHour, { allowZero: true }) } : {}),
        ...(o.operationCostEgp !== '' ? { operationCostCents: egpToCents(o.operationCostEgp, { allowZero: true }) } : {}),
      })),
      finishing: {
        type: finishingType,
        unit: finishingUnit,
        quantity: Math.max(0, Number(finishingQuantity) || 0),
        ...(finishingUnitCostEgp !== '' ? { unitCostCents: egpToCents(finishingUnitCostEgp, { allowZero: true }) } : {}),
      },
      transport: {
        mode: transportMode,
        ...(transportMode === 'manual' && transportCostEgp !== '' ? { manualCostCents: egpToCents(transportCostEgp, { allowZero: true }) } : {}),
      },
      installation: {
        enabled: installEnabled,
        ...(installEnabled && installCostEgp !== '' ? { costCents: egpToCents(installCostEgp, { allowZero: true }) } : {}),
      },
      pricingMode,
      targetMargin: Math.max(0, Number(ratePercent === '' ? 0 : ratePercent) || 0) / 100,
    };
  }

  async function saveRecipe({ asNewVersion = false } = {}) {
    const label = (recipeLabel || title).trim();
    if (!label) {
      setError('أدخل اسم الوصفة أو اسم المنتج قبل الحفظ.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = buildRecipePayload();
      const saved = asNewVersion && recipeCode
        ? await api.post(`/api/workshop/recipes/${encodeURIComponent(recipeCode)}/versions`, { label, payload })
        : await api.post('/api/workshop/recipes', { label, payload });
      await reloadRecipes();
      setRecipeCode(saved.code);
      setRecipeLabel(saved.label);
      setNotice(asNewVersion
        ? `تم حفظ إصدار جديد (${saved.version}) من الوصفة «${saved.label}».`
        : `تم حفظ الوصفة «${saved.label}».`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  const buildPayload = useCallback((overridePricingMode = null) => {
    const mode = overridePricingMode || pricingMode;
    const numericRate = Math.max(0, Number(ratePercent === '' ? 0 : ratePercent) || 0) / 100;

    if (productType === 'piece_calculator') {
      // Send all non-completely-empty rows so server validates partial rows consistently in preview & save.
      const sentCuts = cutComponents
        .filter((c) => Boolean(c.materialCode || c.name.trim() || c.width !== '' || c.height !== '' || c.length !== '' || c.manualUnitCostEgp !== ''))
        .map((c) => ({
          name: c.name,
          materialCode: c.materialCode,
          dimensionUnit: c.dimensionUnit,
          width: c.width,
          height: c.height,
          length: c.length,
          quantityPerProduct: Math.max(1, Number(c.quantityPerProduct) || 1),
          faceOrientation: c.faceOrientation,
          ...(c.manualUnitCostEgp !== '' ? { manualUnitCostCents: egpToCents(c.manualUnitCostEgp, { allowZero: true }) } : {}),
        }));

      const calculator = {
        ...(recipeCode ? { recipeCode } : {}),
        productCount: Math.max(1, Number(productCount) || 1),
        kerfMm: Math.max(0, Number(kerfMm) || 0),
        rotationAllowed,
        cutComponents: sentCuts,
        selectedOffcutIds,
        consumables: consumables
          .filter((c) => Boolean(c.name.trim() || c.materialCode || c.manualUnitCostEgp !== ''))
          .map((c) => ({
            name: c.name,
            materialCode: c.materialCode,
            pricingBasis: c.pricingBasis,
            quantity: Math.max(0, Number(c.quantity) || 0),
            unit: c.unit,
            manualWastePercent: Math.max(0, Number(c.manualWastePercent) || 0),
            ...(c.manualUnitCostEgp !== '' ? { manualUnitCostCents: egpToCents(c.manualUnitCostEgp, { allowZero: true }) } : {}),
          })),
        operations: operations.map((o) => ({
          code: o.code || 'op',
          label: o.label || 'تشغيل',
          mode: o.mode,
          minutes: Math.max(0, Number(o.minutes) || 0),
          laborHours: Math.max(0, Number(o.laborHours) || 0),
          kw: Math.max(0, Number(o.kw) || 0),
          ...(o.rateEgpPerHour !== '' ? { rateCentsPerHour: egpToCents(o.rateEgpPerHour, { allowZero: true }) } : {}),
          ...(o.operationCostEgp !== '' ? { operationCostCents: egpToCents(o.operationCostEgp, { allowZero: true }) } : {}),
        })),
        laborHours: Math.max(0, Number(extraLaborHours) || 0),
        finishing: {
          type: finishingType,
          unit: finishingUnit,
          quantity: Math.max(0, Number(finishingQuantity) || 0),
          ...(finishingUnitCostEgp !== '' ? { unitCostCents: egpToCents(finishingUnitCostEgp, { allowZero: true }) } : {}),
        },
        transport: {
          mode: transportMode,
          ...(transportMode === 'manual' && transportCostEgp !== '' ? { manualCostCents: egpToCents(transportCostEgp, { allowZero: true }) } : {}),
        },
        installation: {
          enabled: installEnabled,
          ...(installEnabled && installCostEgp !== '' ? { costCents: egpToCents(installCostEgp, { allowZero: true }) } : {}),
        },
      };

      return {
        productType: 'piece_calculator',
        specifications: {},
        calculator,
        pricingMode: mode,
        targetMargin: mode === 'cost_only' ? 0 : numericRate,
        salesTaxRateBps: Number(taxRateBps) || 0,
        ...(mode === 'manual' && manualPriceEgp !== '' ? { manualNetSalePriceCents: egpToCents(manualPriceEgp, { allowZero: true }) } : {}),
      };
    }

    let specifications = {};
    if (productType === 'dimension_pricing') {
      specifications = {};
    } else if (productType === 'channel_letters') {
      specifications = {
        letterHeightCm: Number(letterHeightCm),
        letterCount: Number(letterCount),
        depthCm: Number(depthCm),
        acrylicSheetCostCents: egpToCents(acrylicSheetCost || 0),
        forexSheetCostCents: egpToCents(forexSheetCost || 0),
        ledModuleCostCents: egpToCents(ledModuleCost || 0),
      };
    } else if (productType === 'banner_flex') {
      specifications = {
        widthM: Number(bannerWidth),
        heightM: Number(bannerHeight),
        quantity: Number(bannerQty),
      };
    } else {
      specifications = {
        widthM: Number(claddingWidth),
        heightM: Number(claddingHeight),
      };
    }

    const comparisonCutPlan = productType === 'dimension_pricing' && cutPlan ? {
      ...cutPlan,
      rateSnapshot: {
        ...(cutPlan.rateSnapshot ?? {}),
        provenance: {
          ...(cutPlan.rateSnapshot?.provenance ?? {}),
          ...(finishingQuantity !== '0' && finishingUnitCostEgp !== '' ? {
            finishing: { valueCents: egpToCents(finishingUnitCostEgp), unit: finishingUnit, type: finishingType, source: 'manual-entry' },
          } : {}),
          ...(machinePricingMode === 'time' && Number(machineMinutes) > 0 && machineHourlyRateEgp !== '' ? {
            machine: { valueCentsPerHour: egpToCents(machineHourlyRateEgp), source: 'manual-entry' },
          } : machinePricingMode === 'operation' && machineOperationCostEgp !== '' ? {
            machine: { valueCentsPerOperation: egpToCents(machineOperationCostEgp), source: 'manual-entry' },
          } : {}),
          transport: transportCostEgp !== ''
            ? { valueCents: egpToCents(transportCostEgp), source: 'manual-entry' }
            : estimatedTransportCostEgp !== '' ? { valueCents: egpToCents(estimatedTransportCostEgp), source: 'estimated-input' }
              : { valueCents: null, source: 'missing' },
          installation: installEnabled
            ? { valueCents: installCostEgp === '' ? null : egpToCents(installCostEgp), source: installCostEgp === '' ? 'missing' : 'manual-entry' }
            : { valueCents: null, source: 'disabled' },
        },
        ...(machinePricingMode === 'time' && Number(machineMinutes) > 0 && machineHourlyRateEgp !== ''
          ? { equipmentCentsPerHour: egpToCents(machineHourlyRateEgp) }
          : {}),
      },
      plannedOperations: machinePricingMode === 'time' && Number(machineMinutes) > 0
        ? [{ code: 'machine-operation', minutes: Number(machineMinutes), labor: false, power: false, overheadEligible: false }]
        : [],
      extraCosts: [
        ...(cutPlan.extraCosts ?? []),
        ...(overheadCostEgp !== '' ? [{ code: 'other-order-cost', kind: 'service', scope: 'perOrder', amountCents: egpToCents(overheadCostEgp) }] : []),
      ],
      comparison: {
        ...(cutPlan.comparison ?? {}),
        finishingQuantity: Number(finishingQuantity) || 0,
        ...(finishingUnitCostEgp !== '' ? { finishingUnitCostCents: egpToCents(finishingUnitCostEgp) } : {}),
        finishingName: finishingType,
        finishingUnit,
        laborHours: Number(laborHours) || 0,
        machineMinutes: Number(machineMinutes) || 0,
        machinePricingMode,
        ...(machinePricingMode === 'operation' && machineOperationCostEgp !== ''
          ? { machineOperationCostCents: egpToCents(machineOperationCostEgp) }
          : {}),
        ...(transportCostEgp !== '' ? { manualTransportCostCents: egpToCents(transportCostEgp) } : { manualTransportCostCents: null }),
        ...(estimatedTransportCostEgp !== '' ? { estimatedTransportCostCents: egpToCents(estimatedTransportCostEgp) } : {}),
        installEnabled,
        ...(installCostEgp !== '' ? { installCostCents: egpToCents(installCostEgp) } : {}),
        pricingMode: mode,
        marginBps: Math.round(numericRate * 10000),
        salesTaxRateBps: Number(taxRateBps) || 0,
        ...(mode === 'manual' && manualPriceEgp !== '' ? { manualNetSalePriceCents: egpToCents(manualPriceEgp) } : {}),
      },
    } : null;

    return {
      productType,
      specifications,
      pricingMode: mode,
      targetMargin: mode === 'cost_only' ? 0 : numericRate,
      salesTaxRateBps: Number(taxRateBps) || 0,
      ...(mode === 'manual' && manualPriceEgp !== '' ? { manualNetSalePriceCents: egpToCents(manualPriceEgp) } : {}),
      ...(comparisonCutPlan ? { cutPlan: comparisonCutPlan } : {}),
    };
  }, [
    acrylicSheetCost, bannerHeight, bannerQty, bannerWidth, claddingHeight, claddingWidth,
    consumables, cutComponents, cutPlan, depthCm, estimatedTransportCostEgp, extraLaborHours,
    finishingQuantity, finishingType, finishingUnit, finishingUnitCostEgp, forexSheetCost,
    installCostEgp, installEnabled, kerfMm, laborHours, ledModuleCost, letterCount, letterHeightCm,
    machineHourlyRateEgp, machineMinutes, machineOperationCostEgp, machinePricingMode, manualPriceEgp,
    operations, overheadCostEgp, pricingMode, productCount, productType,
    ratePercent, recipeCode, rotationAllowed, selectedOffcutIds, taxRateBps, transportCostEgp, transportMode,
  ]);

  const currentPayloadKey = useMemo(() => {
    try {
      return JSON.stringify(buildPayload());
    } catch {
      return '';
    }
  }, [buildPayload]);

  const runServerPreview = useCallback(async (overrideMode = null) => {
    const seq = ++previewSeqRef.current;
    if (productType === 'dimension_pricing' && !cutPlan) {
      setPreview(null);
      setPreviewKey('');
      setPreviewLoading(false);
      setError('');
      return;
    }
    setPreviewLoading(true);
    setError('');
    try {
      const payload = buildPayload(overrideMode);
      const reqKey = JSON.stringify(payload);
      const result = await api.post('/api/workshop/quotations/estimate-preview', {
        ...payload,
        ...(clientId ? { clientId: Number(clientId) } : {}),
      });
      if (seq === previewSeqRef.current) {
        setPreview(result);
        setPreviewKey(reqKey);
      }
    } catch (caught) {
      if (seq === previewSeqRef.current) {
        setError(errorMessage(caught));
        setPreviewKey('');
      }
    } finally {
      if (seq === previewSeqRef.current) setPreviewLoading(false);
    }
  }, [buildPayload, clientId, cutPlan, productType]);

  async function saveRates(event) {
    event.preventDefault();
    if (!rateForm) return;
    setRatesSaving(true);
    setError('');
    try {
      await api.put('/api/workshop/costing-rates', {
        laborCentsPerHour: egpToCents(rateForm.laborEgpPerHour || 0, { allowZero: true }),
        machineCentsPerHour: egpToCents(rateForm.machineEgpPerHour || 0, { allowZero: true }),
        powerCentsPerKwh: egpToCents(rateForm.powerEgpPerKwh || 0, { allowZero: true }),
        powerIncludedInMachineRate: rateForm.powerIncludedInMachineRate,
        monthlyOverheadCents: egpToCents(rateForm.monthlyOverheadEgp || 0, { allowZero: true }),
        monthlyCapacityHours: Number(rateForm.monthlyCapacityHours || 0),
        defaultTransportCents: rateForm.defaultTransportEgp === '' ? null : egpToCents(rateForm.defaultTransportEgp, { allowZero: true }),
      });
      await reloadRates();
      setRatesOpen(false);
      setNotice('تم تحديث معدلات التشغيل والمصاريف المعتمدة.');
      void runServerPreview();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRatesSaving(false);
    }
  }

  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setTimeout(() => {
      void runServerPreview();
    }, 220);
    return () => window.clearTimeout(timer);
  }, [open, runServerPreview]);

  async function handleSubmit(event) {
    event.preventDefault();
    if (!clientId) {
      setError('يجب اختيار العميل أولاً.');
      focusField('calc-client-select');
      return;
    }
    if (!title.trim()) {
      setError('يجب إدخال عنوان / وصف المقايسة.');
      focusField('calc-title-input');
      return;
    }
    if (productType === 'dimension_pricing' && !cutPlan) {
      setError('جهّز خطة القص أولاً من «معاينة خطة القص» قبل حفظ عرض سعر الألواح.');
      return;
    }
    if (!preview || previewKey !== currentPayloadKey || preview.ready === false) {
      setError('انتظر اكتمال معاينة الخادم واستكمل أي بنود مطلوبة قبل الحفظ.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = buildPayload();
      const preparationDurationSeconds = preparationStartedAtRef.current === null
        ? undefined
        : Math.max(0, Math.round((performance.now() - preparationStartedAtRef.current) / 1000));
      const quote = await api.post('/api/workshop/quotations', {
        clientId: Number(clientId),
        title: title.trim(),
        ...payload,
        ...(preparationDurationSeconds !== undefined ? { preparationDurationSeconds } : {}),
      });
      onCreated?.(quote);
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  const isPieceCalc = productType === 'piece_calculator';
  const isDimensionPricing = productType === 'dimension_pricing';
  const previewSynced = Boolean(preview && previewKey && previewKey === currentPayloadKey && !previewLoading);
  const calcReady = previewSynced && preview?.ready !== false;
  const totalCutPartsCount = cutComponents.reduce((sum, c) =>
    c.materialCode ? sum + (Math.max(1, Number(c.quantityPerProduct) || 1) * Math.max(1, Number(productCount) || 1)) : sum, 0);

  return (
    <Modal open={open} onClose={onClose} title="حاسبة تكلفة وتسعير القطعة" description="شاشة واحدة لحساب تكلفة الدفعة والقطعة وسعر البيع المقترح والربح المتوقع" wide>
      <form onSubmit={handleSubmit} className="madar-piece-calc-layout">
        <div className="madar-piece-calc-main">
          {notice && <div className="madar-alert madar-alert-info" role="status">{notice}</div>}
          {error && <div className="madar-alert madar-alert-error" role="alert">{error}</div>}

          {/* 1. المنتج والكمية */}
          <section className="madar-calc-card">
            <div className="madar-calc-card-head">
              <h3>1. المنتج والكمية</h3>
              <div className="madar-inline-wrap">
                {canMutate && isPieceCalc && (
                  <Button size="small" variant="ghost" onClick={() => setRatesOpen((v) => !v)}>
                    {ratesOpen ? 'إخفاء المعدلات' : 'إعدادات المعدلات والمصاريف'}
                  </Button>
                )}
                <Select aria-label="نوع الحاسبة" value={productType} onChange={(e) => setProductType(e.target.value)}>
                  <option value="piece_calculator">حاسبة القطعة الموحدة (شاشة واحدة)</option>
                  <option value="dimension_pricing">تسعير من معاينة قص جاهزة</option>
                  <option value="channel_letters">حروف بارزة مضيئة (3D)</option>
                  <option value="banner_flex">لافتات بنر وفليكس</option>
                  <option value="cladding_facade">واجهات كلادينج</option>
                  <option value="custom_signage">مقايسة يدوية سريعة</option>
                </Select>
              </div>
            </div>

            {ratesOpen && rateForm && (
              <div className="madar-calc-rates-box">
                <div className="madar-form-grid">
                  <Input label="ساعة العمالة (جنيه)" type="number" min="0" step="0.01" value={rateForm.laborEgpPerHour}
                    onChange={(e) => setRateForm((c) => ({ ...c, laborEgpPerHour: e.target.value }))} />
                  <Input label="ساعة الماكينة (جنيه)" type="number" min="0" step="0.01" value={rateForm.machineEgpPerHour}
                    onChange={(e) => setRateForm((c) => ({ ...c, machineEgpPerHour: e.target.value }))} />
                  <Input label="سعر الكيلووات ساعة (جنيه)" type="number" min="0" step="0.01" value={rateForm.powerEgpPerKwh}
                    onChange={(e) => setRateForm((c) => ({ ...c, powerEgpPerKwh: e.target.value }))} />
                  <Input label="المصاريف الشهرية المشتركة (جنيه)" type="number" min="0" step="0.01" value={rateForm.monthlyOverheadEgp}
                    onChange={(e) => setRateForm((c) => ({ ...c, monthlyOverheadEgp: e.target.value }))} />
                  <Input label="ساعات الإنتاج الشهرية المعتمدة" type="number" min="0" step="1" value={rateForm.monthlyCapacityHours}
                    onChange={(e) => setRateForm((c) => ({ ...c, monthlyCapacityHours: e.target.value }))} />
                  <Input label="نقل مقترح افتراضي (جنيه)" type="number" min="0" step="0.01" value={rateForm.defaultTransportEgp}
                    onChange={(e) => setRateForm((c) => ({ ...c, defaultTransportEgp: e.target.value }))} />
                </div>
                <label className="madar-check-inline">
                  <input type="checkbox" checked={rateForm.powerIncludedInMachineRate}
                    onChange={(e) => setRateForm((c) => ({ ...c, powerIncludedInMachineRate: e.target.checked }))} />
                  <span>الكهرباء والصيانة مشمولة ضمن سعر ساعة الماكينة (لا تُحسب مرتين)</span>
                </label>
                <div className="madar-inline-wrap">
                  <Button size="small" disabled={ratesSaving} onClick={saveRates}>{ratesSaving ? 'جارٍ الحفظ…' : 'حفظ المعدلات المعتمدة'}</Button>
                </div>
              </div>
            )}

            <div className="madar-form-grid">
              <Select id="calc-client-select" label="العميل *" value={clientId} onChange={(e) => setClientId(e.target.value)} required>
                <option value="">اختر العميل…</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
              </Select>
              <Input id="calc-title-input" label="اسم المنتج / المقايسة *" value={title} onChange={(e) => setTitle(e.target.value)} required placeholder="مثال: 10 لوحات أكريليك مضيئة" />
              {isPieceCalc && (
                <>
                  <Input label="عدد المنتجات النهائية *" type="number" min="1" step="1" value={productCount}
                    onChange={(e) => setProductCount(e.target.value)} />
                  <Select label="وصفة محفوظة" value={recipeCode} onChange={(e) => applyRecipe(e.target.value)}>
                    <option value="">بدون وصفة — إدخال يدوي</option>
                    {recipes.map((r) => <option key={`${r.code}-${r.version}`} value={r.code}>{r.label} (إصدار {r.version})</option>)}
                  </Select>
                  {canMutate && (
                    <div className="madar-form-full madar-inline-wrap">
                      <Input label="اسم الوصفة للحفظ" value={recipeLabel} onChange={(e) => setRecipeLabel(e.target.value)} placeholder="مثال: لوحة أكريليك 60×40" />
                      <Button size="small" variant="secondary" disabled={saving} onClick={() => void saveRecipe({ asNewVersion: false })}>حفظ كوصفة جديدة</Button>
                      {recipeCode && <Button size="small" variant="ghost" disabled={saving} onClick={() => void saveRecipe({ asNewVersion: true })}>حفظ إصدار جديد للوصفة</Button>}
                    </div>
                  )}
                </>
              )}
            </div>
          </section>

          {isPieceCalc && (
            <>
              {/* 2. الخامات والمستلزمات */}
              <section className="madar-calc-card">
                <div className="madar-calc-card-head">
                  <h3>2. الخامات والمستلزمات</h3>
                  <Badge tone="info">إجمالي قطع القص: {totalCutPartsCount} قطعة</Badge>
                </div>

                <div className="madar-cut-material-filters">
                  <Select label="الفئة" value={materialFilters.category} onChange={(e) => setMaterialFilters({ category: e.target.value, color: '', thickness: '', grade: '' })}>
                    <option value="">كل الفئات</option>
                    {categoryOptions.map((c) => <option key={c} value={c}>{c}</option>)}
                  </Select>
                  <Select label="اللون" value={materialFilters.color} onChange={(e) => setMaterialFilters((cur) => ({ ...cur, color: e.target.value, thickness: '', grade: '' }))}>
                    <option value="">كل الألوان</option>
                    {colorOptions.map((c) => <option key={c} value={c}>{c}</option>)}
                  </Select>
                  <Select label="السمك (مم)" value={materialFilters.thickness} onChange={(e) => setMaterialFilters((cur) => ({ ...cur, thickness: e.target.value, grade: '' }))}>
                    <option value="">كل السماكات</option>
                    {thicknessOptions.map((t) => <option key={t} value={t}>{t} مم</option>)}
                  </Select>
                  <Select label="الدرجة" value={materialFilters.grade} onChange={(e) => setMaterialFilters((cur) => ({ ...cur, grade: e.target.value }))}>
                    <option value="">كل الدرجات</option>
                    {gradeOptions.map((g) => <option key={g} value={g}>{g}</option>)}
                  </Select>
                </div>

                <div className="madar-calc-subhead">
                  <strong>مكونات القص (ألواح وقطاعات)</strong>
                  <div className="madar-inline-wrap">
                    <Input label="عرض الشفرة (مم)" type="number" min="0" step="0.5" value={kerfMm} onChange={(e) => setKerfMm(e.target.value)} />
                    <label className="madar-check-inline">
                      <input type="checkbox" checked={rotationAllowed} onChange={(e) => setRotationAllowed(e.target.checked)} />
                      <span>السماح بالتدوير</span>
                    </label>
                  </div>
                </div>

                {cutComponents.map((comp, idx) => {
                  const mat = materialByCode.get(comp.materialCode);
                  const profile = isProfileMaterial(mat);
                  const lineMeta = preview?.lineSources?.materials?.[idx];
                  const qtyBatch = Math.max(1, Number(comp.quantityPerProduct) || 1) * Math.max(1, Number(productCount) || 1);
                  return (
                    <div key={idx} className="madar-calc-row-box">
                      <div className="madar-form-grid">
                        <Input label="اسم المكون" value={comp.name} placeholder="مثال: وجه أكريليك"
                          onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, name: e.target.value } : r))} />
                        <Select id={`calc-cut-material-${idx}`} label="الصنف / الدرجة" value={comp.materialCode}
                          onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, materialCode: e.target.value } : r))}>
                          <option value="">اختر الخامة…</option>
                          {filteredMaterials.map((m) => (
                            <option key={m.id} value={m.code}>
                              {m.catalog_name || m.name}{m.grade_label ? ` · ${m.grade_label}` : ''} · {materialSheetSummary(m)}
                            </option>
                          ))}
                        </Select>
                        <Select label="وحدة المقاس" value={comp.dimensionUnit}
                          onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, dimensionUnit: e.target.value } : r))}>
                          <option value="mm">مليمتر (مم)</option>
                          <option value="cm">سنتيمتر (سم)</option>
                          <option value="m">متر (م)</option>
                        </Select>
                        {profile ? (
                          <Input id={`calc-cut-length-${idx}`} label={`الطول (${comp.dimensionUnit})`} type="number" min="0.01" step="any" value={comp.length}
                            onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, length: e.target.value } : r))} />
                        ) : (
                          <>
                            <Input id={`calc-cut-width-${idx}`} label={`العرض (${comp.dimensionUnit})`} type="number" min="0.01" step="any" value={comp.width}
                              onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, width: e.target.value } : r))} />
                            <Input label={`الطول (${comp.dimensionUnit})`} type="number" min="0.01" step="any" value={comp.height}
                              onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, height: e.target.value } : r))} />
                          </>
                        )}
                        <Input id={`calc-cut-qty-${idx}`} label={`العدد لكل منتج (الإجمالي ${qtyBatch})`} type="number" min="1" step="1" value={comp.quantityPerProduct}
                          onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, quantityPerProduct: e.target.value } : r))} />
                        {canViewFinance && (
                          <Input id={`calc-cut-cost-${idx}`} label="سعر شراء تقديري يدوي (اختياري)" type="number" min="0" step="0.01" value={comp.manualUnitCostEgp}
                            placeholder="عند غياب السعر"
                            onChange={(e) => setCutComponents((cur) => cur.map((r, i) => i === idx ? { ...r, manualUnitCostEgp: e.target.value } : r))} />
                        )}
                      </div>
                      <div className="madar-calc-row-meta">
                        {mat && <span className="madar-small madar-muted">{materialSheetSummary(mat)}</span>}
                        {lineMeta?.zeroStock && <Badge tone="warning">الرصيد صفر (شراء متوقع)</Badge>}
                        {canViewFinance && lineMeta && (
                          <Badge tone={lineMeta.priceSource === 'missing' ? 'danger' : 'info'}>
                            {PRICE_SOURCE_LABELS[lineMeta.priceSource] || lineMeta.priceSource}
                            {lineMeta.unitCostCents != null ? `: ${formatMoney(lineMeta.unitCostCents)}` : ''}
                          </Badge>
                        )}
                        {canViewFinance && lineMeta?.consumerReferences?.length > 0 && (
                          <span className="madar-small madar-muted">
                            سعر المستهلك المرجعي: {formatMoney(lineMeta.consumerReferences[0].price_cents ?? lineMeta.consumerReferences[0].grade_1_price_cents ?? 0)}
                          </span>
                        )}
                        {cutComponents.length > 1 && (
                          <Button size="small" variant="ghost" onClick={() => setCutComponents((cur) => cur.filter((_, i) => i !== idx))}>حذف المكون</Button>
                        )}
                      </div>
                    </div>
                  );
                })}
                <Button size="small" variant="secondary" onClick={() => setCutComponents((cur) => [...cur, emptyCutComponent()])}>
                  + إضافة مكون قص
                </Button>

                {compatibleOffcuts.length > 0 && (
                  <div className="madar-calc-offcuts">
                    <strong>بواقي متاحة للمقارنة (تظهر الوفر في الربح فقط ولا تخفض سعر البيع):</strong>
                    <div className="madar-inline-wrap">
                      {compatibleOffcuts.map((offcut) => {
                        const checked = selectedOffcutIds.includes(offcut.id);
                        return (
                          <label key={offcut.id} className="madar-check-inline">
                            <input type="checkbox" checked={checked} onChange={(e) => setSelectedOffcutIds((cur) =>
                              e.target.checked ? [...cur, offcut.id] : cur.filter((id) => id !== offcut.id))} />
                            <span>{offcut.name} ({offcut.dimensions}) · متاح {offcut.quantity}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="madar-calc-subhead">
                  <strong>المستلزمات والإكسسوارات (مسامير، لزق، شريط حرف)</strong>
                  <Button size="small" variant="secondary" onClick={() => setConsumables((cur) => [...cur, emptyConsumable()])}>
                    + إضافة مستلزم
                  </Button>
                </div>

                {consumables.map((item, idx) => {
                  const lineMeta = preview?.lineSources?.consumables?.[idx];
                  return (
                    <div key={idx} className="madar-calc-row-box">
                      <div className="madar-form-grid">
                        <Input label="اسم المستلزم" value={item.name} placeholder="مثال: مسمار تثبيت / لزق"
                          onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, name: e.target.value } : r))} />
                        <Select label="ربط بصنف مخزن (اختياري)" value={item.materialCode}
                          onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, materialCode: e.target.value } : r))}>
                          <option value="">بند حر غير مربوط</option>
                          {materials.map((m) => <option key={m.id} value={m.code}>{m.name} ({m.code})</option>)}
                        </Select>
                        <Select label="طريقة الاحتساب" value={item.pricingBasis}
                          onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, pricingBasis: e.target.value } : r))}>
                          <option value="per_product">لكل منتج (يُضرب في {productCount})</option>
                          <option value="per_batch">ثابت للدفعة بالكامل</option>
                          <option value="material_unit">بوحدة الصنف مباشرة</option>
                        </Select>
                        <Input label="الكمية" type="number" min="0" step="any" value={item.quantity}
                          onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, quantity: e.target.value } : r))} />
                        <Input label="الوحدة" value={item.unit}
                          onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, unit: e.target.value } : r))} />
                        <Input label="هالك يدوي %" type="number" min="0" max="100" step="1" value={item.manualWastePercent}
                          onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, manualWastePercent: e.target.value } : r))} />
                        {canViewFinance && (
                          <Input id={`calc-consumable-cost-${idx}`} label="سعر الوحدة اليدوي (جنيه)" type="number" min="0" step="0.01" value={item.manualUnitCostEgp}
                            onChange={(e) => setConsumables((cur) => cur.map((r, i) => i === idx ? { ...r, manualUnitCostEgp: e.target.value } : r))} />
                        )}
                      </div>
                      <div className="madar-calc-row-meta">
                        {lineMeta?.zeroStock && <Badge tone="warning">الرصيد صفر</Badge>}
                        {canViewFinance && lineMeta && (
                          <Badge tone={lineMeta.priceSource === 'missing' ? 'danger' : 'info'}>
                            {PRICE_SOURCE_LABELS[lineMeta.priceSource] || lineMeta.priceSource}
                            {lineMeta.costCents != null ? ` · الإجمالي ${formatMoney(lineMeta.costCents)}` : ''}
                          </Badge>
                        )}
                        <Button size="small" variant="ghost" onClick={() => setConsumables((cur) => cur.filter((_, i) => i !== idx))}>حذف</Button>
                      </div>
                    </div>
                  );
                })}
              </section>

              {/* 3. التشغيل والمصاريف */}
              <section className="madar-calc-card">
                <div className="madar-calc-card-head">
                  <h3>3. التشغيل والمصاريف</h3>
                  <Button size="small" variant="secondary" onClick={() => setOperations((cur) => [...cur, emptyOperation()])}>
                    + إضافة خطوة تشغيل
                  </Button>
                </div>

                {operations.map((op, idx) => (
                  <div key={idx} className="madar-calc-row-box">
                    <div className="madar-form-grid">
                      <Input label="العملية" value={op.label} placeholder="CNC / تجميع / دهان"
                        onChange={(e) => setOperations((cur) => cur.map((r, i) => i === idx ? { ...r, label: e.target.value } : r))} />
                      <Select label="طريقة تسعير الخطوة" value={op.mode}
                        onChange={(e) => setOperations((cur) => cur.map((r, i) => i === idx ? { ...r, mode: e.target.value } : r))}>
                        <option value="time">بالوقت (دقائق × معدل الساعة)</option>
                        <option value="operation">مبلغ ثابت للعملية</option>
                      </Select>
                      {op.mode === 'time' ? (
                        <>
                          <Input label="مدة التشغيل (دقيقة)" type="number" min="0" step="1" value={op.minutes}
                            onChange={(e) => setOperations((cur) => cur.map((r, i) => i === idx ? { ...r, minutes: e.target.value } : r))} />
                          {canViewFinance && (
                            <Input label="معدل ساعة مخصص (اختياري)" type="number" min="0" step="0.01" value={op.rateEgpPerHour}
                              placeholder="المعتمد افتراضياً"
                              onChange={(e) => setOperations((cur) => cur.map((r, i) => i === idx ? { ...r, rateEgpPerHour: e.target.value } : r))} />
                          )}
                        </>
                      ) : (
                        <Input label="تكلفة العملية (جنيه)" type="number" min="0" step="0.01" value={op.operationCostEgp}
                          onChange={(e) => setOperations((cur) => cur.map((r, i) => i === idx ? { ...r, operationCostEgp: e.target.value } : r))} />
                      )}
                      <Input label="ساعات العمالة" type="number" min="0" step="0.25" value={op.laborHours}
                        onChange={(e) => setOperations((cur) => cur.map((r, i) => i === idx ? { ...r, laborHours: e.target.value } : r))} />
                    </div>
                    {operations.length > 1 && (
                      <div className="madar-calc-row-meta">
                        <Button size="small" variant="ghost" onClick={() => setOperations((cur) => cur.filter((_, i) => i !== idx))}>حذف الخطوة</Button>
                      </div>
                    )}
                  </div>
                ))}

                <div className="madar-form-grid">
                  <Input label="ساعات عمالة إضافية" type="number" min="0" step="0.25" value={extraLaborHours}
                    onChange={(e) => setExtraLaborHours(e.target.value)} />
                  <Input label="نوع التشطيب" value={finishingType} onChange={(e) => setFinishingType(e.target.value)} placeholder="دهان / تلميع / تجليد" />
                  <Select label="وحدة التشطيب" value={finishingUnit} onChange={(e) => setFinishingUnit(e.target.value)}>
                    <option value="m2">متر مربع (م²)</option>
                    <option value="m">متر طولي (م)</option>
                    <option value="piece">قطعة</option>
                  </Select>
                  <Input label={`كمية التشطيب (${FINISHING_UNIT_LABELS[finishingUnit] || finishingUnit})`} type="number" min="0" step="any" value={finishingQuantity}
                    onChange={(e) => setFinishingQuantity(e.target.value)} />
                  <Input id="calc-finishing-cost" label="تكلفة وحدة التشطيب (جنيه)" type="number" min="0" step="0.01" value={finishingUnitCostEgp}
                    onChange={(e) => setFinishingUnitCostEgp(e.target.value)} />
                  <Select id="calc-transport-mode" label="النقل للدفعة" value={transportMode} onChange={(e) => { setTransportTouched(true); setTransportMode(e.target.value); }}>
                    <option value="none">بدون نقل (استلام من الورشة)</option>
                    <option value="suggested">
                      نقل بالسعر المعتمد{ratesData?.defaultTransportCents != null ? ` (${formatMoney(ratesData.defaultTransportCents)})` : ' (غير محدد)'}
                    </option>
                    <option value="manual">مبلغ يدوي للدفعة</option>
                  </Select>
                  {transportMode === 'manual' && (
                    <Input id="calc-transport-manual" label="تكلفة النقل اليدوية (جنيه)" type="number" min="0" step="0.01" value={transportCostEgp}
                      onChange={(e) => setTransportCostEgp(e.target.value)} />
                  )}
                  <label className="madar-check-inline">
                    <input type="checkbox" checked={installEnabled} onChange={(e) => setInstallEnabled(e.target.checked)} />
                    <span>تفعيل التركيب للدفعة</span>
                  </label>
                  {installEnabled && (
                    <Input id="calc-install-cost" label="تكلفة التركيب (جنيه)" type="number" min="0" step="0.01" value={installCostEgp}
                      onChange={(e) => setInstallCostEgp(e.target.value)} />
                  )}
                </div>
              </section>
            </>
          )}

          {/* Legacy modes */}
          {isDimensionPricing && (
            <section className="madar-calc-card">
              <div className="madar-calc-card-head">
                <h3>مدخلات خطة القص</h3>
                <Button size="small" variant="secondary" onClick={onRequestCutPlan}>فتح معاينة القص</Button>
              </div>
              {cutPlan ? (
                <div className="madar-form-grid">
                  <Input label="كمية التشطيب" type="number" min="0" step="1" value={finishingQuantity} onChange={(e) => setFinishingQuantity(e.target.value)} />
                  <Input label="سعر وحدة التشطيب (جنيه)" type="number" min="0" step="0.01" value={finishingUnitCostEgp} onChange={(e) => setFinishingUnitCostEgp(e.target.value)} />
                  <Input label="ساعات العمالة" type="number" min="0" step="0.25" value={laborHours} onChange={(e) => setLaborHours(e.target.value)} />
                  <Input label="دقائق الماكينة" type="number" min="0" step="1" value={machineMinutes} onChange={(e) => setMachineMinutes(e.target.value)} />
                  <Input label="نقل يدوي (جنيه)" type="number" min="0" step="0.01" value={transportCostEgp} onChange={(e) => setTransportCostEgp(e.target.value)} />
                  <Input label="مصاريف إضافية (جنيه)" type="number" min="0" step="0.01" value={overheadCostEgp} onChange={(e) => setOverheadCostEgp(e.target.value)} />
                  {onClearCutPlan && <Button size="small" variant="ghost" onClick={onClearCutPlan}>مسح خطة القص</Button>}
                </div>
              ) : (
                <div className="madar-alert madar-alert-info">اضغط «فتح معاينة القص» لتجهيز الألواح والقطاعات، أو اختر «حاسبة القطعة الموحدة».</div>
              )}
            </section>
          )}

          {productType === 'channel_letters' && (
            <section className="madar-calc-card"><div className="madar-form-grid">
              <Input label="ارتفاع الحرف (سم)" type="number" value={letterHeightCm} onChange={(e) => setLetterHeightCm(e.target.value)} />
              <Input label="عدد الحروف" type="number" value={letterCount} onChange={(e) => setLetterCount(e.target.value)} />
              <Input label="العمق (سم)" type="number" value={depthCm} onChange={(e) => setDepthCm(e.target.value)} />
              <Input label="سعر لوح الأكريليك (جنيه)" type="number" value={acrylicSheetCost} onChange={(e) => setAcrylicSheetCost(e.target.value)} />
              <Input label="سعر لوح الفوريكس (جنيه)" type="number" value={forexSheetCost} onChange={(e) => setForexSheetCost(e.target.value)} />
              <Input label="سعر وحدة LED (جنيه)" type="number" value={ledModuleCost} onChange={(e) => setLedModuleCost(e.target.value)} />
            </div></section>
          )}
          {productType === 'banner_flex' && (
            <section className="madar-calc-card"><div className="madar-form-grid">
              <Input label="العرض (متر)" type="number" step="0.1" value={bannerWidth} onChange={(e) => setBannerWidth(e.target.value)} />
              <Input label="الارتفاع (متر)" type="number" step="0.1" value={bannerHeight} onChange={(e) => setBannerHeight(e.target.value)} />
              <Input label="الكمية" type="number" value={bannerQty} onChange={(e) => setBannerQty(e.target.value)} />
            </div></section>
          )}
          {productType === 'cladding_facade' && (
            <section className="madar-calc-card"><div className="madar-form-grid">
              <Input label="عرض الواجهة (متر)" type="number" step="0.1" value={claddingWidth} onChange={(e) => setCladdingWidth(e.target.value)} />
              <Input label="ارتفاع الواجهة (متر)" type="number" step="0.1" value={claddingHeight} onChange={(e) => setCladdingHeight(e.target.value)} />
            </div></section>
          )}
        </div>

        {/* 4. النتيجة والتسعير */}
        <aside className="madar-piece-calc-summary">
          <section className="madar-calc-card">
            <h3>4. التسعير والنتيجة</h3>
            <div className="madar-form-grid">
              <Select label="وضع التسعير" value={pricingMode} onChange={(e) => setPricingMode(e.target.value)}>
                <option value="markup">إضافة % على التكلفة (Markup)</option>
                <option value="margin">هامش % من البيع (Margin)</option>
                <option value="cost_only">التكلفة فقط (0%)</option>
                <option value="manual">سعر بيع يدوي</option>
              </Select>
              {(pricingMode === 'markup' || pricingMode === 'margin') && (
                <Input label={pricingMode === 'markup' ? 'نسبة الإضافة %' : 'نسبة الهامش %'} type="number" min="0"
                  max={pricingMode === 'margin' ? '99' : undefined} step="0.5" value={ratePercent}
                  onChange={(e) => setRatePercent(e.target.value)} />
              )}
              {pricingMode === 'manual' && (
                <Input id="calc-manual-price" label="صافي سعر البيع للدفعة (جنيه)" type="number" min="0" step="0.01" value={manualPriceEgp}
                  onChange={(e) => setManualPriceEgp(e.target.value)} />
              )}
              <Select label="ضريبة القيمة المضافة" value={taxRateBps} onChange={(e) => setTaxRateBps(e.target.value)}>
                <option value="0">معفي / بدون ضريبة (0%)</option>
                <option value="1400">ضريبة القيمة المضافة (14%)</option>
              </Select>
            </div>

            {previewLoading && <div className="madar-small madar-muted">جارٍ تحديث الحسبة من الخادم…</div>}

            {preview?.blockers?.length > 0 && (
              <div className="madar-alert madar-alert-warning">
                <strong>بنود مطلوبة قبل حفظ العرض:</strong>
                <div className="madar-calc-blockers">
                  {preview.blockers.map((b, i) => {
                    const info = BLOCKER_INFO[b.code] || { label: b.code, action: 'تحديد الحقل' };
                    return (
                      <div key={`${b.code}-${i}`} className="madar-calc-blocker-item">
                        <span>• {info.label}{b.detail ? ` (${b.detail})` : ''}</span>
                        {b.fieldId && (
                          <Button size="small" variant="ghost" onClick={() => focusField(b.fieldId)}>
                            {info.action}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {preview && canViewFinance && (
              <div className="madar-calc-totals">
                <div><span>الخامات (خامة جديدة)</span><strong>{preview.referenceMaterialCostCents == null ? 'غير مكتملة' : formatMoney(preview.referenceMaterialCostCents)}</strong></div>
                <div><span>المستلزمات</span><strong>{formatMoney(preview.consumablesCostCents ?? 0)}</strong></div>
                <div><span>العمالة المباشرة ({preview.laborHours ?? 0} س)</span><strong>{formatMoney(preview.laborCostCents ?? 0)}</strong></div>
                <div><span>الماكينات</span><strong>{formatMoney((preview.machineCostCents ?? 0) - (preview.powerCostCents ?? 0))}</strong></div>
                <div><span>الكهرباء ({preview.powerIncludedInMachineRate ? 'ضمن الماكينة' : 'بالكيلووات'})</span><strong>{formatMoney(preview.powerCostCents ?? 0)}</strong></div>
                <div><span>المصاريف المشتركة</span><strong>{formatMoney(preview.overheadCostCents ?? 0)}</strong></div>
                <div><span>التشطيب ({preview.finishingQuantity ?? 0} {FINISHING_UNIT_LABELS[preview.finishingUnit] || preview.finishingUnit || ''})</span><strong>{formatMoney(preview.finishingCostCents ?? 0)}</strong></div>
                <div><span>النقل ({TRANSPORT_MODE_LABELS[preview.transportSource] || TRANSPORT_MODE_LABELS[preview.transportMode] || ''})</span><strong>{formatMoney(preview.transportCostCents ?? 0)}</strong></div>
                {installEnabled && <div><span>التركيب</span><strong>{formatMoney(preview.installCostCents ?? 0)}</strong></div>}
                <hr />
                <div><span>تكلفة الدفعة (خامة جديدة)</span><strong>{preview.referenceTotalCostCents == null ? 'غير مكتملة' : formatMoney(preview.referenceTotalCostCents)}</strong></div>
                <div><span>تكلفة الدفعة (بعد البواقي)</span><strong>{preview.actualTotalCostCents == null ? 'غير مكتملة' : formatMoney(preview.actualTotalCostCents)}</strong></div>
                <div><span>تكلفة القطعة الواحدة</span><strong>{preview.perProduct?.actualUnitCostCents == null ? 'غير مكتملة' : formatMoney(preview.perProduct.actualUnitCostCents)}</strong></div>
                {Number(preview.offcutSavingsCents ?? 0) > 0 && (
                  <div className="madar-calc-savings"><span>وفر البواقي</span><strong>{formatMoney(preview.offcutSavingsCents)}</strong></div>
                )}
                <hr />
                <div><span>سعر بيع الدفعة قبل الضريبة</span><strong>{preview.netSalePriceCents == null ? 'غير مكتمل' : formatMoney(preview.netSalePriceCents)}</strong></div>
                <div><span>سعر بيع القطعة قبل الضريبة</span><strong>{preview.perProduct?.netUnitSalePriceCents == null ? 'غير مكتمل' : formatMoney(preview.perProduct.netUnitSalePriceCents)}</strong></div>
                <div><span>الضريبة ({Number(preview.salesTaxRateBps ?? 0) / 100}%)</span><strong>{preview.salesTaxCents == null ? 'غير مكتمل' : formatMoney(preview.salesTaxCents)}</strong></div>
                <div className="madar-calc-grand"><span>إجمالي الدفعة بعد الضريبة</span><strong>{preview.grossTotalCents == null ? 'غير مكتمل' : formatMoney(preview.grossTotalCents)}</strong></div>
                <div><span>إجمالي القطعة بعد الضريبة</span><strong>{preview.perProduct?.grossUnitSalePriceCents == null ? 'غير مكتمل' : formatMoney(preview.perProduct.grossUnitSalePriceCents)}</strong></div>
                <div><span>الربح المتوقع</span><strong>{preview.expectedProfitCents == null ? 'غير مكتمل' : formatMoney(preview.expectedProfitCents)}</strong></div>
                <div><span>الإضافة % / الهامش %</span><strong>{preview.markupPercent ?? 0}% / {preview.marginPercent ?? 0}%</strong></div>
              </div>
            )}

            {preview && !canViewFinance && (
              <div className="madar-alert madar-alert-info">
                تم التحقق من الكميات والمقاسات. التفاصيل المالية متاحة لصلاحيات الحسابات فقط.
              </div>
            )}
          </section>
        </aside>

        <div className="madar-calc-sticky-actions">
          <span className="madar-small madar-muted">
            {previewLoading ? 'جارٍ تحديث المعاينة…' : calcReady ? 'المعاينة جاهزة ومطابقة للمدخلات.' : 'استكمل البنود المطلوبة لتفعيل الحفظ.'}
          </span>
          <div className="madar-inline-wrap">
            <Button variant="secondary" onClick={onClose}>إغلاق</Button>
            <Button type="submit" disabled={saving || !calcReady}>
              <Icon name="check" size={16} />
              {saving ? 'جارٍ الحفظ…' : 'استخدام في عرض سعر'}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
