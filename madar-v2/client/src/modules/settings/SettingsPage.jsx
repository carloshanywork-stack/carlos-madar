import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { errorMessage } from '../../lib/format.js';
import { hasUniversalRegionAccess, regionAccessLabel } from '../../lib/regions.js';
import { useApi } from '../../lib/useApi.js';
import { useToast } from '../../lib/useToast.js';
import { QUALITY_TIERS, getStoredQualityPreference, setStoredQualityPreference, getActiveAdaptiveProfile } from '../../lib/adaptive-quality.js';
import { mediaCache } from '../../lib/cache/media-cache.js';
import Alert from '../../components/ui/Alert.jsx';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import { Input, Select } from '../../components/ui/Field.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import Modal from '../../components/ui/Modal.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Toast from '../../components/ui/Toast.jsx';
import Tabs from '../../components/ui/Tabs.jsx';
import AuditLogPage from './AuditLogPage.jsx';
import BusinessTargetsPanel from './BusinessTargetsPanel.jsx';
import { isNativeApp, downloadAndInstallUpdate } from '../../lib/app-update.js';

function fileSize(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function storageSize(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function uptimeLabel(value) {
  if (!Number.isFinite(value)) return '—';
  const days = Math.floor(value / 86400);
  const hours = Math.floor((value % 86400) / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  return `${days} يوم · ${hours} ساعة · ${minutes} دقيقة`;
}

function apkUnavailableMessage(status) {
  if (status.reason === 'release_withdrawn') return 'تم سحب هذا الإصدار من التوزيع؛ التحميل والتحديث من داخل التطبيق متوقفان حتى تسجيل إصدار أحدث من سجل إصدارات APK.';
  if (status.reason === 'release_retained') return 'هذا الإصدار محتفظ به للتاريخ فقط وغير مخصص للتوزيع.';
  if (status.reason === 'release_not_recorded') return 'ملف APK موجود على الخادم لكنه غير مسجّل في سجل الإصدارات. سجّله من «سجل إصدارات APK» بعد التحقق منه قبل السماح بتحميله.';
  if (status.reason === 'release_artifact_mismatch') return 'ملف APK لا يطابق البصمة المسجّلة لنفس رقم الإصدار، لذلك أُوقف توزيعه. أعد بناء الإصدار برقم إصدار جديد وسجّله.';
  return 'لا يوجد APK متاح على الخادم حالياً. بعد بناء الإصدار الجديد سيظهر زر التنزيل هنا.';
}

function parseAssignedRegions(value) {
  return [...new Set(String(value ?? '').split(/[\n,،]+/).map((region) => region.trim()).filter(Boolean))];
}

function roleLabel(role) {
  return ({
    admin: 'مدير',
    supervisor: 'مشرف ميداني',
    finance: 'محاسبة / مالية',
    accountant: 'محاسب',
    sales: 'مبيعات',
    operations: 'عمليات',
    purchasing: 'مشتريات',
    rep: 'مندوب ميداني',
  })[role] ?? role;
}

export default function SettingsPage() {
  const { data: health, loading, error, reload } = useApi('/api/health');
  const { data: authStatus } = useApi('/api/auth/status');
  const isAdmin = authStatus?.user?.role === 'admin';
  const isSupervisor = ['admin', 'supervisor'].includes(authStatus?.user?.role);
  const { data: systemHealth, loading: systemHealthLoading, error: systemHealthError, reload: reloadSystemHealth } = useApi('/api/system/health', { enabled: isAdmin });
  const { data: apkStatus, loading: apkStatusLoading, error: apkStatusError, reload: reloadApkStatus } = useApi('/download/apk/status?target=rep', { enabled: isSupervisor });
  const { data: managerApkStatus, loading: managerApkLoading, error: managerApkError, reload: reloadManagerApkStatus } = useApi('/download/apk/status?target=system', { enabled: isSupervisor });
  const { data: users, loading: usersLoading, error: usersError, reload: reloadUsers } = useApi('/api/users', { enabled: isAdmin });
  const { data: backups, loading: backupsLoading, error: backupsError, reload: reloadBackups } = useApi('/api/system/backups', { enabled: isAdmin });
  const [userModal, setUserModal] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [userRole, setUserRole] = useState('operations');
  const [settingsTab, setSettingsTab] = useState('system');
  const [restoreModal, setRestoreModal] = useState(false);
  const [restoreFile, setRestoreFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState(0);
  const [actionError, setActionError] = useState('');
  const [inAppUpdating, setInAppUpdating] = useState(false);
  const [inAppProgress, setInAppProgress] = useState(null);
  const { notice, showToast, clearToast } = useToast();

  const triggerInAppUpdate = async (target = 'system') => {
    setInAppUpdating(true);
    setInAppProgress(0);
    try {
      const status = target === 'system' ? managerApkStatus : apkStatus;
      const res = await downloadAndInstallUpdate({
        target,
        expectedSha256: status?.releaseMetadata?.apkSha256,
        expectedVersionCode: status?.releaseMetadata?.versionCode,
        onProgress: (p) => setInAppProgress(p.percent),
      });
      if (res?.permissionRequired) {
        showToast(res.message || 'يرجى السماح بتثبيت التطبيقات من مصادر غير معروفة للمتابعة.');
      } else {
        showToast('جارٍ تشغيل مثبت الحزم لتحديث التطبيق.');
      }
    } catch (err) {
      showToast(err.message || 'تعذر تنزيل وتثبيت التحديث.');
    } finally {
      setInAppUpdating(false);
      setInAppProgress(null);
    }
  };
  const desktopApp = typeof window !== 'undefined' ? window.madarDesktop : null;
  const [desktopVersion, setDesktopVersion] = useState('');
  const [desktopDiagnostics, setDesktopDiagnostics] = useState(null);
  const [desktopStatus, setDesktopStatus] = useState(null);
  const [desktopStatusLoading, setDesktopStatusLoading] = useState(false);
  const [desktopStatusError, setDesktopStatusError] = useState('');
  const [qualityPref, setQualityPref] = useState(() => getStoredQualityPreference());
  const [mediaDiagnostics, setMediaDiagnostics] = useState(null);
  const [clearingMediaCache, setClearingMediaCache] = useState(false);

  const refreshMediaDiagnostics = useCallback(() => {
    mediaCache.getDiagnostics().then(setMediaDiagnostics).catch(() => {});
  }, []);

  useEffect(() => {
    refreshMediaDiagnostics();
  }, [refreshMediaDiagnostics, qualityPref]);

  const handleQualityPrefChange = async (newPref) => {
    setStoredQualityPreference(newPref);
    setQualityPref(newPref);
    await getActiveAdaptiveProfile(true);
    refreshMediaDiagnostics();
    showToast(`تم ضبط نمط جودة العرض على: ${newPref === 'auto' ? 'تلقائي' : QUALITY_TIERS[newPref]?.nameAr || newPref}`);
  };

  const handleClearMediaCache = async () => {
    setClearingMediaCache(true);
    try {
      await mediaCache.clearActiveCache();
      refreshMediaDiagnostics();
      showToast('تم تفريغ الذاكرة المؤقتة للصور بنجاح.');
    } catch (err) {
      setActionError('تعذر تفريغ ذاكرة الصور: ' + err.message);
    } finally {
      setClearingMediaCache(false);
    }
  };

  const reloadDesktopStatus = async () => {
    setDesktopStatusLoading(true);
    setDesktopStatusError('');
    try {
      const res = await fetch('/download/desktop/status');
      if (!res.ok) throw new Error('فشل جلب حالة تطبيق Windows');
      const data = await res.json();
      setDesktopStatus(data);
    } catch (err) {
      setDesktopStatusError(errorMessage(err));
    } finally {
      setDesktopStatusLoading(false);
    }
  };

  const refreshDesktopDiagnostics = () => {
    if (desktopApp?.getDiagnostics) {
      desktopApp.getDiagnostics().then((diag) => setDesktopDiagnostics(diag)).catch(() => {});
    }
  };

  useEffect(() => {
    let active = true;
    if (desktopApp?.getVersion) {
      desktopApp.getVersion().then((version) => { if (active) setDesktopVersion(version); }).catch(() => { });
    }
    if (desktopApp?.getDiagnostics) {
      desktopApp.getDiagnostics().then((diag) => { if (active) setDesktopDiagnostics(diag); }).catch(() => { });
    }
    if (isAdmin) {
      reloadDesktopStatus();
    }
    return () => { active = false; };
  }, [desktopApp, isAdmin]);

  async function saveUser(event) {
    event.preventDefault();
    setSaving(true);
    setActionError('');
    const form = new FormData(event.currentTarget);
    try {
      if (editingUser) {
        const role = form.get('role');
        const payload = {
          username: form.get('username'),
          full_name: form.get('full_name'),
          role,
          active: form.get('active') === 'true',
          assignedRegions: role === 'rep' ? parseAssignedRegions(form.get('assignedRegions')) : [],
        };
        if (role === 'rep') payload.canSelfApproveVisits = form.get('canSelfApproveVisits') === 'on';
        if (form.get('password')) payload.password = form.get('password');
        await api.put(`/api/users/${editingUser.id}`, payload);
      } else {
        const role = form.get('role');
        const payload = {
          username: form.get('username'),
          full_name: form.get('full_name'),
          role,
          password: form.get('password'),
          assignedRegions: role === 'rep' ? parseAssignedRegions(form.get('assignedRegions')) : [],
        };
        if (role === 'rep') payload.canSelfApproveVisits = form.get('canSelfApproveVisits') === 'on';
        await api.post('/api/users', payload);
      }
      setUserModal(false);
      setEditingUser(null);
      await reloadUsers();
      showToast(editingUser ? 'تم تحديث حساب المستخدم.' : 'تم إنشاء حساب المستخدم.');
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function deactivateUser(user) {
    if (!window.confirm(`سيتم حذف حساب ${user.username} حذفاً منطقياً مع الاحتفاظ بسجل الزيارات وإلغاء جلساته. متابعة؟`)) return;
    try {
      await api.delete(`/api/users/${user.id}`);
      await reloadUsers();
      showToast('تم حذف الحساب من قائمة المستخدمين وإلغاء جلساته.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
  }

  async function setRepActive(user, active) {
    if (!active && !window.confirm(`سيُقفل حساب ${user.username} فوراً وتُلغى جميع جلساته. متابعة؟`)) return;
    try {
      await api.put(`/api/users/${user.id}`, { isActive: active ? 1 : 0 });
      await reloadUsers();
      showToast(active ? 'تم تفعيل حساب المندوب.' : 'تم قفل حساب المندوب وإلغاء جلساته فوراً.');
    } catch (caught) { showToast(errorMessage(caught), 'error'); }
  }

  async function createBackup() {
    setSaving(true);
    setActionError('');
    try {
      const backup = await api.post('/api/system/backup', {});
      await reloadBackups();
      showToast(`تم إنشاء النسخة ${backup.filename} (${fileSize(backup.sizeBytes)}).`);
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  async function restoreBackup(event) {
    event.preventDefault();
    if (!restoreFile) return;
    if (!window.confirm('سيستبدل هذا الإجراء قاعدة البيانات والتخزين الحاليين بمحتوى النسخة. تأكد من وجود نسخة حديثة. متابعة؟')) return;
    setSaving(true);
    setProgress(0);
    setActionError('');
    try {
      const form = new FormData();
      form.append('file', restoreFile);
      await api.uploadWithProgress('/api/system/backup/restore', form, setProgress);
      setRestoreModal(false);
      setRestoreFile(null);
      showToast('تمت الاستعادة. أُلغيت جلسات الدخول النشطة؛ سجّل الدخول مجدداً.');
      await reloadUsers();
      await reloadBackups();
    } catch (caught) { setActionError(errorMessage(caught)); }
    finally { setSaving(false); }
  }

  return (
    <>
      <PageHeader
        kicker="النظام · الإصدار والتشغيل"
        title="إعدادات النظام"
        description="إدارة حسابات الدخول والنسخ الاحتياطي المحلي واستعادة النظام."
        actions={isSupervisor ? <div className="madar-inline-wrap">
          {apkStatus?.available && <a className="madar-button madar-button-primary" href="/download/apk?target=rep" download="madar-rep.apk" title="تنزيل حزمة تطبيق المندوب الميداني"><Icon name="download" size={15} /><span>تطبيق المندوب APK</span></a>}
          {managerApkStatus?.available && (isNativeApp() ? (
            <Button variant="primary" disabled={inAppUpdating} onClick={() => triggerInAppUpdate('system')} title="تحديث وتثبيت تطبيق الإدارة مباشرة">
              <Icon name="download" size={15} />
              <span>{inAppUpdating ? (inAppProgress != null ? `جارٍ التنزيل (${inAppProgress}%)…` : 'جارٍ التحديث…') : 'تحديث التطبيق'}</span>
            </Button>
          ) : (
            <a className="madar-button madar-button-primary" href="/download/apk?target=system" download="madar-manager.apk" title="تنزيل تطبيق الإدارة والسيستم الكامل"><Icon name="download" size={15} /><span>تطبيق الإدارة APK</span></a>
          ))}
          {desktopStatus?.available ? <a className="madar-button madar-button-primary" href="/download/desktop" download={desktopStatus.filename || 'MADAR-Windows-Setup.exe'} title="تنزيل تطبيق MADAR لويندوز"><Icon name="download" size={15} /><span>تطبيق Windows</span></a> : <Button variant="secondary" disabled title="سيظهر التنزيل بعد تجهيز أول إصدار Windows موقّع">تطبيق Windows قريباً</Button>}
        </div> : null}
      />
      {isAdmin && <div className="madar-section"><Tabs
        items={[{ value: 'system', label: 'إعدادات النظام' }, { value: 'targets', label: 'الأهداف الشهرية' }, { value: 'audit', label: 'سجل العمليات والرقابة' }]}
        value={settingsTab}
        onChange={setSettingsTab}
        ariaLabel="إعدادات النظام والرقابة"
      /></div>}
      <div className="madar-grid madar-grid-2 madar-section">
        <section className="madar-panel madar-panel-pad madar-runtime-card"><span className="madar-page-kicker">إصدار التطبيق</span><div className="madar-runtime-brand"><span className="madar-brand-mark light">M</span><div><strong>MADAR</strong><small>v2.0.0</small></div></div><p className="madar-page-description">نظام إدارة التشغيل والصيانة · نسخة محلية.</p>{isAdmin && <small className="madar-page-description">{apkStatusLoading && !apkStatus ? 'جارٍ فحص ملف APK…' : apkStatusError ? 'تعذر فحص ملف APK.' : apkStatus?.available ? `APK جاهز للتحميل · ${fileSize(apkStatus.sizeBytes)}${apkStatus.artifactType === 'fallback' ? ' · نسخة تجريبية / بانتظار الإصدار الجديد' : ''}` : 'لا يوجد ملف APK متاح حالياً.'}</small>}</section>
        <section className="madar-panel madar-panel-pad madar-runtime-card"><span className="madar-page-kicker">اتصال API</span>{loading && !health ? <LoadingState label="جارٍ فحص الخادم" /> : error ? <Alert tone="error">{error}</Alert> : <div className="madar-health-row"><span className="madar-health-pulse" /><div><strong>{health?.service ?? 'MADAR V2'}</strong><small>الخادم يستجيب للطلبات.</small></div><Badge tone="success">متصل</Badge></div>}<Button variant="secondary" size="small" onClick={reload}>إعادة الفحص</Button></section>
      </div>

      {isAdmin && settingsTab === 'audit' ? <AuditLogPage /> : isAdmin && settingsTab === 'targets' ? <BusinessTargetsPanel /> : !isAdmin ? <div className="madar-section"><Alert tone="info">إدارة المستخدمين والنسخ الاحتياطية وسجل الرقابة متاحة لحسابات المدير فقط.</Alert></div> : <>
        <section className="madar-panel madar-section">
          <div className="madar-panel-header"><div><h2>صحة النظام والتخزين</h2><p>فحص SQLite ومدة تشغيل العملية والمساحة الحرة على وسيط التخزين.</p></div><Button variant="secondary" size="small" icon="refresh" disabled={systemHealthLoading} onClick={reloadSystemHealth}>إعادة الفحص</Button></div>
          {systemHealthError ? <div className="madar-panel-body"><Alert tone="error">{systemHealthError}</Alert></div> : systemHealthLoading && !systemHealth ? <LoadingState label="جارٍ فحص النظام والتخزين" /> : systemHealth && <div className="madar-panel-body madar-stack">
            {systemHealth.status !== 'ok' && <Alert tone={systemHealth.status === 'error' ? 'error' : 'warning'}>{systemHealth.error || (systemHealth.status === 'error' ? 'تعذر التحقق من صحة قاعدة البيانات أو وسيط التخزين.' : `المساحة الحرة أقل من ${systemHealth.storage?.thresholdPercent}% من وسيط التخزين.`)}</Alert>}
            <div className="madar-grid madar-grid-4">
              <div className="madar-stat-tile"><span>حالة SQLite</span><strong>{systemHealth.database?.status === 'ok' ? 'سليم' : 'تحقق مطلوب'}</strong></div>
              <div className="madar-stat-tile"><span>مدة التشغيل</span><strong>{uptimeLabel(systemHealth.uptimeSeconds)}</strong></div>
              <div className="madar-stat-tile"><span>المساحة الحرة</span><strong>{systemHealth.storage?.freePercent ?? '—'}%</strong><small>{storageSize(systemHealth.storage?.availableBytes)} من {storageSize(systemHealth.storage?.totalBytes)}</small></div>
              <div className="madar-stat-tile"><span>مسار التخزين</span><strong dir="ltr">{systemHealth.storage?.mountPath ?? '—'}</strong></div>
            </div>
          </div>}
        </section>

        <section className="madar-panel madar-section">
          <div className="madar-panel-header"><div><h2>تنزيل تطبيقات MADAR</h2><p>اختر تطبيق المندوب الميداني أو الإدارة والسيستم الكامل.</p></div><Button variant="secondary" size="small" icon="refresh" disabled={apkStatusLoading || managerApkLoading} onClick={() => { void reloadApkStatus(); void reloadManagerApkStatus(); }}>تحديث الحالة</Button></div>
          <div className="madar-panel-body madar-stack">
            {[
              { label: 'تطبيق المندوب الميداني (MADAR Rep APK)', target: 'rep', status: apkStatus, loading: apkStatusLoading, error: apkStatusError },
              { label: 'تطبيق الإدارة والسيستم الكامل (MADAR Manager APK)', target: 'system', status: managerApkStatus, loading: managerApkLoading, error: managerApkError },
            ].map((item) => <article key={item.target} className="madar-panel madar-panel-pad">
              <div className="madar-panel-header"><div><h3>{item.label}</h3><p>حالة الإصدار والحجم ورقم البناء</p></div>{item.status?.available && (
                isNativeApp() && item.target === 'system' ? (
                  <Button variant="primary" disabled={inAppUpdating} onClick={() => triggerInAppUpdate('system')}>
                    <Icon name="download" size={15} />
                    <span>{inAppUpdating ? (inAppProgress != null ? `جارٍ التنزيل (${inAppProgress}%)…` : 'جارٍ التحديث…') : 'تنزيل وتثبيت التحديث'}</span>
                  </Button>
                ) : (
                  <a className="madar-button madar-button-primary" href={`/download/apk?target=${item.target}`} download={item.target === 'rep' ? 'madar-rep.apk' : 'madar-manager.apk'}><Icon name="download" size={15} /> تنزيل</a>
                )
              )}</div>
              {item.error ? <Alert tone="error">{item.error}</Alert> : item.loading && !item.status ? <LoadingState label="جارٍ فحص ملف APK" /> : item.status && <div className="madar-stack">
                {!item.status.available && <Alert tone="warning">{item.target === 'rep' ? apkUnavailableMessage(item.status) : item.status.reason === 'artifact_missing' ? 'لا يوجد APK للإدارة على الخادم حالياً.' : 'نسخة الإدارة غير موقعة أو غير جاهزة للتوزيع.'}</Alert>}
                <div className="madar-health-row"><span className="madar-health-pulse" /><div><strong>{item.status.available ? item.status.artifactType === 'release' ? 'إصدار جاهز للتوزيع' : 'نسخة تجريبية' : 'غير متاح للتوزيع'}</strong><small>{item.status.releaseMetadata ? `الإصدار ${item.status.releaseMetadata.versionName} (${item.status.releaseMetadata.versionCode}) · ` : 'رقم الإصدار غير متاح · '}{fileSize(item.status.sizeBytes)}{item.status.modifiedAt ? ` · آخر تحديث ${String(item.status.modifiedAt).replace('T', ' ').slice(0, 19)}` : ''}</small></div><Badge tone={item.status.available ? 'success' : 'warning'}>{item.status.available ? 'متاح' : 'غير متاح'}</Badge></div>
              </div>}
            </article>)}
            <article className="madar-panel madar-panel-pad">
              <div className="madar-panel-header"><div><h3>تطبيق MADAR لويندوز</h3><p>{desktopApp ? 'نسخة سطح المكتب المثبتة على هذا الجهاز.' : desktopStatus?.available ? `مثبت Windows متاح للتحميل (${fileSize(desktopStatus.sizeBytes)}).` : 'سيُتاح رابط التنزيل بعد تجهيز أول مثبت Windows موقّع.'}</p></div><div className="madar-inline-wrap">{desktopApp ? <><Button variant="secondary" icon="refresh" onClick={() => { void desktopApp.checkForUpdates(); refreshDesktopDiagnostics(); }}>التحقق من تحديث التطبيق</Button><Button variant="secondary" onClick={() => { void desktopApp.openServerSettings?.(); }}>إعدادات الخادم</Button></> : desktopStatus?.available ? <a className="madar-button madar-button-primary" href="/download/desktop" download={desktopStatus.filename || 'MADAR-Windows-Setup.exe'}><Icon name="download" size={15} /> تنزيل مثبت Windows</a> : <Button variant="secondary" disabled>تطبيق Windows قريباً</Button>}</div></div>
              <div className="madar-health-row"><span className="madar-health-pulse" /><div><strong>{desktopApp ? `إصدار Windows ${desktopVersion || '…'}` : desktopStatus?.available ? 'مثبت Windows جاهز للتحميل' : 'بيانات MADAR محفوظة على السيرفر'}</strong><small>{desktopStatus?.available ? `${desktopStatus.filename} · ${fileSize(desktopStatus.sizeBytes)}` : 'تحديث برنامج Windows لا يستبدل قاعدة البيانات أو ملفات Ubuntu.'}</small></div><Badge tone={desktopApp ? 'info' : desktopStatus?.available ? 'success' : 'warning'}>{desktopApp ? 'Desktop' : desktopStatus?.available ? 'متاح' : 'قيد التجهيز'}</Badge></div>
              {desktopApp && desktopDiagnostics && (
                <div className="madar-stack" style={{ marginTop: '12px', padding: '10px 14px', background: 'rgba(0, 0, 0, 0.03)', borderRadius: '8px', border: '1px solid var(--madar-border, rgba(0, 0, 0, 0.1))' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                    <strong>حالة مزامنة واجهة سطح المكتب:</strong>
                    <Badge tone={desktopDiagnostics.uiSource === 'live-sync' ? 'success' : desktopDiagnostics.uiSource === 'offline-cache' ? 'info' : 'warning'}>
                      {desktopDiagnostics.uiSource === 'live-sync' ? 'مزامنة حية (Live Sync)' : desktopDiagnostics.uiSource === 'offline-cache' ? 'كاش محلي دون اتصال (Offline Cache)' : 'نسخة مدمجة احتياطية'}
                    </Badge>
                  </div>
                  <div className="madar-grid madar-grid-3" style={{ marginTop: '8px', fontSize: '0.85rem' }}>
                    <div><span className="madar-muted">إصدار الواجهة المحملة: </span><code dir="ltr">{desktopDiagnostics.loadedBuildVersion || 'unknown'}</code></div>
                    <div><span className="madar-muted">آخر مزامنة ناجحة: </span><span>{desktopDiagnostics.lastSyncTime ? new Date(desktopDiagnostics.lastSyncTime).toLocaleString('ar') : 'لم تتم بعد'}</span></div>
                    <div><span className="madar-muted">عنوان السيرفر المتصل: </span><span dir="ltr">{desktopDiagnostics.serverUrl || '—'}</span></div>
                  </div>
                  {desktopDiagnostics.lastSyncError && (
                    <div style={{ marginTop: '8px' }}>
                      <Alert tone="warning">تعذر تحديث الكاش التلقائي: {desktopDiagnostics.lastSyncError}</Alert>
                    </div>
                  )}
                </div>
              )}
              {!desktopApp && desktopStatus?.available && <div className="madar-stack" style={{ marginTop: '12px' }}>
                <Alert tone="info">
                  <strong>التثبيت المباشر بدون حظر ويندوز 11 (Smart App Control):</strong>
                  <p style={{ margin: '4px 0 8px 0', fontSize: '0.875rem' }}>لتثبيت التطبيق على أي جهاز كمبيوتر دون ظهور رسائل الحظر من ويندوز، افتح PowerShell والصق هذا الأمر:</p>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center', background: 'rgba(0,0,0,0.2)', padding: '6px 10px', borderRadius: '6px', direction: 'ltr', fontFamily: 'monospace', fontSize: '0.85rem' }}>
                    <code style={{ flex: 1, userSelect: 'all' }}>{`irm ${typeof window !== 'undefined' ? window.location.origin : ''}/download/desktop/install.ps1 | iex`}</code>
                    <Button variant="ghost" size="small" onClick={() => { void navigator.clipboard?.writeText(`irm ${window.location.origin}/download/desktop/install.ps1 | iex`); setNotice({ title: 'تم نسخ أمر التثبيت', tone: 'success' }); }}>نسخ الأمر</Button>
                  </div>
                </Alert>
              </div>}
            </article>
          </div>
        </section>

        <section className="madar-panel madar-section">
          <div className="madar-panel-header">
            <div>
              <h2>جودة العرض والذاكرة المؤقتة للصور التشغيلية</h2>
              <p>تكييف أبعاد الصور ودقتها تلقائياً حسب قدرات جهازك وشاشتك مع تخزين مؤقت آمن يمنع تكرار التحميل.</p>
            </div>
            <div className="madar-inline-wrap">
              <Button
                variant="secondary"
                size="small"
                icon="refresh"
                onClick={() => {
                  refreshMediaDiagnostics();
                  showToast('تم تحديث إحصائيات الذاكرة المؤقتة.');
                }}
              >
                تحديث الإحصائيات
              </Button>
              <Button
                variant="ghost"
                size="small"
                disabled={clearingMediaCache || !mediaDiagnostics?.entryCount}
                onClick={handleClearMediaCache}
                title="تفريغ ذاكرة الصور المحفوظة محلياً لهذا الحساب"
              >
                {clearingMediaCache ? 'جارٍ التفريغ…' : 'تفريغ كاش الصور'}
              </Button>
            </div>
          </div>
          <div className="madar-panel-body madar-stack">
            <div className="madar-grid madar-grid-4">
              <div className="madar-stat-tile">
                <span>المستوى الفعّال</span>
                <strong>{mediaDiagnostics?.activeProfile?.tierLabel || 'تلقائي (متوازن)'}</strong>
                <small>{mediaDiagnostics?.activeProfile?.targetMaxDimension ? `أقصى بُعد: ${mediaDiagnostics.activeProfile.targetMaxDimension}px` : 'متكيف تلقائياً'}</small>
              </div>
              <div className="madar-stat-tile">
                <span>حجم الذاكرة المستهلكة</span>
                <strong>{mediaDiagnostics ? fileSize(mediaDiagnostics.totalBytes) : '0 KB'}</strong>
                <small>الحد الأقصى: {mediaDiagnostics ? fileSize(mediaDiagnostics.maxBytes) : '—'}</small>
              </div>
              <div className="madar-stat-tile">
                <span>الصور المحفوظة</span>
                <strong>{mediaDiagnostics ? `${mediaDiagnostics.entryCount} صورة` : '0 صورة'}</strong>
                <small>نسبة التوفير: {mediaDiagnostics?.hitRatio ?? 100}%</small>
              </div>
              <div className="madar-stat-tile">
                <span>البيانات الموفّرة</span>
                <strong>{mediaDiagnostics ? fileSize(mediaDiagnostics.bytesSaved) : '0 MB'}</strong>
                <small>{mediaDiagnostics?.hits ?? 0} طلب موفر عبر الكاش</small>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', paddingTop: '0.5rem' }}>
              <div style={{ flex: 1, minWidth: '240px' }}>
                <Select
                  label="تفضيل جودة العرض"
                  value={qualityPref}
                  onChange={(e) => void handleQualityPrefChange(e.target.value)}
                >
                  <option value="auto">تلقائي (مستحسن: يختار الأنسب للشاشة والمعالج والذاكرة)</option>
                  <option value="conservative">موفر للموارد (800 بكسل · مناسب للأجهزة الضعيفة والاتصال المحدود)</option>
                  <option value="balanced">متوازن (1200 بكسل · جودة ممتازة مع سرعة تصفح عالية)</option>
                  <option value="high">جودة عالية (1800 بكسل · وضوح فائق لشاشات Full HD و 2K)</option>
                  <option value="ultra">أعلى دقة ممكنة (2400 بكسل · لشاشات 4K والأجهزة المتقدمة)</option>
                </Select>
              </div>
              {qualityPref !== 'auto' && (
                <div style={{ marginTop: '22px' }}>
                  <Button variant="ghost" size="small" onClick={() => void handleQualityPrefChange('auto')}>
                    استعادة التلقائي
                  </Button>
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="madar-panel madar-section">
          <div className="madar-panel-header">
            <div>
              <h2>جودة العرض والذاكرة المؤقتة للصور (Adaptive Media Cache)</h2>
              <p>تكييف أبعاد الصور ودقتها تلقائياً حسب قدرات جهازك وشاشتك مع تخزين مؤقت محمي يمنع تكرار التحميل.</p>
            </div>
            <div className="madar-inline-wrap">
              <Button
                variant="secondary"
                size="small"
                icon="refresh"
                onClick={() => {
                  refreshMediaDiagnostics();
                  showToast('تم تحديث إحصائيات الذاكرة المؤقتة.');
                }}
              >
                تحديث الإحصائيات
              </Button>
              <Button
                variant="ghost"
                size="small"
                disabled={clearingMediaCache || !mediaDiagnostics?.entryCount}
                onClick={handleClearMediaCache}
                title="تفريغ الصور المخزنة مؤقتاً لهذا الحساب"
              >
                {clearingMediaCache ? 'جارٍ التفريغ…' : 'تفريغ كاش الصور'}
              </Button>
            </div>
          </div>
          <div className="madar-panel-body madar-stack">
            <div className="madar-grid madar-grid-4">
              <div className="madar-stat-tile">
                <span>نمط الجودة الفعّال</span>
                <strong>{mediaDiagnostics?.activeProfile?.tierLabel || 'متوازن'}</strong>
                <small>{mediaDiagnostics?.activeProfile?.maxDimension ? `حد أقصى ${mediaDiagnostics.activeProfile.maxDimension}px` : 'تلقائي'}</small>
              </div>
              <div className="madar-stat-tile">
                <span>الصور المخزنة مؤقتاً</span>
                <strong>{mediaDiagnostics?.entryCount ?? 0} صورة</strong>
                <small>{mediaDiagnostics?.totalBytes ? fileSize(mediaDiagnostics.totalBytes) : '0 KB'} / {fileSize(mediaDiagnostics?.maxBytes || 300 * 1024 * 1024)}</small>
              </div>
              <div className="madar-stat-tile">
                <span>نسبة التوفير من الكاش</span>
                <strong>{mediaDiagnostics?.hitRatio ?? 100}%</strong>
                <small>{mediaDiagnostics?.hits ?? 0} طلب موفر · {mediaDiagnostics?.bytesSaved ? fileSize(mediaDiagnostics.bytesSaved) : '0 MB'} وفر</small>
              </div>
              <div className="madar-stat-tile">
                <span>شاشة ومواصفات الجهاز</span>
                <strong>{mediaDiagnostics?.activeProfile?.signals?.devicePixelRatio ? `${mediaDiagnostics.activeProfile.signals.devicePixelRatio}x DPI` : 'قياسي'}</strong>
                <small>{mediaDiagnostics?.activeProfile?.signals?.screenWidth ? `${mediaDiagnostics.activeProfile.signals.screenWidth}×${mediaDiagnostics.activeProfile.signals.screenHeight}` : '—'} · {mediaDiagnostics?.activeProfile?.signals?.systemTotalMemoryGb ? `${mediaDiagnostics.activeProfile.signals.systemTotalMemoryGb} GB RAM` : `${mediaDiagnostics?.activeProfile?.signals?.hardwareConcurrency || 4} Cores`}</small>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', paddingTop: '0.5rem' }}>
              <div style={{ minWidth: '280px' }}>
                <Select
                  label="تفضيل جودة العرض"
                  value={qualityPref}
                  onChange={(e) => void handleQualityPrefChange(e.target.value)}
                >
                  <option value="auto">تلقائي (مستحسن: يختار الأنسب للشاشة والمعالج والذاكرة)</option>
                  <option value="conservative">موفر للموارد (800 بكسل · أجهزة اقتصادية)</option>
                  <option value="balanced">متوازن (1200 بكسل · سرعة تصفح عالية واستقرار)</option>
                  <option value="high">جودة عالية (1800 بكسل · وضوح فائق لشاشات 2K)</option>
                  <option value="ultra">أعلى دقة ممكنة (2400 بكسل · شاشات 4K والأجهزة المتقدمة)</option>
                </Select>
              </div>
            </div>
          </div>
        </section>

        <section className="madar-panel madar-section">
          <div className="madar-panel-header"><div><h2>إدارة المستخدمين والمناديب</h2><p>أنشئ حسابات المندوبين، وأسند أوامر التشغيل لهم، واقفل الحساب فوراً مع إلغاء الجلسات. تغطية المندوب تشمل كافة المناطق.</p></div><Button icon="plus" onClick={() => { setEditingUser(null); setUserRole('operations'); setActionError(''); setUserModal(true); }}>إضافة مستخدم / مندوب</Button></div>
          {usersError && <div className="madar-panel-body"><Alert tone="error">{usersError}</Alert></div>}
          {usersLoading ? <LoadingState /> : users?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>اسم المستخدم</th><th>الاسم الكامل</th><th>الدور</th><th>نطاق المناطق</th><th>الاعتماد الذاتي</th><th>الحالة</th><th>تاريخ الإنشاء</th><th>إجراءات</th></tr></thead><tbody>{users.map((user) => <tr key={user.id}><td className="madar-code">{user.username}</td><td>{user.full_name}</td><td><Badge tone={user.role === 'admin' ? 'info' : user.role === 'rep' ? 'success' : 'neutral'}>{roleLabel(user.role)}</Badge></td><td>{user.role === 'rep' ? regionAccessLabel(user.assignedRegions) : '—'}</td><td>{user.role === 'rep' ? <Badge tone={user.canSelfApproveVisits ? 'success' : 'neutral'}>{user.canSelfApproveVisits ? 'مفعل' : 'مراجعة المشرف'}</Badge> : '—'}</td><td><Badge tone={user.active ? 'success' : 'warning'}>{user.active ? 'نشط' : 'موقوف'}</Badge></td><td>{String(user.created_at).slice(0, 10)}</td><td><div className="madar-inline-wrap"><Button variant="ghost" size="small" onClick={() => { setEditingUser(user); setUserRole(user.role); setActionError(''); setUserModal(true); }}>تعديل الحساب</Button>{user.role === 'rep' && <Button variant="ghost" size="small" onClick={() => setRepActive(user, !user.active)}>{user.active ? 'قفل فوراً' : 'تفعيل'}</Button>}{user.id !== authStatus?.user?.id && <Button variant="ghost" size="small" onClick={() => deactivateUser(user)}>حذف</Button>}</div></td></tr>)}</tbody></table></div> : <EmptyState icon="users" title="لا توجد حسابات مستخدمين" />}
        </section>

        <section className="madar-panel madar-section">
          <div className="madar-panel-header"><div><h2>النسخ الاحتياطي للنظام</h2><p>نسخ محلية لقاعدة SQLite ومجلد التخزين. الاستعادة تتحقق من سلامة SQLite وتوافق المخطط قبل استبدال البيانات.</p></div><div className="madar-inline-wrap"><Button variant="secondary" icon="upload" onClick={() => { setActionError(''); setRestoreModal(true); }}>استعادة نسخة</Button><Button icon="archive" disabled={saving} onClick={createBackup}>{saving ? 'جارٍ إنشاء النسخة…' : 'إنشاء نسخة احتياطية الآن (ZIP)'}</Button></div></div>
          {backupsError && <div className="madar-panel-body"><Alert tone="error">{backupsError}</Alert></div>}
          {backupsLoading ? <LoadingState /> : backups?.length ? <div className="madar-table-wrap"><table className="madar-table"><thead><tr><th>اسم النسخة</th><th>الحجم</th><th>تاريخ الإنشاء</th><th>تنزيل</th></tr></thead><tbody>{backups.map((backup) => <tr key={backup.filename}><td className="madar-code">{backup.filename}</td><td>{fileSize(backup.sizeBytes)}</td><td>{String(backup.modifiedAt).replace('T', ' ').slice(0, 19)}</td><td><a className="madar-button madar-button-secondary madar-button-small" href={`/api/system/backups/${encodeURIComponent(backup.filename)}/download`}><Icon name="download" size={13} /> تنزيل</a></td></tr>)}</tbody></table></div> : <EmptyState icon="archive" title="لا توجد نسخ احتياطية" description="أنشئ نسخة ZIP لحفظ قاعدة البيانات وملفات التخزين المحلية." />}
        </section>
      </>}

      <Modal open={userModal} onClose={() => setUserModal(false)} title={editingUser ? `تعديل حساب ${editingUser.username}` : 'إضافة مستخدم أو مندوب'} description="تُخزن كلمات المرور كقيمة bcrypt، ويؤدي قفل المندوب أو تغيير كلمة المرور إلى إلغاء جلساته.">
        <form onSubmit={saveUser}><div className="madar-form-stack">
          <Input key={`username-${editingUser?.id ?? 'new'}`} label="اسم المستخدم *" name="username" defaultValue={editingUser?.username ?? ''} required minLength={3} maxLength={64} />
          <Input key={`fullname-${editingUser?.id ?? 'new'}`} label="الاسم الكامل *" name="full_name" defaultValue={editingUser?.full_name ?? ''} required minLength={2} maxLength={120} />
          {!editingUser && <Input label="كلمة المرور المؤقتة *" name="password" type="password" required minLength={4} maxLength={72} autoComplete="new-password" />}
          <Select key={`role-${editingUser?.id ?? 'new'}`} label="الدور" name="role" value={userRole} onChange={(event) => setUserRole(event.target.value)}><option value="operations">عمليات</option><option value="sales">مبيعات</option><option value="purchasing">مشتريات</option><option value="finance">محاسبة / مالية</option><option value="accountant">محاسب</option><option value="supervisor">مشرف ميداني</option><option value="rep">مندوب ميداني</option><option value="admin">مدير</option></Select>
          {userRole === 'rep' && <Input key={`regions-${editingUser?.id ?? 'new'}`} label="مناطق إضافية محددة (اختياري)" name="assignedRegions" defaultValue={hasUniversalRegionAccess(editingUser?.assignedRegions) ? '' : editingUser?.assignedRegions?.join('، ') ?? ''} hint="اتركه فارغاً لمنح المندوب وصولاً تلقائياً إلى كافة المناطق. أدرج مناطق فقط عند الحاجة لتقييد الوصول." />}
          {userRole === 'rep' && (
            <div className="madar-field" key={`self-approve-${editingUser?.id ?? 'new'}`}>
              <label className="madar-checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  name="canSelfApproveVisits"
                  defaultChecked={editingUser ? Boolean(editingUser.canSelfApproveVisits) : true}
                />
                <strong>السماح بالاعتماد الذاتي للزيارات المؤهلة فقط</strong>
              </label>
              <p className="madar-small madar-muted" style={{ margin: '4px 0 0 0', fontSize: '0.8rem' }}>
                يتطلب GPS حديثاً (≤5 دقائق)، دقة ≤100 م، داخل النطاق الجغرافي، وموقع ماكينة مثبتاً؛ وإلا تُرسل الزيارة لمراجعة المشرف.
              </p>
            </div>
          )}
          {editingUser && <><Select key={`active-${editingUser.id}`} label="حالة الحساب" name="active" defaultValue={String(Boolean(editingUser.active))}><option value="true">نشط</option><option value="false">موقوف</option></Select><Input label="كلمة مرور جديدة (اختياري)" name="password" type="password" minLength={4} maxLength={72} autoComplete="new-password" /></>}
        </div>{actionError && <div className="madar-form-error"><Alert tone="error">{actionError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" onClick={() => setUserModal(false)}>إلغاء</Button><Button type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ المستخدم'}</Button></div></form>
      </Modal>

      <Modal open={restoreModal} onClose={() => { if (!saving) { setRestoreModal(false); setRestoreFile(null); } }} title="استعادة نسخة احتياطية" description="سيجري التحقق من الملف أولاً. قاعدة البيانات والتخزين الحاليان سيُستبدلان بعد نجاح التحقق.">
        <form onSubmit={restoreBackup}><div className="madar-form-stack"><Alert tone="warning">تحذير: الاستعادة تستبدل بيانات MADAR الحالية. تُلغى جميع جلسات الدخول بعد نجاحها.</Alert><Input label="ملف نسخة MADAR V2 ZIP *" type="file" accept=".zip,application/zip" required onChange={(event) => setRestoreFile(event.target.files?.[0] ?? null)} />{progress > 0 && <progress value={progress} max="100" aria-label="تقدم رفع النسخة" />}</div>{actionError && <div className="madar-form-error"><Alert tone="error">{actionError}</Alert></div>}<div className="madar-form-actions"><Button variant="secondary" disabled={saving} onClick={() => setRestoreModal(false)}>إلغاء</Button><Button type="submit" variant="danger" disabled={!restoreFile || saving}>{saving ? 'جارٍ التحقق والاستعادة…' : 'استعادة النسخة'}</Button></div></form>
      </Modal>
      <Toast notice={notice} onClose={clearToast} />
    </>
  );
}
