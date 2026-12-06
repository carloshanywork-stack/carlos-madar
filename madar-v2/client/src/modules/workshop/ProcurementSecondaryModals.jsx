import { formatDate, formatMoney } from '../../lib/format.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import Modal from '../../components/ui/Modal.jsx';

export default function ProcurementSecondaryModals({
  createPrOpen,
  setCreatePrOpen,
  handleCreatePR,
  createCashPurchaseOpen,
  setCreateCashPurchaseOpen,
  handleCashPurchase,
  cashSupplier,
  setCashSupplier,
  cashWorkshopOrderId,
  setCashWorkshopOrderId,
  cashMaterialId,
  setCashMaterialId,
  cashQuantity,
  setCashQuantity,
  cashUnitCostEgp,
  setCashUnitCostEgp,
  cashWarehouse,
  setCashWarehouse,
  cashNotes,
  setCashNotes,
  viewPoDetail,
  setViewPoDetail,
  viewGrnDetail,
  setViewGrnDetail,
  materials,
  workshopOrders,
  initialWorkshopOrderId,
  formError,
  saving,
  canViewFinance,
}) {
  return (
    <>
      {createPrOpen && (
        <Modal
          title="إنشاء طلب شراء احتياج (Purchase Request)"
          onClose={() => setCreatePrOpen(false)}
          width="560px"
        >
          <form onSubmit={handleCreatePR} className="madar-stack">
            {formError && <Alert tone="error">{formError}</Alert>}

            <Select label="الخامة المطلوبة" name="materialId" required>
              <option value="">اختر الخامة</option>
              {(materials ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.catalog_name || m.name}{m.grade_label ? ` · ${m.grade_label}` : ''} ({m.code}) - الرصيد الحالي: {m.stock} {m.unit}
                </option>
              ))}
            </Select>

            <Input
              label="الكمية المطلوبة"
              name="requestedQuantity"
              type="number"
              step="any"
              min="0.01"
              required
              placeholder="مثال: 5"
            />

            <Select label="أمر التشغيل المرتبط (اختياري)" name="workshopOrderId" defaultValue={initialWorkshopOrderId || ''}>
              <option value="">بدون أمر تشغيل (احتياج ورشة عام)</option>
              {(workshopOrders ?? []).map((wo) => (
                <option key={wo.id} value={wo.id}>
                  {wo.order_code} - {wo.client_name} ({wo.product_name})
                </option>
              ))}
            </Select>

            <Textarea
              label="مبررات الطلب والمواصفات المطلوبة"
              name="notes"
              placeholder="أبعاد معينة، سمك محدد، استعجال للتشغيل..."
              rows={3}
            />

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <Button type="button" variant="secondary" onClick={() => setCreatePrOpen(false)}>
                إلغاء
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? 'جارٍ الإرسال...' : 'إرسال طلب الشراء'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {createCashPurchaseOpen && (
        <Modal
          title="شراء خامة ودفع فوري (توريد وفاتورة وصرف نقدي فوري)"
          onClose={() => setCreateCashPurchaseOpen(false)}
          width="750px"
        >
          <form onSubmit={handleCashPurchase} className="madar-stack">
            {formError && <Alert tone="error">{formError}</Alert>}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <Input
                label="اسم المورّد / جهة الشراء"
                required
                value={cashSupplier}
                onChange={(e) => setCashSupplier(e.target.value)}
                placeholder="مثال: أكرليك مصر الحديثة"
              />

              <Select
                label="أمر التشغيل المرتبط (اختياري)"
                value={cashWorkshopOrderId}
                onChange={(e) => setCashWorkshopOrderId(e.target.value)}
              >
                <option value="">بدون أمر تشغيل (تغذية مخزن عام)</option>
                {(workshopOrders ?? []).map((wo) => (
                  <option key={wo.id} value={wo.id}>
                    {wo.order_code} - {wo.client_name} ({wo.product_name})
                  </option>
                ))}
              </Select>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 12 }}>
              <Select
                label="الخامة / المادة"
                required
                value={cashMaterialId}
                onChange={(e) => {
                  setCashMaterialId(e.target.value);
                  const sel = (materials ?? []).find((m) => m.id === Number(e.target.value));
                  if (sel && sel.unit_cost_cents) {
                    setCashUnitCostEgp(String(sel.unit_cost_cents / 100));
                  }
                }}
              >
                <option value="">-- اختر المادة --</option>
                {(materials ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.code} - {m.catalog_name || m.name}{m.grade_label ? ` · ${m.grade_label}` : ''} ({m.stock} {m.unit} متاح)
                  </option>
                ))}
              </Select>

              <Input
                label="الكمية"
                type="number"
                step="any"
                min="0.001"
                required
                value={cashQuantity}
                onChange={(e) => setCashQuantity(e.target.value)}
              />

              <Input
                label="سعر الوحدة (ج.م)"
                type="number"
                step="0.01"
                min="0"
                required
                value={cashUnitCostEgp}
                onChange={(e) => setCashUnitCostEgp(e.target.value)}
                placeholder="0.00"
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <Select
                label="المخزن المستلم"
                value={cashWarehouse}
                onChange={(e) => setCashWarehouse(e.target.value)}
              >
                <option value="main">المخزن الرئيسي (Main Warehouse)</option>
                <option value="secondary">المخزن الثانوي / الفضلات (Secondary)</option>
              </Select>

              <div style={{ background: 'var(--madar-surface-alt)', padding: '10px 14px', borderRadius: 6, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 4 }}>
                <span style={{ fontSize: '0.85rem', color: 'var(--madar-muted)' }}>ملخص التأكيد وأثر الخزنة:</span>
                <span style={{ fontSize: '1.2rem', fontWeight: 700, color: 'var(--madar-primary)' }}>
                  الإجمالي: {formatMoney(Math.round(Number(cashQuantity || 0) * (Number(cashUnitCostEgp || 0) * 100)))}
                </span>
                <small style={{ color: 'var(--madar-muted)' }}>
                  المخزن المستلم: <strong>{cashWarehouse === 'main' ? 'المخزن الرئيسي' : 'المخزن الثانوي / الفضلات'}</strong>
                </small>
                <small style={{ color: 'var(--madar-warning)' }}>
                  أثر الصرف: خصم فوري من الخزنة + توريد للمخزن + فاتورة مسددة في عملية واحدة.
                </small>
              </div>
            </div>

            <Textarea
              label="ملاحظات وبيان الصرف النقدي"
              value={cashNotes}
              onChange={(e) => setCashNotes(e.target.value)}
              placeholder="مثال: شراء كاش عاجل مع استلام فوري لسد عجز تشغيل"
              rows={2}
            />

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 12 }}>
              <Button type="button" variant="secondary" onClick={() => setCreateCashPurchaseOpen(false)}>
                إلغاء
              </Button>
              <Button type="submit" loading={saving} icon="check">
                إتمام الشراء والصرف الفوري
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {viewPoDetail && (
        <Modal
          title={`تفاصيل أمر الشراء: ${viewPoDetail.po_code}`}
          onClose={() => setViewPoDetail(null)}
          width="750px"
        >
          <div className="madar-stack">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, background: 'var(--madar-surface-alt)', padding: 12, borderRadius: 6 }}>
              <div><strong>المورّد:</strong> {viewPoDetail.supplier}</div>
              <div><strong>أمر التشغيل:</strong> {viewPoDetail.workshop_order_code || 'مخزن عام'}</div>
              <div><strong>الحالة:</strong> <Badge status={viewPoDetail.status} /></div>
              <div><strong>تاريخ الإنشاء:</strong> {formatDate(viewPoDetail.created_at)}</div>
              <div><strong>تاريخ التوريد المتوقع:</strong> {formatDate(viewPoDetail.expected_date)}</div>
              {canViewFinance && <div><strong>إجمالي القيمة:</strong> <span className="madar-money">{formatMoney(viewPoDetail.total_cents)}</span></div>}
            </div>

            <h4 style={{ margin: '14px 0 6px 0', fontWeight: 700 }}>بنود أمر الشراء ({viewPoDetail.items?.length || 0})</h4>
            <div className="madar-table-wrap">
              <table className="madar-table">
                <thead>
                  <tr>
                    <th>الخامة</th>
                    <th>كود الخامة</th>
                    <th>الكمية المطلوبة</th>
                    <th>الكمية المستلمة</th>
                    {canViewFinance && <th>سعر الوحدة</th>}
                    {canViewFinance && <th>إجمالي البند</th>}
                  </tr>
                </thead>
                <tbody>
                  {(viewPoDetail.items || []).map((it) => (
                    <tr key={it.id}>
                      <td><strong>{it.material_name}</strong></td>
                      <td className="madar-code">{it.material_code}</td>
                      <td>{it.quantity} {it.material_unit}</td>
                      <td>
                        <span style={{ color: it.received_quantity >= it.quantity ? 'var(--madar-success)' : 'var(--madar-warning)', fontWeight: 600 }}>
                          {it.received_quantity} {it.material_unit}
                        </span>
                      </td>
                      {canViewFinance && <td>{formatMoney(it.unit_cost_cents)}</td>}
                      {canViewFinance && <td className="madar-money">{formatMoney(it.line_total_cents)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {viewPoDetail.receipts?.length > 0 && (
              <>
                <h4 style={{ margin: '14px 0 6px 0', fontWeight: 700 }}>أذون الاستلام المسجلة على هذا الأمر ({viewPoDetail.receipts.length})</h4>
                <div className="madar-table-wrap">
                  <table className="madar-table">
                    <thead>
                      <tr><th>رقم إذن الاستلام</th><th>تاريخ الاستلام</th><th>الحالة</th><th>ملاحظات</th></tr>
                    </thead>
                    <tbody>
                      {viewPoDetail.receipts.map((gr) => (
                        <tr key={gr.id}>
                          <td className="madar-code">{gr.receipt_code}</td>
                          <td>{formatDate(gr.received_at || gr.created_at)}</td>
                          <td><Badge status={gr.status} /></td>
                          <td>{gr.notes || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
              <Button variant="secondary" onClick={() => setViewPoDetail(null)}>إغلاق</Button>
            </div>
          </div>
        </Modal>
      )}

      {viewGrnDetail && (
        <Modal
          title={`تفاصيل إذن استلام بضاعة: ${viewGrnDetail.receipt_code}`}
          onClose={() => setViewGrnDetail(null)}
          width="750px"
        >
          <div className="madar-stack">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, background: 'var(--madar-surface-alt)', padding: 12, borderRadius: 6 }}>
              <div><strong>أمر الشراء:</strong> <span className="madar-code">{viewGrnDetail.po_code}</span></div>
              <div><strong>المورّد:</strong> {viewGrnDetail.supplier}</div>
              <div><strong>أمر التشغيل:</strong> {viewGrnDetail.workshop_order_code || 'مخزن عام'}</div>
              <div><strong>تاريخ الاستلام:</strong> {formatDate(viewGrnDetail.received_at || viewGrnDetail.created_at)}</div>
              <div><strong>الحالة:</strong> <Badge status={viewGrnDetail.status} /></div>
              <div><strong>ملاحظات:</strong> {viewGrnDetail.notes || '—'}</div>
            </div>

            <h4 style={{ margin: '14px 0 6px 0', fontWeight: 700 }}>الأصناف المستلمة ({viewGrnDetail.items?.length || 0})</h4>
            <div className="madar-table-wrap">
              <table className="madar-table">
                <thead>
                  <tr>
                    <th>الخامة</th>
                    <th>كود الخامة</th>
                    <th>مستلم</th>
                    <th>مقبول</th>
                    <th>مرفوض</th>
                    <th>مخزن الإيداع</th>
                  </tr>
                </thead>
                <tbody>
                  {(viewGrnDetail.items || []).map((it) => (
                    <tr key={it.id}>
                      <td><strong>{it.material_name}</strong></td>
                      <td className="madar-code">{it.material_code}</td>
                      <td>{it.quantity_received}</td>
                      <td style={{ color: 'var(--madar-success)', fontWeight: 700 }}>{it.quantity_accepted}</td>
                      <td style={{ color: it.quantity_rejected > 0 ? 'var(--madar-danger)' : 'inherit' }}>{it.quantity_rejected}</td>
                      <td>{it.warehouse === 'main' ? 'المخزن الرئيسي' : 'المخزن الثانوي'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
              <Button variant="secondary" onClick={() => setViewGrnDetail(null)}>إغلاق</Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
