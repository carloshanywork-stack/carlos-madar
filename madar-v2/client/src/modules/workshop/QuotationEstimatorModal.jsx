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
  const [laborHours, setLaborHours] = useState('0');
  const [laborHourlyRateEgp, setLaborHourlyRateEgp] = useState('100');
  const [machineCostEgp, setMachineCostEgp] = useState('0');
  const [transportCostEgp, setTransportCostEgp] = useState('0');
  const [installCostEgp, setInstallCostEgp] = useState('0');
  const [overheadCostEgp, setOverheadCostEgp] = useState('0');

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

    return {
      productType,
      specifications,
      pricingMode: mode,
      targetMargin: mode === 'cost_only' ? 0 : numericRate,
      salesTaxRateBps: Number(taxRateBps) || 0,
      ...(mode === 'manual' && manualPriceEgp !== '' ? { manualNetSalePriceCents: egpToCents(manualPriceEgp) } : {}),
      ...(cutPlan ? { cutPlan } : {}),
    };
  }, [
    acrylicSheetCost, bannerHeight, bannerQty, bannerWidth, claddingHeight, claddingWidth,
    cutPlan, depthCm, finishingCostEgp, forexSheetCost, heightMm, installCostEgp,
    laborHourlyRateEgp, laborHours, ledModuleCost, letterCount, letterHeightCm,
    machineCostEgp, manualPriceEgp, overheadCostEgp, pieceCount, pricingMode,
    productType, ratePercent, selectedMaterials, taxRateBps, transportCostEgp, widthMm,
  ]);

  const runServerPreview = useCallback(async (overrideMode = null) => {
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setError('');
    try {
      const payload = buildPayload(overrideMode);
      const result = await api.post('/api/workshop/quotations/estimate-preview', payload);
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
    setSaving(true);
    setError('');
    try {
      const payload = buildPayload();
      const created = await api.post('/api/workshop/quotations', {
        clientId: Number(clientId),
        title: title.trim(),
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
              <Button size="small" variant="ghost" onClick={onClearCutPlan}>إزالة الخطة</Button>
            )}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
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

        <div style={{ background: 'var(--madar-surface-subtle, #f8fafc)', padding: 14, borderRadius: 8 }}>
          <h4 style={{ margin: '0 0 10px 0', fontSize: '0.9rem' }}>المحددات الهندسية وخامات المخزن</h4>

          {productType === 'dimension_pricing' && (
            <div className="madar-stack" style={{ gap: 10 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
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
                  <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 1fr auto', gap: 8, marginBottom: 6, alignItems: 'end' }}>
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

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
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

          {productType === 'channel_letters' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
              <Input label="ارتفاع الحرف (سم)" type="number" min="10" max="300" value={letterHeightCm} onChange={(e) => setLetterHeightCm(e.target.value)} />
              <Input label="عدد الحروف" type="number" min="1" max="100" value={letterCount} onChange={(e) => setLetterCount(e.target.value)} />
              <Input label="بروز الجنب (سم)" type="number" min="3" max="50" value={depthCm} onChange={(e) => setDepthCm(e.target.value)} />
              <Input label="سعر لوح الأكريليك (ج.م)" type="number" value={acrylicSheetCost} onChange={(e) => setAcrylicSheetCost(e.target.value)} />
              <Input label="سعر لوح الفوركس (ج.م)" type="number" value={forexSheetCost} onChange={(e) => setForexSheetCost(e.target.value)} />
              <Input label="سعر ليد الحقن (ج.م)" type="number" value={ledModuleCost} onChange={(e) => setLedModuleCost(e.target.value)} />
            </div>
          )}

          {productType === 'banner_flex' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
              <Input label="العرض (متر)" type="number" step="0.1" value={bannerWidth} onChange={(e) => setBannerWidth(e.target.value)} />
              <Input label="الارتفاع (متر)" type="number" step="0.1" value={bannerHeight} onChange={(e) => setBannerHeight(e.target.value)} />
              <Input label="الكمية" type="number" min="1" value={bannerQty} onChange={(e) => setBannerQty(e.target.value)} />
            </div>
          )}

          {productType === 'cladding_facade' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <Input label="عرض الواجهة (متر)" type="number" step="0.1" value={claddingWidth} onChange={(e) => setCladdingWidth(e.target.value)} />
              <Input label="ارتفاع الواجهة (متر)" type="number" step="0.1" value={claddingHeight} onChange={(e) => setCladdingHeight(e.target.value)} />
            </div>
          )}
        </div>

        {/* Pricing Strategy */}
        <div style={{ background: '#0f172a', color: '#f8fafc', padding: 16, borderRadius: 8 }}>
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
                  max={pricingMode === 'margin' ? '99' : '500'}
                  step="0.5"
                  value={ratePercent}
                  onChange={(e) => setRatePercent(e.target.value)}
                  style={{ width: 80, padding: '4px 8px', borderRadius: 4, border: '1px solid #334155', background: '#1e293b', color: '#fff' }}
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
                  style={{ width: 120, padding: '4px 8px', borderRadius: 4, border: '1px solid #334155', background: '#1e293b', color: '#fff' }}
                />
              </div>
            )}
          </div>

          {preview?.breakdown?.materials?.length > 0 && (
            <div style={{ marginBottom: 10, fontSize: '0.8rem', background: '#1e293b', padding: 8, borderRadius: 6 }}>
              <strong style={{ display: 'block', marginBottom: 4, color: '#94a3b8' }}>تفصيل الخامات:</strong>
              {preview.breakdown.materials.map((m, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
                  <span>{m.name} ({m.quantity} {m.unit})</span>
                  <span>{formatMoney(m.costCents)}</span>
                </div>
              ))}
            </div>
          )}

          {canViewFinance && preview && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, textAlign: 'center', marginBottom: 10 }}>
              <div style={{ background: '#1e293b', padding: 8, borderRadius: 6 }}>
                <small style={{ color: '#94a3b8', fontSize: '0.75rem' }}>إجمالي التكلفة</small>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, marginTop: 4 }}>{formatMoney(preview.totalCostCents)}</div>
              </div>
              <div style={{ background: '#1e293b', padding: 8, borderRadius: 6 }}>
                <small style={{ color: '#94a3b8', fontSize: '0.75rem' }}>صافي سعر البيع</small>
                <div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#4ade80', marginTop: 4 }}>{formatMoney(preview.netSalePriceCents)}</div>
              </div>
              <div style={{ background: '#1e293b', padding: 8, borderRadius: 6 }}>
                <small style={{ color: '#94a3b8', fontSize: '0.75rem' }}>الربح المتوقع</small>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#38bdf8', marginTop: 4 }}>{formatMoney(preview.expectedProfitCents)}</div>
              </div>
              <div style={{ background: '#1e293b', padding: 8, borderRadius: 6 }}>
                <small style={{ color: '#94a3b8', fontSize: '0.75rem' }}>الهامش / الإضافة</small>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, marginTop: 4 }}>{preview.marginPercent}% / {preview.markupPercent}%</div>
              </div>
            </div>
          )}

          {preview && Number(taxRateBps) > 0 && (
            <div style={{ marginTop: 6, fontSize: '0.8rem', color: '#cbd5e1' }}>
              الإجمالي شامل الضريبة: <strong>{formatMoney(preview.grossTotalCents)}</strong> (ضريبة {formatMoney(preview.salesTaxCents)})
            </div>
          )}

          {preview?.needsApproval && (
            <div style={{ marginTop: 10, padding: '6px 10px', background: '#7f1d1d', color: '#fca5a5', borderRadius: 4, fontSize: '0.8rem' }}>
              ⚠️ تنبيه: هامش الربح أقل من 20%. سيتطلب عرض السعر اعتماداً خاصاً من الإدارة قبل إصداره.
            </div>
          )}
          {previewLoading && <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: 6 }}>جارٍ التحديث من الخادم…</div>}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <Button variant="secondary" type="button" onClick={onClose} disabled={saving}>إلغاء</Button>
          <Button variant="primary" type="submit" disabled={saving}>
            {saving ? 'جارٍ الحفظ…' : 'حفظ عرض السعر وتجميد اللقطة'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
