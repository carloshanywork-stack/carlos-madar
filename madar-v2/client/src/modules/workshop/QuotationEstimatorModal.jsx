import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

export default function QuotationEstimatorModal({ open, onClose, onCreated, clients = [], cutPlan = null, onClearCutPlan, canViewFinance = false }) {
  const { data: materialsData } = useApi('/api/warehouse/materials', { enabled: open });
  const catalogMaterials = materialsData?.materials ?? materialsData ?? [];

  const [productType, setProductType] = useState('dimension_pricing');
  const [clientId, setClientId] = useState('');
  const [title, setTitle] = useState('');
  const [pricingMode, setPricingMode] = useState('markup'); // 'cost_only' | 'markup' | 'margin' | 'manual'
  const [ratePercent, setRatePercent] = useState('25');
  const [manualPriceEgp, setManualPriceEgp] = useState('');
  const [taxRateBps, setTaxRateBps] = useState('0');

  // Dimension pricing specs (mm + piece count + multi-material + separated costs)
  const [widthMm, setWidthMm] = useState('1000');
  const [heightMm, setHeightMm] = useState('500');
  const [pieceCount, setPieceCount] = useState('1');
  const [selectedMaterials, setSelectedMaterials] = useState([{ materialId: '', quantityOverride: '' }]);
  const [finishingCostEgp, setFinishingCostEgp] = useState('');
  const [finishingQuantity, setFinishingQuantity] = useState('0');
  const [finishingUnitCostEgp, setFinishingUnitCostEgp] = useState('');
  const [finishingType, setFinishingType] = useState('دهان');
  const [finishingUnit, setFinishingUnit] = useState('m2');
  const [laborHours, setLaborHours] = useState('0');
  const [laborHourlyRateEgp, setLaborHourlyRateEgp] = useState('100');
  const [machineCostEgp, setMachineCostEgp] = useState('0');
  const [machineMinutes, setMachineMinutes] = useState('0');
  const [machineHourlyRateEgp, setMachineHourlyRateEgp] = useState('');
  const [machinePricingMode, setMachinePricingMode] = useState('time');
  const [machineOperationCostEgp, setMachineOperationCostEgp] = useState('');
  const [transportCostEgp, setTransportCostEgp] = useState('');
  const [estimatedTransportCostEgp, setEstimatedTransportCostEgp] = useState('');
  const [installEnabled, setInstallEnabled] = useState(false);
  const [installCostEgp, setInstallCostEgp] = useState('');
  const [overheadCostEgp, setOverheadCostEgp] = useState('');

  // Lettering specs
  const [letterHeightCm, setLetterHeightCm] = useState('40');
  const [letterCount, setLetterCount] = useState('10');
  const [depthCm, setDepthCm] = useState('8');
  const [acrylicSheetCost, setAcrylicSheetCost] = useState('1250');
  const [forexSheetCost, setForexSheetCost] = useState('450');
  const [ledModuleCost, setLedModuleCost] = useState('12');

  // Banner specs
  const [bannerWidth, setBannerWidth] = useState('4');
  const [bannerHeight, setBannerHeight] = useState('2');
  const [bannerQty, setBannerQty] = useState('1');

  // Cladding specs
  const [claddingWidth, setCladdingWidth] = useState('6');
  const [claddingHeight, setCladdingHeight] = useState('3');

  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const previewSeqRef = useRef(0);
  const preparationStartedAtRef = useRef(null);

  useEffect(() => {
    if (open) {
      if (preparationStartedAtRef.current === null) preparationStartedAtRef.current = performance.now();
    } else {
      preparationStartedAtRef.current = null;
    }
  }, [open]);

  const buildPayload = useCallback((overridePricingMode = null) => {
    const mode = overridePricingMode || pricingMode;
    const numericRate = Math.max(0, Number(ratePercent === '' ? 0 : ratePercent) || 0) / 100;

    let specifications = {};
    if (productType === 'dimension_pricing') {
      specifications = {
        widthMm: widthMm === '' ? 0 : Number(widthMm),
        heightMm: heightMm === '' ? 0 : Number(heightMm),
        pieceCount: pieceCount === '' ? 1 : Number(pieceCount),
        materials: selectedMaterials
          .filter((item) => item.materialId)
          .map((item) => ({
            materialId: Number(item.materialId),
            ...(item.quantityOverride !== '' ? { quantityOverride: Number(item.quantityOverride) } : {}),
          })),
        finishingCostCents: finishingCostEgp === '' ? 0 : egpToCents(finishingCostEgp),
        laborHours: laborHours === '' ? 0 : Number(laborHours),
        laborHourlyRateCents: laborHourlyRateEgp === '' ? 0 : egpToCents(laborHourlyRateEgp),
        machineCostCents: machineCostEgp === '' ? 0 : egpToCents(machineCostEgp),
        transportCostCents: transportCostEgp === '' ? 0 : egpToCents(transportCostEgp),
        installCostCents: installCostEgp === '' ? 0 : egpToCents(installCostEgp),
        overheadCostCents: overheadCostEgp === '' ? 0 : egpToCents(overheadCostEgp),
      };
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

    const comparisonCutPlan = cutPlan ? {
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
    cutPlan, depthCm, estimatedTransportCostEgp, finishingCostEgp, forexSheetCost, heightMm, installCostEgp,
    finishingQuantity, finishingUnitCostEgp, finishingType, finishingUnit, installEnabled, laborHourlyRateEgp, laborHours, ledModuleCost, letterCount, letterHeightCm,
    machineCostEgp, machineHourlyRateEgp, machineMinutes, machineOperationCostEgp, machinePricingMode, manualPriceEgp, overheadCostEgp, pieceCount, pricingMode,
    productType, ratePercent, selectedMaterials, taxRateBps, transportCostEgp, widthMm,
  ]);

  const runServerPreview = useCallback(async (overrideMode = null) => {
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setError('');
    setPreview(null);
    try {
      const payload = buildPayload(overrideMode);
      const result = await api.post('/api/workshop/quotations/estimate-preview', {
        ...payload,
        ...(clientId ? { clientId: Number(clientId) } : {}),
      });
      if (seq === previewSeqRef.current) setPreview(result);
    } catch (caught) {
      if (seq === previewSeqRef.current) setError(errorMessage(caught));
    } finally {
      if (seq === previewSeqRef.current) setPreviewLoading(false);
    }
  }, [buildPayload]);

  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setTimeout(() => {
      void runServerPreview();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, runServerPreview]);

  const usedMaterialIds = useMemo(
    () => new Set(selectedMaterials.map((item) => String(item.materialId)).filter(Boolean)),
    [selectedMaterials],
  );

  async function handleSaveQuotation(event) {
    event.preventDefault();
    if (!clientId) { setError('اختر العميل أولاً.'); return; }
    if (!title.trim()) { setError('اكتب عنواناً أو وصفاً مختصراً لعرض السعر.'); return; }
    if (cutPlan && (!preview || preview.ready !== true)) {
      setError('أكمل مدخلات التكلفة الناقصة وأعد حساب السعر قبل حفظ عرض السعر.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = buildPayload();
      const preparationDurationSeconds = preparationStartedAtRef.current === null
        ? 0 : Math.floor((performance.now() - preparationStartedAtRef.current) / 1000);
      const created = await api.post('/api/workshop/quotations', {
        clientId: Number(clientId),
        title: title.trim(),
        preparationDurationSeconds,
        ...payload,
      });
      if (onCreated) onCreated(created);
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open={open} title="حاسبة تكاليف عروض الأسعار والتصنيع" onClose={onClose}>
      <form onSubmit={handleSaveQuotation} className="madar-stack">
        {error && <div className="madar-alert madar-alert-error">{error}</div>}

        {cutPlan && (
          <div className="madar-alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
            <span>
              خطة قص مرفقة: ستُجمَّد مدخلاتها ونتيجتها مع هذا العرض ولن تُحتسب خامتها مرتين.
            </span>
            {onClearCutPlan && (
              <Button type="button" size="small" variant="ghost" onClick={onClearCutPlan}>إزالة الخطة</Button>
            )}
          </div>
        )}

        <div className="madar-quotation-header-grid">
          <Select label="العميل" required value={clientId} onChange={(e) => setClientId(e.target.value)}>
            <option value="">اختر العميل...</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({c.code})</option>
            ))}
          </Select>

          <Select label="وضع التسعير / القالب" value={productType} onChange={(e) => setProductType(e.target.value)}>
            <option value="dimension_pricing">تسعير بالمقاس وخامات المخزن (مم)</option>
            <option value="channel_letters">حروف مجسمة أكريليك مضيئة 3D</option>
            <option value="banner_flex">بانر وفلكس مع شاسيه حديد</option>
            <option value="cladding_facade">واجهة تجليد كلادينج ألومنيوم</option>
          </Select>

          <Select label="ضريبة القيمة المضافة" value={taxRateBps} onChange={(e) => setTaxRateBps(e.target.value)}>
            <option value="0">بدون ضريبة</option>
            <option value="1400">14% (تُضاف على الصافي)</option>
          </Select>
        </div>

        <Input
          label="عنوان المقايسة"
          required
          placeholder="مثال: لوحة خشب وحديد بالمقاس أو يافطة حروف"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />

        <div className="madar-quotation-form-panel">
          <h4 style={{ margin: '0 0 10px 0', fontSize: '0.9rem' }}>المحددات الهندسية وخامات المخزن</h4>

          {productType === 'dimension_pricing' && !cutPlan && (
            <div className="madar-stack" style={{ gap: 10 }}>
              <div className="madar-quotation-spec-grid madar-quotation-spec-grid-three">
                <Input label="الطول (ملّيمتر)" type="number" min="0" value={widthMm} onChange={(e) => setWidthMm(e.target.value)} />
                <Input label="العرض (ملّيمتر)" type="number" min="0" value={heightMm} onChange={(e) => setHeightMm(e.target.value)} />
                <Input label="عدد القطع" type="number" min="1" value={pieceCount} onChange={(e) => setPieceCount(e.target.value)} />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <strong style={{ fontSize: '0.85rem' }}>خامات كتالوج المخزن</strong>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    onClick={() => setSelectedMaterials((prev) => [...prev, { materialId: '', quantityOverride: '' }])}
                  >+ إضافة خامة</Button>
                </div>
                {selectedMaterials.map((row, idx) => (
                  <div key={idx} className="madar-quotation-material-row">
                    <Select
                      label={idx === 0 ? 'الخامة' : undefined}
                      value={row.materialId}
                      onChange={(e) => setSelectedMaterials((prev) => prev.map((item, i) => i === idx ? { ...item, materialId: e.target.value } : item))}
                    >
                      <option value="">-- اختر خامة --</option>
                      {catalogMaterials.map((m) => (
                        <option
                          key={m.id}
                          value={m.id}
                          disabled={usedMaterialIds.has(String(m.id)) && String(row.materialId) !== String(m.id)}
                        >
                          {m.code} - {m.name} ({m.unit} · {formatMoney(m.unit_cost_cents ?? 0)})
                        </option>
                      ))}
                    </Select>
                    <Input
                      label={idx === 0 ? 'كمية صريحة (اختياري)' : undefined}
                      type="number"
                      step="any"
                      min="0"
                      placeholder="تلقائي بالمقاس"
                      value={row.quantityOverride}
                      onChange={(e) => setSelectedMaterials((prev) => prev.map((item, i) => i === idx ? { ...item, quantityOverride: e.target.value } : item))}
                    />
                    {selectedMaterials.length > 1 && (
                      <Button
                        type="button"
                        size="small"
                        variant="ghost"
                        onClick={() => setSelectedMaterials((prev) => prev.filter((_, i) => i !== idx))}
                      >حذف</Button>
                    )}
                  </div>
                ))}
              </div>

              <div className="madar-quotation-spec-grid madar-quotation-spec-grid-three">
                <Input label="التشطيب (ج.م)" type="number" step="0.01" min="0" placeholder="اختياري (فارغ)" value={finishingCostEgp} onChange={(e) => setFinishingCostEgp(e.target.value)} />
                <Input label="ساعات العمالة" type="number" step="0.5" min="0" value={laborHours} onChange={(e) => setLaborHours(e.target.value)} />
                <Input label="أجر ساعة العمالة (ج.م)" type="number" step="1" min="0" value={laborHourlyRateEgp} onChange={(e) => setLaborHourlyRateEgp(e.target.value)} />
                <Input label="التشغيل والماكينات (ج.م)" type="number" step="0.01" min="0" value={machineCostEgp} onChange={(e) => setMachineCostEgp(e.target.value)} />
                <Input label="النقل (ج.م)" type="number" step="0.01" min="0" value={transportCostEgp} onChange={(e) => setTransportCostEgp(e.target.value)} />
                <Input label="التركيب (ج.م)" type="number" step="0.01" min="0" value={installCostEgp} onChange={(e) => setInstallCostEgp(e.target.value)} />
                <Input label="مصاريف إضافية (ج.م)" type="number" step="0.01" min="0" value={overheadCostEgp} onChange={(e) => setOverheadCostEgp(e.target.value)} />
              </div>
            </div>
          )}

          {productType === 'dimension_pricing' && cutPlan && (
            <div className="madar-stack" style={{ gap: 10 }}>
              <div className="madar-cut-plan-result">
                {cutPlan.templateSnapshot && <div>القالب: {cutPlan.templateSnapshot.label} — إصدار {cutPlan.templateSnapshot.version}</div>}
                {(cutPlan.itemLines ?? []).map((line, index) => (
                  <div key={`sheet-${index}`}>{line.quantity} × {line.part?.widthMm}×{line.part?.heightMm} مم — {line.part?.name || line.part?.code} ({line.part?.sku || line.part?.code})</div>
                ))}
                {(cutPlan.profileLines ?? []).map((line, index) => (
                  <div key={`profile-${index}`}>{line.quantity} × طول {line.lengthMm} مم — {line.name || line.code} ({line.sku || line.code})</div>
                ))}
                <div>السعر المرجعي يعتمد على خامات جديدة، والخطة الفعلية تستخدم البواقي التي اخترتها.</div>
              </div>
              <div className="madar-quotation-spec-grid madar-quotation-spec-grid-three">
                <Input label="نوع التشطيب" value={finishingType} onChange={(event) => setFinishingType(event.target.value)} />
                <Select label="وحدة التشطيب" value={finishingUnit} onChange={(event) => setFinishingUnit(event.target.value)}>
                  <option value="m2">متر مربع</option>
                  <option value="liter">لتر</option>
                  <option value="meter">متر طولي</option>
                  <option value="unit">وحدة</option>
                </Select>
                <Input label="كمية التشطيب" type="number" min="0" value={finishingQuantity} onChange={(event) => setFinishingQuantity(event.target.value)} />
                <Input label="تكلفة الوحدة للتشطيب (ج.م)" type="number" step="0.01" min="0" placeholder="المعدل المطلوب عند وجود كمية" value={finishingUnitCostEgp} onChange={(event) => setFinishingUnitCostEgp(event.target.value)} />
                <Input label="ساعات العمل المقدرة (عرض فقط)" type="number" step="0.5" min="0" value={laborHours} onChange={(event) => setLaborHours(event.target.value)} />
                <Select label="أساس تكلفة الماكينة" value={machinePricingMode} onChange={(event) => setMachinePricingMode(event.target.value)}>
                  <option value="time">بالوقت ومعدل الساعة</option>
                  <option value="operation">معدل ثابت للعملية</option>
                </Select>
                {machinePricingMode === 'time' ? (
                  <>
                    <Input label="دقائق تشغيل الماكينة" type="number" min="0" value={machineMinutes} onChange={(event) => setMachineMinutes(event.target.value)} />
                    <Input label="معدل تشغيل الماكينة (ج.م/ساعة)" type="number" step="0.01" min="0" placeholder="معدل مطلوب عند إدخال وقت" value={machineHourlyRateEgp} onChange={(event) => setMachineHourlyRateEgp(event.target.value)} />
                  </>
                ) : (
                  <Input label="تكلفة العملية (ج.م/طلب)" type="number" step="0.01" min="0" placeholder="معدل مطلوب" value={machineOperationCostEgp} onChange={(event) => setMachineOperationCostEgp(event.target.value)} />
                )}
                <Input label="النقل اليدوي (ج.م/طلب)" type="number" step="0.01" min="0" placeholder="فارغ لاستخدام التقدير" value={transportCostEgp} onChange={(event) => setTransportCostEgp(event.target.value)} />
                <Input label="تقدير النقل (ج.م/طلب)" type="number" step="0.01" min="0" placeholder="يُستخدم عند ترك النقل اليدوي فارغًا" value={estimatedTransportCostEgp} onChange={(event) => setEstimatedTransportCostEgp(event.target.value)} />
                <Input label="مصاريف أخرى (ج.م/طلب)" type="number" step="0.01" min="0" placeholder="اختياري" value={overheadCostEgp} onChange={(event) => setOverheadCostEgp(event.target.value)} />
              </div>
              <label className="madar-cut-plan-install-toggle">
                <input type="checkbox" checked={installEnabled} onChange={(event) => setInstallEnabled(event.target.checked)} />
                إضافة التركيب إلى التكلفة
              </label>
              {installEnabled && (
                <Input label="تكلفة التركيب (ج.م/طلب)" type="number" step="0.01" min="0" placeholder="أدخل التكلفة أو اتركها لملاحظة المعدل الناقص" value={installCostEgp} onChange={(event) => setInstallCostEgp(event.target.value)} />
              )}
            </div>
          )}

          {productType === 'channel_letters' && (
            <div className="madar-quotation-spec-grid madar-quotation-spec-grid-three">
              <Input label="ارتفاع الحرف (سم)" type="number" min="10" max="300" value={letterHeightCm} onChange={(e) => setLetterHeightCm(e.target.value)} />
              <Input label="عدد الحروف" type="number" min="1" max="100" value={letterCount} onChange={(e) => setLetterCount(e.target.value)} />
              <Input label="بروز الجنب (سم)" type="number" min="3" max="50" value={depthCm} onChange={(e) => setDepthCm(e.target.value)} />
              <Input label="سعر لوح الأكريليك (ج.م)" type="number" value={acrylicSheetCost} onChange={(e) => setAcrylicSheetCost(e.target.value)} />
              <Input label="سعر لوح الفوركس (ج.م)" type="number" value={forexSheetCost} onChange={(e) => setForexSheetCost(e.target.value)} />
              <Input label="سعر ليد الحقن (ج.م)" type="number" value={ledModuleCost} onChange={(e) => setLedModuleCost(e.target.value)} />
            </div>
          )}

          {productType === 'banner_flex' && (
            <div className="madar-quotation-spec-grid madar-quotation-spec-grid-three">
              <Input label="العرض (متر)" type="number" step="0.1" value={bannerWidth} onChange={(e) => setBannerWidth(e.target.value)} />
              <Input label="الارتفاع (متر)" type="number" step="0.1" value={bannerHeight} onChange={(e) => setBannerHeight(e.target.value)} />
              <Input label="الكمية" type="number" min="1" value={bannerQty} onChange={(e) => setBannerQty(e.target.value)} />
            </div>
          )}

          {productType === 'cladding_facade' && (
            <div className="madar-quotation-spec-grid madar-quotation-spec-grid-two">
              <Input label="عرض الواجهة (متر)" type="number" step="0.1" value={claddingWidth} onChange={(e) => setCladdingWidth(e.target.value)} />
              <Input label="ارتفاع الواجهة (متر)" type="number" step="0.1" value={claddingHeight} onChange={(e) => setCladdingHeight(e.target.value)} />
            </div>
          )}
        </div>

        {/* Pricing Strategy */}
        <div className="madar-quotation-pricing-panel">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <Button type="button" size="small" variant={pricingMode === 'cost_only' ? 'primary' : 'secondary'} onClick={() => { setPricingMode('cost_only'); void runServerPreview('cost_only'); }}>
                حساب التكلفة فقط
              </Button>
              <Button type="button" size="small" variant={pricingMode === 'markup' ? 'primary' : 'secondary'} onClick={() => setPricingMode('markup')}>
                سعر مقترح (إضافة % على التكلفة)
              </Button>
              <Button type="button" size="small" variant={pricingMode === 'margin' ? 'primary' : 'secondary'} onClick={() => setPricingMode('margin')}>
                سعر مقترح (هامش % من البيع)
              </Button>
              <Button type="button" size="small" variant={pricingMode === 'manual' ? 'primary' : 'secondary'} onClick={() => setPricingMode('manual')}>
                سعر يدوي
              </Button>
            </div>
            {(pricingMode === 'markup' || pricingMode === 'margin') && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label style={{ fontSize: '0.85rem' }}>النسبة %</label>
                <input
                  type="number"
                  min="0"
                  max={pricingMode === 'margin' ? '100' : '500'}
                  step="0.5"
                  value={ratePercent}
                  onChange={(e) => setRatePercent(e.target.value)}
                  className="madar-quotation-pricing-input"
                />
              </div>
            )}
            {pricingMode === 'manual' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label style={{ fontSize: '0.85rem' }}>السعر اليدوي (ج.م)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={manualPriceEgp}
                  onChange={(e) => setManualPriceEgp(e.target.value)}
                  placeholder="أدخل السعر"
                  className="madar-quotation-pricing-input madar-quotation-price-input"
                />
              </div>
            )}
          </div>

          {canViewFinance && preview?.comparison && (
            <div className="madar-quotation-comparison" aria-live="polite">
              <strong>مقارنة الخطة</strong>
              <div className="madar-quotation-preview-grid">
                <div className="madar-quotation-preview-card"><small>التكلفة المرجعية — خامات جديدة</small><div>{preview.comparison.reference.costCents == null ? 'معدلات ناقصة' : formatMoney(preview.comparison.reference.costCents)}</div></div>
                <div className="madar-quotation-preview-card"><small>التكلفة الفعلية — مع البواقي</small><div>{preview.comparison.actual.costCents == null ? 'معدلات ناقصة' : formatMoney(preview.comparison.actual.costCents)}</div></div>
                <div className="madar-quotation-preview-card"><small>وحدات الشراء الجديدة</small><div>{preview.comparison.actual.purchaseUnits} بدل {preview.comparison.reference.purchaseUnits}</div></div>
                <div className="madar-quotation-preview-card"><small>قيمة الشراء المرجعية</small><div>{formatMoney(preview.comparison.reference.purchaseCostCents)}</div></div>
                <div className="madar-quotation-preview-card"><small>قيمة الشراء الفعلية</small><div>{formatMoney(preview.comparison.actual.purchaseCostCents)}</div></div>
                <div className="madar-quotation-preview-card"><small>وفر شراء الخامة الجديدة</small><div>{formatMoney(preview.comparison.newPurchaseSavingsCents)}</div></div>
                <div className="madar-quotation-preview-card"><small>القيمة الدفترية للبواقي المستهلكة</small><div>{preview.comparison.actual.offcutBookValueCents == null ? 'غير معلومة' : formatMoney(preview.comparison.actual.offcutBookValueCents)}</div></div>
                <div className="madar-quotation-preview-card"><small>صافي الوفر (المرجعية − الفعلية)</small><div>{preview.comparison.netSavingsCents == null ? 'غير مكتمل' : formatMoney(preview.comparison.netSavingsCents)}</div></div>
              </div>
              <div>
                الألواح: {preview.comparison.actual.cutPlan.placements.length} قطعة موزعة،{' '}
                {preview.comparison.actual.cutPlan.sources.reduce((total, source) => total + (source.remnants?.length ?? 0), 0)} باقي قابل للإرجاع،{' '}
                {preview.comparison.actual.cutPlan.sources.reduce((total, source) => total + (source.scrap?.length ?? 0), 0)} هالك.
                {' '}القطاعات: {preview.comparison.actual.profilePlan.cuts.length} قصّة؛{' '}
                البواقي الطولية غير المصنفة: {preview.comparison.actual.profilePlan.unclassifiedRemainders.length}.
              </div>
              {preview.comparison.shortages.length > 0 && <div className="madar-alert madar-alert-warning">قطع غير موزعة: {preview.comparison.shortages.map((shortage) => shortage.code).join('، ')}</div>}
              {!preview.ready && <div className="madar-alert madar-alert-warning">مدخلات مطلوبة قبل تثبيت السعر: {preview.comparison.blockers.map((blocker) => blocker.detail).join('، ')}</div>}
              {preview.ready && <div className="madar-alert">النقل: {preview.comparison.breakdown.transportSource === 'manual' ? 'قيمة يدوية' : 'تقدير'}؛ ساعات العمل ({preview.comparison.laborHours}) للعرض ولا تدخل في التكلفة.</div>}
            </div>
          )}

          {preview?.breakdown?.materials?.length > 0 && (
            <div className="madar-quotation-breakdown">
              <strong>تفصيل الخامات:</strong>
              {preview.breakdown.materials.map((m, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
                  <span>{m.name} ({m.quantity} {m.unit})</span>
                  <span>{formatMoney(m.costCents)}</span>
                </div>
              ))}
            </div>
          )}

          {canViewFinance && preview && (
            <div className="madar-quotation-preview-grid">
              <div className="madar-quotation-preview-card">
                <small>إجمالي التكلفة</small>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, marginTop: 4 }}>{preview.totalCostCents == null ? 'غير مكتمل' : formatMoney(preview.totalCostCents)}</div>
              </div>
              <div className="madar-quotation-preview-card">
                <small>صافي سعر البيع</small>
                <div className="madar-quotation-value-success">{formatMoney(preview.netSalePriceCents)}</div>
              </div>
              <div className="madar-quotation-preview-card">
                <small>الربح المتوقع</small>
                <div className="madar-quotation-value-accent">{formatMoney(preview.expectedProfitCents)}</div>
              </div>
              <div className="madar-quotation-preview-card">
                <small>الهامش / الإضافة</small>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, marginTop: 4 }}>{preview.marginPercent}% / {preview.markupPercent}%</div>
              </div>
            </div>
          )}

          {preview && Number(taxRateBps) > 0 && (
            <div className="madar-quotation-tax-total">
              الإجمالي شامل الضريبة: <strong>{formatMoney(preview.grossTotalCents)}</strong> (ضريبة {formatMoney(preview.salesTaxCents)})
            </div>
          )}

          {preview?.needsApproval && (
            <div className="madar-quotation-approval-warning" role="status">
              ⚠️ تنبيه: هامش الربح أقل من 20%. سيتطلب عرض السعر اعتماداً خاصاً من الإدارة قبل إصداره.
            </div>
          )}
          {previewLoading && <div className="madar-quotation-loading" role="status">جارٍ التحديث من الخادم…</div>}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <Button variant="secondary" type="button" onClick={onClose} disabled={saving}>إلغاء</Button>
          <Button variant="primary" type="submit" disabled={saving || previewLoading || (Boolean(cutPlan) && preview?.ready !== true)}>
            {saving ? 'جارٍ الحفظ…' : 'حفظ عرض السعر وتجميد اللقطة'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
