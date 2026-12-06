import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/format.js';
import Icon from '../../components/ui/Icon.jsx';
import QuantityModal from '../../components/ui/QuantityModal.jsx';
import OperationalImageViewer, { buildOperationalFilename } from '../../components/ui/OperationalImageViewer.jsx';

function formatCaptureTime(value) {
  if (!value) return 'وقت الالتقاط غير معروف';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return 'وقت الالتقاط غير معروف';
  return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function maintenancePhotoFilename(url) {
  return decodeURIComponent(new URL(url, window.location.origin).pathname.split('/').at(-1) ?? '');
}

export function PhotoPhase({ title, phase, urls, thumbnailUrls, photoMetadata = {}, card, disabled, canUpload = true, canEditRepPhotos, onUpload, onDeletePhoto, onMovePhoto, onOpenLightbox }) {
  const [isDragOver, setIsDragOver] = useState(false);

  function handleDragOver(event) {
    if (disabled) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setIsDragOver(true);
  }

  function handleDragLeave(event) {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setIsDragOver(false);
  }

  function handleDrop(event) {
    if (disabled) return;
    event.preventDefault();
    setIsDragOver(false);
    try {
      const data = JSON.parse(event.dataTransfer.getData('text/plain'));
      if (data?.cardId === card.id && ['before', 'after'].includes(data.phase) && data.phase !== phase && typeof data.filename === 'string' && data.filename) {
        onMovePhoto(card, data.phase, phase, data.filename);
      }
    } catch {
      // Ignore invalid drag payloads.
    }
  }

  return (
    <section
      className={`madar-photo-section ${isDragOver ? 'is-drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragEnter={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        transition: 'all 0.2s',
        border: isDragOver ? '2px dashed #10b981' : undefined,
        background: isDragOver ? 'rgba(16, 185, 129, 0.05)' : undefined,
        borderRadius: '8px',
        padding: '0.5rem',
      }}
    >
      <div className="madar-photo-heading"><span>{title}</span><span className="madar-muted">{urls?.length ?? 0} صور</span></div>
      {urls?.length ? (
        <div className="madar-photo-grid">
          {urls.map((url, index) => {
            const filename = maintenancePhotoFilename(url);
            const evidence = photoMetadata?.[filename];
            const canEditPhoto = !disabled && (!evidence || (canEditRepPhotos && evidence.reviewStatus === 'approved'));
            return (
              <div
                key={`${url}-${index}`}
                className="madar-photo-wrapper"
                draggable={canEditPhoto}
                onDragStart={(event) => {
                  if (!canEditPhoto) { event.preventDefault(); return; }
                  event.dataTransfer.setData('text/plain', JSON.stringify({ cardId: card.id, phase, filename }));
                  event.dataTransfer.effectAllowed = 'move';
                }}
                style={{ position: 'relative', display: 'inline-block', cursor: canEditPhoto ? 'grab' : 'default' }}
              >
                <button
                  type="button"
                  className="madar-photo-thumb-btn"
                  style={{ all: 'unset', display: 'block', cursor: 'zoom-in', width: '100%', height: '100%' }}
                  title="اضغط لتكبير الصورة والتنقل بين الماكينات"
                  onClick={() => onOpenLightbox?.(card, phase, index)}
                >
                  <img className="madar-photo" src={thumbnailUrls?.[index] ?? url} alt={`${title} ${index + 1}`} loading="lazy" />
                </button>
                {canEditPhoto && (
                  <div
                    className="madar-photo-actions"
                    style={{
                      position: 'absolute',
                      top: '4px',
                      left: '4px',
                      right: '4px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      pointerEvents: 'auto',
                    }}
                  >
                    <button
                      type="button"
                      aria-label={phase === 'before' ? 'نقل الصورة إلى بعد الصيانة' : 'نقل الصورة إلى قبل الصيانة'}
                      style={{
                        background: 'rgba(15, 23, 42, 0.85)',
                        border: '1px solid rgba(255,255,255,0.2)',
                        color: '#38bdf8',
                        borderRadius: '4px',
                        padding: '2px 5px',
                        fontSize: '11px',
                        cursor: 'pointer',
                        lineHeight: 1,
                      }}
                      title={phase === 'before' ? 'نقل إلى بعد الصيانة' : 'نقل إلى قبل الصيانة'}
                      onClick={(event) => {
                        event.stopPropagation();
                        event.preventDefault();
                        onMovePhoto(card, phase, phase === 'before' ? 'after' : 'before', filename);
                      }}
                    >
                      ⇄
                    </button>
                    <button
                      type="button"
                      aria-label="حذف هذه الصورة"
                      style={{
                        background: 'rgba(15, 23, 42, 0.85)',
                        border: '1px solid rgba(255,255,255,0.2)',
                        color: '#f87171',
                        borderRadius: '4px',
                        padding: '2px 5px',
                        fontSize: '11px',
                        cursor: 'pointer',
                        lineHeight: 1,
                      }}
                      title="حذف هذه الصورة"
                      onClick={(event) => {
                        event.stopPropagation();
                        event.preventDefault();
                        onDeletePhoto(card, phase, filename);
                      }}
                    >
                      🗑️
                    </button>
                  </div>
                )}
                {evidence && <small className="madar-rep-photo-caption" title={`زيارة ${evidence.visitUuid}`}>
                  <b>{evidence.repName}</b><span>{formatCaptureTime(evidence.capturedAt)}</span>
                  <span>{evidence.reviewStatus === 'approved' ? 'معتمدة' : evidence.reviewStatus === 'reshoot' ? 'إعادة تصوير مطلوبة' : 'بانتظار مراجعة المشرف'}</span>
                </small>}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="madar-photo-empty" style={{ padding: '1.5rem', textAlign: 'center', border: '1px dashed var(--madar-border)', borderRadius: '6px', color: '#94a3b8', fontSize: '12px' }}>
          {isDragOver ? 'أفلت الصورة هنا لنقلها...' : 'لا توجد صور بعد (يمكن سحب وإفلات صورة هنا)'}
        </div>
      )}
      {canUpload && !disabled && <label className="madar-photo-upload"><Icon name="upload" size={13} /> رفع صور<input type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" multiple onChange={onUpload} aria-label={`رفع صور ${title}`} /></label>}
    </section>
  );
}

export function PhotoLightboxModal({
  lightboxState,
  onClose,
  cards,
  onMovePhoto,
  onDeletePhoto,
  onEditMachineCode,
  onUpdateReasons,
  onShowToast,
  machineCodeEditorOpen,
  disabled,
  canEditMachineCode = true,
  canEditReasons = false,
  canRotatePhotos = false,
  canTagPhotos = false,
  rotationBusy = false,
  orderId,
  reasons = [],
  cardDrafts = {},
}) {
  const [rotationAngle, setRotationAngle] = useState(0);
  const [isRotating, setIsRotating] = useState(false);
  const [photoCacheBuster, setPhotoCacheBuster] = useState(0);
  const [viewerOrderId, setViewerOrderId] = useState(orderId);
  const [viewerCards, setViewerCards] = useState(cards);
  const [tagTargets, setTagTargets] = useState([]);
  const [tagTargetKey, setTagTargetKey] = useState('');
  const [tagTargetPhase, setTagTargetPhase] = useState('before');
  const [tagTargetsLoading, setTagTargetsLoading] = useState(false);
  const [quantityModal, setQuantityModal] = useState(null);
  const [downloadingPhoto, setDownloadingPhoto] = useState(false);
  const displayedCards = Number(viewerOrderId) === Number(orderId) ? cards : viewerCards;
  const currentCardIndex = lightboxState
    ? displayedCards.findIndex((card) => card.id === lightboxState.cardId)
    : -1;
  const currentCard = currentCardIndex >= 0 ? displayedCards[currentCardIndex] : null;
  const prevCard = currentCardIndex > 0 ? displayedCards[currentCardIndex - 1] : null;
  const nextCard = currentCardIndex >= 0 && currentCardIndex < displayedCards.length - 1 ? displayedCards[currentCardIndex + 1] : null;
  const beforeUrls = currentCard?.before_photo_urls ?? [];
  const afterUrls = currentCard?.after_photo_urls ?? [];
  const allPhotos = [
    ...beforeUrls.map((url, index) => ({ phase: 'before', phaseLabel: 'قبل الصيانة', url, index })),
    ...afterUrls.map((url, index) => ({ phase: 'after', phaseLabel: 'بعد الصيانة', url, index })),
  ];
  const currentPhotoIndex = allPhotos.findIndex((photo) => (
    photo.phase === lightboxState?.phase && photo.index === lightboxState?.photoIndex
  ));
  const currentPhoto = currentPhotoIndex >= 0 ? allPhotos[currentPhotoIndex] : allPhotos[0] ?? null;
  const currentPhotoKey = currentPhoto
    ? `${currentCard?.id}:${currentPhoto.phase}:${currentPhoto.url}`
    : '';
  const currentReasonIds = cardDrafts[currentCard?.id]?.reasonIds
    ?? currentCard?.reason_ids
    ?? (currentCard?.reason_id ? [currentCard.reason_id] : []);

  useEffect(() => {
    setRotationAngle(0);
    if (currentPhoto) {
      setTagTargetKey(`${viewerOrderId}:${currentCard?.id ?? ''}`);
      setTagTargetPhase(currentPhoto.phase);
    }
  }, [currentPhotoKey]);

  useEffect(() => {
    setViewerOrderId(orderId);
    setViewerCards(cards);
  }, [orderId]);

  useEffect(() => {
    if (!canTagPhotos || !lightboxState) return undefined;
    let active = true;
    setTagTargetsLoading(true);
    api.get(`/api/maintenance/orders/${orderId}/photos/tag-targets`)
      .then((result) => { if (active) setTagTargets(result.orders ?? []); })
      .catch((caught) => {
        if (active) {
          setTagTargets([]);
          onShowToast?.(errorMessage(caught), 'error');
        }
      })
      .finally(() => { if (active) setTagTargetsLoading(false); });
    return () => { active = false; };
  }, [canTagPhotos, orderId, Boolean(lightboxState)]);

  function goToMachine(targetCard) {
    if (!targetCard) return;
    const targetPhase = (targetCard.before_photo_urls?.length ?? 0) > 0 ? 'before' : 'after';
    onClose({ cardId: targetCard.id, phase: targetPhase, photoIndex: 0 });
  }

  function goToNextPhoto() {
    if (currentPhotoIndex >= 0 && currentPhotoIndex < allPhotos.length - 1) {
      const nextPhoto = allPhotos[currentPhotoIndex + 1];
      onClose({ cardId: currentCard.id, phase: nextPhoto.phase, photoIndex: nextPhoto.index });
    } else if (nextCard) {
      goToMachine(nextCard);
    }
  }

  function goToPrevPhoto() {
    if (currentPhotoIndex > 0) {
      const previousPhoto = allPhotos[currentPhotoIndex - 1];
      onClose({ cardId: currentCard.id, phase: previousPhoto.phase, photoIndex: previousPhoto.index });
    } else if (prevCard) {
      goToMachine(prevCard);
    }
  }

  useEffect(() => {
    if (!currentCard || !currentPhoto) {
      onClose(null);
      return undefined;
    }
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        onClose(null);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goToPrevPhoto();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goToNextPhoto();
      } else if (event.key === 'ArrowUp' && prevCard) {
        event.preventDefault();
        goToMachine(prevCard);
      } else if (event.key === 'ArrowDown' && nextCard) {
        event.preventDefault();
        goToMachine(nextCard);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  if (!currentCard || !currentPhoto) return null;

  const currentFilename = maintenancePhotoFilename(currentPhoto.url);
  const evidence = currentCard.rep_photo_metadata?.[currentFilename];
  const canEditPhoto = !disabled && (!evidence || (canTagPhotos && evidence.reviewStatus === 'approved'));
  const phasePhotoCount = currentPhoto.phase === 'before' ? beforeUrls.length : afterUrls.length;

  function openLightboxQuantityEditor(reason, initialValue = '') {
    if (!reason) return;
    setQuantityModal({ reason, initialValue });
  }

  function confirmLightboxQuantity({ reasonId, quantity }) {
    const reason = quantityModal?.reason;
    if (!reason) return;
    const currentReasonIds = currentCard.reason_ids ?? (currentCard.reason_id ? [currentCard.reason_id] : []);
    const existingLines = cardDrafts[currentCard.id]?.maintenanceLines ?? currentCard.maintenance_lines ?? [];
    const nextLines = existingLines.filter((line) => Number(line.reasonId) !== Number(reasonId));
    nextLines.push({ reasonId: Number(reasonId), quantity, unit: reason.default_unit ?? reason.unit });
    void onUpdateReasons?.(currentCard, currentReasonIds.includes(Number(reasonId))
      ? currentReasonIds
      : [...currentReasonIds, Number(reasonId)], nextLines);
    setQuantityModal(null);
  }

  async function savePhotoTag() {
    const [targetOrderText, targetCardText] = (evidence ? `${viewerOrderId}:${currentCard.id}` : tagTargetKey).split(':');
    const targetOrderId = Number(targetOrderText);
    const targetCardId = Number(targetCardText);
    if (!Number.isSafeInteger(targetOrderId) || !Number.isSafeInteger(targetCardId)) return;
    const changedAssociation = targetOrderId !== Number(viewerOrderId) || targetCardId !== Number(currentCard.id);
    if (changedAssociation && !window.confirm('سيتم نقل الصورة وربطها ببطاقة الماكينة المحددة. هل تريد المتابعة؟')) return;
    const moved = await onMovePhoto(currentCard, currentPhoto.phase, tagTargetPhase, currentFilename, {
      sourceOrderId: viewerOrderId,
      targetOrderId,
      targetCardId,
    });
    if (!moved) return;
    try {
      const targetOrder = await api.get(`/api/maintenance/orders/${targetOrderId}`);
      const nextCards = targetOrder.cards ?? [];
      const nextCard = nextCards.find((card) => Number(card.id) === targetCardId);
      const nextPhotos = tagTargetPhase === 'before'
        ? nextCard?.before_photo_urls ?? []
        : nextCard?.after_photo_urls ?? [];
      const nextPhotoIndex = Math.max(0, nextPhotos.findIndex((url) => maintenancePhotoFilename(url) === currentFilename));
      setViewerOrderId(targetOrderId);
      setViewerCards(nextCards);
      onClose({ cardId: targetCardId, phase: tagTargetPhase, photoIndex: nextPhotoIndex });
    } catch (caught) {
      onShowToast?.(`تم نقل الصورة، لكن تعذر تحديث المعاينة: ${errorMessage(caught)}`, 'error');
      onClose(null);
    }
  }

  async function deleteCurrentPhoto() {
      const deleted = await onDeletePhoto(currentCard, currentPhoto.phase, currentFilename, viewerOrderId);
    if (!deleted) return;
    if (Number(viewerOrderId) !== Number(orderId)) {
      onClose(null);
      return;
    }
    const remainingPhotos = allPhotos.filter((_, index) => index !== currentPhotoIndex);
    if (!remainingPhotos.length) {
      onClose(null);
      return;
    }
    const nextPhoto = remainingPhotos[Math.min(currentPhotoIndex, remainingPhotos.length - 1)];
    const indexAfterRemoval = nextPhoto.phase === currentPhoto.phase && nextPhoto.index > currentPhoto.index
      ? nextPhoto.index - 1
      : nextPhoto.index;
    onClose({ cardId: currentCard.id, phase: nextPhoto.phase, photoIndex: indexAfterRemoval });
  }

  async function handleDownloadCurrentPhoto() {
    if (downloadingPhoto || !currentPhoto) return;
    setDownloadingPhoto(true);
    try {
      const safeName = buildOperationalFilename({
        machineCode: currentCard.machine_code,
        phase: currentPhoto.phase,
        index: currentPhoto.index,
        fallback: currentFilename || 'photo.jpg',
        originalUrl: currentPhoto.url,
      });
      await api.download(currentPhoto.url, safeName);
      onShowToast?.('تم تنزيل الصورة بنجاح.');
    } catch (err) {
      onShowToast?.(`تعذر تنزيل الصورة: ${errorMessage(err)}`, 'error');
    } finally {
      setDownloadingPhoto(false);
    }
  }

  async function saveCurrentPhotoRotation() {
    if (!currentPhoto || !rotationAngle || !canRotatePhotos || isRotating) return;
    setIsRotating(true);
    try {
      await api.post('/api/maintenance/photos/rotate', {
        orderId: viewerOrderId,
        cardId: currentCard.id,
        phase: currentPhoto.phase,
        filename: currentFilename,
        angle: rotationAngle,
      });
      setRotationAngle(0);
      setPhotoCacheBuster(Date.now());
      onShowToast?.('تم حفظ اتجاه الصورة بالطول بنجاح.');
    } catch (caught) {
      onShowToast?.(errorMessage(caught), 'error');
    } finally {
      setIsRotating(false);
    }
  }

  return (
    <div
      className="madar-lightbox-backdrop"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: machineCodeEditorOpen ? 70 : 9999,
        background: 'rgba(5, 10, 20, 0.94)',
        backdropFilter: 'blur(10px)',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        padding: '1rem',
        animation: 'madar-fade-in 0.2s ease-out',
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose(null);
      }}
      role="dialog"
      aria-modal="true"
      aria-label={`عرض صور ${currentCard.machine_name_ar}`}
    >
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '1rem',
          padding: '0.6rem 1rem',
          background: 'rgba(255, 255, 255, 0.04)',
          borderRadius: '10px',
          border: '1px solid rgba(255, 255, 255, 0.08)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => onClose(null)}
            className="madar-button"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              background: '#0f766e',
              color: '#ffffff',
              border: '1px solid #14b8a6',
              borderRadius: '8px',
              padding: '5px 12px',
              fontSize: '12px',
              fontWeight: 850,
              cursor: 'pointer',
              marginInlineEnd: '0.4rem',
            }}
            title="رجوع لكارت الماكينة وقائمة الصيانة (Esc)"
            aria-label="رجوع"
          >
            <span aria-hidden="true">←</span>
            <span>رجوع</span>
          </button>
          <strong style={{ fontSize: '15px', color: '#f8fafc' }}>
            {currentCard.machine_name_ar}{currentCard.machine_name_en ? ` · ${currentCard.machine_name_en}` : ''}
          </strong>
          <span className="madar-code" style={{ fontSize: '12px' }}>{currentCard.machine_code}</span>
          {!disabled && canEditMachineCode && (
            <button
              type="button"
              className="madar-button madar-button-small"
              style={{
                background: 'rgba(56, 189, 248, 0.2)', color: '#38bdf8', border: '1px solid #0284c7',
                fontSize: '11px', fontWeight: 'bold', cursor: 'pointer', borderRadius: '6px', padding: '4px 10px',
              }}
              onClick={() => onEditMachineCode?.(currentCard)}
            >✏️ تعديل الكود</button>
          )}
          <span style={{ fontSize: '12px', color: '#94a3b8' }}>({currentCard.machine_area || '—'})</span>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: '6px',
              fontSize: '11px',
              fontWeight: 'bold',
              background: currentPhoto.phase === 'before' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(16, 185, 129, 0.2)',
              color: currentPhoto.phase === 'before' ? '#38bdf8' : '#34d399',
              border: `1px solid ${currentPhoto.phase === 'before' ? '#0284c7' : '#059669'}`,
            }}
          >
            {currentPhoto.phaseLabel} ({currentPhoto.index + 1} من {phasePhotoCount})
          </span>
          <div
            style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}
            aria-label="أوامر وأسباب الصيانة"
          >
            <strong style={{ fontSize: '11px', color: '#cbd5e1' }}>أسباب الصيانة:</strong>
            {canEditReasons && (
              <select
                aria-label="إضافة أمر أو سبب صيانة"
                value=""
                onChange={(event) => {
                  const reasonId = Number(event.target.value);
                  if (reasonId && !currentReasonIds.includes(reasonId)) {
                    const foundReason = (reasons ?? []).find((r) => Number(r.id) === reasonId);
                    const existingLines = cardDrafts[currentCard?.id]?.maintenanceLines ?? currentCard?.maintenance_lines ?? [];
                    if (foundReason?.countable || foundReason?.is_countable) {
                      setQuantityModal({ reason: foundReason, initialValue: '' });
                    } else {
                      onUpdateReasons?.(currentCard, [...currentReasonIds, reasonId], existingLines);
                    }
                  }
                }}
                style={{ minWidth: '180px', maxWidth: 'min(300px, 70vw)', fontSize: '12px', padding: '4px 8px' }}
              >
                <option value="">+ إضافة أمر / سبب صيانة...</option>
                {(reasons ?? []).filter((reason) => !currentReasonIds.includes(Number(reason.id))).map((reason) => (
                  <option key={reason.id} value={reason.id}>{reason.name}</option>
                ))}
              </select>
            )}
            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
              {currentReasonIds.map((reasonId) => {
                const found = (reasons ?? []).find((reason) => Number(reason.id) === Number(reasonId));
                const reasonName = found?.name ?? `أمر صيانة #${reasonId}`;
                const isCountable = Boolean(found?.countable || found?.is_countable);
                const line = (cardDrafts[currentCard?.id]?.maintenanceLines ?? currentCard?.maintenance_lines ?? [])
                  .find((l) => Number(l.reasonId) === Number(reasonId));
                const qty = line?.quantity ?? 1;
                const reasonUnit = found?.default_unit ?? found?.unit;
                const unitLabel = reasonUnit === 'piece' || reasonUnit === 'قطعة' || !reasonUnit ? 'قطعة' : reasonUnit === 'set' ? 'طقم' : reasonUnit;
                return (
                  <span
                    key={reasonId}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 8px',
                      borderRadius: '12px', fontSize: '11px', background: 'rgba(56, 189, 248, 0.15)',
                      color: '#38bdf8', border: '1px solid rgba(56, 189, 248, 0.3)',
                    }}
                  >
                    {isCountable ? (
                      <button
                        type="button"
                        disabled={!canEditReasons || disabled}
                        onClick={() => openLightboxQuantityEditor(found, qty)}
                        aria-label={`تعديل كمية ${reasonName}`}
                        style={{ padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: canEditReasons ? 'pointer' : 'default' }}
                      >{reasonName} (العدد: {qty} {unitLabel}) ✎</button>
                    ) : <span>{reasonName}</span>}
                    {canEditReasons && (
                      <button
                        type="button"
                        onClick={() => {
                          const nextReasons = currentReasonIds.filter((id) => Number(id) !== Number(reasonId));
                          const existingLines = cardDrafts[currentCard?.id]?.maintenanceLines ?? currentCard?.maintenance_lines ?? [];
                          const nextLines = existingLines.filter((l) => Number(l.reasonId) !== Number(reasonId));
                          onUpdateReasons?.(currentCard, nextReasons, nextLines);
                        }}
                        title="إزالة هذا السبب"
                        aria-label={`إزالة سبب الصيانة ${reasonName}`}
                        style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer', padding: 0 }}
                      >✕</button>
                    )}
                  </span>
                );
              })}
            </div>
          </div>
          {canTagPhotos && canEditPhoto && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }} aria-label="تغيير أمر أو مرحلة الصورة">
              <strong style={{ fontSize: '11px', color: '#cbd5e1' }}>{evidence ? 'مرحلة الصورة:' : 'ربط الصورة:'}</strong>
              {!evidence && <select
                aria-label="أمر الصيانة والماكينة المرتبطان بالصورة"
                value={tagTargetKey}
                disabled={disabled || tagTargetsLoading || !tagTargets.length}
                onChange={(event) => setTagTargetKey(event.target.value)}
                style={{ minWidth: '220px', maxWidth: 'min(360px, 70vw)', fontSize: '12px', padding: '4px 8px' }}
              >
                {tagTargets.map((targetOrder) => (
                  <optgroup key={targetOrder.id} label={`أمر ${targetOrder.orderCode}`}>
                    {targetOrder.cards.map((targetCard) => (
                      <option key={`${targetOrder.id}:${targetCard.id}`} value={`${targetOrder.id}:${targetCard.id}`}>
                        {targetCard.machineCode} · {targetCard.machineNameAr}{targetCard.area ? ` · ${targetCard.area}` : ''}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>}
              <select
                aria-label="مرحلة الصورة"
                value={tagTargetPhase}
                disabled={disabled}
                onChange={(event) => setTagTargetPhase(event.target.value)}
                style={{ fontSize: '12px', padding: '4px 8px' }}
              >
                <option value="before">قبل الصيانة</option>
                <option value="after">بعد الصيانة</option>
              </select>
              <button
                type="button"
                className="madar-button madar-button-small madar-button-secondary"
                disabled={evidence ? tagTargetPhase === currentPhoto.phase : tagTargetsLoading || !tagTargetKey
                  || (tagTargetKey === `${viewerOrderId}:${currentCard.id}` && tagTargetPhase === currentPhoto.phase)}
                onClick={() => { void savePhotoTag(); }}
              >{evidence ? 'نقل الصورة' : tagTargetsLoading ? 'جارٍ تحميل الأوامر…' : 'حفظ ربط الصورة'}</button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', marginInlineEnd: '0.5rem' }}>
            <button
              type="button"
              className="madar-button madar-button-small madar-button-secondary"
              disabled={!prevCard}
              onClick={() => goToMachine(prevCard)}
              title={prevCard ? `الانتقال لماكينة ${prevCard.machine_code}` : 'أول ماكينة'}
            >
              ❮ السابقة
            </button>
            <button
              type="button"
              className="madar-button madar-button-small madar-button-secondary"
              disabled={!nextCard}
              onClick={() => goToMachine(nextCard)}
              title={nextCard ? `الانتقال لماكينة ${nextCard.machine_code}` : 'آخر ماكينة'}
            >
              التالية ❯
            </button>
          </div>

          {canEditPhoto && (
            <>
              <button
                type="button"
                className="madar-button madar-button-small"
                style={{ background: 'rgba(239, 68, 68, 0.2)', color: '#f87171', border: '1px solid #b91c1c', fontSize: '11px', fontWeight: 'bold' }}
                onClick={() => { void deleteCurrentPhoto(); }}
                title={evidence ? 'إزالة الصورة من البطاقة والتقرير' : 'حذف هذه الصورة نهائياً'}
              >
                🗑️ حذف الصورة
              </button>
            </>
          )}

          <button
            type="button"
            className="madar-button madar-button-small"
            disabled={downloadingPhoto}
            onClick={handleDownloadCurrentPhoto}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              background: downloadingPhoto ? 'rgba(56, 189, 248, 0.15)' : 'rgba(255, 255, 255, 0.12)',
              color: downloadingPhoto ? '#38bdf8' : '#ffffff',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              borderRadius: '6px',
              fontSize: '11px',
              fontWeight: 800,
              cursor: downloadingPhoto ? 'wait' : 'pointer',
            }}
            title="تنزيل الصورة الأصلية كاملة الدقة"
            aria-label="تنزيل الصورة"
          >
            <span>{downloadingPhoto ? 'جارٍ التنزيل…' : 'تنزيل الصورة ↓'}</span>
          </button>

          {canRotatePhotos && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="madar-button madar-button-small madar-button-secondary"
                disabled={isRotating || rotationBusy}
                onClick={() => setRotationAngle((previous) => (previous + 270) % 360)}
                title="تدوير يسار 90 درجة"
                aria-label="تدوير يسار 90 درجة"
              >⟲ 90°</button>
              <button
                type="button"
                className="madar-button madar-button-small madar-button-secondary"
                disabled={isRotating || rotationBusy}
                onClick={() => setRotationAngle((previous) => (previous + 90) % 360)}
                title="تدوير يمين 90 درجة"
                aria-label="تدوير يمين 90 درجة"
              >⟳ 90°</button>
              <button
                type="button"
                className="madar-button madar-button-small madar-button-secondary"
                disabled={isRotating || rotationBusy}
                onClick={() => setRotationAngle((previous) => (previous + 180) % 360)}
                title="تدوير 180 درجة"
                aria-label="تدوير 180 درجة"
              >⇅ 180°</button>
              {rotationAngle !== 0 && (
                <button
                  type="button"
                  className="madar-button madar-button-small"
                  disabled={isRotating || rotationBusy}
                  onClick={() => { void saveCurrentPhotoRotation(); }}
                  title="حفظ اتجاه الصورة"
                >{isRotating ? 'جارٍ الحفظ…' : '💾 حفظ الاتجاه'}</button>
              )}
            </div>
          )}

          <button
            type="button"
            className="madar-button-icon"
            style={{ background: 'rgba(255, 255, 255, 0.1)', border: 'none', color: '#ffffff', fontSize: '18px', padding: '4px 10px', borderRadius: '6px', cursor: 'pointer' }}
            onClick={() => onClose(null)}
            title="إغلاق (Esc)"
            aria-label="إغلاق عارض الصور"
          >
            ✕
          </button>
        </div>
      </header>

      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between', position: 'relative', padding: '1rem 0', minHeight: 0 }}>
        <button
          type="button"
          onClick={goToPrevPhoto}
          style={{ background: 'rgba(15, 23, 42, 0.65)', border: '1px solid rgba(255, 255, 255, 0.15)', color: '#ffffff', fontSize: '28px', width: '48px', height: '48px', borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, flexShrink: 0 }}
          title="الصورة السابقة (السهم الأيمن)"
          aria-label="الصورة السابقة"
        >
          ❯
        </button>
        <div style={{ flex: 1, display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', minWidth: 0 }}>
          <img
            src={`${currentPhoto.url}${photoCacheBuster ? `${currentPhoto.url.includes('?') ? '&' : '?'}t=${photoCacheBuster}` : ''}`}
            alt={`${currentCard.machine_name_ar} - ${currentPhoto.phaseLabel}`}
            style={{
              maxWidth: '85vw', maxHeight: '70vh', objectFit: 'contain', borderRadius: '12px',
              boxShadow: '0 20px 40px rgba(0, 0, 0, 0.7)', border: '1px solid rgba(255, 255, 255, 0.1)',
              transform: `rotate(${rotationAngle}deg)`, transition: 'transform 0.25s ease-in-out',
            }}
          />
        </div>
        <button
          type="button"
          onClick={goToNextPhoto}
          style={{ background: 'rgba(15, 23, 42, 0.65)', border: '1px solid rgba(255, 255, 255, 0.15)', color: '#ffffff', fontSize: '28px', width: '48px', height: '48px', borderRadius: '50%', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, flexShrink: 0 }}
          title="الصورة التالية (السهم الأيسر)"
          aria-label="الصورة التالية"
        >
          ❮
        </button>
      </div>

      <footer
        style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '0.6rem', padding: '0.5rem', background: 'rgba(255, 255, 255, 0.03)', borderRadius: '10px', overflowX: 'auto', maxHeight: '80px' }}
      >
        {allPhotos.map((photo, index) => {
          const isSelected = photo.phase === currentPhoto.phase && photo.index === currentPhoto.index;
          return (
            <button
              key={`${photo.url}-${index}`}
              type="button"
              onClick={() => onClose({ cardId: currentCard.id, phase: photo.phase, photoIndex: photo.index })}
              style={{ all: 'unset', cursor: 'pointer', position: 'relative', borderRadius: '6px', overflow: 'hidden', border: isSelected ? '2px solid #10b981' : '1px solid rgba(255, 255, 255, 0.2)', opacity: isSelected ? 1 : 0.6, transform: isSelected ? 'scale(1.08)' : 'scale(1)', transition: 'all 0.2s', width: '60px', height: '45px', flexShrink: 0 }}
              title={`${photo.phaseLabel} ${photo.index + 1}`}
              aria-label={`عرض ${photo.phaseLabel} ${photo.index + 1}`}
            >
              <img src={photo.url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
              <span
                style={{ position: 'absolute', bottom: 0, insetInline: 0, fontSize: '8px', textAlign: 'center', background: photo.phase === 'before' ? 'rgba(2, 132, 199, 0.85)' : 'rgba(5, 150, 105, 0.85)', color: '#ffffff' }}
              >
                {photo.phase === 'before' ? 'قبل' : 'بعد'}
              </span>
            </button>
          );
        })}
      </footer>
      <QuantityModal
        open={Boolean(quantityModal)}
        reason={quantityModal?.reason}
        initialValue={quantityModal?.initialValue ?? ''}
        onClose={() => setQuantityModal(null)}
        onConfirm={confirmLightboxQuantity}
      />
    </div>
  );
}
