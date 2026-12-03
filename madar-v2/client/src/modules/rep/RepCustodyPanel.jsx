import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { createCustodyOperationId, custodyQueueKey, readCustodyOutbox, writeCustodyOutbox } from './custody-outbox.js';
import './rep-custody.css';

export default function RepCustodyPanel({ repId, offlineOnly = false }) {
  const key = `madar-rep-custody:${repId}`;
  const queueKey = custodyQueueKey(repId);
  const [storage] = useState(() => { try { return globalThis.localStorage; } catch { return null; } });
  const [items, setItems] = useState(() => readCustodyOutbox(storage, `${key}:snapshot`));
  const [pending, setPending] = useState(() => readCustodyOutbox(storage, queueKey));
  const [quantities, setQuantities] = useState({});
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (offlineOnly || !navigator.onLine) return;
    setLoading(true);
    try {
      const result = await api.get('/api/rep/custody');
      const nextItems = result.items ?? [];
      setItems(nextItems);
      writeCustodyOutbox(storage, `${key}:snapshot`, nextItems);
      setError('');
    } catch (requestError) {
      setError(requestError.message || 'تعذر تحميل عهدة الصيانة.');
    } finally {
      setLoading(false);
    }
  }, [key, offlineOnly, storage]);

  useEffect(() => { void refresh(); }, [refresh]);

  const sendOperation = useCallback(async (operation) => {
    if (offlineOnly || !navigator.onLine) {
      setError('العملية محفوظة على هذا الجهاز. أعد المزامنة بعد عودة الاتصال.');
      return;
    }
    setBusyId(operation.operationId);
    setError('');
    try {
      await api.post('/api/rep/custody/sync', operation);
      setPending((current) => {
        const next = current.filter((item) => item.operationId !== operation.operationId);
        writeCustodyOutbox(storage, queueKey, next);
        return next;
      });
      setNotice('تمت مزامنة حركة العهدة.');
      await refresh();
    } catch (requestError) {
      setError(`${requestError.message || 'تعذر الاتصال بالخادم.'} ستبقى نفس العملية محفوظة لإعادة المحاولة.`);
    } finally {
      setBusyId('');
    }
  }, [offlineOnly, queueKey, refresh, storage]);

  const submit = (item, action) => {
    const amount = Number(quantities[`${item.orderId}:${item.cardId ?? 'order'}:${item.materialId}`] ?? 1);
    if (!Number.isFinite(amount) || amount <= 0 || amount > item.availableQuantity) {
      setError(`أدخل كمية موجبة لا تتجاوز المتاح (${item.availableQuantity}).`);
      return;
    }
    const operation = {
      operationId: createCustodyOperationId(), action, orderId: item.orderId, cardId: item.cardId,
      materialId: item.materialId, quantity: amount,
    };
    const nextPending = [...pending, operation];
    if (!writeCustodyOutbox(storage, queueKey, nextPending)) {
      setError('تعذر حفظ العملية بأمان على هذا الجهاز؛ لم تُرسل إلى الخادم.');
      return;
    }
    setPending(nextPending);
    setNotice('حُفظت العملية بمعرّف ثابت؛ تتم محاولة إرسالها الآن.');
    void sendOperation(operation);
  };

  return (
    <section className="rep-custody-panel" aria-labelledby="rep-custody-title">
      <header className="rep-custody-head">
        <div><span className="rep-section-eyebrow">MAINTENANCE · CUSTODY</span><h2 id="rep-custody-title">عهدة الصيانة</h2></div>
        <button type="button" className="rep-button rep-button-light" onClick={() => void refresh()} disabled={loading || offlineOnly}>
          {loading ? 'جارٍ التحديث…' : 'تحديث العهدة'}
        </button>
      </header>
      {error && <p className="rep-custody-message is-error" role="alert">{error}</p>}
      {notice && <p className="rep-custody-message" role="status">{notice}</p>}
      {offlineOnly && <p className="rep-custody-message">وضع العمل المحلي مفعّل؛ لا تُرسل حركات المخزون حتى يتصل التطبيق بالخادم.</p>}
      {pending.length > 0 && <section className="rep-custody-pending" aria-label="عمليات عهدة بانتظار المزامنة">
        <strong>{pending.length} عملية محفوظة للمزامنة</strong>
        {pending.map((operation) => <div key={operation.operationId}>
          <span>{operation.action === 'consume' ? 'استهلاك' : 'رد'} · {operation.quantity}</span>
          <button type="button" className="rep-button rep-button-light" disabled={busyId === operation.operationId || offlineOnly} onClick={() => void sendOperation(operation)}>
            {busyId === operation.operationId ? 'جارٍ الإرسال…' : 'إعادة المزامنة'}
          </button>
        </div>)}
      </section>}
      {items.length ? <div className="rep-custody-list">{items.map((item) => {
        const itemKey = `${item.orderId}:${item.cardId ?? 'order'}:${item.materialId}`;
        return <article className="rep-custody-card" key={itemKey}>
          <div className="rep-custody-item-title"><div><strong>{item.materialName}</strong><small>أمر الصيانة {item.orderCode} · {item.cardId ? `بطاقة ${item.cardId}` : 'على مستوى الأمر'}</small></div><b>{item.availableQuantity} {item.unit}</b></div>
          <label>الكمية<input type="number" min="0.01" step="0.01" max={item.availableQuantity} value={quantities[itemKey] ?? '1'} onChange={(event) => setQuantities((current) => ({ ...current, [itemKey]: event.target.value }))} /></label>
          <div className="rep-custody-actions">
            <button type="button" className="rep-button" disabled={Boolean(busyId)} onClick={() => submit(item, 'consume')}>تسجيل الاستهلاك</button>
            <button type="button" className="rep-button rep-button-light" disabled={Boolean(busyId)} onClick={() => submit(item, 'return')}>رد للمخزن</button>
          </div>
        </article>;
      })}</div> : !loading && <div className="rep-empty-state"><span className="rep-empty-icon">▤</span><h3>لا توجد عهدة صيانة متاحة</h3><p>ستظهر المواد المسندة إليك هنا بعد صرفها على أمر صيانة.</p></div>}
    </section>
  );
}
