import { useMemo, useState } from 'react';
import { api } from '../../lib/api.js';
import { egpToCents, errorMessage, formatMoney } from '../../lib/format.js';
import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';

function emptyPart() {
  return { widthMm: '', heightMm: '', quantity: '1' };
}

/**
 * Read-only cut-plan preview. The preview endpoint never reserves, issues, or
 * invoices: it only reports the plan. "Use plan" hands the exact inputs to the
 * quotation form so the estimate snapshot freezes what the user actually saw.
 */
export default function CutPlanPreviewModal({ open, onClose, materials = [], canViewFinance = false, onUsePlan }) {
  const sheetMaterials = useMemo(
    () => materials.filter((material) => material.dimensions?.widthMm && material.dimensions?.heightMm),
    [materials],
  );
  const [materialCode, setMaterialCode] = useState('');
  const [kerfMm, setKerfMm] = useState('3');
  const [rotationAllowed, setRotationAllowed] = useState('no');
  const [parts, setParts] = useState([emptyPart()]);
  const [laborRate, setLaborRate] = useState('120');
  const [marginPercent, setMarginPercent] = useState('25');
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const material = sheetMaterials.find((item) => item.code === materialCode) ?? null;

  function updatePart(index, field, value) {
    setParts((current) => current.map((part, position) => (position === index ? { ...part, [field]: value } : part)));
  }

  function buildInputs() {
    if (!material) throw new Error('اختر خامة ألواح لها مقاس مسجّل أولاً.');
    const lines = parts
      .filter((part) => part.widthMm && part.heightMm)
      .map((part) => ({
        code: material.code,
        dimensions: { widthMm: Number(part.widthMm), heightMm: Number(part.heightMm) },
        quantity: Math.max(1, Number(part.quantity) || 1),
      }));
    if (!lines.length) throw new Error('أدخل مقاس قطعة واحدة على الأقل.');
    const dimensions = { widthMm: material.dimensions.widthMm, heightMm: material.dimensions.heightMm };
    const catalogEntry = {
      code: material.code,
      name: material.name,
      family: material.family ?? null,
      materialType: material.type ?? null,
      thicknessMm: material.dimensions.thicknessMm ?? null,
      finish: material.finish ?? null,
      dimensions,
      weightedAverageCostCents: Number(material.weighted_average_cost_cents ?? material.unit_cost_cents ?? 0),
    };
    return {
      catalogSnapshot: {
        cutting: { kerfMm: Number(kerfMm) || 0, rotationAllowed: rotationAllowed === 'yes' },
        materials: [catalogEntry],
      },
      stockSnapshot: {
        sheets: [{
          code: material.code,
          kind: 'sheet',
          dimensions,
          availableQuantity: Number(material.stock) || 0,
          unitValueCents: Number(material.weighted_average_cost_cents ?? material.unit_cost_cents ?? 0),
        }],
      },
      rateSnapshot: { laborCentsPerHour: egpToCents(laborRate, { allowZero: true }) },
      taxPolicySnapshot: {
        marginBps: Math.round((Number(marginPercent) || 0) * 100),
        salesTaxRateBps: 0,
        taxMode: 'exclusive',
      },
      itemLines: lines,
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
  const breakdown = plan?.breakdown;

  return (
    <Modal open={open} title="معاينة خطة القص (قراءة فقط)" onClose={onClose} wide>
      <div className="madar-stack">
        {error && <div className="madar-alert madar-alert-error">{error}</div>}
        <div style={{ fontSize: '0.85rem', color: 'var(--madar-text-muted, #64748b)' }}>
          المعاينة لا تحجز ولا تصرف ولا تنشئ فواتير. عند الحفظ تُجمَّد نفس المدخلات والخطة مع عرض السعر،
          ويُرفض الاعتماد إذا تغيّر سعر الخامة أو رصيدها بعد المعاينة.
        </div>

        {!sheetMaterials.length && (
          <div className="madar-alert madar-alert-warning">لا توجد خامات ألواح لها مقاس مسجّل. سجّل المقاس في المخزن أولاً.</div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 10 }}>
          <Select label="خامة الألواح" value={materialCode} onChange={(event) => setMaterialCode(event.target.value)}>
            <option value="">اختر الخامة...</option>
            {sheetMaterials.map((item) => (
              <option key={item.id} value={item.code}>
                {item.name} ({item.code}) — {item.dimensions.widthMm}×{item.dimensions.heightMm} مم
              </option>
            ))}
          </Select>
          <Input label="سُمك القطع (Kerf مم)" type="number" min="0" value={kerfMm} onChange={(event) => setKerfMm(event.target.value)} />
          <Select label="السماح بالدوران" value={rotationAllowed} onChange={(event) => setRotationAllowed(event.target.value)}>
            <option value="no">بدون دوران</option>
            <option value="yes">دوران مسموح</option>
          </Select>
        </div>

        {material && (
          <div style={{ fontSize: '0.82rem' }}>
            المتاح حاليًا: <strong>{material.stock}</strong> {material.unit} — المقاس المسجّل{' '}
            {material.dimensions.widthMm}×{material.dimensions.heightMm} مم
            {canViewFinance && material.weighted_average_cost_cents != null && (
              <> — متوسط تكلفة الوحدة {formatMoney(material.weighted_average_cost_cents)}</>
            )}
          </div>
        )}

        <div style={{ display: 'grid', gap: 8 }}>
          {parts.map((part, index) => (
            <div key={index} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr auto', gap: 10, alignItems: 'end' }}>
              <Input label="عرض القطعة (مم)" type="number" min="1" value={part.widthMm}
                onChange={(event) => updatePart(index, 'widthMm', event.target.value)} />
              <Input label="ارتفاع القطعة (مم)" type="number" min="1" value={part.heightMm}
                onChange={(event) => updatePart(index, 'heightMm', event.target.value)} />
              <Input label="العدد" type="number" min="1" value={part.quantity}
                onChange={(event) => updatePart(index, 'quantity', event.target.value)} />
              <Button variant="ghost" icon="trash" iconOnly aria-label="حذف القطعة" disabled={parts.length === 1}
                onClick={() => setParts((current) => current.filter((_, position) => position !== index))} />
            </div>
          ))}
          <div>
            <Button variant="secondary" size="small" onClick={() => setParts((current) => [...current, emptyPart()])}>
              إضافة قطعة
            </Button>
          </div>
        </div>

        {canViewFinance && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <Input label="أجر التشغيل (ج.م/ساعة)" type="number" min="0" value={laborRate} onChange={(event) => setLaborRate(event.target.value)} />
            <Input label="هامش الربح المستهدف %" type="number" min="0" max="60" value={marginPercent} onChange={(event) => setMarginPercent(event.target.value)} />
          </div>
        )}

        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="secondary" onClick={runPreview} disabled={busy || !sheetMaterials.length}>
            {busy ? 'جارٍ الحساب…' : 'تشغيل المعاينة'}
          </Button>
        </div>

        {plan && (
          <div style={{ background: 'var(--madar-surface-subtle, #f8fafc)', padding: 12, borderRadius: 8, fontSize: '0.85rem' }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>نتيجة الخطة (إصدار الخوارزمية {plan.algorithmVersion})</div>
            <div>عدد القطع الموزّعة: {plan.cutPlan?.placements?.length ?? 0} — المصادر: {plan.cutPlan?.sources?.length ?? 0}</div>
            <div>
              البواقي: {(plan.cutPlan?.sources ?? []).reduce((total, source) => total + (source.remnants?.length ?? 0), 0)} قطعة —
              الهالك: {(plan.cutPlan?.sources ?? []).reduce((total, source) => total + (source.scrap?.length ?? 0), 0)} قطعة
            </div>
            {plan.blockers?.length > 0 && (
              <div className="madar-alert madar-alert-error" style={{ marginTop: 8 }}>
                موانع: {plan.blockers.map((blocker) => blocker.code).join('، ')}
              </div>
            )}
            {canViewFinance && breakdown && (
              <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
                <div>تكلفة المواد الصافية: {formatMoney(breakdown.materialNetCents)}</div>
                <div>التشغيل: {formatMoney((breakdown.laborCents ?? 0) + (breakdown.equipmentCents ?? 0) + (breakdown.powerCents ?? 0))}</div>
                <div>إجمالي التكلفة: {formatMoney(breakdown.costCents)}</div>
                <div>صافي البيع المقترح: {plan.netCents == null ? '—' : formatMoney(plan.netCents)}</div>
              </div>
            )}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <Button variant="secondary" onClick={onClose}>إغلاق</Button>
          <Button variant="primary" disabled={!preview} onClick={usePlan}>استخدام الخطة في عرض السعر</Button>
        </div>
      </div>
    </Modal>
  );
}
