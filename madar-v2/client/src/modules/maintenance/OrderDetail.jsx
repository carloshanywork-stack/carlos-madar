import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { regionAccessLabel } from '../../lib/regions.js';
import { egpToCents, errorMessage, formatMoney } from '../../lib/format.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Select, Textarea } from '../../components/ui/Field.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import OperationalImageViewer from '../../components/ui/OperationalImageViewer.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import QuantityModal from '../../components/ui/QuantityModal.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import Toast from '../../components/ui/Toast.jsx';
import MaintenancePptxExportModal from './MaintenancePptxExportModal.jsx';
import MaintenanceCardFollowUps from './MaintenanceCardFollowUps.jsx';
import StorageFileExplorer, { TripScanProgress } from './StorageFileExplorer.jsx';
import { PhotoPhase, PhotoLightboxModal } from './MaintenancePhotoComponents.jsx';

const EMPTY_MACHINES = [];
const CARD_NOTE_SAVE_DELAY_MS = 800;
const EMPTY_TRIP_PROGRESS = { percent: 0, processed: 0, total: 0, stage: 'جارٍ فحص المجلد وربط الصور...' };

function formatCaptureTime(value) {
  if (!value) return 'وقت الالتقاط غير معروف';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return 'وقت الالتقاط غير معروف';
  return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function sortCards(cards, sortMode) {
  if (!cards || !cards.length) return [];
  const list = [...cards];
  switch (sortMode) {
    case 'name_asc':
      return list.sort((a, b) => {
        const nameA = String(a.machine_name_ar || a.machine_name_en || '').trim();
        const nameB = String(b.machine_name_ar || b.machine_name_en || '').trim();
        return nameA.localeCompare(nameB, 'ar', { sensitivity: 'base', numeric: true });
      });
    case 'name_desc':
      return list.sort((a, b) => {
        const nameA = String(a.machine_name_ar || a.machine_name_en || '').trim();
        const nameB = String(b.machine_name_ar || b.machine_name_en || '').trim();
        return nameB.localeCompare(nameA, 'ar', { sensitivity: 'base', numeric: true });
      });
    case 'code_asc':
      return list.sort((a, b) => {
        const codeA = String(a.machine_code || '').trim();
        const codeB = String(b.machine_code || '').trim();
        return codeA.localeCompare(codeB, undefined, { numeric: true, sensitivity: 'base' });
      });
    case 'code_desc':
      return list.sort((a, b) => {
        const codeA = String(a.machine_code || '').trim();
        const codeB = String(b.machine_code || '').trim();
        return codeB.localeCompare(codeA, undefined, { numeric: true, sensitivity: 'base' });
      });
    default:
      return list;
  }
}

function sortMachines(machines, sortMode) {
  if (!machines || !machines.length) return [];
  const list = [...machines];
  switch (sortMode) {
    case 'name_asc':
      return list.sort((a, b) => {
        const nameA = String(a.name_ar || a.name_en || '').trim();
        const nameB = String(b.name_ar || b.name_en || '').trim();
        return nameA.localeCompare(nameB, 'ar', { sensitivity: 'base', numeric: true });
      });
    case 'name_desc':
      return list.sort((a, b) => {
        const nameA = String(a.name_ar || a.name_en || '').trim();
        const nameB = String(b.name_ar || b.name_en || '').trim();
        return nameB.localeCompare(nameA, 'ar', { sensitivity: 'base', numeric: true });
      });
    case 'code_asc':
      return list.sort((a, b) => {
        const codeA = String(a.code || '').trim();
        const codeB = String(b.code || '').trim();
        return codeA.localeCompare(codeB, undefined, { numeric: true, sensitivity: 'base' });
      });
    case 'code_desc':
      return list.sort((a, b) => {
        const codeA = String(a.code || '').trim();
        const codeB = String(b.code || '').trim();
        return codeB.localeCompare(codeA, undefined, { numeric: true, sensitivity: 'base' });
      });
    default:
      return list;
  }
}

export default function MaintenanceOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data: order, setData: setOrderData, loading, error, reload: reloadOrder } = useApi(`/api/maintenance/orders/${id}`);
  const { data: representativeOptions } = useApi(`/api/maintenance/representatives?orderId=${encodeURIComponent(id)}`, { enabled: order?.canAssignRepresentatives === true });
  const machinePath = order?.area ? `/api/maintenance/machines?area=${encodeURIComponent(order.area)}&limit=500` : '';
  const { data: machineData, loading: machinesLoading } = useApi(machinePath, { enabled: Boolean(machinePath) });
  const { data: apiAreas } = useApi('/api/maintenance/areas');
  const { data: reasons, reload: reloadReasons } = useApi('/api/maintenance/reasons');
  const { data: reasonCategories } = useApi('/api/maintenance/reasons/categories');
  const { data: actionTypes } = useApi('/api/maintenance/reasons/actions?includeInactive=true');
  const [cardOpen, setCardOpen] = useState(false);
  const [custodyOpen, setCustodyOpen] = useState(false);
  const [representativesOpen, setRepresentativesOpen] = useState(false);
  const [representativeIds, setRepresentativeIds] = useState([]);
  const [representativeSaving, setRepresentativeSaving] = useState(false);
  const [representativeError, setRepresentativeError] = useState('');
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [populateOpen, setPopulateOpen] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [pptxExportOpen, setPptxExportOpen] = useState(false);
  const [machineCodeCard, setMachineCodeCard] = useState(null);
  const [machineCodeDraft, setMachineCodeDraft] = useState('');
  const [machineCodeError, setMachineCodeError] = useState('');
  const [lightboxState, setLightboxState] = useState(null);
  const [unmatchedViewerState, setUnmatchedViewerState] = useState(null);
  const [quantityModal, setQuantityModal] = useState(null);
  const [downloadingPhoto, setDownloadingPhoto] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tripProcessing, setTripProcessing] = useState(false);
  const [tripProgress, setTripProgress] = useState(EMPTY_TRIP_PROGRESS);
  const [selectedAreaFilter, setSelectedAreaFilter] = useState('all');
  const [matchedSearch, setMatchedSearch] = useState('');
  const [cardSort, setCardSort] = useState('name_asc');
  const [cardDrafts, setCardDrafts] = useState({});
  const [cardCategorySelections, setCardCategorySelections] = useState({});
  const [cardReasonSelections, setCardReasonSelections] = useState({});
  const [expandedFolderIds, setExpandedFolderIds] = useState(() => new Set());
  const [expandedCardIds, setExpandedCardIds] = useState(() => new Set());
  const [actionError, setActionError] = useState('');
  const [tripDuplicateWarnings, setTripDuplicateWarnings] = useState([]);
  const [expenseError, setExpenseError] = useState('');
  const [custodyError, setCustodyError] = useState('');
  const [populateArea, setPopulateArea] = useState('');
  const [folderSourceMode, setFolderSourceMode] = useState('storage');
  const [tripZip, setTripZip] = useState(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [bindingMachineCodes, setBindingMachineCodes] = useState({});
  const cardDraftsRef = useRef({});
  const cardNoteSaveTimersRef = useRef(new Map());
  const cardSavePromisesRef = useRef(new Map());
  const cardSavePayloadsRef = useRef(new Map());
  const purgeInFlightRef = useRef(false);
  const followUpAnchorRef = useRef('');
  const orderRef = useRef(order);
  orderRef.current = order;
  const { notice, showToast, clearToast } = useToast();
  const followUpCardId = Number(new URLSearchParams(window.location.search).get('card')) || null;
  useEffect(() => {
    if (!order || !followUpCardId || !order.cards?.some((card) => Number(card.id) === followUpCardId)) return;
    const key = `${order.id}:${followUpCardId}`;
    if (followUpAnchorRef.current === key) return;
    followUpAnchorRef.current = key;
    setExpandedCardIds((current) => new Set([...current, followUpCardId]));
    const timer = window.setTimeout(() => document.getElementById(`inspection-card-${followUpCardId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 160);
    return () => window.clearTimeout(timer);
  }, [order?.id, order?.cards, followUpCardId]);
  const isTestMockOrder = Boolean(order?.order_code?.startsWith('MN-TEST-'));
  const orderAreaNames = useMemo(() => [...new Set((order?.area ?? '').split(/[،,]/).map((area) => area.trim()).filter(Boolean))], [order?.area]);
  const populateAreaOptions = useMemo(() => orderAreaNames.length
    ? (apiAreas ?? []).filter((area) => orderAreaNames.some((selected) => selected.normalize('NFKC').toLocaleLowerCase('ar') === area.normalize('NFKC').toLocaleLowerCase('ar')))
    : (apiAreas ?? []), [apiAreas, orderAreaNames]);
  const areas = useMemo(() => [...new Set((order?.cards ?? []).map((card) => card.machine_area).filter(Boolean))], [order]);
  const activeMachines = machineData?.machines ?? EMPTY_MACHINES;
  const cardsByMachineId = useMemo(() => new Map((order?.cards ?? []).map((card) => [card.machine_id, card])), [order?.cards]);
  const matchedCards = useMemo(() => (order?.cards ?? []).filter((card) =>
    card.status !== 'excluded'
      && ((card.before_photo_urls?.length ?? 0) > 0 || (card.after_photo_urls?.length ?? 0) > 0),
  ), [order?.cards]);
  const areaBreakdown = useMemo(() => {
    const map = new Map();

    for (const machine of activeMachines) {
      const areaName = String(machine.area || 'غير محددة').trim();
      if (!map.has(areaName)) {
        map.set(areaName, { area: areaName, total: 0, matched: 0, missing: 0, percent: 0 });
      }
      map.get(areaName).total += 1;
    }

    for (const card of matchedCards) {
      const areaName = String(card.machine_area || order?.area || 'غير محددة').trim();
      if (!map.has(areaName)) {
        map.set(areaName, { area: areaName, total: 1, matched: 0, missing: 0, percent: 0 });
      }
      map.get(areaName).matched += 1;
    }

    for (const stats of map.values()) {
      stats.missing = Math.max(0, stats.total - stats.matched);
      stats.percent = stats.total > 0 ? Math.round((stats.matched / stats.total) * 100) : 0;
    }

    return [...map.values()].sort((a, b) => a.area.localeCompare(b.area, 'ar'));
  }, [activeMachines, matchedCards, order?.area]);
  const displayedMatchedCards = useMemo(() => {
    const query = matchedSearch.trim().toLowerCase();
    const filtered = matchedCards.filter((card) => {
      const area = String(card.machine_area || order?.area || '').trim();
      const matchesArea = selectedAreaFilter === 'all' || area === selectedAreaFilter;
      if (!matchesArea) return false;
      if (!query) return true;
      const nameAr = String(card.machine_name_ar || '').toLowerCase();
      const nameEn = String(card.machine_name_en || '').toLowerCase();
      const code = String(card.machine_code || '').toLowerCase();
      return nameAr.includes(query) || nameEn.includes(query) || code.includes(query) || area.toLowerCase().includes(query);
    });
    return sortCards(filtered, cardSort);
  }, [matchedCards, selectedAreaFilter, matchedSearch, cardSort, order?.area]);
  const lightboxCards = useMemo(() => {
    if (!lightboxState) return displayedMatchedCards;
    const activeCard = (order?.cards ?? []).find((card) => card.id === lightboxState.cardId);
    if (!activeCard || displayedMatchedCards.some((card) => card.id === activeCard.id)) return displayedMatchedCards;
    return sortCards([...displayedMatchedCards, activeCard], cardSort);
  }, [displayedMatchedCards, lightboxState, order?.cards, cardSort]);
  const tripMatchedMachineIds = useMemo(() => new Set(matchedCards.map((card) => card.machine_id)), [matchedCards]);
  const missingMachines = useMemo(() => {
    const list = activeMachines.filter((machine) => !tripMatchedMachineIds.has(machine.id));
    return sortMachines(list, cardSort);
  }, [activeMachines, tripMatchedMachineIds, cardSort]);
  const unmatchedMachineCandidates = order?.unmatched_machine_candidates ?? EMPTY_MACHINES;
  const knownFolderIds = useRef(new Set());

  function clearCardNoteSaveTimers() {
    for (const timer of cardNoteSaveTimersRef.current.values()) window.clearTimeout(timer);
    cardNoteSaveTimersRef.current.clear();
  }

  function setCardDraft(cardId, draft) {
    const next = { ...cardDraftsRef.current, [cardId]: draft };
    cardDraftsRef.current = next;
    setCardDrafts(next);
  }

  function clearAllCardDrafts() {
    clearCardNoteSaveTimers();
    cardDraftsRef.current = {};
    cardSavePayloadsRef.current.clear();
    setCardDrafts({});
  }

  async function flushPendingCardSaves() {
    clearCardNoteSaveTimers();
    const currentOrder = orderRef.current;
    const failedCardIds = new Set();
    if (!currentOrder) return failedCardIds;

    for (const card of currentOrder.cards ?? []) {
      const draft = cardDraftsRef.current[card.id];
      const queuedPayload = cardSavePayloadsRef.current.get(card.id);
      const hasInFlightSave = cardSavePromisesRef.current.has(card.id);
      if (!draft && !queuedPayload && !hasInFlightSave) continue;
      const reasonIds = draft?.reasonIds ?? queuedPayload?.reasonIds ?? card.reason_ids ?? (card.reason_id ? [card.reason_id] : []);
      const notes = draft?.notes ?? queuedPayload?.notes ?? card.notes ?? '';
      const saved = await saveCardFields(card, reasonIds, notes, { showSuccess: false });
      if (!saved) failedCardIds.add(card.id);
    }
    return failedCardIds;
  }

  async function reload() {
    const failedCardIds = await flushPendingCardSaves();
    const freshOrder = await reloadOrder();
    if (freshOrder) {
      orderRef.current = freshOrder;
      if (!failedCardIds.size) {
        clearAllCardDrafts();
      } else {
        const freshCardIds = new Set((freshOrder.cards ?? []).map((card) => card.id));
        const retainedDrafts = Object.fromEntries(
          Object.entries(cardDraftsRef.current).filter(([cardId]) => (
            failedCardIds.has(Number(cardId)) && freshCardIds.has(Number(cardId))
          )),
        );
        cardDraftsRef.current = retainedDrafts;
        setCardDrafts(retainedDrafts);
      }
    }
    return freshOrder;
  }

  async function resetMachineLocation(card) {
    if (!window.confirm('هل أنت متأكد من مسح الموقع الجغرافي لهذه الماكينة لتمكين المندوب من تحديده مجدداً؟')) return;
    try {
      await api.post(`/api/maintenance/machines/${card.machine_id}/reset-location`, {});
      await reload();
      showToast('تمت إعادة تعيين الموقع الجغرافي للماكينة.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
  }

  useEffect(() => {
    if (!tripProcessing) return undefined;
    let cancelled = false;
    let timeoutId;
    const pollTripProgress = async () => {
      try {
        const progress = await api.get(`/api/maintenance/orders/${id}/trip-progress`);
        if (!cancelled && progress.percent < 100 && !progress.stage?.startsWith('تعذر')) {
          setTripProgress(progress);
        }
      } catch {
        // The scan request owns error reporting; keep showing the latest progress during transient poll failures.
      }
      if (!cancelled) timeoutId = window.setTimeout(pollTripProgress, 400);
    };
    void pollTripProgress();
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [id, tripProcessing]);

  useEffect(() => {
    setSelectedAreaFilter('all');
  }, [id]);

  useEffect(() => {
    setRepresentativeIds((order?.representatives ?? []).filter((rep) => Number(rep.active) === 1).map((rep) => Number(rep.id)));
  }, [order?.id, order?.representatives]);

  useEffect(() => {
    clearAllCardDrafts();
  }, [id]);

  useEffect(() => {
    let flushed = false;
    const flushDraftsBeforeLeave = () => {
      if (flushed) return;
      flushed = true;
      for (const timer of cardNoteSaveTimersRef.current.values()) window.clearTimeout(timer);
      cardNoteSaveTimersRef.current.clear();
      const currentOrder = orderRef.current;
      if (!currentOrder) return;
      for (const card of currentOrder.cards ?? []) {
        const draft = cardDraftsRef.current[card.id];
        if (!draft) continue;
        const serverReasonIds = card.reason_ids ?? (card.reason_id ? [card.reason_id] : []);
        const draftReasonIds = Array.isArray(draft.reasonIds) ? draft.reasonIds : serverReasonIds;
        const sameReasons = serverReasonIds.length === draftReasonIds.length
          && serverReasonIds.every((reasonId, index) => reasonId === draftReasonIds[index]);
        if (sameReasons && (draft.notes ?? '') === (card.notes ?? '')) continue;
        void api.patch(`/api/maintenance/orders/${currentOrder.id}/cards/${card.id}`, {
          reasonIds: draftReasonIds,
          notes: draft.notes ?? '',
        }, { keepalive: true }).catch(() => {});
      }
    };
    const resetLeaveFlush = () => { flushed = false; };
    window.addEventListener('pagehide', flushDraftsBeforeLeave);
    window.addEventListener('pageshow', resetLeaveFlush);
    return () => {
      window.removeEventListener('pagehide', flushDraftsBeforeLeave);
      window.removeEventListener('pageshow', resetLeaveFlush);
      flushDraftsBeforeLeave();
    };
  }, [id]);

  useEffect(() => {
    if (!order?.unmatched_folders) return;
    const folderIds = new Set(order.unmatched_folders.map((folder) => folder.id));
    const newIds = [...folderIds].filter((folderId) => !knownFolderIds.current.has(folderId));
    setExpandedFolderIds((current) => {
      const next = new Set([...current].filter((folderId) => folderIds.has(folderId)));
      for (const folderId of newIds) next.add(folderId);
      return next;
    });
    knownFolderIds.current = folderIds;
  }, [order?.unmatched_folders]);

  const transitionToReview = useCallback(async () => {
    setSaving(true);
    setActionError('');
    try {
      await api.patch(`/api/maintenance/orders/${id}/status`, {});
      await reload();
      showToast('تم تحويل الأمر إلى المراجعة.');
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally { setSaving(false); }
  }, [id, reload, showToast]);

  async function addInspectionCard(event) {
    event.preventDefault();
    setSaving(true);
    setActionError('');
    const form = new FormData(event.currentTarget);
    try {
      await api.post(`/api/maintenance/orders/${id}/cards`, {
        machineId: Number(form.get('machineId')),
        notes: form.get('notes') || undefined,
      });
      setCardOpen(false);
      await reload();
      showToast('أُضيفت بطاقة فحص الآلة.');
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function uploadPhotos(card, phase, event) {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    if (!files.length) return;
    const existing = phase === 'before' ? card.before_photos.length : card.after_photos.length;
    if (files.length < 2 || files.length > 4 || files.length + existing > 4) {
      showToast('اختر من صورتين إلى أربع صور، وبحد أقصى أربع صور لكل مرحلة.', 'error');
      return;
    }
    setSaving(true);
    try {
      for (const file of files) {
        const data = new FormData();
        data.append('photo', file);
        await api.upload(`/api/maintenance/orders/${id}/cards/${card.id}/photos/${phase}`, data);
      }
      await reload();
      showToast(`تم رفع صور ${phase === 'before' ? 'قبل الصيانة' : 'بعد الصيانة'}.`);
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function handleDeletePhoto(card, phase, filename, sourceOrderId = id) {
    const isRepPhoto = Boolean(card.rep_photo_metadata?.[filename]);
    if (!window.confirm(isRepPhoto
      ? 'هل تريد إزالة الصورة من البطاقة والتقرير؟ ستبقى الصورة الأصلية في سجل الزيارة.'
      : 'هل تريد إزالة الصورة من كارت الفحص؟ يمكنك التراجع خلال 7 أيام.')) return false;
    setSaving(true);
    try {
      await api.delete(`/api/maintenance/orders/${sourceOrderId}/cards/${card.id}/photos/${phase}/${encodeURIComponent(filename)}`);
      if (Number(sourceOrderId) === Number(id)) await reload();
      showToast('تمت إزالة الصورة. يمكن استرجاعها من نفس الكارت خلال 7 أيام.');
      return true;
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function undoCardPhotoDelete(card) {
    setSaving(true);
    try {
      await api.post(`/api/maintenance/orders/${id}/cards/${card.id}/photos/undo`, {});
      await reload();
      showToast('تم استرجاع آخر صورة حُذفت من هذا الكارت.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function handleMovePhoto(card, fromPhase, toPhase, filename, assignment = {}) {
    const sourceOrderId = Number(assignment.sourceOrderId ?? id);
    const targetOrderId = Number(assignment.targetOrderId ?? sourceOrderId);
    const targetCardId = Number(assignment.targetCardId ?? card.id);
    setSaving(true);
    try {
      await api.post(`/api/maintenance/orders/${sourceOrderId}/cards/${card.id}/photos/move`, {
        fromPhase,
        toPhase,
        filename,
        targetOrderId,
        targetCardId,
      });
      if (sourceOrderId === Number(id) || targetOrderId === Number(id)) await reload();
      showToast(targetOrderId !== sourceOrderId || targetCardId !== Number(card.id)
        ? 'تم تغيير أمر/ماكينة الصورة بنجاح.'
        : `تم نقل الصورة إلى مرحلة ${toPhase === 'before' ? 'قبل الصيانة' : 'بعد الصيانة'}.`);
      return true;
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function archiveOrder(event) {
    event.preventDefault();
    setSaving(true);
    setExpenseError('');
    const form = new FormData(event.currentTarget);
    try {
      const actualExpensesCents = egpToCents(form.get('actualExpenses'), { allowZero: true });
      if (actualExpensesCents > order.petty_cash_disbursed_cents) {
        throw new Error('المصروف الفعلي لا يمكن أن يتجاوز العهدة المصروفة لهذا الأمر.');
      }
      await api.post(`/api/maintenance/orders/${id}/archive`, {
        actualExpensesCents,
        warrantyPeriodMonths: Number(form.get('warrantyPeriodMonths')),
        archiveMonth: String(form.get('archiveMonth') || ''),
      });
      setArchiveOpen(false);
      await reload();
      showToast('تمت أرشفة أمر الصيانة وتسوية العهدة.');
    } catch (caught) { setExpenseError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function handleDeleteReviewOrder() {
    const confirmed = window.confirm(
      `هل تريد حذف طلب الصيانة ${order.order_code} من الطلبات النشطة؟\n\nسيتم إخفاء الطلب فقط، مع الاحتفاظ بسجل التدقيق والبطاقات والصور والقيود المرتبطة به. الطلبات المؤرشفة لا يمكن حذفها.`,
    );
    if (!confirmed) return;
    setSaving(true);
    try {
      const failedCardIds = await flushPendingCardSaves();
      if (failedCardIds.size) {
        showToast('تعذر حفظ بعض تعديلات بطاقات الفحص؛ لم يتم حذف الطلب.', 'error');
        return;
      }
      await api.delete(`/api/maintenance/orders/${id}`);
      showToast(`تم حذف طلب الصيانة ${order.order_code} مع الاحتفاظ بسجله وملفاته.`);
      navigate('/maintenance');
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handlePurgeTestMockOrder() {
    if (purgeInFlightRef.current) return;
    const hasPendingCardEdits = Boolean(
      Object.keys(cardDraftsRef.current).length
      || cardSavePayloadsRef.current.size
      || cardSavePromisesRef.current.size,
    );
    const discardWarning = hasPendingCardEdits
      ? '\n\nتنبيه: توجد تعديلات معلّقة أو غير محفوظة على البطاقة وستُهمل ولن تُحفظ عند الحذف.'
      : '\n\nسيتم إهمال أي تعديلات معلّقة غير محفوظة على البطاقة.';
    if (!window.confirm(`حذف ماكينة التدريب والأمر ${order.order_code} نهائيًا؟\n\nسيُحذف أيضًا كل أمر اختبار آخر مرتبط بنفس ماكينة التدريب، بما فيه الأوامر المخفية سابقًا، مع الزيارات والصور وبيانات الموقع الخاصة بها. لا يمكن التراجع عن الحذف. لن يُحذف أي أمر عادي أو حركة مالية.${discardWarning}`)) return;
    purgeInFlightRef.current = true;
    setSaving(true);
    try {
      clearCardNoteSaveTimers();
      const result = await api.delete(`/api/maintenance/orders/${id}/test-mock`);
      clearAllCardDrafts();
      showToast(result.cleanupPending ? 'حُذفت بيانات التدريب؛ سيكتمل تنظيف الملفات عند تشغيل الخادم التالي.' : 'حُذفت ماكينة التدريب وجميع بياناتها المرتبطة.');
      navigate('/maintenance');
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      purgeInFlightRef.current = false;
      setSaving(false);
    }
  }

  async function handleUnarchiveOrder() {
    const confirmed = window.confirm(
      `هل تريد إلغاء أرشفة أمر الصيانة (${order.order_code}) وإعادة فتحه؟\n\n- سيعود الأمر لحالة (قيد التنفيذ).\n- ستتمكن من تعديل البطاقات وإضافة أو حذف ماكينات ورفع أو نقل الصور.`,
    );
    if (!confirmed) return;
    setSaving(true);
    try {
      await api.post(`/api/maintenance/orders/${id}/unarchive`);
      await reload();
      showToast(`تم إلغاء أرشفة الأمر ${order.order_code} وإعادة فتحه بنجاح.`);
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function advanceCustody(event) {
    event.preventDefault();
    setSaving(true);
    setCustodyError('');
    const form = new FormData(event.currentTarget);
    try {
      const amountCents = egpToCents(form.get('amount'), { allowZero: false });
      await api.post(`/api/maintenance/orders/${id}/custody-advance`, {
        amountCents,
        notes: form.get('notes') || undefined,
      });
      setCustodyOpen(false);
      await reload();
      showToast('تم صرف العهدة وربطها بأمر الصيانة.');
    } catch (caught) {
      setCustodyError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function populateAreaMachines(event) {
    event.preventDefault();
    setSaving(true);
    try {
      const result = await api.post(`/api/maintenance/orders/${id}/populate-area`, { area: populateArea });
      setPopulateOpen(false);
      await reload();
      showToast(`تم إدراج ${result.addedCount} ماكينة من المنطقة.`);
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function completeTripFolder(result) {
    setFolderOpen(false);
    setTripZip(null);
    setUploadProgress(0);
    const duplicateWarnings = Array.isArray(result.duplicateWarnings) ? result.duplicateWarnings : [];
    setTripDuplicateWarnings(duplicateWarnings);
    await reload();
    showToast(`تمت مطابقة ${result.matchedMachineCount} ماكينة، وربط ${result.attachedBefore + result.attachedAfter} صورة. مجلدات للمراجعة: ${result.unmatchedFolderCount}.`);
  }

  async function processStorageFolder(folder) {
    if (!folder?.fullStoragePath) return;
    setSaving(true);
    setTripProgress(EMPTY_TRIP_PROGRESS);
    setTripProcessing(true);
    setActionError('');
    setTripDuplicateWarnings([]);
    try {
      const result = await api.post(`/api/maintenance/orders/${id}/process-folder`, { folderPath: folder.fullStoragePath });
      await completeTripFolder(result);
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setTripProcessing(false); setSaving(false); }
  }

  async function uploadTripZip(event) {
    event.preventDefault();
    if (!tripZip) return;
    setSaving(true);
    setTripProgress(EMPTY_TRIP_PROGRESS);
    setTripProcessing(true);
    setUploadProgress(0);
    setActionError('');
    setTripDuplicateWarnings([]);
    try {
      const form = new FormData();
      form.append('file', tripZip);
      const result = await api.uploadWithProgress(`/api/maintenance/orders/${id}/process-folder`, form, setUploadProgress);
      await completeTripFolder(result);
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setTripProcessing(false); setSaving(false); }
  }

  async function bindUnmatchedFolder(folder) {
    const machine = unmatchedMachineCandidates.find((candidate) =>
      candidate.code.toLocaleLowerCase('en') === String(bindingMachineCodes[folder.id] ?? '').trim().toLocaleLowerCase('en'),
    );
    if (!machine) return;
    setSaving(true);
    try {
      const result = await api.post(`/api/maintenance/orders/${id}/unmatched/${folder.id}/bind`, { machineId: machine.id });
      await reload();
      showToast(`تم ربط المجلد واعتماد الاسم ${result.machineCode}.`);
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
    finally { setSaving(false); }
  }

  async function deleteUnmatchedFolder(folder) {
    const confirmed = window.confirm(
      `هل أنت متأكد من حذف المجلد "${folder.folder_name}" نهائياً؟\n\n- سيتم مسح صور المجلد واستبعاده بالكامل من مراجعة الرحلة.\n- سيتم حذف مجلد المصدر من Areas إن وُجد.\n- لن يتم حذف ملف ZIP الأصلي.`
    );
    if (!confirmed) return;

    setSaving(true);
    setActionError('');
    try {
      const result = await api.delete(`/api/maintenance/orders/${id}/unmatched/${folder.id}`);
      await reload();
      showToast(result.cleanupPending
        ? `تم استبعاد المجلد "${folder.folder_name}"، وسيكتمل تنظيف الملفات المادية عند استعادة النظام.`
        : `تم حذف المجلد "${folder.folder_name}" واستبعاده نهائياً من النظام.`);
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      setSaving(false);
    }
  }

  function getBindingMachine(folderId) {
    const code = String(bindingMachineCodes[folderId] ?? '').trim().toLocaleLowerCase('en');
    if (!code) return null;
    return unmatchedMachineCandidates.find((machine) => machine.code.toLocaleLowerCase('en') === code) ?? null;
  }

  function getBindingMachineMatches(folderId) {
    const query = String(bindingMachineCodes[folderId] ?? '').trim().normalize('NFKC').toLocaleLowerCase('ar');
    if (!query || getBindingMachine(folderId)) return [];
    return unmatchedMachineCandidates.filter((machine) =>
      [machine.code, machine.name_ar, machine.name_en].some((value) =>
        String(value ?? '').normalize('NFKC').toLocaleLowerCase('ar').includes(query),
      ),
    ).slice(0, 6);
  }

  async function addManualCardForMachine(machine) {
    setSaving(true);
    try {
      const card = await api.post(`/api/maintenance/orders/${id}/cards`, { machineId: machine.id });
      setExpandedCardIds((current) => new Set([...current, card.id]));
      await reload();
      showToast(`أُضيف كارت فحص يدوي للماكينة ${machine.code}.`);
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleArchiveCard(card) {
    if (!window.confirm(`أرشفة بطاقة الماكينة "${card.machine_name_ar || card.machine_code}" (${card.machine_code}) وحدها؟\n\nسيتم استبعادها من الانتظار وعرضها في الأرشيف بتاريخ اليوم بتوقيت القاهرة، مع بقاء باقي البطاقات وحركات الخزنة سليمة.`)) return;
    setSaving(true);
    try {
      await api.post(`/api/maintenance/orders/${id}/cards/${card.id}/archive`);
      await reload();
      showToast(`تمت أرشفة بطاقة الماكينة ${card.machine_code} بنجاح.`);
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function decommissionMachine({ machineId, machineCode, machineName, cardId }) {
    if (isTestMockOrder) {
      if (!order.canPurgeTestMock) return;
      await handlePurgeTestMockOrder();
      return;
    }
    const name = machineName || machineCode;
    const confirmed = window.confirm(
      `هل أنت متأكد من إزالة الماكينة "${name}" (كود: ${machineCode}) من التشغيل؟\n\n- سيتم حذف مجلد وصور الماكينة المرتبطة بأمر الصيانة ومجلد المنطقة.\n- سيتم إخفاء كارت الفحص من الأمر مع الاحتفاظ بسجل التدقيق.\n- سيتم إلغاء تفعيل الماكينة ولن تظهر ضمن الرحلات أو المعالجة القادمة.`
    );
    if (!confirmed) return;

    setSaving(true);
    setActionError('');
    try {
      if (cardId) {
        await api.delete(`/api/maintenance/orders/${id}/cards/${cardId}`);
      } else {
        await api.delete(`/api/maintenance/orders/${id}/machines/${machineId}`);
      }
      await reload();
      showToast(`تم حذف مجلد الماكينة ${machineCode} وإلغاء تفعيلها بنجاح.`);
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    } finally {
      setSaving(false);
    }
  }

  function toggleFolder(folderId) {
    setExpandedFolderIds((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  function toggleCard(cardId) {
    setExpandedCardIds((current) => {
      const next = new Set(current);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  }

  function expandAllReconciliationCards() {
    setExpandedFolderIds(new Set((order?.unmatched_folders ?? []).map((folder) => folder.id)));
    setExpandedCardIds(new Set((order?.cards ?? []).map((card) => card.id)));
  }

  function collapseAllReconciliationCards() {
    setExpandedFolderIds(new Set());
    setExpandedCardIds(new Set());
  }

  function expandAllMatchedCards() {
    setExpandedCardIds((current) => {
      const next = new Set(current);
      for (const card of displayedMatchedCards) next.add(card.id);
      return next;
    });
  }

  function collapseAllMatchedCards() {
    setExpandedCardIds((current) => {
      const next = new Set(current);
      for (const card of displayedMatchedCards) next.delete(card.id);
      return next;
    });
  }

  function getCardDraft(card) {
    const defaultReasonIds = card.reason_ids ?? (card.reason_id ? [card.reason_id] : []);
    const defaultLines = Array.isArray(card.maintenance_lines)
      ? card.maintenance_lines.map((l) => ({ reasonId: Number(l.reasonId), quantity: Number(l.quantity) }))
      : [];
    const defaultInspectionItems = Array.isArray(card.maintenance_lines)
      ? card.maintenance_lines.map((line) => ({
        reasonId: Number(line.reasonId), actionTypeId: line.actionTypeId ?? null,
        part: line.part ?? '', note: line.note ?? '',
      }))
      : [];
    return cardDraftsRef.current[card.id] ?? {
      reasonIds: defaultReasonIds,
      maintenanceLines: defaultLines,
      inspectionItems: defaultInspectionItems,
      notes: card.notes ?? '',
    };
  }

  async function saveInspectionItems(card, reasonIds, notes, items) {
    return saveCardFields(card, reasonIds, notes, { inspectionItems: items });
  }

  function updateInspectionItemDraft(card, reasonId, patch) {
    const draft = getCardDraft(card);
    const currentItems = draft.inspectionItems ?? [];
    const existing = currentItems.find((item) => Number(item.reasonId) === Number(reasonId)) ?? { reasonId: Number(reasonId) };
    const nextItems = currentItems.some((item) => Number(item.reasonId) === Number(reasonId))
      ? currentItems.map((item) => Number(item.reasonId) === Number(reasonId) ? { ...item, ...patch } : item)
      : [...currentItems, { ...existing, ...patch }];
    setCardDraft(card.id, { ...draft, inspectionItems: nextItems });
    return nextItems;
  }

  function getCardQuantity(card, rid) {
    const draft = getCardDraft(card);
    const line = (draft.maintenanceLines || []).find((l) => Number(l.reasonId) === Number(rid));
    if (line && line.quantity !== undefined && line.quantity !== null) return line.quantity;
    const serverLine = (card.maintenance_lines || []).find((l) => Number(l.reasonId) === Number(rid));
    return serverLine?.quantity ?? 1;
  }

  async function saveCardFields(card, reasonIds, notes, { showSuccess = true, maintenanceLines: explicitLines, inspectionItems: explicitInspectionItems, justification } = {}) {
    const normalizedReasonIds = Array.isArray(reasonIds) ? reasonIds.map(Number).filter(Boolean) : [];
    const normalizedNotes = notes ?? '';
    const draft = getCardDraft(card);
    const submittedLines = explicitLines ?? draft.maintenanceLines ?? [];
    const submittedInspectionItems = explicitInspectionItems ?? draft.inspectionItems ?? [];

    const countableReasons = normalizedReasonIds
      .map((rid) => (reasons || []).find((r) => Number(r.id) === Number(rid)))
      .filter((r) => Boolean(r?.countable || r?.is_countable));

    const finalLines = [];
    for (const countable of countableReasons) {
      const line = submittedLines.find((l) => Number(l.reasonId) === Number(countable.id));
      const qNum = Number(line?.quantity ?? 1);
      if (!Number.isSafeInteger(qNum) || qNum <= 0) {
        if (showSuccess) showToast(`يرجى إدخال كمية صحيحة موجبة للبند: ${countable.name}`);
        return false;
      }
      const existingServerLine = (card.maintenance_lines || []).find((l) => Number(l.reasonId) === Number(countable.id));
      let lineJustification = line?.justification ?? justification;
      if (existingServerLine && Number(existingServerLine.quantity) !== qNum && !lineJustification) {
        lineJustification = window.prompt(`أدخل تبرير تعديل كمية "${countable.name}" (من ${existingServerLine.quantity} إلى ${qNum}):`) || '';
        if (!lineJustification.trim()) {
          if (showSuccess) showToast('يلزم تبرير تعديل الكمية المعتمدة لحفظ التغيير.');
          return false;
        }
      }
      finalLines.push({
        reasonId: Number(countable.id),
        quantity: qNum,
        unit: countable.default_unit ?? countable.unit,
        ...(lineJustification ? { justification: lineJustification.trim() } : {}),
      });
    }

    const payload = {
      reasonIds: normalizedReasonIds,
      maintenanceLines: finalLines,
      inspectionItems: normalizedReasonIds.map((reasonId) => {
        const item = submittedInspectionItems.find((entry) => Number(entry.reasonId) === Number(reasonId));
        return {
          reasonId: Number(reasonId),
          actionTypeId: item?.actionTypeId ? Number(item.actionTypeId) : null,
          part: item?.part ?? '',
          note: item?.note ?? '',
        };
      }),
      notes: normalizedNotes,
    };
    const saveTimer = cardNoteSaveTimersRef.current.get(card.id);
    if (saveTimer) window.clearTimeout(saveTimer);
    cardNoteSaveTimersRef.current.delete(card.id);
    setCardDraft(card.id, { ...payload, inspectionItems: payload.inspectionItems });

    const serverCard = orderRef.current?.cards?.find((item) => item.id === card.id) ?? card;
    const serverReasonIds = serverCard.reason_ids ?? (serverCard.reason_id ? [serverCard.reason_id] : []);
    const serverLines = serverCard.maintenance_lines ?? [];
    const sameReasons = serverReasonIds.length === normalizedReasonIds.length
      && serverReasonIds.every((reasonId, index) => reasonId === normalizedReasonIds[index]);
    const sameLines = serverLines.length === finalLines.length
      && serverLines.every((sl) => finalLines.some((fl) => fl.reasonId === sl.reasonId && fl.quantity === sl.quantity));
    const sameInspection = payload.inspectionItems.every((item) => {
      const current = serverLines.find((line) => Number(line.reasonId) === item.reasonId);
      return current && Number(current.actionTypeId ?? 0) === Number(item.actionTypeId ?? 0)
        && String(current.part ?? '') === String(item.part ?? '')
        && String(current.note ?? '') === String(item.note ?? '');
    });
    const sameAsServer = sameReasons && sameLines && sameInspection && (serverCard.notes ?? '') === normalizedNotes;
    if (sameAsServer
      && !cardSavePayloadsRef.current.has(card.id)
      && !cardSavePromisesRef.current.has(card.id)) {
      return true;
    }

    cardSavePayloadsRef.current.set(card.id, payload);
    const activeSave = cardSavePromisesRef.current.get(card.id);
    if (activeSave) return activeSave;

    const savePromise = (async () => {
      while (cardSavePayloadsRef.current.has(card.id)) {
        const currentPayload = cardSavePayloadsRef.current.get(card.id);
        try {
          const updatedCard = await api.patch(`/api/maintenance/orders/${id}/cards/${card.id}`, currentPayload);
          const currentOrder = orderRef.current;
          if (currentOrder) {
            orderRef.current = {
              ...currentOrder,
              cards: (currentOrder.cards ?? []).map((item) => item.id === card.id ? { ...item, ...updatedCard } : item),
            };
          }
          setOrderData((current) => current ? {
            ...current,
            cards: (current.cards ?? []).map((item) => item.id === card.id ? { ...item, ...updatedCard } : item),
          } : current);

          if (cardSavePayloadsRef.current.get(card.id) === currentPayload) {
            cardSavePayloadsRef.current.delete(card.id);
            const currentDraft = cardDraftsRef.current[card.id];
            const draftMatchesSaved = currentDraft
              && currentDraft.notes === currentPayload.notes
              && currentDraft.reasonIds?.length === currentPayload.reasonIds.length
              && currentDraft.reasonIds.every((reasonId, index) => reasonId === currentPayload.reasonIds[index]);
            if (draftMatchesSaved) {
              setCardDraft(card.id, {
                reasonIds: updatedCard.reason_ids ?? (updatedCard.reason_id ? [updatedCard.reason_id] : []),
                maintenanceLines: updatedCard.maintenance_lines ?? [],
                inspectionItems: (updatedCard.maintenance_lines ?? []).map((line) => ({
                  reasonId: Number(line.reasonId), actionTypeId: line.actionTypeId ?? null,
                  part: line.part ?? '', note: line.note ?? '',
                })),
                notes: updatedCard.notes ?? '',
              });
            }
            if (showSuccess) showToast('تم حفظ أوامر الصيانة والملاحظات الفنية.');
          }
        } catch (caught) {
          showToast(errorMessage(caught), 'error');
          return false;
        }
      }
      return true;
    })().finally(() => {
      cardSavePromisesRef.current.delete(card.id);
    });
    cardSavePromisesRef.current.set(card.id, savePromise);
    return savePromise;
  }

  async function updateInspectionMachineCode(event) {
    event.preventDefault();
    if (!machineCodeCard) return;
    const form = new FormData(event.currentTarget);
    const machineCode = String(form.get('machineCode') ?? '').trim();
    setSaving(true);
    setMachineCodeError('');
    try {
      await api.patch(`/api/maintenance/orders/${id}/cards/${machineCodeCard.id}`, { machineCode });
      await reload();
      setMachineCodeCard(null);
      setMachineCodeDraft('');
      showToast('تم تحديث كود الماكينة في بطاقة الفحص والتقرير.');
    } catch (caught) {
      setMachineCodeError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function saveRepresentativeAssignments(event) {
    event.preventDefault();
    setRepresentativeSaving(true);
    setRepresentativeError('');
    try {
      await api.put(`/api/maintenance/orders/${id}/representatives`, { repUserIds: representativeIds });
      await reload();
      setRepresentativesOpen(false);
      showToast('تم تحديث مناديب أمر الصيانة.');
    } catch (caught) {
      setRepresentativeError(errorMessage(caught));
    } finally {
      setRepresentativeSaving(false);
    }
  }

  function openMachineCodeEditor(card) {
    setMachineCodeError('');
    setMachineCodeDraft(card.machine_code ?? '');
    setMachineCodeCard(card);
  }

  function addCardReason(card, value) {
    if (!value) return;
    const draft = getCardDraft(card);
    const num = Number(value);
    if ((draft.reasonIds ?? []).includes(num)) return;
    const found = (reasons || []).find((r) => Number(r.id) === num);
    if (found && (found.countable || found.is_countable)) {
      setQuantityModal({ card, reason: found, initialValue: '' });
      return;
    }
    const nextIds = [...(draft.reasonIds ?? []), num];
    let nextLines = draft.maintenanceLines || [];
    const nextInspectionItems = [...(draft.inspectionItems ?? []), { reasonId: num, actionTypeId: null, part: '', note: '' }];
    setCardDraft(card.id, { ...draft, reasonIds: nextIds, maintenanceLines: nextLines, inspectionItems: nextInspectionItems });
    void saveCardFields(card, nextIds, draft.notes, { maintenanceLines: nextLines });
  }

  function openCardQuantityEditor(card, reasonId) {
    const reason = (reasons ?? []).find((item) => Number(item.id) === Number(reasonId));
    if (!reason) return;
    setQuantityModal({ card, reason, initialValue: getCardQuantity(card, reasonId) });
  }

  function confirmCardQuantity({ reasonId, quantity }) {
    if (!quantityModal?.card) return;
    const { card, reason } = quantityModal;
    const draft = getCardDraft(card);
    const nextReasonIds = (draft.reasonIds ?? []).includes(Number(reasonId))
      ? draft.reasonIds
      : [...(draft.reasonIds ?? []), Number(reasonId)];
    const nextLines = (draft.maintenanceLines ?? []).filter((line) => Number(line.reasonId) !== Number(reasonId));
    nextLines.push({ reasonId: Number(reasonId), quantity, unit: reason?.default_unit ?? reason?.unit });
    const nextInspectionItems = (draft.inspectionItems ?? []).some((item) => Number(item.reasonId) === Number(reasonId))
      ? draft.inspectionItems
      : [...(draft.inspectionItems ?? []), { reasonId: Number(reasonId), actionTypeId: null, part: '', note: '' }];
    setCardDraft(card.id, { ...draft, reasonIds: nextReasonIds, maintenanceLines: nextLines, inspectionItems: nextInspectionItems });
    setQuantityModal(null);
    void saveCardFields(card, nextReasonIds, draft.notes, { maintenanceLines: nextLines });
  }

  function removeCardReason(card, value) {
    const draft = getCardDraft(card);
    const num = Number(value);
    const nextIds = (draft.reasonIds ?? []).filter((id) => id !== num);
    const nextLines = (draft.maintenanceLines ?? []).filter((l) => Number(l.reasonId) !== num);
    const nextInspectionItems = (draft.inspectionItems ?? []).filter((item) => Number(item.reasonId) !== num);
    setCardDraft(card.id, { ...draft, reasonIds: nextIds, maintenanceLines: nextLines, inspectionItems: nextInspectionItems });
    void saveCardFields(card, nextIds, draft.notes, { maintenanceLines: nextLines });
  }

  function updateCardNotesDraft(card, value) {
    const draft = getCardDraft(card);
    const nextDraft = { ...draft, notes: value };
    setCardDraft(card.id, nextDraft);
    const existingTimer = cardNoteSaveTimersRef.current.get(card.id);
    if (existingTimer) window.clearTimeout(existingTimer);
    const timer = window.setTimeout(() => {
      cardNoteSaveTimersRef.current.delete(card.id);
      const latestDraft = cardDraftsRef.current[card.id] ?? nextDraft;
      void saveCardFields(card, latestDraft.reasonIds, latestDraft.notes, { showSuccess: false });
    }, CARD_NOTE_SAVE_DELAY_MS);
    cardNoteSaveTimersRef.current.set(card.id, timer);
  }

  function setCardNotes(card, value) {
    const draft = getCardDraft(card);
    void saveCardFields(card, draft.reasonIds, value);
  }

  async function addReasonFromCard(card) {
    const categoryGroupId = cardCategorySelections[card.id] ?? reasonCategories?.[0]?.id;
    if (!order.canManageMaintenanceCatalog || !categoryGroupId) return;
    const name = window.prompt('اكتب سبب الفحص الجديد:');
    if (!name?.trim()) return;
    try {
      const created = await api.post('/api/maintenance/reasons', { name: name.trim(), categoryGroupId: Number(categoryGroupId) });
      await reloadReasons();
      addCardReason(card, created.id);
      showToast('تمت إضافة السبب إلى دليل الصيانة.');
    } catch (caught) {
      showToast(errorMessage(caught), 'error');
    }
  }

  function renderInspectionCard(card, { embedded = false } = {}) {
    const expanded = expandedCardIds.has(card.id);
    const cardDraft = getCardDraft(card);
    const selectedReasonIds = cardDraft.reasonIds ?? [];
    const selectedCategoryId = cardCategorySelections[card.id] ?? reasonCategories?.[0]?.id ?? '';
    const availableReasons = (reasons ?? []).filter((reason) => Number(reason.categoryGroupId) === Number(selectedCategoryId)
      && !selectedReasonIds.some((id) => Number(id) === Number(reason.id)));
    const photoCount = (card.before_photo_urls?.length ?? 0) + (card.after_photo_urls?.length ?? 0);
    const missingAfterPhotos = (card.after_photo_urls?.length ?? 0) === 0;
    const detailsId = `inspection-card-${card.id}-details`;
    return (
      <section
        className={`madar-panel madar-inspection-card ${embedded ? 'madar-inspection-card-embedded' : ''}`}
        id={`inspection-card-${card.id}`}
        key={card.id}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <button
            className="madar-accordion-header madar-inspection-card-header"
            type="button"
            aria-expanded={expanded}
            aria-controls={detailsId}
            style={{ flex: 1, width: 'auto', minWidth: 0 }}
            onClick={() => toggleCard(card.id)}
          >
            <span className="madar-accordion-chevron" aria-hidden="true">{expanded ? '▼' : '▶'}</span>
            <span className="madar-accordion-identity">
              <strong style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                {missingAfterPhotos && <span
                  className="madar-dot-missing-after"
                  title="الماكينة ينقصها صور بعد الصيانة (After)"
                  aria-label="الماكينة ينقصها صور بعد الصيانة"
                  style={{
                    display: 'inline-block', width: '10px', height: '10px', borderRadius: '50%',
                    backgroundColor: '#ef4444', boxShadow: '0 0 8px rgba(239, 68, 68, 0.8)',
                    marginRight: '6px', flexShrink: 0,
                  }}
                />}
            <span>{card.machine_name_ar}{card.machine_name_en ? ` · ${card.machine_name_en}` : ''}</span>
            {(card.machine_location_locked || card.machine_latitude != null || card.machine_longitude != null) && <button type="button" className="madar-button madar-button-ghost madar-button-small" onClick={(event) => { event.stopPropagation(); void resetMachineLocation(card); }}>🔄 إعادة تعيين الموقع</button>}
                {missingAfterPhotos && <span className="madar-badge madar-badge-danger" style={{
                  background: 'rgba(239, 68, 68, 0.15)', color: '#f87171', border: '1px solid rgba(239, 68, 68, 0.3)',
                  fontWeight: 700, fontSize: '10px',
                }}>● ناقصة After</span>}
              </strong>
            </span>
            <Badge tone={photoCount ? 'info' : 'warning'}>{photoCount} صور</Badge>
            <Badge status={card.status} />
          </button>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flex: '0 0 auto', flexWrap: 'wrap' }}>
            <small><span className="madar-code">{card.machine_code}</span> · {card.machine_area}</small>
            {(order.status !== 'archived' || order.canAssignRepresentatives) && (
              <button
                type="button"
                className="madar-button-ghost"
                style={{
                  padding: '2px 8px', fontSize: '11px', fontWeight: 'bold', color: '#38bdf8',
                  background: 'rgba(56, 189, 248, 0.15)', border: '1px solid rgba(56, 189, 248, 0.35)',
                  borderRadius: '5px', cursor: 'pointer', marginInlineStart: '8px',
                }}
                title="تعديل كود هذه الماكينة"
                disabled={saving}
                onClick={(event) => { event.stopPropagation(); openMachineCodeEditor(card); }}
              >✏️ تعديل الكود</button>
            )}
          </span>
          {order.status === 'in_progress' && (!isTestMockOrder || order.canPurgeTestMock) && (
            <button
              type="button"
              className="madar-button-icon"
              style={{ background: 'transparent', border: 'none', color: '#ef4444', fontSize: '14px', cursor: 'pointer', padding: '4px', marginRight: '6px', flex: '0 0 auto' }}
              title="إزالة الماكينة وحذف مجلدها نهائياً"
              aria-label={`إزالة الماكينة ${card.machine_code}`}
              disabled={saving}
              onClick={() => decommissionMachine({
                machineId: card.machine_id,
                machineCode: card.machine_code,
                machineName: card.machine_name_ar,
                cardId: card.id,
              })}
            >
              🗑️
            </button>
          )}
        </div>
        <div className={`madar-panel-body madar-accordion-content ${expanded ? 'is-expanded' : ''}`} id={detailsId} aria-hidden={!expanded} inert={!expanded}>
          <div className="madar-accordion-content-inner">
            {missingAfterPhotos && (card.before_photo_urls?.length ?? 0) > 0 && <div
              role="status"
              style={{
                marginBottom: '0.9rem', padding: '0.65rem 0.8rem', borderRadius: '8px',
                background: 'rgba(239, 68, 68, 0.1)', color: '#fca5a5',
                border: '1px solid rgba(239, 68, 68, 0.25)', fontSize: '12px',
              }}
            >تنبيه: جميع الصور مسجلة في (قبل الصيانة). يمكنك الضغط على أيقونة النقل ⇄ على أي صورة لنقلها إلى (بعد الصيانة) لإكمال البطاقة.</div>}
            <div className="madar-inspection-card-fields">
              <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 2 }}>
                <strong>بنود الفحص الفني</strong>
                <span className="madar-badge madar-badge-success">تظهر تلقائيًا في تقرير الصيانة</span>
              </div>
              <div className="madar-card-reasons-select-wrap">
                <Select
                  label="التصنيف الرئيسي"
                  value={selectedCategoryId}
                  disabled={saving || !order.canEditReasons}
                  onChange={(event) => {
                    const value = event.target.value;
                    setCardCategorySelections((current) => ({ ...current, [card.id]: value }));
                    setCardReasonSelections((current) => ({ ...current, [card.id]: '' }));
                  }}
                >
                  <option value="">اختر تصنيفًا...</option>
                  {(reasonCategories ?? []).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                </Select>
                <div className="madar-inline-wrap" style={{ alignItems: 'end', marginTop: '8px' }}>
                  <div style={{ flex: '1 1 220px' }}>
                    <Select
                      label="سبب الفحص الفني"
                      value={cardReasonSelections[card.id] ?? ''}
                      disabled={saving || !order.canEditReasons || !selectedCategoryId}
                      onChange={(event) => setCardReasonSelections((current) => ({ ...current, [card.id]: event.target.value }))}
                    >
                      <option value="">اختر سببًا...</option>
                      {availableReasons.map((reason) => <option key={reason.id} value={reason.id}>{reason.name}</option>)}
                    </Select>
                  </div>
                  <Button
                    variant="secondary"
                    disabled={saving || !order.canEditReasons || !cardReasonSelections[card.id]}
                    onClick={() => {
                      addCardReason(card, cardReasonSelections[card.id]);
                      setCardReasonSelections((current) => ({ ...current, [card.id]: '' }));
                    }}
                  >إضافة بند الفحص</Button>
                  {order.canManageMaintenanceCatalog && <Button variant="ghost" disabled={saving || !selectedCategoryId} onClick={() => void addReasonFromCard(card)}>إضافة سبب جديد</Button>}
                </div>

                <div style={{ display: 'grid', gap: '10px', marginTop: '12px' }}>
                  {selectedReasonIds.map((reasonId) => {
                    const catalogReason = (reasons ?? []).find((item) => Number(item.id) === Number(reasonId));
                    const savedLine = (card.maintenance_lines ?? []).find((item) => Number(item.reasonId) === Number(reasonId));
                    const draftItem = (cardDraft.inspectionItems ?? []).find((item) => Number(item.reasonId) === Number(reasonId)) ?? savedLine ?? {};
                    const label = catalogReason?.name ?? savedLine?.reasonLabel ?? savedLine?.label ?? `سبب #${reasonId}`;
                    const isCountable = Boolean(catalogReason?.countable || catalogReason?.is_countable || savedLine?.quantity !== null && savedLine?.quantity !== undefined);
                    const unit = (catalogReason?.unit ?? savedLine?.unit) === 'set' ? 'طقم' : 'قطعة';
                    return (
                      <section key={reasonId} className="madar-panel" style={{ padding: '12px', display: 'grid', gap: '10px' }}>
                        <div className="madar-inline-wrap" style={{ justifyContent: 'space-between' }}>
                          <strong>{label}{isCountable && <small> · الكمية: {getCardQuantity(card, reasonId)} {unit}</small>}</strong>
                          {isCountable && order.canEditReasons && <Button variant="ghost" size="small" onClick={() => openCardQuantityEditor(card, reasonId)}>تعديل الكمية</Button>}
                          {order.canEditReasons && <Button variant="ghost" size="small" disabled={saving} onClick={() => removeCardReason(card, reasonId)}>إزالة البند</Button>}
                        </div>
                        <div className="madar-grid madar-grid-2">
                          <Select
                            label="الإجراء المتخذ"
                            value={draftItem.actionTypeId ? String(draftItem.actionTypeId) : ''}
                            disabled={saving || !order.canEditReasons}
                            onChange={(event) => updateInspectionItemDraft(card, reasonId, { actionTypeId: event.target.value ? Number(event.target.value) : null })}
                            onBlur={() => { const latest = cardDraftsRef.current[card.id] ?? cardDraft; void saveInspectionItems(card, latest.reasonIds, latest.notes, latest.inspectionItems ?? []); }}
                          >
                            <option value="">غير مسجّل</option>
                            {(actionTypes ?? []).filter((action) => action.active || Number(action.id) === Number(draftItem.actionTypeId)).map((action) => <option key={action.id} value={action.id}>{action.name}{!action.active ? ' · معطّل (تاريخي)' : ''}</option>)}
                          </Select>
                          <Input
                            label="الجزء أو المكوّن (اختياري)"
                            value={draftItem.part ?? ''}
                            maxLength={200}
                            disabled={saving || !order.canEditReasons}
                            onChange={(event) => updateInspectionItemDraft(card, reasonId, { part: event.target.value })}
                            onBlur={() => { const latest = cardDraftsRef.current[card.id] ?? cardDraft; void saveInspectionItems(card, latest.reasonIds, latest.notes, latest.inspectionItems ?? []); }}
                          />
                        </div>
                        <Input
                          label="ملاحظة فنية للبند (اختياري)"
                          value={draftItem.note ?? ''}
                          maxLength={3000}
                          disabled={saving || !order.canEditReasons}
                          onChange={(event) => updateInspectionItemDraft(card, reasonId, { note: event.target.value })}
                          onBlur={() => { const latest = cardDraftsRef.current[card.id] ?? cardDraft; void saveInspectionItems(card, latest.reasonIds, latest.notes, latest.inspectionItems ?? []); }}
                        />
                      </section>
                    );
                  })}
                  {selectedReasonIds.length === 0 && <small style={{ color: 'var(--madar-muted)' }}>لا توجد بنود فحص مضافة إلى هذه البطاقة.</small>}
                </div>
              </div>
              <Input
                label="ملاحظة داخلية عامة — لا تظهر في التقرير"
                value={getCardDraft(card).notes}
                hint="للتذكيرات أو المعلومات الداخلية. استخدم بند الفحص الفني أعلاه لأي ملاحظة يجب أن تظهر في التقرير."
                placeholder="اكتب ملاحظة داخلية لهذه الماكينة..."
                maxLength={10000}
                disabled={saving || (order.status === 'archived' && !order.canAssignRepresentatives)}
                onChange={(event) => updateCardNotesDraft(card, event.target.value)}
                onBlur={(event) => { void setCardNotes(card, event.target.value); }}
              />
            </div>
            <MaintenanceCardFollowUps
              orderId={order.id}
              card={card}
              canManage={order.canManageFollowUps === true}
              disabled={order.status === 'archived' || Boolean(card.archived_at)}
              onToast={showToast}
              onChange={(cardId, followUps) => setOrderData((current) => current ? {
                ...current,
                cards: (current.cards ?? []).map((item) => Number(item.id) === Number(cardId) ? { ...item, follow_ups: followUps } : item),
              } : current)}
            />
            <div className="madar-grid madar-grid-2">
              <PhotoPhase
                title="قبل الصيانة"
                phase="before"
                urls={card.before_photo_urls}
                thumbnailUrls={card.before_thumbnail_urls}
                photoMetadata={card.rep_photo_metadata}
                canManagePhotos={order.canRotatePhotos === true}
                readOnlyReason={order.status === 'archived' || card.archived_at ? 'الأمر أو بطاقة الفحص مؤرشفة؛ الصور للعرض فقط.' : ''}
                card={card}
                disabled={saving || order.status === 'archived' || Boolean(card.archived_at)}
                canUpload={order.status !== 'archived' && !card.archived_at && order.canRotatePhotos === true}
                onUpload={(event) => uploadPhotos(card, 'before', event)}
                onDeletePhoto={handleDeletePhoto}
                onMovePhoto={handleMovePhoto}
                onOpenLightbox={(currentCard, currentPhase, photoIndex) => setLightboxState({ cardId: currentCard.id, phase: currentPhase, photoIndex })}
              />
              <PhotoPhase
                title="بعد الصيانة"
                phase="after"
                urls={card.after_photo_urls}
                thumbnailUrls={card.after_thumbnail_urls}
                photoMetadata={card.rep_photo_metadata}
                canManagePhotos={order.canRotatePhotos === true}
                readOnlyReason={order.status === 'archived' || card.archived_at ? 'الأمر أو بطاقة الفحص مؤرشفة؛ الصور للعرض فقط.' : ''}
                card={card}
                disabled={saving || order.status === 'archived' || Boolean(card.archived_at)}
                canUpload={order.status !== 'archived' && !card.archived_at && order.canRotatePhotos === true}
                onUpload={(event) => uploadPhotos(card, 'after', event)}
                onDeletePhoto={handleDeletePhoto}
                onMovePhoto={handleMovePhoto}
                onOpenLightbox={(currentCard, currentPhase, photoIndex) => setLightboxState({ cardId: currentCard.id, phase: currentPhase, photoIndex })}
              />
            </div>
            {order.canRotatePhotos === true && order.status !== 'archived' && !card.archived_at && (
              <div role="status" className="madar-inline-wrap" style={{ justifyContent: 'space-between', marginTop: '10px', padding: '10px 12px', border: '1px solid var(--madar-border)', borderRadius: '10px' }}>
                <span>{card.undo_photo_deletion
                  ? <>آخر صورة محذوفة من هذا الكارت: {card.undo_photo_deletion.filename} · يمكن التراجع حتى {formatCaptureTime(card.undo_photo_deletion.expiresAt)}</>
                  : 'زر التراجع خاص بهذا الكارت، وسيُفعّل بعد حذف صورة خلال مدة الاحتفاظ.'}</span>
                <Button variant="secondary" disabled={saving || !card.undo_photo_deletion} onClick={() => void undoCardPhotoDelete(card)}>تراجع عن حذف الصورة</Button>
              </div>
            )}
            {order.status !== 'archived' && (
              <div style={{ marginTop: '1rem', paddingTop: '0.75rem', borderTop: '1px solid var(--madar-border)', display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {card.archived_at ? (
                  <span className="madar-badge madar-badge-info" style={{ fontSize: '12px' }}>
                    مؤرشفة في {card.archived_at.slice(0, 10)}
                  </span>
                ) : card.status !== 'excluded' && (
                  <Button
                    variant="secondary"
                    icon="archive"
                    disabled={saving}
                    onClick={() => handleArchiveCard(card)}
                    title="أرشفة هذه البطاقة فقط مع بقاء باقي البطاقات وحركات الخزنة سليمة"
                  >أرشفة البطاقة</Button>
                )}
                <Button
                  variant="secondary"
                  disabled={saving}
                  style={{ color: '#38bdf8', borderColor: 'rgba(56, 189, 248, 0.4)' }}
                  onClick={() => openMachineCodeEditor(card)}
                >✏️ تعديل كود الماكينة ({card.machine_code})</Button>
                {order.status === 'in_progress' && (!isTestMockOrder || order.canPurgeTestMock) && <button
                  type="button"
                  className="madar-button madar-button-small"
                  style={{ background: 'rgba(239, 68, 68, 0.15)', color: '#fca5a5', border: '1px solid rgba(239, 68, 68, 0.3)', fontSize: '11px', fontWeight: 'bold', display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '5px 12px', borderRadius: '6px', cursor: 'pointer' }}
                  disabled={saving}
                  onClick={() => decommissionMachine({
                    machineId: card.machine_id,
                    machineCode: card.machine_code,
                    machineName: card.machine_name_ar,
                    cardId: card.id,
                  })}
                  title={isTestMockOrder ? 'حذف ماكينة التدريب وكل أوامرها التجريبية نهائيًا' : 'حذف كارت الفحص وصوره وإلغاء تفعيل الماكينة'}
                >
                  {isTestMockOrder ? '🗑️ حذف ماكينة التدريب وكل بياناتها' : '🗑️ إزالة الماكينة وحذف مجلدها نهائياً'}
                </button>}
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (loading && !order) return <LoadingState label="جارٍ تحميل أمر الصيانة" />;
  if (error) return <><PageHeader title="أمر الصيانة" actions={<Button variant="secondary" onClick={() => navigate('/maintenance')}>العودة للقائمة</Button>} /><Alert tone="error">{error}</Alert></>;

  return (
    <>
      <PageHeader kicker="تفاصيل الزيارة الميدانية" title={order.order_code} description="بطاقات فحص الآلات وتوثيق حالة ما قبل الخدمة وما بعدها." actions={<><Button icon="presentation" variant="primary" onClick={() => setPptxExportOpen(true)}>تصدير تقرير PowerPoint</Button><Button variant="secondary" icon="arrow" onClick={() => navigate('/maintenance')}>كل أوامر الصيانة</Button></>} />
      <section className="madar-panel madar-order-hero">
        <div>
          <div className="madar-inline"><h2 className="madar-order-client">{order.client_name}</h2><Badge status={order.status} /></div>
          <div className="madar-order-meta">
         <span>المنطقة / المناطق <strong>{order.area || areas.join('، ') || 'لم تُحدد بعد'}</strong></span>
            <span>الآلات <strong>{order.cards.length}</strong></span>
            <span>الفنيون <strong>{order.technicians.map((technician) => technician.name).join('، ') || 'غير معيّنين'}</strong></span>
            <span>المناديب <strong>{order.representatives?.map((rep) => `${rep.full_name}${Number(rep.active) ? '' : ' (حساب موقوف)'}`).join('، ') || 'غير معيّنين'}</strong></span>
            <span>تاريخ الإنشاء <strong>{order.created_at?.slice(0, 10)}</strong></span>
          </div>
          {order.notes && <p className="madar-order-notes">{order.notes}</p>}
        </div>
        <div className="madar-inline-wrap">
          {order.status === 'in_progress' && <Button variant="secondary" icon="plus" onClick={() => { setActionError(''); setCardOpen(true); }}>إضافة آلة للفحص</Button>}
          {order.status === 'in_progress' && <Button variant="secondary" icon="factory" onClick={() => { setActionError(''); setPopulateArea(orderAreaNames[0] ?? ''); setPopulateOpen(true); }}>إدراج ماكينات منطقة...</Button>}
          {order.status === 'in_progress' && <Button variant="secondary" icon="upload" onClick={() => { setActionError(''); setFolderSourceMode('storage'); setTripZip(null); setFolderOpen(true); }}>فحص مجلد رحلة الصيانة</Button>}
          {order.status === 'in_progress' && <Button variant="secondary" icon="wallet" onClick={() => { setCustodyError(''); setCustodyOpen(true); }}>صرف عهدة</Button>}
          {order.canAssignRepresentatives && order.status !== 'archived' && <Button variant="secondary" icon="users" onClick={() => { setRepresentativeError(''); setRepresentativesOpen(true); }}>تعيين المندوبين</Button>}
          {order.status === 'in_progress' && <Button icon="check" disabled={saving} onClick={transitionToReview}>إرسال للمراجعة</Button>}
          {order.status === 'review' && <Button icon="archive" onClick={() => { setExpenseError(''); setArchiveOpen(true); }}>أرشفة وتسوية العهدة</Button>}
          {order.canPurgeTestMock && <Button variant="danger" icon="trash" disabled={saving}
            onClick={handlePurgeTestMockOrder} title="حذف ماكينة التدريب والأمر وبياناتهما نهائيًا"
          >حذف ماكينة التدريب نهائيًا</Button>}
          {!isTestMockOrder && order.canDelete && <Button
            variant="danger"
            icon="trash"
            disabled={saving}
            onClick={handleDeleteReviewOrder}
            title="حذف الطلب من القائمة مع الاحتفاظ بسجله وملفاته"
          >حذف الطلب</Button>}
          <Button variant="secondary" icon="file" onClick={() => { window.location.href = `/api/maintenance/orders/${id}/export.docx`; }}>تقرير Word</Button>
          {order.status === 'archived' && order.canAssignRepresentatives && <>
            <Button
              variant="secondary"
              icon="refresh"
              disabled={saving}
              onClick={handleUnarchiveOrder}
              title="إعادة فتح الأمر للتعديل الشامل ورفع أو تعديل الصور"
            >🔄 إعادة فتح للتعديل</Button>
          </>}
        </div>
      </section>
      {actionError && <div className="madar-section"><Alert tone="error">{actionError}</Alert></div>}
      {tripDuplicateWarnings.length > 0 && <div className="madar-section">
        <Alert tone="warning">
          <strong>تنبيه: تم العثور على {tripDuplicateWarnings.length} مجلدات متشابهة أو مكررة وتم عزلها للمراجعة لمنع تداخل الصور:</strong>
          <ul style={{ margin: '8px 0 0', paddingInlineStart: '1.25rem' }}>
            {tripDuplicateWarnings.map((warning, index) => <li key={`${warning.machineId}-${warning.duplicateFolder}-${index}`}>
              {warning.duplicateFolder} ↔ {warning.originalFolder} · {warning.machineName}
            </li>)}
          </ul>
        </Alert>
      </div>}
      <div className="madar-reconciliation-toolbar madar-section">
        <div><strong>لوحة فرز ومطابقة الرحلة</strong><span>راجع المجلدات غير المطابقة، ثم استكمل تغطية ماكينات المناطق المحددة.</span></div>
        <div className="madar-inline-wrap">
          <Button variant="secondary" size="small" onClick={expandAllReconciliationCards}>فتح الكل</Button>
          <Button variant="secondary" size="small" onClick={collapseAllReconciliationCards}>طي الكل</Button>
        </div>
      </div>

      <section className="madar-panel madar-section madar-unmatched-review">
        <div className="madar-panel-header"><div><h2>مجلدات تحتاج مراجعة</h2><p>اربط كل مجلد بماكينة من منطقة الأمر بعد مراجعة صوره.</p></div><Badge tone="warning">{order.unmatched_folders?.length ?? 0}</Badge></div>
        <div className="madar-panel-body">
          {order.unmatched_folders?.length ? <>
            <Alert tone="warning">توجد {order.unmatched_folders.length} مجلدات لم يتم التعرف عليها تلقائياً</Alert>
            <div className="madar-unmatched-list">{order.unmatched_folders.map((folder) => {
              const expanded = expandedFolderIds.has(folder.id);
              const detailsId = `unmatched-folder-${folder.id}-details`;
              const bindingMachine = getBindingMachine(folder.id);
              const bindingMatches = getBindingMachineMatches(folder.id);
              return (
                <article className="madar-unmatched-item" key={folder.id}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <button
                      className="madar-accordion-header madar-unmatched-toggle"
                      type="button"
                      aria-expanded={expanded}
                      aria-controls={detailsId}
                      style={{ flex: 1, width: 'auto', minWidth: 0 }}
                      onClick={() => toggleFolder(folder.id)}
                    >
                      <span className="madar-accordion-chevron" aria-hidden="true">{expanded ? '▼' : '▶'}</span>
                      <span className="madar-accordion-identity">
                        <strong>{folder.folder_name}</strong>
                        {folder.is_duplicate && <Badge tone="warning" title={`يطابق ماكينة موجودة بالفعل؛ المجلد الأول: ${folder.duplicate_of_folder || 'غير معروف'}`}>
                          مجلد مكرر
                        </Badge>}
                        <small>المنطقة: {order.area} · المصدر: {folder.source_name}</small>
                        {folder.is_duplicate && <small style={{ color: '#fbbf24' }}>
                          (مجلد مكرر: يطابق ماكينة موجودة بالفعل){folder.duplicate_of_folder ? ` · المجلد الأول: ${folder.duplicate_of_folder}` : ''}
                        </small>}
                      </span>
                      <Badge tone="info">{folder.photo_count} صور</Badge>
                      <Badge tone="warning">تحتاج مطابقة</Badge>
                    </button>
                    {order.status === 'in_progress' && (
                      <button
                        type="button"
                        className="madar-button-icon"
                        style={{ background: 'transparent', border: 'none', color: '#ef4444', fontSize: '14px', cursor: 'pointer', padding: '4px', marginRight: '6px', flex: '0 0 auto' }}
                        title="حذف المجلد نهائياً من النظام"
                        aria-label={`حذف المجلد ${folder.folder_name}`}
                        disabled={saving}
                        onClick={() => deleteUnmatchedFolder(folder)}
                      >
                        🗑️
                      </button>
                    )}
                  </div>
                  <div className={`madar-unmatched-details ${expanded ? 'is-expanded' : ''}`} id={detailsId} aria-hidden={!expanded} inert={!expanded}>
                    <div className="madar-unmatched-details-inner">
                      <div className="madar-unmatched-source"><strong>مسار المصدر</strong><code>{folder.source_name}</code></div>
                      {(folder.before_photo_urls.length > 0 || folder.after_photo_urls.length > 0) && <div className="madar-photo-grid madar-unmatched-photos">
                        {[...folder.before_photo_urls, ...folder.after_photo_urls].slice(0, 8).map((url, index) => (
                          <button
                            key={`${url}-${index}`}
                            type="button"
                            onClick={() => {
                              const allUrls = [...folder.before_photo_urls, ...folder.after_photo_urls];
                              setUnmatchedViewerState({
                                photos: allUrls.map((u, i) => ({
                                  url: u,
                                  title: `صورة مجلد غير مطابق (${i + 1} من ${allUrls.length})`,
                                  subtitle: folder.folder_name,
                                  phase: 'unmatched',
                                })),
                                index,
                                folderName: folder.folder_name,
                              });
                            }}
                            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
                            title="معاينة الصورة وتنزيلها"
                            aria-label={`معاينة وتنزيل صورة ${index + 1}`}
                          >
                            <img className="madar-photo" src={url} alt={`صورة من ${folder.folder_name} ${index + 1}`} loading="lazy" />
                          </button>
                        ))}
                      </div>}
                      <div className="madar-unmatched-binding">
                        <div className="madar-unmatched-machine-picker">
                          <Input
                            label="كود الماكينة"
                            id={`unmatched-machine-code-${folder.id}`}
                            value={bindingMachineCodes[folder.id] ?? ''}
                            onChange={(event) => setBindingMachineCodes((current) => ({ ...current, [folder.id]: event.target.value }))}
                            placeholder="اكتب كود الماكينة..."
                            autoComplete="off"
                            role="combobox"
                            aria-autocomplete="list"
                            aria-expanded={bindingMatches.length > 0}
                            aria-controls={`unmatched-machine-options-${folder.id}`}
                          />
                          {bindingMatches.length > 0 && <div className="madar-unmatched-machine-options" id={`unmatched-machine-options-${folder.id}`} role="listbox" aria-label="ماكينات مطابقة للكود المدخل">
                            {bindingMatches.map((machine) => <button
                              key={machine.id}
                              type="button"
                              role="option"
                              aria-selected={false}
                              onClick={() => setBindingMachineCodes((current) => ({ ...current, [folder.id]: machine.code }))}
                            >
                              <strong>{machine.code}</strong><span>{machine.name_ar}{machine.name_en ? ` · ${machine.name_en}` : ''}</span>
                            </button>)}
                          </div>}
                        </div>
                        <div className={`madar-unmatched-machine-preview ${bindingMachine ? 'is-selected' : ''}`} aria-live="polite">
                          {bindingMachine ? <>
                            <strong>{bindingMachine.code}</strong>
                            <span>· {bindingMachine.name_ar}</span>
                            <span>· {bindingMachine.name_en || 'بدون اسم إنجليزي'}</span>
                          </> : <span>ستظهر بيانات الماكينة هنا بعد اختيار كود صحيح</span>}
                        </div>
                        <div className="madar-inline-wrap" style={{ gap: '0.5rem', alignItems: 'center' }}>
                          <Button icon="check" disabled={saving || !bindingMachine} onClick={() => bindUnmatchedFolder(folder)}>ربط واعتماد الاسم</Button>
                          {order.status === 'in_progress' && (
                            <button
                              type="button"
                              className="madar-button"
                              style={{
                                background: 'rgba(239, 68, 68, 0.15)',
                                color: '#fca5a5',
                                border: '1px solid rgba(239, 68, 68, 0.3)',
                                fontSize: '12px',
                                fontWeight: 'bold',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                padding: '6px 12px',
                                borderRadius: '6px',
                                cursor: 'pointer',
                              }}
                              disabled={saving}
                              onClick={() => deleteUnmatchedFolder(folder)}
                              title="حذف هذا المجلد وصوره واستبعاده نهائياً من النظام"
                            >
                              🗑️ حذف المجلد نهائياً
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}</div>
          </> : <EmptyState icon="check" title="لا توجد مجلدات معلّقة" description="ستظهر هنا المجلدات التي لم تتطابق تلقائياً بعد فحص مجلد الرحلة." />}
        </div>
      </section>

      <section className="madar-panel madar-section madar-reconciliation-section">
        <div className="madar-panel-header"><div><h2>ماكينات تمت مطابقتها</h2><p>الماكينات المرتبطة ببطاقات تحتوي على صور، مع تنبيه للبطاقات التي تنقصها صور بعد الصيانة.</p></div><Badge tone="success">{matchedCards.length}</Badge></div>
        <div className="madar-panel-body">
          {areaBreakdown.length > 0 && (
            <div className="madar-area-breakdown-box" style={{ padding: '1rem', marginBottom: '1.2rem', borderRadius: '12px', background: 'rgba(255, 255, 255, 0.03)', border: '1px solid var(--madar-border)' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center', marginBottom: '1rem' }}>
                <strong style={{ fontSize: '13px' }}>إجمالي الماكينات التي بها صور:</strong>
                <span className="madar-badge madar-badge-success">{matchedCards.length} ماكينة مقروءة</span>
                <span className="madar-badge" style={{ background: '#334155', color: '#f8fafc' }}>المتبقي: {missingMachines.length} ماكينة</span>
                <span className="madar-muted" style={{ fontSize: '12px' }}>من إجمالي {activeMachines.length} ماكينة في خط السير</span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem' }}>
                {areaBreakdown.map((item) => (
                  <div key={item.area} style={{ padding: '0.85rem', borderRadius: '8px', background: 'var(--madar-surface)', border: '1px solid var(--madar-border)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
                      <strong style={{ fontSize: '12px', color: 'var(--madar-text)' }}>📍 {item.area}</strong>
                      <span style={{ fontSize: '11px', fontWeight: 'bold', color: item.percent === 100 ? '#10b981' : '#f59e0b' }}>{item.percent}%</span>
                    </div>
                    <div style={{ fontSize: '11px', display: 'flex', justifyContent: 'space-between', color: '#94a3b8', marginBottom: '0.4rem' }}>
                      <span>مقروء: <b style={{ color: '#10b981' }}>{item.matched}</b></span>
                      <span>متبقي: <b style={{ color: item.missing ? '#f59e0b' : '#94a3b8' }}>{item.missing}</b></span>
                      <span>الإجمالي: {item.total}</span>
                    </div>
                    <div style={{ height: '4px', background: '#334155', borderRadius: '999px', overflow: 'hidden' }}>
                      <div style={{ width: `${item.percent}%`, height: '100%', background: item.percent === 100 ? '#10b981' : 'var(--madar-accent)', transition: 'width 0.3s' }} />
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '0.75rem', marginTop: '1rem', paddingTop: '0.75rem', borderTop: '1px solid var(--madar-border)', alignItems: 'center' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', width: '100%', marginBottom: '0.5rem' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.4rem' }}>
                    <span style={{ fontSize: '11px', color: '#94a3b8' }}>التحكم في العرض:</span>
                    <button
                      type="button"
                      className="madar-button madar-button-small madar-button-secondary"
                      onClick={expandAllMatchedCards}
                      title="فرد وتوسيع جميع بطاقات الماكينات المعروضة"
                    >
                      فتح الكل
                    </button>
                    <button
                      type="button"
                      className="madar-button madar-button-small madar-button-secondary"
                      onClick={collapseAllMatchedCards}
                      title="طي وقفل جميع بطاقات الماكينات المعروضة"
                    >
                      طي الكل
                    </button>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', position: 'relative' }}>
                    <input
                      type="text"
                      placeholder="بحث باسم أو كود الماكينة..."
                      value={matchedSearch}
                      onChange={(event) => setMatchedSearch(event.target.value)}
                      className="madar-input"
                      aria-label="بحث في الماكينات المكتملة"
                      style={{ padding: '4px 10px', fontSize: '12px', width: '220px', borderRadius: '6px' }}
                    />
                    {matchedSearch && (
                      <button
                        type="button"
                        onClick={() => setMatchedSearch('')}
                        style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '0 4px', fontSize: '13px' }}
                        title="مسح البحث"
                        aria-label="مسح البحث"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>
                {areaBreakdown.length > 1 ? (
                  <div role="group" aria-label="تصفية البطاقات حسب المنطقة" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
                    <span style={{ fontSize: '11px', color: '#94a3b8' }}>تصفية المنطقة:</span>
                    <button
                      type="button"
                      className={`madar-button madar-button-small ${selectedAreaFilter === 'all' ? 'madar-button-primary' : 'madar-button-secondary'}`}
                      aria-pressed={selectedAreaFilter === 'all'}
                      onClick={() => setSelectedAreaFilter('all')}
                    >
                      الكل ({matchedCards.length})
                    </button>
                    {areaBreakdown.map((item) => (
                      <button
                        type="button"
                        key={item.area}
                        className={`madar-button madar-button-small ${selectedAreaFilter === item.area ? 'madar-button-primary' : 'madar-button-secondary'}`}
                        aria-pressed={selectedAreaFilter === item.area}
                        onClick={() => setSelectedAreaFilter(item.area)}
                      >
                        {item.area} ({item.matched})
                      </button>
                    ))}
                  </div>
                ) : <div />}

                <div role="group" aria-label="ترتيب الماكينات" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
                  <span style={{ fontSize: '11px', color: '#94a3b8' }}>ترتيب الماكينات:</span>
                  <button
                    type="button"
                    className={`madar-button madar-button-small ${cardSort === 'name_asc' ? 'madar-button-primary' : 'madar-button-secondary'}`}
                    aria-pressed={cardSort === 'name_asc'}
                    onClick={() => setCardSort('name_asc')}
                    title="ترتيب أبجدي تصاعدي أ إلى ي"
                  >
                    أ ← ي (A to Z)
                  </button>
                  <button
                    type="button"
                    className={`madar-button madar-button-small ${cardSort === 'name_desc' ? 'madar-button-primary' : 'madar-button-secondary'}`}
                    aria-pressed={cardSort === 'name_desc'}
                    onClick={() => setCardSort('name_desc')}
                    title="ترتيب أبجدي تنازلي ي إلى أ"
                  >
                    ي ← أ (Z to A)
                  </button>
                  <button
                    type="button"
                    className={`madar-button madar-button-small ${cardSort === 'code_asc' ? 'madar-button-primary' : 'madar-button-secondary'}`}
                    aria-pressed={cardSort === 'code_asc'}
                    onClick={() => setCardSort('code_asc')}
                    title="ترتيب رقمي حسب كود الماكينة"
                  >
                    الكود (123...)
                  </button>
                  <button
                    type="button"
                    className={`madar-button madar-button-small ${cardSort === 'default' ? 'madar-button-primary' : 'madar-button-secondary'}`}
                    aria-pressed={cardSort === 'default'}
                    onClick={() => setCardSort('default')}
                    title="الترتيب الافتراضي لتسلسل الرحلة"
                  >
                    الافتراضي
                  </button>
                </div>
              </div>
            </div>
          )}
          {displayedMatchedCards.length ? <div className="madar-maintenance-cards">{displayedMatchedCards.map((card) => renderInspectionCard(card))}</div>
            : <EmptyState
              icon="image"
              title={matchedSearch.trim() ? 'لا توجد نتائج مطابقة للبحث' : selectedAreaFilter === 'all' ? 'لا توجد ماكينات مطابقة بصور' : 'لا توجد ماكينات مكتملة في هذه المنطقة'}
              description={matchedSearch.trim() ? 'جرّب البحث باسم الماكينة أو كودها أو منطقتها.' : selectedAreaFilter === 'all' ? 'بعد معالجة المجلد ستظهر هنا بطاقات الماكينات التي تم ربط صورها.' : 'اختر منطقة أخرى أو اعرض كل المناطق لمراجعة البطاقات المكتملة.'}
            />}
        </div>
      </section>

      <section className="madar-panel madar-section madar-reconciliation-section">
        <div className="madar-panel-header"><div><h2>ماكينات المناطق غير الموجودة في المجلد</h2><p>ماكينات نشطة ضمن مناطق الأمر لا تملك بطاقة مكتملة بصور قبل وبعد للرحلة الحالية.</p></div><Badge tone={missingMachines.length ? 'warning' : 'success'}>{machinesLoading ? '…' : missingMachines.length}</Badge></div>
        <div className="madar-panel-body">
          {machinesLoading ? <LoadingState label="جارٍ تحميل ماكينات المنطقة" /> : missingMachines.length ? <div className="madar-missing-machine-list">
            {missingMachines.map((machine) => {
               const existingCard = cardsByMachineId.get(machine.id);
               return existingCard ? (
                 <div className="madar-missing-machine-existing" key={machine.id}>
                   <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                     <p style={{ margin: 0, fontSize: '12px', color: '#94a3b8' }}>تحتاج البطاقة إلى استكمال صور قبل وبعد؛ افتحها لإضافة الصور أو بيانات الفحص.</p>
                     {order.status === 'in_progress' && (!isTestMockOrder || order.canPurgeTestMock) && (
                       <button
                         type="button"
                         className="madar-button madar-button-small"
                         style={{ background: 'rgba(239, 68, 68, 0.15)', color: '#fca5a5', border: '1px solid rgba(239, 68, 68, 0.3)', fontSize: '11px', fontWeight: 'bold', display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '4px 10px', borderRadius: '6px', cursor: 'pointer' }}
                         disabled={saving}
                         onClick={() => decommissionMachine({
                           machineId: machine.id,
                           machineCode: machine.code,
                           machineName: machine.name_ar,
                           cardId: existingCard.id,
                         })}
                         title="إزالة الماكينة من قاعدة البيانات لعدم وجودها في الموقع"
                       >
                         🗑️ إزالة الماكينة (غير موجودة)
                       </button>
                     )}
                   </div>
                   {renderInspectionCard(existingCard, { embedded: true })}
                 </div>
               ) : (
                <article className="madar-missing-machine-card" key={machine.id}>
                  <div className="madar-missing-machine-copy">
                    <span className="madar-code">{machine.code}</span>
                    <strong>{machine.name_ar}{machine.name_en ? ` · ${machine.name_en}` : ''}</strong>
                    <small>{machine.area}</small>
                  </div>
                  <Badge tone="warning">0 صور</Badge>
                  <div className="madar-inline-wrap">
                    {order.status === 'in_progress' && <Button icon="plus" size="small" variant="secondary" disabled={saving} onClick={() => addManualCardForMachine(machine)}>إضافة كارت فحص يدوي</Button>}
                    {order.status === 'in_progress' && (!isTestMockOrder || order.canPurgeTestMock) && (
                      <button
                        type="button"
                        className="madar-button madar-button-small"
                        style={{ background: 'rgba(239, 68, 68, 0.15)', color: '#fca5a5', border: '1px solid rgba(239, 68, 68, 0.3)', fontSize: '11px', fontWeight: 'bold', padding: '4px 10px', borderRadius: '6px', cursor: 'pointer' }}
                        disabled={saving}
                        onClick={() => decommissionMachine({
                          machineId: machine.id,
                          machineCode: machine.code,
                          machineName: machine.name_ar,
                          cardId: null,
                        })}
                        title="إزالة الماكينة من قاعدة البيانات لعدم وجودها في الموقع"
                      >
                        🗑️ إزالة الماكينة (غير موجودة)
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div> : <EmptyState icon="check" title="كل ماكينات المنطقة مشمولة" description="توجد بطاقة بصور رحلة لكل ماكينة نشطة في المنطقة." />}
        </div>
      </section>

      {order.status === 'archived' && <section className="madar-panel madar-panel-pad madar-section"><h3 className="madar-section-title">ملخص تسوية العهدة</h3><div className="madar-settlement-row"><span>العهدة المصروفة</span><strong>{formatMoney(order.petty_cash_disbursed_cents)}</strong><span>المصروف الفعلي</span><strong>{formatMoney(order.actual_expenses_cents)}</strong><span>المبلغ المعاد للخزينة</span><strong className="madar-money">{formatMoney(order.petty_cash_refund_cents)}</strong></div><div className="madar-small madar-muted">فترة الضمان: {order.warranty_period_months} أشهر</div></section>}

      <Modal open={cardOpen} onClose={() => setCardOpen(false)} title="إضافة آلة للفحص" description="يتم ربط الآلة تلقائياً بملف العميل كموقع خدمة.">
        <form onSubmit={addInspectionCard}>
          <div className="madar-form-stack">
            <Select label="الآلة *" name="machineId" required defaultValue=""><option value="" disabled>اختر الآلة</option>{(machineData?.machines ?? []).map((machine) => <option key={machine.id} value={machine.id}>{machine.code} · {machine.name_ar} · {machine.area}</option>)}</Select>
            <Textarea label="ملاحظات فنية داخلية" name="notes" maxLength={10000} />
          </div>
          {actionError && <div className="madar-form-error"><Alert tone="error">{actionError}</Alert></div>}
          <div className="madar-form-actions"><Button variant="secondary" onClick={() => setCardOpen(false)}>إلغاء</Button><Button type="submit" disabled={saving || !machineData?.machines?.length}>{saving ? 'جارٍ الحفظ…' : 'إضافة البطاقة'}</Button></div>
        </form>
      </Modal>

      <Modal
        open={Boolean(machineCodeCard)}
        onClose={() => { if (!saving) setMachineCodeCard(null); }}
        title="تعديل كود الماكينة"
        description="إذا كان الكود مسجلاً لماكينة نشطة، ستُربط البطاقة بها. وإلا سيتم تحديث كود الماكينة الحالية."
      >
        <form onSubmit={updateInspectionMachineCode}>
          <div className="madar-form-stack">
            <Input
              label="كود الماكينة *"
              name="machineCode"
              value={machineCodeDraft}
              onChange={(event) => setMachineCodeDraft(event.target.value)}
              maxLength={64}
              pattern="[A-Za-z0-9][A-Za-z0-9._-]*"
              required
              autoFocus
            />
            {machineCodeError && <Alert tone="error">{machineCodeError}</Alert>}
          </div>
          <div className="madar-form-actions">
            <Button variant="secondary" disabled={saving} onClick={() => setMachineCodeCard(null)}>إلغاء</Button>
            <Button type="submit" disabled={saving || !machineCodeDraft.trim()}>{saving ? 'جارٍ تحديث الكود…' : 'حفظ الكود'}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={populateOpen} onClose={() => setPopulateOpen(false)} title="إدراج ماكينات منطقة" description="تُضاف البطاقات للماكينات النشطة غير الموجودة مسبقاً على الأمر.">
        <form onSubmit={populateAreaMachines}><div className="madar-form-stack"><Select label="المنطقة *" value={populateArea} onChange={(event) => setPopulateArea(event.target.value)} required><option value="">اختر المنطقة</option>{populateAreaOptions.map((item) => <option key={item} value={item}>{item}</option>)}</Select></div>
          <div className="madar-form-actions"><Button variant="secondary" onClick={() => setPopulateOpen(false)}>إلغاء</Button><Button type="submit" disabled={saving || !populateArea}>{saving ? 'جارٍ الإدراج…' : 'إدراج الماكينات'}</Button></div></form>
      </Modal>

      <Modal open={folderOpen} onClose={() => setFolderOpen(false)} title="فحص مجلد رحلة الصيانة" description="اختر مجلداً داخل Areas، أو ارفع ملف ZIP بدلاً منه. تتم مطابقة الماكينات وحفظ المجلدات غير المعروفة للمراجعة." wide>
        <div className="madar-form-stack">
          <Tabs
            items={[{ value: 'storage', label: 'استكشاف Areas' }, { value: 'zip', label: 'رفع ملف ZIP' }]}
            value={folderSourceMode}
            onChange={(mode) => { setActionError(''); setFolderSourceMode(mode); setTripZip(null); setUploadProgress(0); }}
            ariaLabel="مصدر مجلد رحلة الصيانة"
          />
          {actionError && <Alert tone="error">{actionError}</Alert>}
          {folderSourceMode === 'storage' ? (
            <StorageFileExplorer
              initialPath={order.area || ''}
              enabled={folderOpen}
              processing={tripProcessing}
              progress={tripProgress}
              onProcessFolder={processStorageFolder}
            />
          ) : (
            <form onSubmit={uploadTripZip}>
              <div className="madar-form-stack">
                <Input label="ملف الرحلة (.zip) *" type="file" accept=".zip,application/zip" onChange={(event) => setTripZip(event.target.files?.[0] ?? null)} required />
                {uploadProgress > 0 && <progress value={uploadProgress} max="100" aria-label="تقدم رفع ملف الرحلة" />}
                {tripProcessing && <TripScanProgress progress={tripProgress} />}
              </div>
              <div className="madar-form-actions">
                <Button variant="secondary" onClick={() => setFolderOpen(false)}>إلغاء</Button>
                <Button type="submit" disabled={saving || !tripZip}>{saving ? 'جارٍ الفحص…' : 'فحص وربط الصور'}</Button>
              </div>
            </form>
          )}
          {folderSourceMode === 'storage' && <div className="madar-form-actions"><Button variant="secondary" onClick={() => setFolderOpen(false)}>إلغاء</Button></div>}
        </div>
      </Modal>

      <Modal open={custodyOpen} onClose={() => setCustodyOpen(false)} title="صرف عهدة لأمر الصيانة" description="يُسجل الصرف كمصروف خزينة مرتبط بهذا الأمر، ويُسوى الرصيد عند الأرشفة.">
        <form onSubmit={advanceCustody}>
          <div className="madar-form-stack">
            <div className="madar-receipt-due"><span>إجمالي العهدة الحالية</span><strong className="madar-money">{formatMoney(order.petty_cash_disbursed_cents)}</strong></div>
            <Input label="مبلغ العهدة الجديدة (جنيه) *" name="amount" type="text" inputMode="decimal" required placeholder="0.00" />
            <Textarea label="ملاحظات الصرف" name="notes" maxLength={2000} />
          </div>
          {custodyError && <div className="madar-form-error"><Alert tone="error">{custodyError}</Alert></div>}
          <div className="madar-form-actions"><Button variant="secondary" onClick={() => setCustodyOpen(false)}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ تسجيل الصرف…' : 'تأكيد صرف العهدة'}</Button></div>
        </form>
      </Modal>

      <Modal open={archiveOpen} onClose={() => setArchiveOpen(false)} title="أرشفة أمر الصيانة" description="حدد المصروف الفعلي وفترة الضمان. سيُعاد أي فائض عهدة إلى الخزينة تلقائياً.">
        <form onSubmit={archiveOrder}>
          <div className="madar-form-stack">
            <Alert tone="info">العهدة المسجلة: {formatMoney(order.petty_cash_disbursed_cents)}. لا يمكن أن يتجاوز المصروف الفعلي هذا المبلغ.</Alert>
            <Input label="المصروف الفعلي (جنيه)" name="actualExpenses" type="text" inputMode="decimal" required defaultValue="0.00" hint="أدخل المبلغ حتى منزلتين عشريتين." />
            <Input label="شهر الأرشيف *" name="archiveMonth" type="month" required defaultValue={order.archive_month || ''} />
            <Select label="فترة الضمان *" name="warrantyPeriodMonths" required defaultValue="3"><option value="3">3 أشهر</option><option value="6">6 أشهر</option></Select>
          </div>
          {expenseError && <div className="madar-form-error"><Alert tone="error">{expenseError}</Alert></div>}
          <div className="madar-form-actions"><Button variant="secondary" onClick={() => setArchiveOpen(false)}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ الأرشفة…' : 'تأكيد الأرشفة'}</Button></div>
        </form>
      </Modal>

      <Modal open={representativesOpen} onClose={() => { if (!representativeSaving) setRepresentativesOpen(false); }} title="تعيين مندوبي أمر الصيانة" description="سيظهر هذا الأمر وبطاقات ماكيناته للمناديب النشطين المعيّنين إليه؛ ويتمتع المندوبون بصلاحية الوصول لكافة المناطق.">
        <form onSubmit={saveRepresentativeAssignments}>
          <div className="madar-form-stack">
            {(representativeOptions ?? []).length ? <div className="madar-employee-picker" role="group" aria-label="اختيار مندوبي أمر الصيانة">
              {representativeOptions.map((rep) => {
                const selected = representativeIds.includes(Number(rep.id));
                return <label key={rep.id} className={`employee-checkbox-card ${selected ? 'selected' : ''}`}>
                  <input className="madar-checkbox" type="checkbox" checked={selected}
                    onChange={() => setRepresentativeIds((current) => selected
                      ? current.filter((userId) => userId !== Number(rep.id))
                      : [...current, Number(rep.id)])} />
                  <span className="madar-checkbox-title">{rep.full_name}</span>
                  <small className="madar-field-hint">{rep.username} · {regionAccessLabel(rep.assignedRegions)}</small>
                </label>;
              })}
            </div> : <Alert tone="info">لا توجد حسابات مندوب نشطة. يمكنك إنشاء حساب من صفحة الإعدادات.</Alert>}
            {order.representatives?.some((rep) => Number(rep.active) !== 1) && <Alert tone="warning">توجد حسابات مندوب موقوفة على هذا الأمر؛ لن تظهر ضمن الخيارات، وسيؤدي الحفظ إلى إزالة إسنادها.</Alert>}
            {representativeError && <Alert tone="error">{representativeError}</Alert>}
          </div>
          <div className="madar-form-actions"><Button variant="secondary" disabled={representativeSaving} onClick={() => setRepresentativesOpen(false)}>إلغاء</Button><Button type="submit" disabled={representativeSaving}>{representativeSaving ? 'جارٍ الحفظ…' : 'حفظ التعيين'}</Button></div>
        </form>
      </Modal>
      <MaintenancePptxExportModal
        open={pptxExportOpen}
        onClose={() => setPptxExportOpen(false)}
        currentOrder={order}
        defaultScope="current"
      />
      {lightboxState && (
        <PhotoLightboxModal
          lightboxState={lightboxState}
          onClose={(newState) => setLightboxState(newState)}
          cards={lightboxCards}
          onMovePhoto={handleMovePhoto}
          onDeletePhoto={handleDeletePhoto}
          onEditMachineCode={openMachineCodeEditor}
          orderId={id}
          reasons={reasons}
          cardDrafts={cardDrafts}
          onUpdateReasons={(card, reasonIds, lines) => {
            const draft = getCardDraft(card);
            return saveCardFields(card, reasonIds, draft.notes, { maintenanceLines: lines });
          }}
          onShowToast={showToast}
          machineCodeEditorOpen={Boolean(machineCodeCard)}
          disabled={saving || order.status === 'archived'}
          canEditMachineCode={order.status !== 'archived'}
          canEditReasons={order.canEditReasons === true}
          canRotatePhotos={order.canRotatePhotos === true}
          canTagPhotos={order.canRotatePhotos === true}
          rotationBusy={saving}
        />
      )}
      {unmatchedViewerState && (
        <OperationalImageViewer
          isOpen={Boolean(unmatchedViewerState)}
          onClose={() => setUnmatchedViewerState(null)}
          photos={unmatchedViewerState.photos}
          currentIndex={unmatchedViewerState.index}
          onIndexChange={(idx) => setUnmatchedViewerState((prev) => ({ ...prev, index: idx }))}
          title={`صور مجلد غير مطابق: ${unmatchedViewerState.folderName}`}
        />
      )}
      <QuantityModal
        open={Boolean(quantityModal)}
        reason={quantityModal?.reason}
        initialValue={quantityModal?.initialValue ?? ''}
        onClose={() => setQuantityModal(null)}
        onConfirm={confirmCardQuantity}
      />
      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}

