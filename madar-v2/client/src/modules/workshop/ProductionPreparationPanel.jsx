import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/format.js';
import { createOperationId } from '../../lib/operation-id.js';
import { useApi } from '../../lib/useApi.js';
import Alert from '../../components/ui/Alert.jsx';
import Button from '../../components/ui/Button.jsx';

export default function ProductionPreparationPanel({ order, reservations = [], onSaved }) {
  const { data: materials, error: materialsError } = useApi('/api/warehouse/materials');
  const preparation = order.productionPreparation;
  const latestDesign = order.designFiles?.at(-1);
  const [designFileId, setDesignFileId] = useState(preparation?.designFileId ? String(preparation.designFileId) : '');
  const [materialsMode, setMaterialsMode] = useState(preparation?.materialsMode ?? '');
  const [requirements, setRequirements] = useState(preparation?.materials?.map((item) => ({
    materialId: String(item.materialId), quantity: String(item.quantity),
  })) ?? []);
  const [reservationOperations, setReservationOperations] = useState({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setDesignFileId(preparation?.designFileId ? String(preparation.designFileId) : '');
    setMaterialsMode(preparation?.materialsMode ?? '');
    setRequirements(preparation?.materials?.map((item) => ({
      materialId: String(item.materialId), quantity: String(item.quantity),
    })) ?? []);
  }, [preparation]);

  function updateRequirement(index, field, value) {
    setRequirements((current) => current.map((item, position) =>
      position === index ? { ...item, [field]: value } : item));
  }

  async function savePreparation() {
    if (!latestDesign || designFileId !== String(latestDesign.id)) {
      setError('اختر أحدث ملف رسم لهذا الأمر.');
      return false;
    }
    if (!['required', 'none'].includes(materialsMode)) {
      setError('اختر وضع الخامات صراحةً.');
      return false;
    }
    const selected = requirements.map((item) => ({ materialId: Number(item.materialId), quantity: Number(item.quantity) }));
    if (materialsMode === 'required' && (!selected.length || selected.some((item) => !item.materialId || !(item.quantity > 0)))) {
      setError('أضف مادة واحدة على الأقل بكمية صحيحة.');
      return false;
    }
    if (materialsMode === 'none' && selected.length) {
      setError('احذف صفوف المواد عند اختيار عدم الحاجة إلى خامات.');
      return false;
    }
    setSaving(true);
    setError('');
    try {
      await api.put(`/api/workshop/orders/${order.id}/production-preparation`, {
        designFileId: Number(designFileId), materialsMode, materials: selected,
      });
      setMessage('تم حفظ تحضير الإنتاج.');
      await onSaved?.();
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function startProduction() {
    if (!await savePreparation()) return;
    setSaving(true);
    try {
      await api.post(`/api/workshop/orders/${order.id}/start-production`);
      setMessage('بدأ الإنتاج.');
      await onSaved?.();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function reserveMaterial(materialId, quantity) {
    const key = `${materialId}:${quantity}`;
    const operationId = reservationOperations[key] ?? createOperationId();
    setReservationOperations((current) => ({ ...current, [key]: operationId }));
    setSaving(true);
    setError('');
    try {
      await api.post('/api/warehouse/reservations', {
        workshopOrderId: order.id,
        materialId,
        warehouse: 'main',
        quantity,
        operationId,
      });
      setReservationOperations((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      setMessage(`تم حجز ${quantity} من المادة المطلوبة.`);
      await onSaved?.();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  function activeReservedQuantity(materialId) {
    return reservations
      .filter((reservation) => reservation.status === 'active' && Number(reservation.material_id) === materialId)
      .reduce((total, reservation) => total + Number(reservation.reserved_quantity || 0), 0);
  }

  return (
    <section className="madar-panel madar-section madar-stack">
      <div className="madar-panel-header"><h2>جاهزية الإنتاج</h2></div>
      {message && <Alert>{message}</Alert>}
      {error && <Alert tone="error">{error}</Alert>}
      <label>الرسم المعتمد
        <select value={designFileId} onChange={(event) => setDesignFileId(event.target.value)}>
          <option value="">اختر أحدث رسم</option>
          {latestDesign && <option value={latestDesign.id}>{latestDesign.original_name} · أحدث ملف</option>}
        </select>
      </label>
      <label>متطلبات الخامات
        <select value={materialsMode} onChange={(event) => setMaterialsMode(event.target.value)}>
          <option value="">اختر قرار الخامات</option>
          <option value="required">توجد خامات مطلوبة</option>
          <option value="none">لا توجد خامات مطلوبة</option>
        </select>
      </label>
      {materialsMode === 'required' && <div className="madar-stack">
        {requirements.map((item, index) => {
          const materialId = Number(item.materialId);
          const requestedQuantity = Number(item.quantity);
          const reservedQuantity = materialId ? activeReservedQuantity(materialId) : 0;
          const remainingQuantity = Math.max(0, requestedQuantity - reservedQuantity);
          const material = (materials ?? []).find((entry) => Number(entry.id) === materialId);
          const availableQuantity = material
            ? Number(material.stock || 0) - Number(material.reserved_stock || 0)
            : null;
          return <div className="madar-panel madar-stack" key={index}>
            <div className="madar-inline-wrap">
              <select aria-label="الخامة المطلوبة" value={item.materialId}
                onChange={(event) => updateRequirement(index, 'materialId', event.target.value)}>
                <option value="">اختر مادة</option>
                {(materials ?? []).map((entry) => <option key={entry.id} value={entry.id}>{entry.code} · {entry.name}</option>)}
              </select>
              <input type="number" min="0.001" step="any" value={item.quantity}
                onChange={(event) => updateRequirement(index, 'quantity', event.target.value)} aria-label="الكمية المطلوبة" />
              <Button variant="secondary" onClick={() => setRequirements((current) => current.filter((_, position) => position !== index))}>حذف</Button>
            </div>
            {materialId > 0 && Number.isFinite(requestedQuantity) && requestedQuantity > 0 && (
              <div className="madar-inline-wrap">
                <small>المطلوب {requestedQuantity} · المحجوز النشط {reservedQuantity}{availableQuantity === null ? '' : ` · المتاح بالمخزن ${availableQuantity}`}</small>
                {remainingQuantity > 0 && <Button variant="secondary" disabled={saving}
                  onClick={() => reserveMaterial(materialId, remainingQuantity)}>
                  حجز المتبقي ({remainingQuantity})
                </Button>}
              </div>
            )}
          </div>;
        })}
        <Button variant="secondary" onClick={() => setRequirements((current) => [...current, { materialId: '', quantity: '' }])}>إضافة مادة</Button>
        {materialsError && <Alert tone="error">{errorMessage(materialsError)}</Alert>}
      </div>}
      <div className="madar-inline-wrap">
        <Button disabled={saving} onClick={savePreparation}>حفظ التحضير</Button>
        <Button disabled={saving} onClick={startProduction}>بدء الإنتاج</Button>
      </div>
    </section>
  );
}
