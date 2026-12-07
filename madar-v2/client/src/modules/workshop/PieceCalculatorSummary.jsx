import Button from '../../components/ui/Button.jsx';
import Icon from '../../components/ui/Icon.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';
import { formatMoney } from '../../lib/format.js';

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

export const FINISHING_UNIT_LABELS = { m2: 'م²', m: 'متر طولي', piece: 'قطعة' };
const TRANSPORT_MODE_LABELS = {
  none: 'بدون نقل',
  approved_rate: 'بالسعر المعتمد',
  manual_override: 'يدوي للدفعة',
  suggested: 'بالسعر المعتمد',
  manual: 'يدوي للدفعة',
};

export function focusCalculatorField(fieldId) {
  if (!fieldId) return;
  const el = document.getElementById(fieldId);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.focus?.();
}

export default function PieceCalculatorSummary({
  pricingMode,
  setPricingMode,
  ratePercent,
  setRatePercent,
  manualPriceEgp,
  setManualPriceEgp,
  taxRateBps,
  setTaxRateBps,
  previewLoading,
  preview,
  canViewFinance,
  installEnabled,
  calcReady,
  saving,
  onClose,
}) {
  const catalogOnly = preview?.inventoryMode === 'catalog_only';
  return (
    <>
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
              <Input
                label={pricingMode === 'markup' ? 'نسبة الإضافة %' : 'نسبة الهامش %'}
                type="number"
                min="0"
                max={pricingMode === 'margin' ? '99' : undefined}
                step="0.5"
                value={ratePercent}
                onChange={(e) => setRatePercent(e.target.value)}
              />
            )}
            {pricingMode === 'manual' && (
              <Input
                id="calc-manual-price"
                label="صافي سعر البيع للدفعة (جنيه)"
                type="number"
                min="0"
                step="0.01"
                value={manualPriceEgp}
                onChange={(e) => setManualPriceEgp(e.target.value)}
              />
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
                        <Button size="small" variant="ghost" onClick={() => focusCalculatorField(b.fieldId)}>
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
              {catalogOnly ? <>
                <div><span>الخامات الأساسية</span><strong>{preview.materialCostCents == null ? 'غير مكتملة' : formatMoney(preview.materialCostCents)}</strong></div>
                <div><span>المستلزمات</span><strong>{formatMoney(preview.consumablesCostCents ?? 0)}</strong></div>
                <div><span>تشغيل الماكينات والعمليات</span><strong>{formatMoney(preview.machineCostCents ?? 0)}</strong></div>
                <div><span>التشطيب للدفعة</span><strong>{formatMoney(preview.finishingCostCents ?? 0)}</strong></div>
                <div><span>النقل للدفعة</span><strong>{formatMoney(preview.transportCostCents ?? 0)}</strong></div>
                {installEnabled && <div><span>التركيب للدفعة</span><strong>{formatMoney(preview.installCostCents ?? 0)}</strong></div>}
                <hr />
                <div><span>إجمالي تكلفة الدفعة</span><strong>{preview.actualTotalCostCents == null ? 'غير مكتملة' : formatMoney(preview.actualTotalCostCents)}</strong></div>
                <div><span>تكلفة المنتج الواحد</span><strong>{preview.perProduct?.actualUnitCostCents == null ? 'غير مكتملة' : formatMoney(preview.perProduct.actualUnitCostCents)}</strong></div>
              </> : <>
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
              </>}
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
    </>
  );
}
