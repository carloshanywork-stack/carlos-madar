import { collapseStationaryGpsJitter, splitGpsTrackSegments } from './gps-track-presentation.mjs';

const root = document.querySelector('#app');
const dialog = document.querySelector('#form-dialog');
const machineHistoryDialog = document.querySelector('#machine-history-dialog');
const machineHistoryTitle = document.querySelector('#machine-history-title');
const machineHistoryContent = document.querySelector('#machine-history-content');
const form = document.querySelector('#record-form');
const formFields = document.querySelector('#form-fields');
const formError = document.querySelector('#form-error');
const submitRecord = document.querySelector('#submit-record');

document.querySelector('#machine-history-close')?.addEventListener('click', () => machineHistoryDialog.close());

const DIRECTORY = {
  clients: { label: 'العملاء', icon: 'ع', singular: 'عميل', subtitle: 'هويات العملاء المعتمدة في دليل V3.' },
  areas: { label: 'المناطق', icon: 'م', singular: 'منطقة', subtitle: 'نطاقات الخدمة مرتبطة بعميل واحد.' },
  sites: { label: 'المواقع', icon: 'و', singular: 'موقع', subtitle: 'أماكن الماكينات داخل المناطق.' },
  machines: { label: 'الماكينات', icon: 'ك', singular: 'ماكينة', subtitle: 'أكواد الماكينات الحالية ومواقعها.' }
};

const state = {
  token: null,
  profile: null,
  section: 'directory',
  entity: 'clients',
  inventoryTab: 'stock',
  inventoryOverview: null,
  adminTab: 'users',
  adminCursor: null,
  adminCursorStack: [],
  adminPage: null,
  adminAppCode: '',
  adminDeviceStatus: '',
  adminConflictState: 'pending',
  adminApprovalState: 'pending',
  adminAuditEntityType: '',
  adminDiagnosticStatus: 'new',
  adminDiagnosticAppCode: 'all',
  adminReleaseStatus: 'all',
  adminReleaseAppCode: 'all',
  adminRole: '',
  adminSearch: '',
  reportMonth: new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }).slice(0, 7),
  reportKind: 'pdf',
  reportClientId: '',
  reportClients: [],
  reportCandidates: null,
  reportListRequest: 0,
  reportCandidateRequest: 0,
  reportVersions: [],
  reportPreview: null,
  reportPhotoObserver: null,
  reportPhotoUrls: new Set(),
  gpsServiceDate: new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }),
  gpsEmployeeId: '',
  gpsPlayback: null,
  gpsSessionId: '',
  gpsRouteProposal: null,
  search: '',
  clientId: '',
  areaId: '',
  cursor: null,
  cursorStack: [],
  page: null,
  clients: [],
  areas: [],
  sites: [],
  theme: localStorage.getItem('madar-v3-theme') === 'dark' ? 'dark' : 'light'
};

const themeIcon = () => state.theme === 'dark' ? '☼' : '◐';
document.documentElement.dataset.theme = state.theme;

function showToast(message, error = false) {
  document.querySelector('.toast')?.remove();
  const toast = document.createElement('div');
  toast.className = `toast${error ? ' is-error' : ''}`;
  toast.setAttribute('role', error ? 'alert' : 'status');
  toast.textContent = message;
  document.body.append(toast);
  window.setTimeout(() => toast.remove(), 4200);
}

async function apiRequest(path, options = {}) {
  const headers = new Headers(options.headers ?? {});
  if (state.token) headers.set('authorization', `Bearer ${state.token}`);
  if (options.body) headers.set('content-type', 'application/json');
  const response = await fetch(path, { ...options, headers, cache: 'no-store' });
  let body;
  try { body = await response.json(); } catch { body = {}; }
  if (!response.ok) {
    const detail = body?.error?.message || body?.error?.code || 'تعذر إكمال الطلب.';
    throw new Error(detail);
  }
  return body;
}

async function authorizedFetch(path, options = {}) {
  const headers = new Headers(options.headers ?? {});
  if (state.token) headers.set('authorization', `Bearer ${state.token}`);
  return fetch(path, { ...options, headers, cache: 'no-store' });
}

async function downloadInvoicePdf(invoiceId, documentNumber, version) {
  const versionQuery = Number.isSafeInteger(version) && version > 0 ? `?version=${version}` : '';
  const response = await authorizedFetch(`/api/v3/sales/invoices/${encodeURIComponent(invoiceId)}/pdf${versionQuery}`);
  if (!response.ok) {
    let body = {};
    try { body = await response.json(); } catch { body = {}; }
    throw new Error(body?.error?.message || body?.error?.code || 'تعذر تحميل ملف PDF للفاتورة.');
  }
  const blob = await response.blob();
  if (!blob.size) throw new Error('ملف الفاتورة الناتج فاضي.');
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `MADAR-V3-${documentNumber || invoiceId}${versionQuery ? `-v${version}` : ''}.pdf`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  showToast(`تم تجهيز PDF الفاتورة ${documentNumber || ''}${versionQuery ? ` · الإصدار ${version}` : ''} بنفس رقمها.`);
}

async function downloadAuthorizedFile(path, filename, successMessage) {
  const response = await authorizedFetch(path);
  if (!response.ok) {
    let body = {};
    try { body = await response.json(); } catch { body = {}; }
    throw new Error(body?.error?.message || body?.error?.code || 'تعذر تجهيز الملف.');
  }
  const blob = await response.blob();
  if (!blob.size) throw new Error('الملف الناتج فاضي.');
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  if (successMessage) showToast(successMessage);
}

async function downloadLinkedInvoiceFile(file, invoiceId) {
  if (!file?.downloadable || !file.fileId) throw new Error('الملف غير متاح للتنزيل قبل قبول فحصه والتحقق من موقعه.');
  const transfer = await apiRequest('/api/v3/files/downloads', {
    method: 'POST',
    body: JSON.stringify({
      operationId: crypto.randomUUID(), fileId: file.fileId,
      entityType: 'sales_invoice', entityId: invoiceId
    })
  });
  const chunks = [];
  let offset = 0;
  while (offset < Number(file.byteSize)) {
    const size = Math.min(256 * 1024, Number(file.byteSize) - offset);
    const response = await authorizedFetch('/api/v3/files/downloads/' + encodeURIComponent(transfer.transferId) +
      '/chunks?entityType=sales_invoice&entityId=' + encodeURIComponent(invoiceId) +
      '&offset=' + offset + '&size=' + size);
    if (!response.ok) throw new Error('تعذر تنزيل جزء من الملف المرفق.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > size) throw new Error('استجابة جزء الملف غير صالحة.');
    chunks.push(bytes);
    offset += bytes.length;
  }
  const blob = new Blob(chunks, { type: 'application/octet-stream' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = file.displayName || file.fileId;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
}

async function uploadInvoiceAttachment(file, invoiceId) {
  if (!(file instanceof File) || file.size > 50 * 1024 * 1024) throw new Error('حجم الملف يتجاوز الحد المحلي 50 ميجابايت.');
  if (!globalThis.crypto?.subtle) throw new Error('حساب بصمة الملف غير متاح في هذا المتصفح.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const expectedSha256 = Array.from(digest, (part) => part.toString(16).padStart(2, '0')).join('');
  const transfer = await apiRequest('/api/v3/files/transfers', {
    method: 'POST',
    body: JSON.stringify({
      operationId: crypto.randomUUID(), expectedSha256,
      expectedBytes: file.size, displayName: file.name
    })
  });
  for (let offset = Number(transfer.completedBytes) || 0; offset < bytes.length;) {
    const chunk = bytes.subarray(offset, Math.min(offset + 256 * 1024, bytes.length));
    const response = await authorizedFetch('/api/v3/files/transfers/' + encodeURIComponent(transfer.transferId) + '/chunks', {
      method: 'PUT', headers: { 'upload-offset': String(offset) }, body: chunk
    });
    let body = {};
    try { body = await response.json(); } catch { /* API error below */ }
    if (!response.ok) throw new Error(body?.error?.message || 'تعذر رفع جزء الملف.');
    offset = Number(body.completedBytes);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('موضع استكمال رفع الملف غير صالح.');
  }
  const completed = await apiRequest('/api/v3/files/transfers/' + encodeURIComponent(transfer.transferId) + '/complete', { method: 'POST' });
  if (!completed.fileId) throw new Error('اكتمل الرفع دون معرّف ملف صالح.');
  return apiRequest('/api/v3/files/' + encodeURIComponent(completed.fileId) + '/links', {
    method: 'POST',
    body: JSON.stringify({
      operationId: crypto.randomUUID(), entityType: 'sales_invoice',
      entityId: invoiceId, role: 'attachment', displayPosition: 0
    })
  });
}

async function openInvoiceFilesDialog(invoiceId, documentNumber) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const dialog = document.createElement('div');
  dialog.className = 'modal-card';
  dialog.innerHTML = '<h3>مرفقات الفاتورة ' + escapeHtmlSafe(documentNumber || '') + '</h3>' +
    '<p class="muted">تُحفظ الملفات مشفرة محليًا. الملف يظل محجوزًا للتنزيل حتى قبول فحص المحتوى والتحقق من موقع التخزين.</p>' +
    '<div data-role="files"><p class="muted">جاري تحميل المرفقات...</p></div>' +
    '<label><span>إضافة مستند أو إيصال</span><input data-role="upload" class="input" type="file"></label>' +
    '<p class="inline-error" data-role="error" hidden></p>' +
    '<div class="v3-toolbar"><button type="button" class="button button-quiet" data-role="close">إغلاق</button></div>';
  backdrop.append(dialog);
  document.body.append(backdrop);
  const filesBox = dialog.querySelector('[data-role="files"]');
  const errorBox = dialog.querySelector('[data-role="error"]');
  dialog.querySelector('[data-role="close"]').addEventListener('click', () => backdrop.remove());
  const refresh = async () => {
    const result = await apiRequest('/api/v3/files/links?entityType=sales_invoice&entityId=' + encodeURIComponent(invoiceId));
    const links = result.links ?? [];
    filesBox.innerHTML = links.length
      ? '<ul class="v3-file-list">' + links.map((file) =>
        '<li><span>' + escapeHtmlSafe(file.displayName || file.fileId) + ' — ' +
        escapeHtmlSafe(file.scanState) + ' (' + escapeHtmlSafe(file.byteSize) + ' بايت)</span>' +
        (file.downloadable ? '<button type="button" class="button button-quiet" data-file-id="' +
          escapeHtmlSafe(file.fileId) + '" data-file-name="' + escapeHtmlSafe(file.displayName || '') +
          '" data-file-size="' + escapeHtmlSafe(file.byteSize) + '" data-file-downloadable="' +
          escapeHtmlSafe(file.downloadable) + '">تنزيل</button>' : '<span class="muted">محجوز حتى الفحص</span>') + '</li>'
      ).join('') + '</ul>'
      : '<p class="muted">لا توجد ملفات مرفقة بعد.</p>';
    filesBox.querySelectorAll('[data-file-id]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await downloadLinkedInvoiceFile({
          fileId: button.dataset.fileId, displayName: button.dataset.fileName,
          byteSize: Number(button.dataset.fileSize), downloadable: button.dataset.fileDownloadable === 'true'
        }, invoiceId);
      } catch (error) {
        errorBox.textContent = error.message || 'تعذر تنزيل الملف.';
        errorBox.hidden = false;
      }
    }));
  };
  try { await refresh(); } catch (error) {
    filesBox.innerHTML = '<p class="inline-error">' + escapeHtmlSafe(error.message) + '</p>';
  }
  dialog.querySelector('[data-role="upload"]').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.disabled = true;
    errorBox.hidden = true;
    try {
      await uploadInvoiceAttachment(file, invoiceId);
      event.target.value = '';
      showToast('تم رفع المرفق وربطه بالفاتورة؛ حالته محجوزة حتى الفحص.');
      await refresh();
    } catch (error) {
      errorBox.textContent = error.message || 'تعذر رفع المرفق.';
      errorBox.hidden = false;
    } finally {
      event.target.disabled = false;
    }
  });
}

async function resendInvoiceManually(invoiceId, documentNumber) {
  const result = await apiRequest(`/api/v3/sales/invoices/${encodeURIComponent(invoiceId)}/resend`, { method: 'POST' });
  showToast(`تم تسجيل إعادة إرسال الفاتورة ${documentNumber || result.documentNumber || ''} (إرسال يدوي محلي).`);
  return result;
}

function normalizeLocalizedDigits(value) {
  return String(value).replace(/[٠-٩۰-۹]/g, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function renderLogin(message = '') {
  state.token = null;
  state.profile = null;
  root.innerHTML = `
    <main class="login-screen">
      <section class="login-aside">
        <div class="brand"><span class="brand-mark">م</span><div><div class="brand-name">MADAR V3</div><div class="brand-subtitle">إدارة مستقلة لعملياتك</div></div></div>
        <div class="hero-copy"><p class="eyebrow">نسخة محلية للمراجعة</p><h1>كل الشغل<br>في مدار واحد</h1><p>مساحة عربية موحدة لإدارة العمل اليومي، بهوية مستقلة وبيانات V3 فقط.</p></div>
        <div class="login-footnote">بيئة V3 محلية · الاتصال الخارجي متوقف</div>
      </section>
      <section class="login-panel">
        <form id="login-form" class="login-card">
          <p class="eyebrow">أهلًا بيك</p><h2>تسجيل الدخول</h2>
          <p>استخدم حسابًا معتمدًا في بيئة MADAR V3 المحلية.</p>
          <div class="field"><label for="login">اسم المستخدم</label><input id="login" name="login" autocomplete="username" required maxlength="160" placeholder="اكتب اسم المستخدم"></div>
          <div class="field"><label for="password">كلمة المرور</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256" placeholder="اكتب كلمة المرور"></div>
          <p id="login-error" class="login-error" role="alert"></p>
          <button class="button button-primary button-full" type="submit">دخول إلى مدار <span aria-hidden="true">←</span></button>
          <div class="login-tip login-note">لو دي أول مرة، هيظهر إعداد أول أدمن بعد تهيئة قاعدة V3 المحلية.</div>
        </form>
      </section>
    </main>`;
  document.querySelector('#login-error').textContent = message;
  document.querySelector('#login-form').addEventListener('submit', login);
}

function renderFirstAdmin(message = '') {
  root.innerHTML = `
    <main class="login-screen">
      <section class="login-aside">
        <div class="brand"><span class="brand-mark">م</span><div><div class="brand-name">MADAR V3</div><div class="brand-subtitle">إعداد محلي لأول استخدام</div></div></div>
        <div class="hero-copy"><p class="eyebrow">بدء آمن</p><h1>أول خطوة<br>في مدار V3</h1><p>أنشئ حساب الأدمن الأول لقاعدة V3 المحلية. بيتوقف الإعداد بعد إنشاء الحساب.</p></div>
        <div class="login-footnote">حساب منفصل · جهاز ويب محلي واحد</div>
      </section>
      <section class="login-panel">
        <form id="first-admin-form" class="login-card">
          <p class="eyebrow">إعداد أول أدمن</p><h2>أنشئ حسابك</h2>
          <p>الجهاز الحالي هيتعتمد لحساب الأدمن الأول فقط.</p>
          <div class="field"><label for="first-login">اسم المستخدم</label><input id="first-login" name="login" autocomplete="username" required maxlength="160"></div>
          <div class="field"><label for="first-password">كلمة مرور جديدة</label><input id="first-password" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required><small>12 حرف على الأقل</small></div>
          <div class="field"><label for="password-confirmation">تأكيد كلمة المرور</label><input id="password-confirmation" name="passwordConfirmation" type="password" autocomplete="new-password" minlength="12" maxlength="256" required></div>
          <p id="setup-error" class="login-error" role="alert"></p>
          <button class="button button-primary button-full" type="submit">إنشاء حساب الأدمن</button>
          <div class="login-tip login-note">الإعداد متاح مرة واحدة فقط على قاعدة V3 المحلية.</div>
        </form>
      </section>
    </main>`;
  const form = document.querySelector('#first-admin-form');
  document.querySelector('#setup-error').textContent = message;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button[type="submit"]');
    const errorNode = document.querySelector('#setup-error');
    const values = new FormData(form);
    if (values.get('password') !== values.get('passwordConfirmation')) {
      errorNode.textContent = 'كلمتا المرور مش متطابقتين.';
      return;
    }
    submit.disabled = true;
    submit.textContent = 'جاري إنشاء الحساب…';
    errorNode.textContent = '';
    try {
      await apiRequest('/api/v3/setup/admin', {
        method: 'POST',
        body: JSON.stringify({
          login: values.get('login'),
          password: values.get('password'),
          passwordConfirmation: values.get('passwordConfirmation'),
          installationId: getInstallationId()
        })
      });
      renderLogin('تم إعداد أول أدمن. سجّل الدخول بنفس البيانات.');
      document.querySelector('#login').value = values.get('login');
      document.querySelector('#password').focus();
    } catch (error) {
      errorNode.textContent = error.message;
      submit.disabled = false;
      submit.textContent = 'إنشاء حساب الأدمن';
    }
  });
}

async function login(event) {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  const errorNode = document.querySelector('#login-error');
  submit.disabled = true;
  submit.textContent = 'جاري التحقق…';
  errorNode.textContent = '';
  const values = new FormData(event.currentTarget);
  try {
    const result = await apiRequest('/api/v3/auth/sessions', {
      method: 'POST',
      body: JSON.stringify({
        login: values.get('login'), password: values.get('password'), appCode: 'web',
        platform: 'web', installationId: getInstallationId()
      })
    });
    if (result.status === 'device_pending') {
      errorNode.textContent = 'الجهاز لسه محتاج اعتماد من أدمن V3. معرّف الجهاز: ' + result.deviceId;
      return;
    }
    if (result.status !== 'authenticated' || typeof result.accessToken !== 'string') {
      errorNode.textContent = 'تعذر إنشاء جلسة دخول للحساب.';
      return;
    }
    state.token = result.accessToken;
    const { profile } = await apiRequest('/api/v3/auth/me');
    state.profile = profile;
    const canManageDirectory = profile.permissionCodes.includes('directory.manage');
    const canManageFinance = profile.permissionCodes.includes('finance.manage');
    const canManageMaintenance = profile.permissionCodes.includes('maintenance.manage');
    if (profile.role !== 'admin' || (!canManageDirectory && !canManageFinance && !canManageMaintenance)) {
      state.token = null;
      state.profile = null;
      errorNode.textContent = 'مفيش شاشة متاحة لهذا الحساب في نسخة واجهة الويب الحالية.';
      return;
    }
    if (canManageDirectory) await loadReferenceLists();
    state.section = canManageDirectory ? 'directory' : canManageFinance ? 'inventory' : 'reports';
    renderWorkspace();
    if (state.section === 'directory') await loadDirectory();
    else if (state.section === 'inventory') await loadInventoryOverview();
  } catch (error) {
    state.token = null;
    state.profile = null;
    errorNode.textContent = error.message;
  } finally {
    if (document.body.contains(submit)) {
      submit.disabled = false;
      submit.innerHTML = 'دخول إلى مدار <span aria-hidden="true">←</span>';
    }
  }
}

function getInstallationId() {
  const key = 'madar-v3-web-installation';
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

function renderWorkspace() {
  const profile = state.profile;
  root.innerHTML = `
    <main class="workspace">
      <aside id="sidebar" class="sidebar">
        <div class="brand"><span class="brand-mark">م</span><div><div class="brand-name">MADAR V3</div><div class="brand-subtitle">مساحة تشغيل مستقلة</div></div></div>
        <p class="nav-label">إدارة النظام</p>
        <nav id="directory-nav" class="nav-list" aria-label="قائمة الدليل"></nav>
        <div class="sidebar-bottom">
          <div class="connection-chip"><span class="connection-dot"></span><span>خدمة V3 محلية · خارج الشبكة</span></div>
          <div class="account-row"><span class="avatar">أ</span><div><div class="account-name">حساب الأدمن</div><div class="account-role">إدارة MADAR V3</div></div></div>
        </div>
      </aside>
      <section class="workspace-main">
        <header class="topbar">
          <button id="mobile-menu" class="icon-button mobile-menu" aria-label="فتح القائمة">☰</button>
          <div id="breadcrumbs" class="breadcrumbs">الصيانة <span aria-hidden="true">/</span> <strong>العملاء</strong></div>
          <div class="topbar-actions">
            <button id="theme-toggle" class="icon-button" aria-label="تغيير المظهر" title="تغيير المظهر">${themeIcon()}</button>
            <button id="logout-button" class="button button-quiet">تسجيل الخروج</button>
          </div>
        </header>
        <div class="content">
          <div id="service-banner" class="service-banner" hidden><span aria-hidden="true">◷</span><div><strong>البيانات للقراءة فقط في هذه الشاشة</strong><span>إضافة السجلات وتغيير هوية الماكينة متاحان عبر أوامر V3 المعتمدة.</span></div></div>
          <section class="page-heading">
            <div><p class="eyebrow">دليل الصيانة</p><h1 id="page-title">العملاء</h1><p id="page-subtitle"></p></div>
            <button id="create-button" class="button button-primary"><span aria-hidden="true">＋</span> إضافة <span id="create-label">عميل</span></button>
          </section>
          <section id="filters" class="filter-panel" aria-label="تصفية الدليل"></section>
          <section id="results" class="table-card" aria-live="polite"></section>
        </div>
      </section>
    </main>`;
  renderNavigation();
  if (state.section === 'inventory') renderInventoryConsole();
  else if (state.section === 'reports') renderMaintenanceReports();
  else if (state.section === 'gps') renderGpsConsole();
  else if (state.section === 'overview') renderOverviewConsole();
  else if (state.section === 'quotations') renderQuotationsConsole();
  else if (state.section === 'invoices') renderInvoicesConsole();
  else if (state.section === 'payroll') renderPayrollConsole();
  else if (state.section === 'treasury') renderTreasuryConsole();
  else if (state.section === 'workshop') renderWorkshopConsole();
  else if (state.section === 'health') renderHealthCenterConsole();
  else buildFilters();
  document.querySelector('#theme-toggle').addEventListener('click', toggleTheme);
  document.querySelector('#logout-button').addEventListener('click', logout);
  document.querySelector('#create-button')?.addEventListener('click', () => {
    if (state.section === 'directory') openCreateDialog();
    else if (state.section === 'admin' && state.adminTab === 'users') openAdminUserDialog();
  });
  document.querySelector('#mobile-menu').addEventListener('click', () => document.querySelector('#sidebar').classList.toggle('is-open'));
  document.addEventListener('keydown', handleGlobalKeys, { once: true });
}

function handleGlobalKeys(event) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    document.querySelector('#directory-search, #admin-search')?.focus();
  }
  document.addEventListener('keydown', handleGlobalKeys, { once: true });
}

function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem('madar-v3-theme', state.theme);
  const button = document.querySelector('#theme-toggle');
  if (button) button.textContent = themeIcon();
}

async function logout() {
  try { await apiRequest('/api/v3/auth/logout', { method: 'POST' }); } catch { /* The browser session is still cleared locally. */ }
  renderLogin('');
}

function renderNavigation() {
  const nav = document.querySelector('#directory-nav');
  nav.replaceChildren();
  for (const [entity, meta] of Object.entries(DIRECTORY)) {
    if (!state.profile?.permissionCodes?.includes('directory.manage')) break;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-button' + (state.section === 'directory' && state.entity === entity ? ' is-active' : '');
    button.innerHTML = `<span class="nav-glyph"></span><span></span>`;
    button.querySelector('.nav-glyph').textContent = meta.icon;
    button.querySelector('span:last-child').textContent = meta.label;
    button.addEventListener('click', async () => {
      state.section = 'directory';
      state.entity = entity;
      state.search = '';
      state.cursor = null;
      state.cursorStack = [];
      state.clientId = '';
      state.areaId = '';
      renderWorkspace();
      await loadDirectory();
      document.querySelector('#sidebar').classList.remove('is-open');
    });
    nav.append(button);
  }
  if (state.profile?.permissionCodes?.includes('finance.manage')) {
    const inventoryButton = document.createElement('button');
    inventoryButton.type = 'button';
    inventoryButton.className = 'nav-button' + (state.section === 'inventory' ? ' is-active' : '');
    inventoryButton.innerHTML = '<span class="nav-glyph"></span><span></span>';
    inventoryButton.querySelector('.nav-glyph').textContent = 'م';
    inventoryButton.querySelector('span:last-child').textContent = 'المخزون والعُهد';
    inventoryButton.addEventListener('click', async () => {
      state.section = 'inventory';
      renderNavigation();
      renderInventoryConsole();
      await loadInventoryOverview();
      document.querySelector('#sidebar').classList.remove('is-open');
    });
    nav.append(inventoryButton);
  }
  if (state.profile?.permissionCodes?.includes('maintenance.manage')) {
    for (const [section, glyph, label] of [
      ['reports', 'ت', 'تقارير الصيانة'],
      ['gps', 'خ', 'GPS والمسارات']
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'nav-button' + (state.section === section ? ' is-active' : '');
      button.innerHTML = '<span class="nav-glyph"></span><span></span>';
      button.querySelector('.nav-glyph').textContent = glyph;
      button.querySelector('span:last-child').textContent = label;
      button.addEventListener('click', () => {
        state.section = section;
        state.reportPreview = null;
        state.gpsRouteProposal = null;
        renderWorkspace();
        document.querySelector('#sidebar').classList.remove('is-open');
      });
      nav.append(button);
    }
  }
  const v3Sections = [
    ['overview', 'ل', 'لوحة القيادة', true],
    ['quotations', 'ع', 'عروض الأسعار', state.profile?.permissionCodes?.includes('finance.manage') || state.profile?.permissionCodes?.includes('users.manage')],
    ['invoices', 'ف', 'المبيعات والفواتير', state.profile?.permissionCodes?.includes('finance.manage') || state.profile?.permissionCodes?.includes('users.manage')],
    ['payroll', 'ر', 'الرواتب والسُلف', state.profile?.permissionCodes?.includes('payroll.manage') || state.profile?.permissionCodes?.includes('users.manage')],
    ['treasury', 'خ', 'الخزنة والمالية', state.profile?.permissionCodes?.includes('finance.manage') || state.profile?.permissionCodes?.includes('users.manage')],
    ['workshop', 'و', 'أوامر الورشة', state.profile?.permissionCodes?.includes('workshop.production') || state.profile?.permissionCodes?.includes('users.manage') || state.profile?.permissionCodes?.includes('finance.manage')],
    ['health', 'ص', 'صحة النظام', state.profile?.permissionCodes?.includes('users.manage') || state.profile?.permissionCodes?.includes('diagnostics.read')]
  ];
  for (const [section, glyph, label, allowed] of v3Sections) {
    if (!allowed) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-button' + (state.section === section ? ' is-active' : '');
    button.innerHTML = '<span class="nav-glyph"></span><span></span>';
    button.querySelector('.nav-glyph').textContent = glyph;
    button.querySelector('span:last-child').textContent = label;
    button.addEventListener('click', () => {
      state.section = section;
      renderWorkspace();
      document.querySelector('#sidebar')?.classList.remove('is-open');
    });
    nav.append(button);
  }
    if (state.profile?.permissionCodes?.includes('users.manage') || state.profile?.permissionCodes?.includes('diagnostics.read')) {
    const accessButton = document.createElement('button');
    accessButton.type = 'button';
    accessButton.className = 'nav-button' + (state.section === 'admin' ? ' is-active' : '');
    accessButton.innerHTML = '<span class="nav-glyph"></span><span></span>';
    accessButton.querySelector('.nav-glyph').textContent = 'ح';
    accessButton.querySelector('span:last-child').textContent = 'الحسابات والأجهزة';
    accessButton.addEventListener('click', () => enterAdminView('users'));
    nav.append(accessButton);
  }
}

async function enterAdminView(tab = 'users') {
  state.section = 'admin';
  state.adminTab = tab;
  state.adminCursor = null;
  state.adminCursorStack = [];
  renderNavigation();
  renderAdminConsole();
  await loadAdminRecords();
}

async function renderMaintenanceReports() {
  const content = document.querySelector('.content');
  if (!content) return;
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = `
    <section class="page-heading"><div><p class="eyebrow">صيانة CIB</p><h1 id="page-title">تقارير الصيانة الشهرية</h1><p id="page-subtitle">راجع كروت الشهر وأنشئ نسخة تقرير ثابتة قابلة للمراجعة.</p></div></section>
    <section class="filter-panel report-filters" aria-label="اختيار الشهر والعميل">
      <label class="filter-field"><span>عميل التقرير</span><select id="report-client" class="toolbar-control"></select></label>
      <label class="filter-field"><span>الشهر</span><input id="report-month" class="toolbar-control" type="text" inputmode="numeric" dir="ltr" lang="ar-EG" pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="مثال 2026-12" autocomplete="off" required></label>
      <label class="filter-field"><span>نوع التقرير</span><select id="report-kind" class="toolbar-control"><option value="pdf">نسخة PDF</option><option value="powerpoint">نسخة PowerPoint</option></select></label>
      <button id="report-load" class="button button-quiet" type="button">عرض الإصدارات</button>
      <button id="report-create" class="button button-primary" type="button" disabled>إنشاء مسودة</button>
    </section>
    <p class="console-disclaimer">التنزيل بيُنشئ ملفًا من النسخة المحفوظة، وبيتأكد من صلاحية الصور المختارة وقت التصدير.</p>
    <section id="report-editor" class="table-card report-editor" aria-live="polite"></section>
    <section id="report-results" class="table-card" aria-live="polite"></section>
    <section id="report-preview" class="table-card report-preview" aria-live="polite" hidden></section>`;
  updateBreadcrumb('تقارير الصيانة');
  let clients = [];
  const clientSelect = document.querySelector('#report-client');
  const reportMonthInput = document.querySelector('#report-month');
  clientSelect.append(new Option('اختر عميل CIB', ''));
  reportMonthInput.value = state.reportMonth;
  document.querySelector('#report-kind').value = state.reportKind;
  clientSelect.addEventListener('change', () => { state.reportClientId = clientSelect.value; loadMaintenanceReports().catch(showConsoleError); loadReportCandidates().catch(showConsoleError); });
  reportMonthInput.addEventListener('input', (event) => {
    event.currentTarget.value = normalizeLocalizedDigits(event.currentTarget.value);
  });
  reportMonthInput.addEventListener('change', (event) => {
    state.reportMonth = normalizeLocalizedDigits(event.currentTarget.value).trim();
    event.currentTarget.value = state.reportMonth;
    loadMaintenanceReports().catch(showConsoleError);
    loadReportCandidates().catch(showConsoleError);
  });
  document.querySelector('#report-kind').addEventListener('change', (event) => {
    state.reportKind = event.currentTarget.value;
    loadMaintenanceReports().catch(showConsoleError);
    loadReportCandidates().catch(showConsoleError);
  });
  document.querySelector('#report-load').addEventListener('click', () => loadMaintenanceReports().catch(showConsoleError));
  document.querySelector('#report-create').addEventListener('click', () => createMaintenanceReportDraft().catch(showConsoleError));
  try {
    const result = await apiRequest('/api/v3/maintenance/reports/clients');
    if (!document.querySelector('#report-client')) return;
    state.reportClients = Array.isArray(result.clients) ? result.clients : [];
    clients = state.reportClients;
    for (const client of clients) clientSelect.append(new Option(`${client.code} · ${client.name}`, client.id));
    if (!state.reportClientId || !clients.some((client) => client.id === state.reportClientId)) state.reportClientId = clients[0]?.id ?? '';
    clientSelect.value = state.reportClientId;
  } catch (error) {
    renderConsoleError('#report-results', error);
    return;
  }
  if (!clients.length) {
    renderConsoleMessage('#report-editor', 'لا يوجد عميل CIB نشط في دليل V3 المحلي.');
    renderConsoleMessage('#report-results', 'لا يوجد عميل CIB نشط في دليل V3 المحلي.');
    return;
  }
  await Promise.all([loadMaintenanceReports(), loadReportCandidates()]);
}

async function loadReportCandidates() {
  const editor = document.querySelector('#report-editor');
  if (!editor) return;
  if (!state.reportClientId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(state.reportMonth)) {
    renderConsoleMessage('#report-editor', 'اختار عميل CIB وشهر صالح علشان تظهر اختيارات التقرير.');
    return;
  }
  editor.innerHTML = '<div class="loading-state"><span class="spinner" aria-hidden="true"></span><span>جاري تحميل الزيارات والاختيارات المؤهلة…</span></div>';
  const createButton = document.querySelector('#report-create'); if (createButton) createButton.disabled = true;
  const requestId = ++state.reportCandidateRequest;
  const query = new URLSearchParams({ clientId: state.reportClientId, month: state.reportMonth });
  try {
    const candidates = await apiRequest('/api/v3/maintenance/reports/candidates?' + query);
    if (requestId !== state.reportCandidateRequest || !document.querySelector('#report-editor')) return;
    state.reportCandidates = candidates;
    if (createButton) createButton.disabled = !Array.isArray(candidates.cards) || candidates.cards.length === 0;
    renderReportCandidates();
  } catch (error) {
    if (requestId !== state.reportCandidateRequest) return;
    renderConsoleError('#report-editor', error);
  }
}

function renderReportCandidates() {
  const editor = document.querySelector('#report-editor');
  if (!editor) return;
  state.reportPhotoObserver?.disconnect();
  state.reportPhotoObserver = null;
  for (const url of state.reportPhotoUrls) URL.revokeObjectURL(url);
  state.reportPhotoUrls.clear();
  if ('IntersectionObserver' in window) {
    state.reportPhotoObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        state.reportPhotoObserver?.unobserve(entry.target);
        startReportPhotoPreview(entry.target);
      }
    }, { rootMargin: '160px' });
  }
  editor.replaceChildren();
  const candidates = state.reportCandidates;
  const header = document.createElement('div'); header.className = 'table-head';
  const title = document.createElement('div'); title.className = 'table-title'; title.textContent = `محتوى ${candidates?.client?.name ?? 'التقرير'}`;
  const caption = document.createElement('div'); caption.className = 'table-caption'; caption.textContent = `${candidates?.cards?.length ?? 0} كارت · اختار الصور والأسباب والإجراءات يدويًا`;
  header.append(title, caption); editor.append(header);
  const cards = Array.isArray(candidates?.cards) ? candidates.cards : [];
  if (!cards.length) { renderConsoleMessage('#report-editor', 'مفيش كروت صيانة مسجلة للشهر ده.'); return; }
  const list = document.createElement('div'); list.className = 'report-candidate-list';
  for (const card of cards) {
    const group = document.createElement('article'); group.className = 'report-candidate-card';
    const heading = document.createElement('div'); heading.className = 'report-candidate-heading';
    const name = document.createElement('strong'); name.textContent = `${card.machineCode} · ${card.machineName || 'ماكينة'}`;
    const meta = document.createElement('span'); meta.textContent = `${card.areaName} · ${card.visits.length} زيارة`;
    heading.append(name, meta); group.append(heading);
    const available = [
      ...card.photos.map((photo) => ({ kind: 'photo', item: photo, label: `${photo.role === 'before' ? 'قبل' : 'بعد'} · ${photo.displayName} · ${formatBytes(photo.byteSize)}` })),
      ...card.reasons.map((reason) => ({ kind: 'reason', item: reason, label: `${reason.label} · ${formatDateTime(card.visits.find((visit) => visit.visitId === reason.sourceVisitId)?.startedAt)}` })),
      ...card.actions.map((action) => ({ kind: 'action', item: action, label: `${action.label} · ${formatDateTime(card.visits.find((visit) => visit.visitId === action.sourceVisitId)?.startedAt)}` }))
    ];
    if (state.reportKind === 'pdf') {
      available.push(...(card.internalNotes ?? []).map((note) => ({
        kind: 'internal_note', item: note,
        label: `${note.machineCode} · ${String(note.text || note.followUps?.map((item) => item.text).join('، ') || 'متابعة داخلية').slice(0, 180)}`
      })));
    }
    if (!available.length) { const empty = document.createElement('p'); empty.className = 'report-candidate-empty'; empty.textContent = card.visits.length ? 'لا توجد صور مقبولة أو أسباب وإجراءات مسجلة للاختيار.' : 'لا توجد زيارة أو اختيارات مؤهلة.'; group.append(empty); }
    for (const candidate of available) group.append(makeReportCandidateControl(card, candidate.kind, candidate.item, candidate.label));
    list.append(group);
  }
  editor.append(list);
}

function makeReportCandidateControl(card, kind, item, labelText) {
  const label = document.createElement('label'); label.className = `report-candidate-option is-${kind.replace('_', '-')}`;
  const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.dataset.kind = kind;
  checkbox.dataset.cardId = card.cardId;
  if (kind === 'photo') {
    checkbox.dataset.fileId = item.fileId; checkbox.dataset.sourceType = item.sourceType; checkbox.dataset.sourceId = item.sourceId;
    checkbox.disabled = true;
  } else if (kind === 'reason') {
    checkbox.dataset.reasonVersionId = item.reasonVersionId; checkbox.dataset.sourceVisitId = item.sourceVisitId;
  } else if (kind === 'internal_note') {
    checkbox.dataset.sourceVisitId = item.sourceVisitId;
    checkbox.disabled = true;
  } else {
    checkbox.dataset.actionTypeId = item.actionTypeId; checkbox.dataset.sourceVisitId = item.sourceVisitId;
  }
  const text = document.createElement('span'); text.textContent = `${kind === 'photo' ? 'صورة' : kind === 'reason' ? 'سبب' : kind === 'internal_note' ? 'ملاحظة داخلية بعد مراجعة الصور' : 'إجراء'} · ${labelText}`;
  label.append(checkbox, text);
  if (kind === 'photo') {
    const preview = document.createElement('img');
    preview.className = 'report-photo-thumb'; preview.alt = `معاينة ${item.role === 'before' ? 'صورة قبل الصيانة' : 'صورة بعد الصيانة'}`;
    preview.loading = 'lazy'; preview.dataset.fileId = item.fileId; preview.dataset.sourceType = item.sourceType; preview.dataset.sourceId = item.sourceId;
    const previewStatus = document.createElement('small'); previewStatus.className = 'report-photo-preview-status'; previewStatus.textContent = 'جاري انتظار معاينة الصورة…';
    label.append(preview, previewStatus);
    checkbox.addEventListener('change', () => updateReportInternalNoteAvailability(card.cardId));
    if (state.reportPhotoObserver) state.reportPhotoObserver.observe(preview);
    else startReportPhotoPreview(preview);
  }
  return label;
}

function updateReportInternalNoteAvailability(cardId) {
  const photos = [...document.querySelectorAll('#report-editor input[type="checkbox"][data-kind="photo"]')]
    .filter((input) => input.dataset.cardId === cardId && input.checked);
  const reviewed = photos.length > 0 && photos.every((input) => input.closest('label')?.querySelector('.report-photo-thumb')?.dataset.previewReady === 'true');
  for (const note of document.querySelectorAll('#report-editor input[type="checkbox"][data-kind="internal_note"]')) {
    if (note.dataset.cardId !== cardId) continue;
    if (!reviewed) note.checked = false;
    note.disabled = !reviewed;
  }
}

function startReportPhotoPreview(image) {
  if (image.dataset.loading === 'true' || image.dataset.previewReady === 'true') return;
  image.dataset.loading = 'true';
  const checkbox = image.closest('label')?.querySelector('input[type="checkbox"]');
  const status = image.closest('label')?.querySelector('.report-photo-preview-status');
  const query = new URLSearchParams({ clientId: state.reportClientId, month: state.reportMonth,
    fileId: image.dataset.fileId, sourceType: image.dataset.sourceType, sourceId: image.dataset.sourceId });
  const headers = new Headers();
  if (state.token) headers.set('authorization', `Bearer ${state.token}`);
  fetch('/api/v3/maintenance/reports/photo-preview?' + query, { headers, cache: 'no-store' }).then(async (response) => {
    if (!response.ok) {
      let message = 'تعذرت معاينة الصورة، والاختيار متوقف.';
      try { message = (await response.json())?.error?.message || message; } catch {}
      throw new Error(message);
    }
    const mime = response.headers.get('content-type')?.split(';', 1)[0];
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) throw new Error('صيغة الصورة غير مدعومة للمعاينة.');
    const url = URL.createObjectURL(await response.blob());
    if (!image.isConnected) { URL.revokeObjectURL(url); return; }
    state.reportPhotoUrls.add(url);
    image.onload = () => { image.dataset.previewReady = 'true'; if (checkbox) checkbox.disabled = false; if (status) status.textContent = 'عاين الصورة قبل إضافتها للتقرير.'; updateReportInternalNoteAvailability(checkbox?.dataset.cardId); };
    image.onerror = () => {
      if (checkbox) { checkbox.checked = false; checkbox.disabled = true; }
      if (status) status.textContent = 'فشل عرض الصورة؛ الاختيار متوقف.';
      updateReportInternalNoteAvailability(checkbox?.dataset.cardId);
    };
    image.src = url;
  }).catch((error) => {
    if (status && status.isConnected) status.textContent = error.message || 'تعذرت معاينة الصورة، والاختيار متوقف.';
    if (checkbox) checkbox.disabled = true;
  }).finally(() => { image.dataset.loading = 'false'; });
}

async function loadMaintenanceReports() {
  const results = document.querySelector('#report-results');
  if (!results) return;
  if (!state.reportClientId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(state.reportMonth)) {
    renderConsoleMessage('#report-results', 'اختار عميل CIB وشهر صالح الأول.');
    return;
  }
  results.innerHTML = '<div class="loading-state"><span class="spinner" aria-hidden="true"></span><span>جاري تحميل إصدارات الشهر…</span></div>';
  const requestId = ++state.reportListRequest;
  const query = new URLSearchParams({ clientId: state.reportClientId, month: state.reportMonth, reportKind: state.reportKind });
  try {
    const data = await apiRequest('/api/v3/maintenance/reports?' + query);
    if (requestId !== state.reportListRequest || !document.querySelector('#report-results')) return;
    state.reportVersions = Array.isArray(data.reports) ? data.reports : [];
    renderMaintenanceReportVersions();
  } catch (error) {
    if (requestId !== state.reportListRequest) return;
    renderConsoleError('#report-results', error);
  }
}

function renderMaintenanceReportVersions() {
  const results = document.querySelector('#report-results');
  if (!results) return;
  results.replaceChildren();
  const header = document.createElement('div');
  header.className = 'table-head';
  const title = document.createElement('div'); title.className = 'table-title'; title.textContent = `إصدارات ${state.reportMonth}`;
  const caption = document.createElement('div'); caption.className = 'table-caption';
  caption.textContent = state.reportVersions.length ? `${state.reportVersions.length} نسخة محفوظة` : 'لا توجد نسخ محفوظة لهذا النوع من التقرير.';
  header.append(title, caption); results.append(header);
  if (!state.reportVersions.length) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    const box = document.createElement('div'); const mark = document.createElement('div'); mark.className = 'empty-mark'; mark.textContent = 'ت';
    const heading = document.createElement('h3'); heading.textContent = 'لسه مفيش نسخة للشهر';
    const note = document.createElement('p'); note.textContent = 'إنشاء المسودة يحفظ snapshot ثابتًا من كروت الشهر والزيارات.';
    box.append(mark, heading, note); empty.append(box); results.append(empty); return;
  }
  const list = document.createElement('div'); list.className = 'console-list';
  for (const report of state.reportVersions) {
    const row = document.createElement('article'); row.className = 'console-row';
    const details = document.createElement('div');
    const heading = document.createElement('strong'); heading.textContent = `إصدار ${report.version} · ${report.reportKind === 'pdf' ? 'PDF' : 'PowerPoint'}`;
    const meta = document.createElement('p'); meta.textContent = `الحالة: ${report.status === 'draft' ? 'مسودة' : report.status} · ${formatDateTime(report.createdAt)} · التصدير عند الطلب`;
    details.append(heading, meta);
    const open = document.createElement('button'); open.type = 'button'; open.className = 'button button-quiet'; open.textContent = 'معاينة البيانات';
    open.addEventListener('click', () => openMaintenanceReport(report.reportVersionId).catch(showConsoleError));
    const download = document.createElement('button'); download.type = 'button'; download.className = 'button button-primary'; download.textContent = `تنزيل ${report.reportKind === 'pdf' ? 'PDF' : 'PowerPoint'}`;
    download.addEventListener('click', () => downloadMaintenanceReport(report).catch(showConsoleError));
    row.append(details, open, download); list.append(row);
  }
  results.append(list);
}

async function createMaintenanceReportDraft() {
  if (!state.reportClientId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(state.reportMonth)) {
    showToast('اختار عميل CIB وشهر صالح الأول.', true); return;
  }
  const button = document.querySelector('#report-create');
  button.disabled = true;
  try {
    const selections = collectReportSelections();
    const result = await apiRequest('/api/v3/maintenance/reports', {
      method: 'POST', body: JSON.stringify({
        operationId: crypto.randomUUID(), clientId: state.reportClientId, month: state.reportMonth,
        reportKind: state.reportKind, ...selections
      })
    });
    state.reportPreview = result;
    await loadMaintenanceReports();
    renderMaintenanceReportPreview(result);
    showToast(result.duplicate ? 'المسودة موجودة بالفعل.' : 'اتحفظت نسخة التقرير كمسودة snapshot.');
  } finally {
    if (document.body.contains(button)) button.disabled = false;
  }
}

function collectReportSelections() {
  const photos = []; const reasons = []; const actions = []; const internalNotes = [];
  const positions = new Map();
  const nextPosition = (kind, cardId) => {
    const key = `${kind}:${cardId}`;
    const position = positions.get(key) ?? 0;
    positions.set(key, position + 1);
    return position;
  };
  for (const checkbox of document.querySelectorAll('#report-editor input[type="checkbox"]:checked')) {
    const kind = checkbox.dataset.kind; const cardId = checkbox.dataset.cardId;
    const displayPosition = nextPosition(kind, cardId);
    if (kind === 'photo') photos.push({ fileId: checkbox.dataset.fileId, sourceType: checkbox.dataset.sourceType,
      sourceId: checkbox.dataset.sourceId, displayPosition });
    else if (kind === 'reason') reasons.push({ reasonVersionId: checkbox.dataset.reasonVersionId, cardId,
      sourceVisitId: checkbox.dataset.sourceVisitId, displayPosition });
    else if (kind === 'internal_note') internalNotes.push({ sourceVisitId: checkbox.dataset.sourceVisitId, displayPosition });
    else if (kind === 'action') actions.push({ actionTypeId: checkbox.dataset.actionTypeId, cardId,
      sourceVisitId: checkbox.dataset.sourceVisitId, displayPosition });
  }
  return { selectedPhotos: photos, selectedReasons: reasons, selectedActions: actions, selectedInternalNotes: internalNotes };
}

async function openMaintenanceReport(reportVersionId) {
  const result = await apiRequest(`/api/v3/maintenance/reports/${encodeURIComponent(reportVersionId)}`);
  state.reportPreview = result;
  renderMaintenanceReportPreview(result);
}

async function downloadMaintenanceReport(report) {
  const format = report.reportKind;
  const extension = format === 'pdf' ? 'pdf' : 'pptx';
  const contentType = format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const headers = new Headers();
  if (state.token) headers.set('authorization', `Bearer ${state.token}`);
  const response = await fetch(`/api/v3/maintenance/reports/${encodeURIComponent(report.reportVersionId)}/export?format=${encodeURIComponent(format)}`, {
    method: 'GET', headers, cache: 'no-store'
  });
  if (!response.ok) {
    let message = 'تعذر تنزيل ملف التقرير.';
    try { message = (await response.json())?.error?.message || message; } catch {}
    throw new Error(message);
  }
  if (response.headers.get('content-type')?.split(';', 1)[0] !== contentType) throw new Error('صيغة الملف الراجع مش مطابقة لنوع التقرير.');
  const blob = await response.blob();
  if (!blob.size) throw new Error('ملف التقرير الناتج فاضي.');
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `MADAR-V3-${report.month}-v${report.version}.${extension}`;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
  showToast(`بدأ تنزيل ${extension === 'pdf' ? 'PDF' : 'PowerPoint'}.`);
}

function renderMaintenanceReportPreview(report) {
  const panel = document.querySelector('#report-preview');
  if (!panel) return;
  panel.hidden = false; panel.replaceChildren();
  const snapshot = report.snapshot;
  const data = report.reportKind === 'powerpoint' ? snapshot?.powerpointSnapshot : snapshot?.pdfSnapshot;
  const header = document.createElement('div'); header.className = 'table-head';
  const heading = document.createElement('div'); heading.className = 'table-title';
  heading.textContent = `${report.reportKind === 'pdf' ? 'PDF' : 'PowerPoint'} · ${report.month} · إصدار ${report.version}`;
  const status = document.createElement('div'); status.className = 'table-caption';
  status.textContent = `الحالة ${report.status} · الملف بيتولد عند الطلب من النسخة المحفوظة`;
  const download = document.createElement('button'); download.type = 'button'; download.className = 'button button-primary';
  download.textContent = `تنزيل ${report.reportKind === 'pdf' ? 'PDF' : 'PowerPoint'}`;
  download.addEventListener('click', () => downloadMaintenanceReport(report).catch(showConsoleError));
  header.append(heading, status, download); panel.append(header);
  if (!data) { const note = document.createElement('p'); note.textContent = 'محتوى النسخة غير متاح.'; panel.append(note); return; }
  const summary = document.createElement('p'); summary.className = 'report-summary';
  summary.textContent = `${data.client?.name ?? 'عميل'} · ${data.month} · ${data.counts?.areas ?? 0} منطقة · ${data.counts?.cards ?? 0} كارت · ${data.counts?.visits ?? 0} زيارة · ${data.counts?.photos ?? 0} صورة مختارة`;
  panel.append(summary);
  const areas = Array.isArray(data.areas) ? data.areas : [];
  for (const area of areas) {
    const section = document.createElement('section'); section.className = 'report-area';
    const areaTitle = document.createElement('h3'); areaTitle.textContent = area.areaName || 'منطقة بدون اسم'; section.append(areaTitle);
    const cards = Array.isArray(area.cards) ? area.cards : [];
    for (const card of cards.slice(0, 60)) {
      const item = document.createElement('article'); item.className = 'report-card';
      const title = document.createElement('strong'); title.textContent = `${card.machineCode ?? 'بدون كود'} · ${card.machineName ?? 'ماكينة'}`;
      item.append(title);
      const visits = Array.isArray(card.visits) ? card.visits : [];
      const visitText = document.createElement('p');
      visitText.textContent = visits.length ? visits.map((visit) => `${visit.outcome} · ${visit.publicReason || 'بدون سبب عام'}`).join(' — ') : 'لا توجد زيارة مسجلة في النسخة.';
      item.append(visitText);
      const photos = Array.isArray(card.photos) ? card.photos : [];
      if (photos.length) { const photoNote = document.createElement('p'); photoNote.textContent = `${photos.length} صورة مقبولة مختارة؛ عرض الصورة غير متاح في المسودة.`; item.append(photoNote); }
      for (const publicItem of [...(card.publicReasons ?? []), ...(card.publicActions ?? [])]) {
        const line = document.createElement('p'); line.textContent = publicItem.label; item.append(line);
      }
      section.append(item);
    }
    if (cards.length > 60) { const note = document.createElement('p'); note.textContent = `المعاينة تعرض أول 60 من ${cards.length} كارتًا في المنطقة.`; section.append(note); }
    panel.append(section);
  }
  const internalNotes = Array.isArray(data.internalNotes) ? data.internalNotes : [];
  if (report.reportKind === 'pdf' && internalNotes.length) {
    const notes = document.createElement('details'); notes.className = 'report-internal-notes';
    const summaryNode = document.createElement('summary'); summaryNode.textContent = `ملاحظات داخلية للأدمن (${internalNotes.length})`;
    notes.append(summaryNode);
    for (const note of internalNotes.slice(0, 100)) { const line = document.createElement('p'); line.textContent = `${note.machineCode ?? ''} · ${note.text ?? note.followUpText ?? note.text ?? ''}`; notes.append(line); }
    panel.append(notes);
  }
}

function renderGpsConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = `
    <section class="page-heading"><div><p class="eyebrow">دوام المندوب</p><h1 id="page-title">GPS والمسارات</h1><p id="page-subtitle">استعرض الجلسات والنقاط والفجوات، ثم اطلب ترتيبًا تقريبيًا للكروت المفتوحة.</p></div></section>
    <form id="gps-filter" class="filter-panel gps-filters">
      <label class="filter-field"><span>تاريخ الخدمة</span><input id="gps-date" class="toolbar-control" type="text" inputmode="numeric" dir="ltr" lang="ar-EG" pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}" placeholder="مثال 2026-12-14" autocomplete="off" required></label>
      <label class="filter-field gps-employee-filter"><span>رقم الموظف (اختياري)</span><input id="gps-employee" class="toolbar-control" type="text" inputmode="text" maxlength="36" placeholder="معرّف الموظف"></label>
      <button class="button button-primary" type="submit">عرض الجلسات</button>
    </form>
    <p class="console-disclaimer">المسار خط بين نقاط GPS في V3 فقط، بدون خريطة شوارع. المسافة المعروضة تقدير خط مستقيم وليست مسافة قيادة؛ الجلسات الفارغة أو الفجوات لا تُعامل كتوقف مؤكد.</p>
    <section id="gps-results" class="table-card" aria-live="polite"></section>`;
  updateBreadcrumb('GPS والمسارات');
  document.querySelector('#gps-date').value = state.gpsServiceDate;
  document.querySelector('#gps-date').addEventListener('input', (event) => {
    event.currentTarget.value = normalizeLocalizedDigits(event.currentTarget.value);
  });
  document.querySelector('#gps-employee').value = state.gpsEmployeeId;
  document.querySelector('#gps-filter').addEventListener('submit', (event) => {
    event.preventDefault();
    state.gpsServiceDate = document.querySelector('#gps-date').value;
    state.gpsEmployeeId = document.querySelector('#gps-employee').value.trim();
    state.gpsRouteProposal = null;
    loadGpsPlayback().catch((error) => renderConsoleError('#gps-results', error));
  });
  if (state.gpsPlayback?.serviceDate === state.gpsServiceDate) renderGpsSessions();
  else loadGpsPlayback().catch((error) => renderConsoleError('#gps-results', error));
}

async function loadGpsPlayback() {
  const results = document.querySelector('#gps-results');
  if (!results) return;
  if (!isValidIsoDate(state.gpsServiceDate)) { renderConsoleMessage('#gps-results', 'اكتب تاريخ خدمة صالح بصيغة سنة-شهر-يوم.'); return; }
  results.innerHTML = '<div class="loading-state"><span class="spinner" aria-hidden="true"></span><span>جاري تحميل جلسات GPS…</span></div>';
  const query = new URLSearchParams({ serviceDate: state.gpsServiceDate });
  if (state.gpsEmployeeId) query.set('employeeId', state.gpsEmployeeId);
  state.gpsPlayback = await apiRequest('/api/v3/admin/gps/duty-sessions?' + query);
  if (!state.gpsPlayback.sessions.some((session) => session.dutySessionId === state.gpsSessionId)) {
    state.gpsSessionId = state.gpsPlayback.sessions[0]?.dutySessionId ?? '';
  }
  state.gpsRouteProposal = null;
  renderGpsSessions();
}

function renderGpsSessions() {
  const results = document.querySelector('#gps-results');
  if (!results) return;
  results.replaceChildren();
  const header = document.createElement('div'); header.className = 'table-head';
  const title = document.createElement('div'); title.className = 'table-title'; title.textContent = `جلسات ${state.gpsServiceDate}`;
  const sessions = state.gpsPlayback?.sessions ?? [];
  const caption = document.createElement('div'); caption.className = 'table-caption'; caption.textContent = `${sessions.length} جلسة في النتيجة`;
  header.append(title, caption); results.append(header);
  if (!sessions.length) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    const box = document.createElement('div'); const mark = document.createElement('div'); mark.className = 'empty-mark'; mark.textContent = 'GPS';
    const heading = document.createElement('h3'); heading.textContent = 'مفيش جلسات في التاريخ ده';
    const note = document.createElement('p'); note.textContent = 'التتبع الفعلي من تطبيق Android لسه غير متاح في نسخة V3 الحالية.';
    box.append(mark, heading, note); empty.append(box); results.append(empty); return;
  }
  const list = document.createElement('div'); list.className = 'console-list gps-session-list';
  for (const session of sessions) {
    const row = document.createElement('article'); row.className = 'console-row gps-session' + (session.dutySessionId === state.gpsSessionId ? ' is-selected' : '');
    const details = document.createElement('div');
    const heading = document.createElement('strong'); heading.textContent = `${session.employee?.code ?? ''} · ${session.employee?.name ?? 'مندوب'}`;
    const meta = document.createElement('p'); meta.textContent = `${gpsStateLabel(session.trackingState)} · ${session.points.length} نقطة · ${formatDuration(session.startedAt, session.endedAt)}`;
    const distance = document.createElement('p'); distance.textContent = `تقدير خط مستقيم: ${formatDistance(session.estimatedDistanceMeters)} · ${session.gaps.length} فجوة تتبع`;
    details.append(heading, meta, distance);
    const choose = document.createElement('button'); choose.type = 'button'; choose.className = 'button button-quiet'; choose.textContent = session.dutySessionId === state.gpsSessionId ? 'محدد' : 'عرض المسار';
    choose.addEventListener('click', () => { state.gpsSessionId = session.dutySessionId; state.gpsRouteProposal = null; renderGpsSessions(); });
    row.append(details, choose); list.append(row);
  }
  results.append(list);
  const selected = sessions.find((session) => session.dutySessionId === state.gpsSessionId);
  if (!selected) return;
  results.append(renderGpsTrack(selected));
  const routeBox = document.createElement('section'); routeBox.className = 'route-proposal';
  const routeButton = document.createElement('button'); routeButton.type = 'button'; routeButton.className = 'button button-primary';
  routeButton.textContent = 'اقتراح ترتيب للكروت المفتوحة'; routeButton.addEventListener('click', () => loadGpsRouteProposal(selected.dutySessionId).catch((error) => showToast(error.message, true)));
  routeBox.append(routeButton);
  const routeNote = document.createElement('p'); routeNote.className = 'console-disclaimer'; routeNote.textContent = 'الاقتراح لا يغيّر التكليف أو الترتيب المحفوظ.'; routeBox.append(routeNote);
  if (state.gpsRouteProposal?.dutySessionId === selected.dutySessionId) routeBox.append(renderGpsRouteProposal(state.gpsRouteProposal));
  results.append(routeBox);
}

function renderGpsTrack(session) {
  const section = document.createElement('section'); section.className = 'gps-track-panel';
  const heading = document.createElement('h2'); heading.textContent = 'خط الحركة المسجل'; section.append(heading);
  const note = document.createElement('p'); note.textContent = 'عرض إحداثيات على مساحة نسبية؛ لا تظهر خريطة جغرافية أو طرق. تُجمع نقاط تذبذب الوقوف الأقل من 12 مترًا للعرض فقط، ولا تتغير بيانات المصدر.'; section.append(note);
  if (!session.points.length) { const empty = document.createElement('p'); empty.textContent = 'لا توجد نقاط GPS مقبولة في الجلسة.'; section.append(empty); return section; }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 640 240'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'مسار نسبي لنقاط GPS المسجلة');
  svg.classList.add('gps-track');
  const sourcePoints = session.points.filter((point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude));
  const chunks = splitGpsTrackSegments(sourcePoints).map((segment) => collapseStationaryGpsJitter(segment, 12));
  const points = chunks.flat();
  if (!points.length) { const empty = document.createElement('p'); empty.textContent = 'لا توجد إحداثيات صالحة للعرض.'; section.append(empty); return section; }
  const minLat = Math.min(...points.map((point) => point.latitude)); const maxLat = Math.max(...points.map((point) => point.latitude));
  const minLon = Math.min(...points.map((point) => point.longitude)); const maxLon = Math.max(...points.map((point) => point.longitude));
  const latSpan = maxLat - minLat || 0.00001; const lonSpan = maxLon - minLon || 0.00001;
  const project = (point) => ({ x: 24 + ((point.longitude - minLon) / lonSpan) * 592, y: 20 + ((maxLat - point.latitude) / latSpan) * 200 });
  for (const group of chunks) {
    const stride = Math.max(1, Math.ceil(group.length / 240));
    const selected = group.filter((_, index) => index % stride === 0 || index === group.length - 1);
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', selected.map((point, index) => { const p = project(point); return `${index ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`; }).join(' '));
    path.setAttribute('class', 'gps-track-line'); svg.append(path);
  }
  for (const point of [points[0], points.at(-1)]) {
    const p = project(point); const circle = document.createElementNS(svg.namespaceURI, 'circle');
    circle.setAttribute('cx', p.x.toFixed(1)); circle.setAttribute('cy', p.y.toFixed(1)); circle.setAttribute('r', '6');
    circle.setAttribute('class', point === points[0] ? 'gps-track-start' : 'gps-track-end'); svg.append(circle);
  }
  section.append(svg);
  if (session.gaps.length) { const gap = document.createElement('p'); gap.className = 'gps-gap-note'; gap.textContent = `الفجوات: ${session.gaps.map((item) => formatDuration(item.from, item.to)).join(' · ')}`; section.append(gap); }
  return section;
}

async function loadGpsRouteProposal(dutySessionId) {
  const query = new URLSearchParams({ dutySessionId });
  state.gpsRouteProposal = await apiRequest('/api/v3/admin/gps/routes/propose?' + query);
  renderGpsSessions();
}

function renderGpsRouteProposal(proposal) {
  const panel = document.createElement('section'); panel.className = 'route-results';
  const heading = document.createElement('h2'); heading.textContent = 'ترتيب مقترح · معاينة فقط'; panel.append(heading);
  const note = document.createElement('p'); note.textContent = `طريقة الترتيب: ${proposal.routeMethod === 'nearest_site_by_haversine' ? 'أقرب موقع بخط مستقيم' : 'ترتيب أبجدي لعدم توافر نقطة بداية'}. لا يتم تعديل التكليف.`; panel.append(note);
  const stops = Array.isArray(proposal.stops) ? proposal.stops : [];
  if (!stops.length) { const empty = document.createElement('p'); empty.textContent = 'لا توجد كروت مفتوحة قابلة للاقتراح.'; panel.append(empty); }
  for (const [index, stop] of stops.entries()) {
    const item = document.createElement('article'); item.className = 'route-stop';
    const name = document.createElement('strong'); name.textContent = `${index + 1}. ${stop.siteName || stop.machineCode || 'موقع بلا اسم'}`; item.append(name);
    const machineNames = (stop.machines ?? []).map((machine) => machine.machineCode).join('، ');
    const meta = document.createElement('p'); meta.textContent = `${machineNames || 'ماكينة'} · ${stop.machines?.length ?? 0} كارت`; item.append(meta); panel.append(item);
  }
  const unplaced = Array.isArray(proposal.unplaced) ? proposal.unplaced : [];
  if (unplaced.length) { const note = document.createElement('p'); note.textContent = `كروت بلا إحداثيات موثوقة: ${unplaced.map((item) => item.machineCode).join('، ')}`; panel.append(note); }
  return panel;
}

function updateBreadcrumb(sectionLabel) {
  const breadcrumb = document.querySelector('#breadcrumbs');
  if (breadcrumb) { breadcrumb.replaceChildren(document.createTextNode('الصيانة ')); const divider = document.createElement('span'); divider.setAttribute('aria-hidden', 'true'); divider.textContent = '/'; const current = document.createElement('strong'); current.textContent = sectionLabel; breadcrumb.append(divider, document.createTextNode(' '), current); }
}

function renderConsoleMessage(selector, message) {
  const target = document.querySelector(selector); if (!target) return;
  target.replaceChildren(); const node = document.createElement('p'); node.className = 'empty-state'; node.textContent = message; target.append(node);
}

function renderConsoleError(selector, error) {
  const target = document.querySelector(selector); if (!target) { showToast(error.message, true); return; }
  target.replaceChildren(); const box = document.createElement('div'); box.className = 'empty-state';
  const heading = document.createElement('h3'); heading.textContent = 'تعذر تحميل البيانات';
  const message = document.createElement('p'); message.textContent = error.message; box.append(heading, message); target.append(box);
}

function showConsoleError(error) { showToast(error.message, true); }
function gpsStateLabel(value) { return ({ no_points: 'بدون نقاط', signal_gap: 'فجوة إشارة', points_available: 'نقاط متاحة', closed: 'منتهية' })[value] ?? 'حالة غير معروفة'; }
function formatDistance(meters) { return Number.isFinite(meters) ? meters >= 1000 ? `${(meters / 1000).toFixed(1)} كم` : `${meters} م` : 'غير متاح'; }
function formatDateTime(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? 'تاريخ غير متاح' : date.toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' }); }
function formatBytes(value) { return Number.isFinite(value) ? value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(1)} م.ب` : `${Math.max(1, Math.round(value / 1024))} ك.ب` : 'حجم غير متاح'; }
function formatDuration(start, end) {
  if (!start || !end) return start ? 'الجلسة مفتوحة' : 'الوقت غير متاح';
  const seconds = Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 1000));
  const hours = Math.floor(seconds / 3600); const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours} س ${minutes} د`;
}

function renderAdminConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  content.innerHTML = '<section class="page-heading"><div><p class="eyebrow">إدارة الوصول</p><h1 id="page-title"></h1><p id="page-subtitle"></p></div><button id="create-button" class="button button-primary"><span aria-hidden="true">＋</span> <span id="create-button-label">إضافة حساب</span></button></section><div id="admin-tabs" class="admin-tabs" role="tablist" aria-label="لوحة الإدارة"></div><section id="admin-filters" class="filter-panel" aria-label="تصفية"></section><section id="results" class="table-card" aria-live="polite"></section>';
  const isUsers = state.adminTab === 'users';
  const isDevices = state.adminTab === 'devices';
  const isConflicts = state.adminTab === 'conflicts';
  const isAudit = state.adminTab === 'audit';
  const isApprovals = state.adminTab === 'approvals';
  const isDiagnostics = state.adminTab === 'diagnostics';
  const isReleases = state.adminTab === 'releases';
  const titleText = isUsers ? 'الحسابات' : isDevices ? 'الأجهزة' : isConflicts ? 'تعارضات المزامنة' : isApprovals ? 'اعتمادات العمليات' : isDiagnostics ? 'تقارير التشخيص' : isReleases ? 'سجل الإصدارات' : 'سجل النشاط';
  document.querySelector('#page-title').textContent = titleText;
  document.querySelector('#page-subtitle').textContent = isUsers
    ? 'ثلاثة أدوار ثابتة، وربط منفصل بسجل الموظف والتطبيقات المسموحة.'
    : isDevices ? 'راجع الأجهزة ووافق على طلب جديد أو اسحب اعتمادًا قائمًا.'
      : isConflicts ? 'راجع اختلافات التعديلات المتزامنة وسجّل قرارًا وسببًا لكل تعارض.'
        : isApprovals ? 'راجع العمليات المعلّقة ووافق عليها أو ارفضها بسبب موثق.'
          : isDiagnostics ? 'استورد ملفًا منقحًا يدويًا، تابع حالته، وسجّل ملخص الحل في سجل النشاط.'
            : isReleases ? 'سجّل حزم الإصدارات وبصماتها وأهداف المنصات، واتحكم في إتاحتها للاختبار فقط.'
              : 'راجع تغييرات MADAR V3 المسجلة مع إخفاء بيانات الدخول وتقليل البيانات الكبيرة.';
  document.querySelector('#breadcrumbs').innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>' + titleText + '</strong>';
  const create = document.querySelector('#create-button');
  create.hidden = !(isUsers || isReleases);
  const createLabel = document.querySelector('#create-button-label');
  if (createLabel) createLabel.textContent = isReleases ? 'إضافة إصدار' : 'إضافة حساب';
  create.addEventListener('click', () => {
    if (isReleases) openAdminReleaseDialog();
    else openAdminUserDialog();
  });
  const tabs = document.querySelector('#admin-tabs');
  const tabItems = [['users', 'الحسابات'], ['devices', 'الأجهزة']];
  if (state.profile?.permissionCodes?.includes('conflicts.manage')) tabItems.push(['conflicts', 'التعارضات']);
  if (state.profile?.permissionCodes?.includes('approvals.manage')) tabItems.push(['approvals', 'الاعتمادات']);
  if (state.profile?.permissionCodes?.includes('diagnostics.read')) tabItems.push(['diagnostics', 'تقارير التشخيص']);
  if (state.profile?.permissionCodes?.includes('devices.manage')) tabItems.push(['releases', 'الإصدارات']);
  if (state.profile?.permissionCodes?.includes('audit.read')) tabItems.push(['audit', 'سجل النشاط']);
  for (const [tab, label] of tabItems) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'admin-tab' + (state.adminTab === tab ? ' is-active' : '');
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(state.adminTab === tab));
    button.textContent = label;
    button.addEventListener('click', () => {
      state.adminTab = tab; state.adminCursor = null; state.adminCursorStack = [];
      renderAdminConsole(); loadAdminRecords();
    });
    tabs.append(button);
  }
  const filterPanel = document.querySelector('#admin-filters');
  const searchLabel = document.createElement('label');
  searchLabel.className = 'filter-field search-field';
  const caption = document.createElement('span');
  caption.textContent = isUsers ? 'بحث باسم الدخول' : 'فلترة الأجهزة';
  const search = document.createElement('input');
  search.id = 'admin-search';
  search.className = 'toolbar-control';
  search.type = 'search';
  search.placeholder = isUsers ? 'اكتب اسم المستخدم' : 'رقم أو نوع التطبيق';
  search.setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  searchLabel.append(caption, search);
  if (isUsers) filterPanel.append(searchLabel);
  if (isUsers) {
    const roleLabel = document.createElement('label');
    roleLabel.className = 'filter-field';
    const roleCaption = document.createElement('span'); roleCaption.textContent = 'الدور';
    const role = document.createElement('select'); role.id = 'admin-role-filter'; role.className = 'toolbar-control';
    role.append(new Option('كل الأدوار', ''));
    role.append(new Option('أدمن', 'admin'), new Option('الورشة', 'operations'), new Option('مندوب', 'rep'));
    roleLabel.append(roleCaption, role); filterPanel.append(roleLabel);
    role.addEventListener('change', () => { state.adminRole = role.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords(); });
  } else if (isDevices) {
    const statusLabel = document.createElement('label');
    statusLabel.className = 'filter-field';
    const statusCaption = document.createElement('span'); statusCaption.textContent = 'الحالة';
    const status = document.createElement('select'); status.id = 'admin-device-status'; status.className = 'toolbar-control';
    status.append(new Option('كل الحالات', ''), new Option('معلق', 'pending'), new Option('معتمد', 'approved'), new Option('مسحوب', 'revoked'), new Option('مرفوض', 'blocked'));
    statusLabel.append(statusCaption, status); filterPanel.append(statusLabel);
    status.addEventListener('change', () => { state.adminDeviceStatus = status.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords(); });
    const appLabel = document.createElement('label'); appLabel.className = 'filter-field';
    const appCaption = document.createElement('span'); appCaption.textContent = 'التطبيق';
    const app = document.createElement('select'); app.id = 'admin-app-filter'; app.className = 'toolbar-control';
    app.append(new Option('كل التطبيقات', ''), new Option('الويب', 'web'), new Option('Windows', 'windows'), new Option('MADAR مندوب', 'rep-android'), new Option('MADAR إدارة', 'admin-android'));
    app.value = state.adminAppCode; appLabel.append(appCaption, app); filterPanel.append(appLabel);
    app.addEventListener('change', () => { state.adminAppCode = app.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords(); });
  } else if (isConflicts) {
    const stateLabel = document.createElement('label'); stateLabel.className = 'filter-field';
    const stateCaption = document.createElement('span'); stateCaption.textContent = 'الحالة';
    const status = document.createElement('select'); status.id = 'admin-conflict-state'; status.className = 'toolbar-control';
    status.append(new Option('مفتوح', 'pending'), new Option('كل القرارات', 'all'),
      new Option('اعتماد الحالي', 'accepted_current'), new Option('اعتماد المقترح', 'accepted_proposed'),
      new Option('مدمج', 'merged'), new Option('مرفوض', 'rejected'));
    status.value = state.adminConflictState;
    stateLabel.append(stateCaption, status); filterPanel.append(stateLabel);
    status.addEventListener('change', () => {
      state.adminConflictState = status.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
  } else if (isDiagnostics) {
    const statusLabel = document.createElement('label'); statusLabel.className = 'filter-field';
    const statusCaption = document.createElement('span'); statusCaption.textContent = 'الحالة';
    const status = document.createElement('select'); status.id = 'admin-diagnostic-status'; status.className = 'toolbar-control';
    status.append(new Option('جديدة', 'new'), new Option('قيد المراجعة', 'reviewing'),
      new Option('تم الحل', 'resolved'), new Option('مؤرشفة', 'archived'), new Option('كل الحالات', 'all'));
    status.value = state.adminDiagnosticStatus;
    statusLabel.append(statusCaption, status); filterPanel.append(statusLabel);
    status.addEventListener('change', () => {
      state.adminDiagnosticStatus = status.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
    const appLabel = document.createElement('label'); appLabel.className = 'filter-field';
    const appCaption = document.createElement('span'); appCaption.textContent = 'التطبيق';
    const app = document.createElement('select'); app.id = 'admin-diagnostic-app'; app.className = 'toolbar-control';
    app.append(new Option('كل التطبيقات', 'all'), new Option('الويب', 'web'), new Option('Windows', 'windows'),
      new Option('MADAR مندوب', 'rep-android'), new Option('MADAR إدارة', 'admin-android'));
    app.value = state.adminDiagnosticAppCode;
    appLabel.append(appCaption, app); filterPanel.append(appLabel);
    app.addEventListener('change', () => {
      state.adminDiagnosticAppCode = app.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
    renderDiagnosticImportControls(filterPanel);
  } else if (isReleases) {
    const statusLabel = document.createElement('label'); statusLabel.className = 'filter-field';
    const statusCaption = document.createElement('span'); statusCaption.textContent = 'الحالة';
    const status = document.createElement('select'); status.id = 'admin-release-status'; status.className = 'toolbar-control';
    status.append(new Option('كل الحالات', 'all'), new Option('مسودة', 'draft'),
      new Option('متاح للاختبار', 'test_available'), new Option('مسحوب', 'withdrawn'), new Option('مستبدل', 'superseded'));
    status.value = state.adminReleaseStatus;
    statusLabel.append(statusCaption, status); filterPanel.append(statusLabel);
    status.addEventListener('change', () => {
      state.adminReleaseStatus = status.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
    const appLabel = document.createElement('label'); appLabel.className = 'filter-field';
    const appCaption = document.createElement('span'); appCaption.textContent = 'التطبيق';
    const app = document.createElement('select'); app.id = 'admin-release-app'; app.className = 'toolbar-control';
    app.append(new Option('كل التطبيقات', 'all'), new Option('الويب', 'web'), new Option('Windows', 'windows'),
      new Option('MADAR مندوب', 'rep-android'), new Option('MADAR إدارة', 'admin-android'));
    app.value = state.adminReleaseAppCode;
    appLabel.append(appCaption, app); filterPanel.append(appLabel);
    app.addEventListener('change', () => {
      state.adminReleaseAppCode = app.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
  } else if (isAudit) {
    const entityLabel = document.createElement('label'); entityLabel.className = 'filter-field';
    const entityCaption = document.createElement('span'); entityCaption.textContent = 'نوع السجل';
    const entity = document.createElement('select'); entity.id = 'admin-audit-entity'; entity.className = 'toolbar-control';
    entity.append(new Option('كل الأنواع', ''), new Option('ماكينة', 'machine'), new Option('زيارة صيانة', 'maintenance_visit'),
      new Option('كارت صيانة', 'maintenance_card'), new Option('حساب', 'user'), new Option('جهاز', 'device'),
      new Option('ملف', 'file'), new Option('دفعة مالية', 'treasury_entry'), new Option('كشف راتب', 'payroll_run'),
      new Option('تقرير تشخيص', 'diagnostic'), new Option('إصدار', 'release'));
    entity.value = state.adminAuditEntityType;
    entityLabel.append(entityCaption, entity); filterPanel.append(entityLabel);
    entity.addEventListener('change', () => {
      state.adminAuditEntityType = entity.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
  } else if (isApprovals) {
    const stateLabel = document.createElement('label'); stateLabel.className = 'filter-field';
    const stateCaption = document.createElement('span'); stateCaption.textContent = 'الحالة';
    const status = document.createElement('select'); status.id = 'admin-approval-state'; status.className = 'toolbar-control';
    status.append(new Option('معلّق', 'pending'), new Option('كل القرارات', 'all'), new Option('موافق عليه', 'approved'), new Option('مرفوض', 'rejected'), new Option('قديم', 'stale'));
    status.value = state.adminApprovalState;
    stateLabel.append(stateCaption, status); filterPanel.append(stateLabel);
    status.addEventListener('change', () => {
      state.adminApprovalState = status.value; state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords();
    });
  }
  let timer;
  search.value = state.adminSearch ?? '';
  search.addEventListener('input', () => {
    state.adminSearch = search.value;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { state.adminCursor = null; state.adminCursorStack = []; loadAdminRecords(); }, 240);
  });
}

function renderDiagnosticImportControls(panel) {
  if (!state.profile?.permissionCodes?.includes('diagnostics.manage')) return;
  const input = document.createElement('input');
  input.id = 'admin-diagnostic-import-file';
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.hidden = true;
  const choose = document.createElement('button');
  choose.type = 'button';
  choose.className = 'button button-quiet';
  choose.textContent = 'اختيار ملف JSON منقح';
  const submit = document.createElement('button');
  submit.type = 'button';
  submit.className = 'button button-primary';
  submit.textContent = 'استيراد إلى سجل V3';
  submit.disabled = true;
  const status = document.createElement('span');
  status.className = 'muted';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  panel.append(input, choose, submit, status);
  let report = null;
  choose.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    report = null;
    submit.disabled = true;
    status.textContent = '';
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 256 * 1024 || !file.name.toLowerCase().endsWith('.json')) {
      input.value = '';
      status.textContent = 'اختار ملف JSON لا يتجاوز 256 كيلوبايت.';
      return;
    }
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid report');
      report = parsed;
      submit.disabled = false;
      const app = report.application?.code || 'غير محدد';
      const reportId = report.reportId || 'غير متاح';
      status.textContent = 'تم اختيار ' + file.name + ' · التطبيق: ' + app + ' · معرّف التقرير: ' + reportId + '. راجع أن الملف صادر من شاشة المعاينة.';
    } catch {
      input.value = '';
      status.textContent = 'محتوى الملف مش JSON صالح.';
    }
  });
  submit.addEventListener('click', async () => {
    if (!report || !window.confirm('هيتراجع الملف ويتحفظ تقرير التشخيص المنقح داخل قاعدة V3 المحلية. متابعة؟')) return;
    submit.disabled = true;
    status.textContent = 'جاري فحص التقرير وحفظه في سجل V3…';
    try {
      const result = await apiRequest('/api/v3/admin/diagnostics/import', {
        method: 'POST', body: JSON.stringify({ report })
      });
      report = null;
      input.value = '';
      status.textContent = result.duplicate ? 'التقرير موجود بالفعل؛ ما اتعملش سجل مكرر.' : 'تم استيراد التقرير. غيّر حالته من البطاقة وسجّل ملخص الحل.';
      showToast(result.duplicate ? 'التقرير موجود بالفعل.' : 'تم استيراد تقرير التشخيص.');
      await loadAdminRecords();
    } catch (error) {
      status.textContent = error.message;
      submit.disabled = false;
    }
  });
}

async function loadAdminRecords() {
  const results = document.querySelector('#results');
  if (!results || state.section !== 'admin') return;
  results.innerHTML = '<div class="loading-state"><span class="spinner" aria-hidden="true"></span><span>جاري تحميل بيانات الإدارة…</span></div>';
  const query = new URLSearchParams({ limit: state.adminTab === 'audit' ? '20' : '50' });
  if (state.adminCursor) query.set('cursor', state.adminCursor);
  if (state.adminTab === 'users' && state.adminSearch?.trim()) query.set('search', state.adminSearch.trim());
  if (state.adminTab === 'devices' && state.adminAppCode) query.set('appCode', state.adminAppCode);
  if (state.adminTab === 'users' && state.adminRole) query.set('role', state.adminRole);
  if (state.adminTab === 'devices' && state.adminDeviceStatus) query.set('status', state.adminDeviceStatus);
  if (state.adminTab === 'conflicts' && state.adminConflictState !== 'all') query.set('state', state.adminConflictState);
  if (state.adminTab === 'approvals' && state.adminApprovalState !== 'all') query.set('state', state.adminApprovalState);
  if (state.adminTab === 'diagnostics' && state.adminDiagnosticStatus !== 'all') query.set('status', state.adminDiagnosticStatus);
  if (state.adminTab === 'diagnostics' && state.adminDiagnosticAppCode !== 'all') query.set('appCode', state.adminDiagnosticAppCode);
  if (state.adminTab === 'releases' && state.adminReleaseStatus !== 'all') query.set('status', state.adminReleaseStatus);
  if (state.adminTab === 'releases' && state.adminReleaseAppCode !== 'all') query.set('appCode', state.adminReleaseAppCode);
  if (state.adminTab === 'audit' && state.adminAuditEntityType) query.set('entityType', state.adminAuditEntityType);
  const path = state.adminTab === 'users' ? '/api/v3/admin/users?'
    : state.adminTab === 'devices' ? '/api/v3/admin/devices?'
      : state.adminTab === 'conflicts' ? '/api/v3/admin/conflicts?'
        : state.adminTab === 'approvals' ? '/api/v3/admin/approvals?'
          : state.adminTab === 'diagnostics' ? '/api/v3/admin/diagnostics?'
            : state.adminTab === 'releases' ? '/api/v3/admin/releases?' : '/api/v3/admin/audit?';
  try {
    const page = await apiRequest(path + query);
    state.adminPage = { ...page, hasMore: page.hasMore ?? Boolean(page.nextCursor),
      users: page.users ?? [], devices: page.devices ?? [], conflicts: page.conflicts ?? [], approvals: page.approvals ?? [],
      diagnostics: page.diagnostics ?? [], releases: page.releases ?? [], events: page.events ?? [] };
    renderAdminResults();
  } catch (error) {
    results.replaceChildren();
    const box = document.createElement('div'); box.className = 'empty-state';
    const inner = document.createElement('div');
    const mark = document.createElement('div'); mark.className = 'empty-mark'; mark.textContent = '!';
    const title = document.createElement('h3'); title.textContent = 'تعذر تحميل بيانات الإدارة';
    const message = document.createElement('p'); message.textContent = error.message;
    inner.append(mark, title, message); box.append(inner); results.append(box);
  }
}

function renderAdminResults() {
  const results = document.querySelector('#results');
  const page = state.adminPage;
  if (!results || !page) return;
  results.replaceChildren();
  const isDiagnostics = state.adminTab === 'diagnostics';
  const isReleases = state.adminTab === 'releases';
  const items = state.adminTab === 'users' ? page.users : state.adminTab === 'devices' ? page.devices
    : state.adminTab === 'conflicts' ? page.conflicts : state.adminTab === 'approvals' ? page.approvals
      : isDiagnostics ? page.diagnostics : isReleases ? page.releases : page.events;
  const head = document.createElement('div'); head.className = 'table-head';
  const heading = document.createElement('div');
  const title = document.createElement('div'); title.className = 'table-title';
  title.textContent = state.adminTab === 'users' ? 'حسابات V3' : state.adminTab === 'devices' ? 'الأجهزة المسجلة'
    : state.adminTab === 'conflicts' ? 'تعارضات المزامنة' : state.adminTab === 'approvals' ? 'اعتمادات العمليات'
      : isDiagnostics ? 'تقارير التشخيص' : isReleases ? 'سجل إصدارات V3' : 'سجل نشاط V3';
  const caption = document.createElement('div'); caption.className = 'table-caption'; caption.textContent = items.length ? 'يعرض ' + items.length + ' سجل في الصفحة' : 'لا توجد سجلات مطابقة.';
  heading.append(title, caption); head.append(heading);
  const badge = document.createElement('span'); badge.className = 'heading-kicker'; badge.innerHTML = '<b>V3</b> صلاحيات خادمية'; head.append(badge);
  results.append(head);
  if (items.length && state.adminTab === 'conflicts') {
    const list = document.createElement('div'); list.className = 'conflict-list';
    for (const item of items) list.append(renderAdminConflictRow(item));
    results.append(list);
  } else if (items.length && state.adminTab === 'audit') {
    const list = document.createElement('div'); list.className = 'audit-list';
    for (const item of items) list.append(renderAdminAuditEvent(item));
    results.append(list);
  } else if (items.length && state.adminTab === 'approvals') {
    const list = document.createElement('div'); list.className = 'conflict-list';
    for (const item of items) list.append(renderAdminApprovalRow(item));
    results.append(list);
  } else if (items.length && isDiagnostics) {
    const list = document.createElement('div'); list.className = 'conflict-list';
    for (const item of items) list.append(renderAdminDiagnosticRow(item));
    results.append(list);
  } else if (items.length && isReleases) {
    const list = document.createElement('div'); list.className = 'conflict-list';
    for (const item of items) list.append(renderAdminReleaseRow(item));
    results.append(list);
  } else if (items.length) {
    const wrap = document.createElement('div'); wrap.className = 'table-scroll';
    const table = document.createElement('table'); const thead = document.createElement('thead'); const trHead = document.createElement('tr');
    const headings = state.adminTab === 'users'
      ? ['اسم الدخول', 'الموظف', 'الدور', 'التطبيقات', 'الحالة', 'آخر دخول', 'إجراء']
      : ['المستخدم', 'التطبيق', 'المنصة', 'الحالة', 'تاريخ التسجيل', 'إجراء'];
    for (const text of headings) { const th = document.createElement('th'); th.textContent = text; trHead.append(th); }
    thead.append(trHead); table.append(thead);
    const tbody = document.createElement('tbody');
    for (const item of items) tbody.append(state.adminTab === 'users' ? renderAdminUserRow(item) : renderAdminDeviceRow(item));
    table.append(tbody); wrap.append(table); results.append(wrap);
  } else {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    const inner = document.createElement('div'); const mark = document.createElement('div'); mark.className = 'empty-mark'; mark.textContent = '＋';
    const title = document.createElement('h3'); title.textContent = state.adminTab === 'users' ? 'مفيش حسابات مطابقة' : state.adminTab === 'devices' ? 'مفيش أجهزة مسجلة' : state.adminTab === 'conflicts' ? 'مفيش تعارضات للحالة دي' : state.adminTab === 'approvals' ? 'مفيش عمليات للحالة دي' : isDiagnostics ? 'مفيش تقارير تشخيص مطابقة' : isReleases ? 'مفيش إصدارات مطابقة' : 'مفيش نشاط مسجل';
    const message = document.createElement('p'); message.textContent = state.adminTab === 'users' ? 'أنشئ حسابًا واربطه بالدور والتطبيق المسموح.' : state.adminTab === 'devices' ? 'طلبات الأجهزة هتظهر هنا بعد أول محاولة دخول.' : state.adminTab === 'conflicts' ? 'التعارضات الجديدة هتظهر هنا بعد مزامنة عملية متضاربة.' : state.adminTab === 'approvals' ? 'العمليات المحتاجة مراجعة أدمن هتظهر هنا بعد المزامنة.' : isDiagnostics ? 'استورد ملف التشخيص المنقح الذي حفظه التطبيق بعد المراجعة.' : isReleases ? 'سجّل مسودة إصدار ببصمة الملف وأهداف المنصات قبل إتاحتها للاختبار.' : 'الأوامر والتغييرات المسجلة في V3 هتظهر هنا.';
    inner.append(mark, title, message); empty.append(inner); results.append(empty);
  }
  const pagination = document.createElement('div'); pagination.className = 'pagination';
  const note = document.createElement('span'); note.textContent = 'الصفحات مرتبة بمؤشر ثابت من قاعدة V3.';
  const buttons = document.createElement('div'); buttons.className = 'pagination-actions';
  const previous = document.createElement('button'); previous.type = 'button'; previous.className = 'button button-quiet'; previous.textContent = 'السابق';
  previous.disabled = state.adminCursorStack.length === 0;
  previous.addEventListener('click', () => { state.adminCursor = state.adminCursorStack.pop() ?? null; loadAdminRecords(); });
  const next = document.createElement('button'); next.type = 'button'; next.className = 'button button-quiet'; next.textContent = 'التالي';
  next.disabled = !page.hasMore || !page.nextCursor;
  next.addEventListener('click', () => { state.adminCursorStack.push(state.adminCursor); state.adminCursor = page.nextCursor; loadAdminRecords(); });
  buttons.append(previous, next); pagination.append(note, buttons); results.append(pagination);
}

function cellText(text, secondary = '') {
  const cell = document.createElement('td');
  const main = document.createElement('div'); main.className = 'record-primary'; main.textContent = text || '—'; cell.append(main);
  if (secondary) { const sub = document.createElement('div'); sub.className = 'record-secondary'; sub.textContent = secondary; cell.append(sub); }
  return cell;
}

function renderAdminUserRow(user) {
  const row = document.createElement('tr');
  const assignment = user.assignments.map((item) => (item.role === 'operations' ? 'الورشة' : item.role === 'rep' ? 'مندوب' : 'أدمن') + ' · ' + item.appCode).join('، ');
  row.append(cellText(user.login), cellText(user.employeeName, user.employeeCode || (user.employeeId ? user.employeeId : 'غير مرتبط')), cellText(user.roleLabel.join('، '), assignment), cellText(user.apps.join('، ')), cellText(user.status === 'active' ? 'نشط' : user.status === 'disabled' ? 'موقوف' : 'مقفل'), cellText(user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString('ar-EG') : 'لم يسجل دخول'));
  const actions = document.createElement('td'); const button = document.createElement('button');
  button.type = 'button'; button.className = 'row-action'; button.textContent = user.status === 'active' ? 'إيقاف' : 'تفعيل';
  button.disabled = user.id === state.profile?.userId && user.status !== 'disabled';
  button.addEventListener('click', () => openAdminUserStatusDialog(user, user.status === 'active' ? 'disabled' : 'active'));
  actions.append(button); row.append(actions); return row;
}

function renderAdminDeviceRow(device) {
  const row = document.createElement('tr');
  const labels = { 'rep-android': 'MADAR مندوب', 'admin-android': 'MADAR إدارة', web: 'الويب', windows: 'Windows' };
  const states = { pending: 'معلق', approved: 'معتمد', revoked: 'مسحوب', blocked: 'مرفوض' };
  row.append(cellText(device.login, device.ownerUserId), cellText(labels[device.appCode] ?? device.appCode), cellText(device.platform), cellText(states[device.status] ?? device.status), cellText(new Date(device.createdAt).toLocaleString('ar-EG')));
  const actions = document.createElement('td'); const group = document.createElement('div'); group.className = 'row-actions';
  const decisions = device.status === 'pending' ? [['approved', 'اعتماد'], ['rejected', 'رفض']] : device.status === 'approved' ? [['revoked', 'سحب الاعتماد']] : [];
  for (const [decision, label] of decisions) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'row-action'; button.textContent = label;
    button.addEventListener('click', () => openAdminDeviceDecisionDialog(device, decision));
    group.append(button);
  }
  if (!decisions.length) group.textContent = '—';
  actions.append(group); row.append(actions); return row;
}

function conflictValueLabel(conflict, value) {
  if (!value) return 'غير متاح';
  if (conflict.command === 'directory.machine.code.change') return value.code || 'غير متاح';
  if (conflict.command === 'directory.machine.site.change') {
    if (!value.siteId) return 'بدون موقع';
    const site = state.sites.find((item) => item.id === value.siteId);
    return site ? [site.clientCode, site.areaName, site.name].filter(Boolean).join(' · ') : 'موقع ' + value.siteId;
  }
  return 'محتاج مراجعة متخصصة';
}

function renderAdminConflictRow(conflict) {
  const card = document.createElement('article'); card.className = 'conflict-card';
  const heading = document.createElement('div'); heading.className = 'conflict-card-head';
  const title = document.createElement('h3');
  title.textContent = conflict.command === 'directory.machine.code.change' ? 'تغيير كود ماكينة'
    : conflict.command === 'directory.machine.site.change' ? 'تغيير موقع ماكينة' : 'عملية متعارضة';
  const statusLabels = { pending: 'مفتوح', accepted_current: 'اعتماد الحالي', accepted_proposed: 'اعتماد المقترح', merged: 'مدمج', rejected: 'مرفوض' };
  const status = document.createElement('span'); status.className = 'conflict-state' + (conflict.state === 'pending' ? ' is-pending' : '');
  status.textContent = statusLabels[conflict.state] ?? conflict.state;
  heading.append(title, status); card.append(heading);

  const meta = document.createElement('p'); meta.className = 'conflict-meta';
  meta.textContent = `${conflict.actorLogin || 'حساب غير معروف'} · ${conflict.appCode || 'تطبيق غير معروف'} · ${new Date(conflict.occurredAt).toLocaleString('ar-EG')} · ${conflict.entityId}`;
  card.append(meta);

  const values = document.createElement('div'); values.className = 'conflict-values';
  for (const [label, value] of [['القيمة الحالية', conflictValueLabel(conflict, conflict.currentValue)], ['القيمة المقترحة', conflictValueLabel(conflict, conflict.proposedValue)]]) {
    const item = document.createElement('div'); item.className = 'conflict-value';
    const caption = document.createElement('span'); caption.textContent = label;
    const text = document.createElement('strong'); text.textContent = value;
    item.append(caption, text); values.append(item);
  }
  card.append(values);
  if (conflict.reason) { const reason = document.createElement('p'); reason.className = 'conflict-reason'; reason.textContent = 'سبب المندوب: ' + conflict.reason; card.append(reason); }
  if (conflict.decisionReason) { const reason = document.createElement('p'); reason.className = 'conflict-reason'; reason.textContent = 'سبب القرار: ' + conflict.decisionReason; card.append(reason); }
  if (conflict.state === 'pending') {
    const actions = document.createElement('div'); actions.className = 'row-actions conflict-actions';
    const decisions = [['accepted_current', 'اعتماد الحالي']];
    if (conflict.reviewable) decisions.push(['accepted_proposed', 'اعتماد المقترح'], ['merged', 'دمج يدوي']);
    decisions.push(['rejected', 'رفض العملية']);
    for (const [decision, label] of decisions) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'row-action'; button.textContent = label;
      button.addEventListener('click', () => openAdminConflictDecisionDialog(conflict, decision));
      actions.append(button);
    }
    card.append(actions);
  }
  return card;
}

function renderAdminDiagnosticRow(item) {
  const card = document.createElement('article');
  card.className = 'conflict-card';
  const head = document.createElement('div'); head.className = 'conflict-card-head';
  const title = document.createElement('h3');
  const appName = item.appCode === 'rep-android' ? 'MADAR مندوب' : item.appCode === 'admin-android' ? 'MADAR إدارة' : item.appCode;
  const categoryName = ({ connection: 'اتصال', login: 'دخول', sync: 'مزامنة', storage: 'تخزين', queue: 'الطابور', interface: 'واجهة', other: 'أخرى' })[item.category] || item.category;
  title.textContent = appName + ' · ' + item.report.incident.errorCode;
  const statusBadge = document.createElement('span'); statusBadge.className = 'conflict-state' + (item.status === 'new' ? ' is-pending' : '');
  statusBadge.textContent = ({ new: 'جديد', reviewing: 'قيد المراجعة', resolved: 'تم الحل', archived: 'مؤرشف' })[item.status] || item.status;
  head.append(title, statusBadge); card.append(head);
  const meta = document.createElement('p'); meta.className = 'conflict-meta';
  meta.textContent = 'التصنيف: ' + categoryName + ' · الجهاز: ' + item.report.device.platform + ' / ' + item.report.device.architecture
    + ' · الإصدار: ' + item.report.application.version + ' · وقت التقرير: ' + new Date(item.report.generatedAt).toLocaleString('ar-EG');
  card.append(meta);
  if (item.report.incident.description) {
    const description = document.createElement('p'); description.className = 'conflict-reason';
    description.textContent = item.report.incident.description;
    card.append(description);
  }
  const counts = document.createElement('p'); counts.className = 'conflict-meta';
  counts.textContent = 'المعلّق: ' + (item.report.sync.pendingOperations ?? 'غير متاح')
    + ' · المسودات: ' + (item.report.sync.localDrafts ?? 'غير متاح')
    + ' · مساحة القرص المتاحة: ' + (item.report.resources.diskFreePercent === null ? 'غير متاح' : item.report.resources.diskFreePercent + '%');
  card.append(counts);
  const services = document.createElement('p'); services.className = 'conflict-meta';
  services.textContent = 'الخدمات: ' + item.report.services.map((service) => service.name + ' — ' + service.state).join('، ');
  card.append(services);
  const history = document.createElement('button'); history.type = 'button'; history.className = 'button button-quiet';
  history.textContent = 'عرض سجل التغييرات';
  history.addEventListener('click', () => {
    state.adminAuditEntityType = 'diagnostic';
    enterAdminView('audit');
  });
  card.append(history);
  if (state.profile?.permissionCodes?.includes('diagnostics.manage') && item.status !== 'archived') {
    const form = document.createElement('form'); form.className = 'conflict-actions';
    const status = document.createElement('select'); status.className = 'toolbar-control'; status.setAttribute('aria-label', 'الحالة الجديدة');
    const transitions = item.status === 'new' ? [['reviewing', 'قيد المراجعة'], ['resolved', 'تم الحل'], ['archived', 'أرشفة']]
      : item.status === 'reviewing' ? [['resolved', 'تم الحل'], ['archived', 'أرشفة']]
        : [['reviewing', 'إعادة للمراجعة'], ['archived', 'أرشفة']];
    status.append(...transitions.map(([value, label]) => new Option(label, value)));
    const note = document.createElement('textarea'); note.className = 'toolbar-control'; note.maxLength = 1000;
    note.rows = 2; note.placeholder = 'ملخص الحل أو سبب الأرشفة؛ هيتم تنقيحه وحفظه في سجل النشاط.';
    note.setAttribute('aria-label', 'ملاحظة المراجعة');
    note.required = ['resolved', 'archived'].includes(status.value);
    status.addEventListener('change', () => { note.required = ['resolved', 'archived'].includes(status.value); });
    const save = document.createElement('button'); save.type = 'submit'; save.className = 'button button-primary'; save.textContent = 'حفظ الحالة';
    form.append(status, note, save);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      save.disabled = true;
      try {
        await apiRequest('/api/v3/admin/diagnostics/' + encodeURIComponent(item.id) + '/status', {
          method: 'PATCH',
          body: JSON.stringify({ expectedStatus: item.status, status: status.value, note: note.value })
        });
        showToast('اتحدثت حالة التقرير واتسجلت في سجل النشاط.');
        await loadAdminRecords();
      } catch (error) {
        showToast(error.message, true);
        save.disabled = false;
      }
    });
    card.append(form);
  }
  return card;
}

function renderAdminReleaseRow(release) {
  const card = document.createElement('article'); card.className = 'conflict-card';
  const head = document.createElement('div'); head.className = 'conflict-card-head';
  const appNames = { web: 'الويب', windows: 'Windows', 'rep-android': 'MADAR مندوب', 'admin-android': 'MADAR إدارة' };
  const statusLabels = { draft: 'مسودة', test_available: 'متاح للاختبار', withdrawn: 'مسحوب', superseded: 'مستبدل' };
  const title = document.createElement('h3'); title.textContent = `${appNames[release.appCode] ?? release.appCode} · ${release.versionName} (#${release.versionCode})`;
  const statusBadge = document.createElement('span'); statusBadge.className = 'conflict-state' + (release.status === 'draft' ? ' is-pending' : '');
  statusBadge.textContent = statusLabels[release.status] ?? release.status;
  head.append(title, statusBadge); card.append(head);
  const meta = document.createElement('p'); meta.className = 'conflict-meta';
  meta.textContent = `مراجعة المصدر: ${release.sourceRevision} · ${release.sourceTreeDirty ? 'شجرة المصدر متسخة' : 'شجرة المصدر نظيفة'} · تاريخ التسجيل: ${new Date(release.createdAt).toLocaleString('ar-EG')}`;
  card.append(meta);
  const artifact = document.createElement('p'); artifact.className = 'conflict-meta';
  artifact.textContent = `بصمة الملف: ${release.artifactSha256}`;
  card.append(artifact);
  const signer = document.createElement('p'); signer.className = 'conflict-meta';
  signer.textContent = release.signerCertificateSha256
    ? `بصمة شهادة التوقيع: ${release.signerCertificateSha256}`
    : release.appCode === 'web' ? 'بصمة شهادة التوقيع: غير مطلوبة لتطبيق الويب' : 'بصمة شهادة التوقيع: غير مسجلة (مطلوبة قبل إتاحة الاختبار)';
  card.append(signer);
  const releaseTargets = Array.isArray(release.targets) ? release.targets : [];
  const targets = document.createElement('p'); targets.className = 'conflict-meta';
  targets.textContent = releaseTargets.length
    ? 'أهداف المنصات: ' + releaseTargets.map((target) => {
      const range = [target.minimumVersionCode !== null ? `من ${target.minimumVersionCode}` : null,
        target.maximumVersionCode !== null ? `إلى ${target.maximumVersionCode}` : null].filter(Boolean).join(' ');
      return `${target.platform} · مخطط ${target.schemaVersion}${range ? ' · ' + range : ''} · ${target.optionalUpdate ? 'تحديث اختياري' : 'تحديث إلزامي'}`;
    }).join('، ')
    : 'أهداف المنصات: غير مسجلة (مطلوبة قبل إتاحة الاختبار)';
  card.append(targets);
  const history = document.createElement('button'); history.type = 'button'; history.className = 'button button-quiet';
  history.textContent = 'عرض سجل التغييرات';
  history.addEventListener('click', () => {
    state.adminAuditEntityType = 'release';
    enterAdminView('audit');
  });
  card.append(history);
  if (state.profile?.permissionCodes?.includes('devices.manage')) {
    const transitions = release.status === 'draft'
      ? [['test_available', 'إتاحة للاختبار'], ['withdrawn', 'سحب']]
      : release.status === 'test_available' ? [['superseded', 'استبدال'], ['withdrawn', 'سحب']] : [];
    if (transitions.length) {
      const actions = document.createElement('div'); actions.className = 'row-actions conflict-actions';
      for (const [nextStatus, label] of transitions) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'row-action'; button.textContent = label;
        button.addEventListener('click', () => openAdminReleaseStatusDialog(release, nextStatus, label));
        actions.append(button);
      }
      card.append(actions);
    }
  }
  return card;
}

function openAdminReleaseStatusDialog(release, status, label) {
  const fields = [labelField('سبب نقل الحالة', 'reason', { required: true, full: true, placeholder: 'اكتب سببًا واضحًا يُحفظ في سجل النشاط' })];
  openDialog(label, fields, async (values) => {
    await apiRequest('/api/v3/admin/releases/' + encodeURIComponent(release.id) + '/status', {
      method: 'PATCH',
      body: JSON.stringify({ expectedStatus: release.status, status, reason: values.reason })
    });
  }, label);
}

function openAdminReleaseDialog() {
  const appField = labelField('التطبيق', 'appCode', {
    required: true,
    options: [
      { value: 'web', label: 'الويب' },
      { value: 'windows', label: 'Windows' },
      { value: 'rep-android', label: 'MADAR مندوب' },
      { value: 'admin-android', label: 'MADAR إدارة' }
    ]
  });
  const dirtyField = labelField('حالة شجرة المصدر', 'sourceTreeDirty', {
    required: true,
    options: [{ value: 'false', label: 'نظيفة' }, { value: 'true', label: 'متسخة' }],
    value: 'false'
  });
  const targetDirty = dirtyField.querySelector('select');
  targetDirty.value = 'false';
  const platformField = labelField('منصة هدف الإصدار (اختياري)', 'targetPlatform', {
    options: [
      { value: 'windows-x64', label: 'windows-x64' },
      { value: 'windows-arm64', label: 'windows-arm64' },
      { value: 'android-arm64-v8a', label: 'android-arm64-v8a' },
      { value: 'web', label: 'web' }
    ]
  });
  const optionalField = labelField('تحديث اختياري', 'optionalUpdate', { type: 'checkbox', full: true });
  const fields = [
    appField,
    dirtyField,
    labelField('رقم الإصدار (versionCode)', 'versionCode', { type: 'number', required: true, placeholder: 'مثال 30100' }),
    labelField('اسم الإصدار (versionName)', 'versionName', { required: true, placeholder: 'مثال 3.1.0' }),
    labelField('مراجعة المصدر', 'sourceRevision', { required: true, full: true, placeholder: 'مثال 30f1711 أو committish واضح' }),
    labelField('بصمة ملف الإصدار SHA-256', 'artifactSha256', { required: true, full: true, placeholder: '64 حرفًا صغيرًا' }),
    labelField('بصمة شهادة التوقيع SHA-256 (اختياري للويب)', 'signerCertificateSha256', { full: true, placeholder: '64 حرفًا صغيرًا' }),
    platformField,
    labelField('رقم مخطط البيانات', 'schemaVersion', { type: 'number', value: '1', placeholder: 'مثال 12' }),
    optionalField
  ];
  openDialog('إضافة إصدار جديد', fields, async (values) => {
    const body = {
      appCode: values.appCode,
      versionCode: Number(values.versionCode),
      versionName: values.versionName.trim(),
      sourceRevision: values.sourceRevision.trim(),
      sourceTreeDirty: values.sourceTreeDirty === 'true',
      artifactSha256: values.artifactSha256.trim(),
      signerCertificateSha256: values.signerCertificateSha256.trim() || null,
      targets: values.targetPlatform ? [{
        platform: values.targetPlatform,
        schemaVersion: Number(values.schemaVersion),
        optionalUpdate: Boolean(values.optionalUpdate)
      }] : []
    };
    await apiRequest('/api/v3/admin/releases', { method: 'POST', body: JSON.stringify(body) });
  }, 'حفظ مسودة الإصدار');
}

function renderAdminApprovalRow(approval) {
  const card = document.createElement('article'); card.className = 'conflict-card';
  const heading = document.createElement('div'); heading.className = 'conflict-card-head';
  const title = document.createElement('h3'); title.textContent = approval.command;
  const states = { pending: 'معلّق', approved: 'موافق عليه', rejected: 'مرفوض', stale: 'نسخة قديمة' };
  const status = document.createElement('span'); status.className = 'conflict-state' + (approval.state === 'pending' ? ' is-pending' : '');
  status.textContent = states[approval.state] ?? approval.state;
  heading.append(title, status); card.append(heading);
  const meta = document.createElement('p'); meta.className = 'conflict-meta';
  meta.textContent = `${approval.actorLogin || 'حساب غير معروف'} · ${approval.appCode} · ${approval.entityType} · ${approval.entityId}`;
  card.append(meta);
  const permission = document.createElement('p'); permission.className = 'conflict-meta';
  permission.textContent = `الصلاحية المطلوبة: ${approval.requiredPermission} · النسخة: ${approval.expectedVersion ?? 'غير محددة'}`;
  card.append(permission);
  if (approval.reason) { const reason = document.createElement('p'); reason.className = 'conflict-reason'; reason.textContent = 'سبب الطلب: ' + approval.reason; card.append(reason); }
  if (approval.decisionReason) { const reason = document.createElement('p'); reason.className = 'conflict-reason'; reason.textContent = 'سبب القرار: ' + approval.decisionReason; card.append(reason); }
  if (approval.state === 'pending') {
    const actions = document.createElement('div'); actions.className = 'row-actions conflict-actions';
    for (const [decision, label] of [['approved', 'موافقة'], ['rejected', 'رفض']]) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'row-action'; button.textContent = label;
      button.addEventListener('click', () => openAdminApprovalDecisionDialog(approval, decision));
      actions.append(button);
    }
    card.append(actions);
  }
  return card;
}

function renderAdminAuditEvent(event) {
  const card = document.createElement('article'); card.className = 'audit-card';
  const heading = document.createElement('div'); heading.className = 'conflict-card-head';
  const action = document.createElement('h3'); action.textContent = event.action;
  const time = document.createElement('time'); time.className = 'conflict-state';
  time.dateTime = event.occurredAt; time.textContent = new Date(event.occurredAt).toLocaleString('ar-EG');
  heading.append(action, time); card.append(heading);
  const typeLabels = { machine: 'ماكينة', maintenance_visit: 'زيارة صيانة', maintenance_card: 'كارت صيانة', user: 'حساب', device: 'جهاز', file: 'ملف', treasury_entry: 'حركة خزنة', payroll_run: 'كشف راتب', diagnostic: 'تقرير تشخيص', release: 'إصدار' };
  const meta = document.createElement('p'); meta.className = 'conflict-meta';
  meta.textContent = `${typeLabels[event.entityType] ?? event.entityType} · ${event.entityId ?? 'بدون كيان'} · حساب ${event.actorId ?? 'غير معروف'} · جهاز ${event.deviceId ?? 'غير معروف'}`;
  card.append(meta);
  if (event.operationId) { const operation = document.createElement('p'); operation.className = 'conflict-meta'; operation.textContent = 'معرّف العملية: ' + event.operationId; card.append(operation); }
  const details = document.createElement('details'); details.className = 'audit-details';
  const summary = document.createElement('summary'); summary.textContent = 'عرض التغيير المنقّح'; details.append(summary);
  for (const [label, value] of [['قبل', event.before], ['بعد', event.after]]) {
    const section = document.createElement('div'); section.className = 'audit-data';
    const caption = document.createElement('strong'); caption.textContent = label;
    const contents = document.createElement('pre'); contents.textContent = value === null ? '—' : JSON.stringify(value, null, 2);
    section.append(caption, contents); details.append(section);
  }
  card.append(details); return card;
}

async function openAdminUserDialog() {
  let employees = [];
  try {
    const response = await apiRequest('/api/v3/admin/employees/options?limit=100');
    employees = response.employees;
  } catch (error) { showToast(error.message, true); return; }
  const roleField = labelField('الدور', 'role', {
    required: true,
    options: [{ value: 'admin', label: 'أدمن' }, { value: 'operations', label: 'الورشة' }, { value: 'rep', label: 'مندوب' }],
    value: 'admin'
  });
  const employeeField = labelField('الموظف المرتبط', 'employeeId', {
    options: optionsFrom(employees, (item) => item.employeeCode + ' · ' + item.fullName + (item.departmentName ? ' · ' + item.departmentName : '')),
    full: true
  });
  const roleSelect = roleField.querySelector('select'); const employeeSelect = employeeField.querySelector('select');
  roleSelect.addEventListener('change', () => { employeeSelect.required = roleSelect.value !== 'admin'; });
  const fields = [
    labelField('اسم الدخول', 'login', { required: true, placeholder: 'اسم فريد للحساب' }),
    roleField,
    employeeField,
    labelField('كلمة المرور الأولية', 'password', { type: 'password', required: true, full: true }),
    labelField('تأكيد كلمة المرور', 'passwordConfirmation', { type: 'password', required: true, full: true })
  ];
  openDialog('إضافة حساب جديد', fields, async (values) => {
    await apiRequest('/api/v3/admin/users', { method: 'POST', body: JSON.stringify(values) });
  }, 'إنشاء الحساب');
}

function openAdminUserStatusDialog(user, status) {
  const label = status === 'disabled' ? 'إيقاف الحساب' : 'إعادة تفعيل الحساب';
  const fields = [labelField('سبب التغيير', 'reason', { required: true, full: true, placeholder: 'اكتب سببًا واضحًا' })];
  openDialog(label, fields, async (values) => {
    await apiRequest('/api/v3/admin/users/' + user.id + '/status', {
      method: 'PATCH',
      body: JSON.stringify({ status, reason: values.reason, baseVersion: user.version })
    });
  }, label);
}

function openAdminDeviceDecisionDialog(device, decision) {
  const labels = { approved: 'اعتماد الجهاز', rejected: 'رفض الجهاز', revoked: 'سحب اعتماد الجهاز' };
  const fields = [labelField('سبب القرار', 'reason', { required: true, full: true, placeholder: 'سبب يظهر في سجل النشاط' })];
  const context = { operationId: crypto.randomUUID(), entityId: device.id, baseVersion: device.version };
  openDialog(labels[decision], fields, async (values, operationContext) => {
    await pushOperation('device.approve', 'device', { decision, reason: values.reason }, operationContext);
  }, labels[decision], context);
}

async function openAdminConflictDecisionDialog(conflict, decision) {
  const labels = { accepted_current: 'اعتماد القيمة الحالية', accepted_proposed: 'اعتماد القيمة المقترحة', merged: 'دمج يدوي', rejected: 'رفض العملية' };
  const fields = [];
  if (decision === 'merged' && conflict.command === 'directory.machine.code.change') {
    fields.push(labelField('كود الماكينة بعد الدمج', 'code', { required: true, full: true, value: conflict.proposedValue?.code ?? '' }));
  }
  if (decision === 'merged' && conflict.command === 'directory.machine.site.change') {
    if (!conflict.clientId) { showToast('تعذر تحديد عميل الماكينة لاختيار موقع آمن.', true); return; }
    let sites;
    try { sites = await readAll('sites', { clientId: conflict.clientId }); }
    catch (error) { showToast(error.message, true); return; }
    const options = [{ value: '__none__', label: 'بدون موقع' }, ...optionsFrom(sites, (item) => [item.areaName, item.name].filter(Boolean).join(' · '))];
    fields.push(labelField('الموقع بعد الدمج', 'siteId', { required: true, options, full: true, value: conflict.proposedValue?.siteId ?? '__none__' }));
  }
  fields.push(labelField('سبب القرار', 'reason', { required: true, full: true, placeholder: 'اكتب سببًا واضحًا للمراجعة' }));
  openDialog(labels[decision], fields, async (values) => {
    const body = { decision, reason: values.reason };
    if (decision === 'merged') {
      body.mergeValue = conflict.command === 'directory.machine.code.change'
        ? { code: values.code }
        : { siteId: values.siteId === '__none__' ? null : values.siteId };
    }
    await apiRequest('/api/v3/admin/conflicts/' + conflict.id + '/decision', { method: 'POST', body: JSON.stringify(body) });
  }, labels[decision]);
}

function openAdminApprovalDecisionDialog(approval, decision) {
  const label = decision === 'approved' ? 'اعتماد العملية' : 'رفض العملية';
  const fields = [labelField('سبب القرار', 'reason', { required: true, full: true, placeholder: 'اكتب سببًا واضحًا للاعتماد أو الرفض' })];
  openDialog(label, fields, async (values) => {
    await apiRequest('/api/v3/admin/approvals/' + approval.id + '/decision', {
      method: 'POST', body: JSON.stringify({ decision, reason: values.reason })
    });
  }, label);
}
const INVENTORY_TABS = [['stock', 'أرصدة المخزن'], ['custody', 'العُهد'], ['offcuts', 'بواقي الألواح'], ['movements', 'الحركات']];
const INVENTORY_ACTIONS = [
  ['create-material', 'إضافة خامة'], ['create-warehouse', 'إضافة مخزن'], ['create-offcut', 'تسجيل باقي موجود'], ['reserve-offcut', 'اقتراح وحجز باقي'], ['reference-price', 'تحديث سعر السوق'], ['calculate-price', 'حاسبة تكلفة تقديرية'], ['estimate-packaging', 'حاسبة التغليف'], ['purchase', 'شراء مخزون الصيانة'], ['workshop-purchase', 'شراء خامة للورشة'],
  ['open-account', 'فتح عهدة'], ['cash-advance', 'صرف سلفة'],
  ['cash-return', 'رد نقدية'], ['custody-settlement', 'تسوية عهدة'], ['issue-material', 'صرف مواد أو أدوات'], ['consume-material', 'تسجيل استهلاك'],
  ['return-material', 'إرجاع مواد أو أدوات']
];

function addPackagingEstimateFields(fields) {
  const note = document.createElement('div'); note.className = 'inventory-note full';
  note.textContent = 'تقدير إرشادي بالمليمتر: سعر المتر من طول الرول الصالح. اكتب تغطية الأطراف والسماح والتداخل المقاس فعليًا؛ الحاسبة لا تفترض نمط تغليف أو شد.';
  fields.push(note);
  fields.push(labelField('طول الطرد بالمليمتر', 'parcelLengthMm', { type: 'number', placeholder: 'اختياري حتى استخدام رول' }));
  fields.push(labelField('عرض الطرد بالمليمتر', 'parcelWidthMm', { type: 'number', placeholder: 'اختياري حتى استخدام رول' }));
  fields.push(labelField('ارتفاع الطرد بالمليمتر', 'parcelHeightMm', { type: 'number', placeholder: 'اختياري حتى استخدام رول' }));
  fields.push(labelField('عدد الطرود بنفس المقاس', 'parcelQuantity', { type: 'number', value: '1' }));
  for (const [prefix, title] of [['bubble', 'فقاعات'], ['stretch', 'استرتش']]) {
    const heading = document.createElement('div'); heading.className = 'inventory-note full'; heading.textContent = `رول ${title} — اترك السعر فارغًا لو مش هتستخدمه.`; fields.push(heading);
    fields.push(labelField(`سعر رول ${title} بالجنيه`, `${prefix}Price`, { placeholder: 'اختياري' }));
    fields.push(labelField(`الطول الصالح للرول ${title} بالمليمتر`, `${prefix}LengthMm`, { type: 'number', value: '100000' }));
    fields.push(labelField(`العرض الصالح للرول ${title} بالمليمتر`, `${prefix}WidthMm`, { type: 'number', value: prefix === 'bubble' ? '500' : '250' }));
    fields.push(labelField(`التداخل المقاس لرول ${title} بالمليمتر`, `${prefix}OverlapMm`, { type: 'number', value: '20' }));
    fields.push(labelField(`عدد الطبقات لرول ${title}`, `${prefix}Layers`, { type: 'number', value: prefix === 'bubble' ? '2' : '1' }));
    fields.push(labelField(`سماح إغلاق اللفة لرول ${title} بالمليمتر`, `${prefix}SeamMm`, { type: 'number', value: '0' }));
    fields.push(labelField(`تغطية الطرفين الكلية لرول ${title} بالمليمتر`, `${prefix}EndCoverageMm`, { type: 'number', value: '0' }));
    fields.push(labelField(`تكلفة يدوية بديلة لرول ${title} بالجنيه`, `${prefix}Override`, { placeholder: 'اختياري' }));
    fields.push(labelField(`سبب تعديل تكلفة ${title}`, `${prefix}OverrideReason`, { placeholder: 'مطلوب عند التعديل اليدوي', full: true }));
  }
}

function makePackagingEstimate(values) {
  const rolls = [];
  for (const [prefix, kind] of [['bubble', 'bubble'], ['stretch', 'stretch']]) {
    if (!values[`${prefix}Price`]) continue;
    const dimension = (field, allowZero = false) => {
      const value = Number(values[field]);
      if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value <= 0)) throw new Error(`راجع قيمة ${field} بالمليمتر.`);
      return value;
    };
    const roll = {
      kind,
      rollPricePiasters: currencyToPiasters(values[`${prefix}Price`], { allowZero: true }),
      usableLengthMm: dimension(`${prefix}LengthMm`),
      usableWidthMm: dimension(`${prefix}WidthMm`),
      overlapMm: dimension(`${prefix}OverlapMm`, true),
      layers: dimension(`${prefix}Layers`),
      seamAllowanceMm: dimension(`${prefix}SeamMm`, true),
      endCoverageMm: dimension(`${prefix}EndCoverageMm`, true)
    };
    if (values[`${prefix}Override`]) {
      roll.manualOverridePiasters = currencyToPiasters(values[`${prefix}Override`], { allowZero: true });
      roll.manualOverrideReason = values[`${prefix}OverrideReason`];
    } else if (values[`${prefix}OverrideReason`]) throw new Error('اكتب مبلغ التعديل اليدوي وسببه معًا.');
    rolls.push(roll);
  }
  if (!rolls.length) return null;
  const dimension = (field) => {
    const value = Number(values[field]);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('أدخل طول وعرض وارتفاع الطرد بالمليمتر.');
    return value;
  };
  const quantity = Number(values.parcelQuantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('عدد الطرود لازم يكون عددًا صحيحًا موجبًا.');
  return { rolls, parcels: [{ lengthMm: dimension('parcelLengthMm'), widthMm: dimension('parcelWidthMm'), heightMm: dimension('parcelHeightMm'), quantity }] };
}

function renderInventoryConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  content.innerHTML = `
    <section class="page-heading inventory-heading">
      <div><p class="eyebrow">إدارة المخزون</p><h1>المخزون والعُهد</h1><p>مخزن الصيانة، العُهد النقدية وعُهد المواد والأدوات.</p></div>
      <button id="inventory-refresh" class="button button-quiet" type="button">تحديث الأرصدة</button>
    </section>
    <div class="inventory-actions" aria-label="حركات المخزون والعهد"></div>
    <div id="inventory-limit-note" class="inventory-note" hidden>بعض قوائم الاختيار تجاوزت حد العرض؛ تم إيقاف تسجيل الحركات حتى لا تختار سجلًا غير ظاهر.</div>
    <div class="inventory-note">الباقي يحتفظ بالخامة والمقاس والتكلفة الدفترية. اقتراح الباقي لا يغيّر السعر، والحجز لا يتم إلا بعد موافقة الأدمن على أمر الورشة.</div>
    <div class="admin-tabs inventory-tabs" role="tablist" aria-label="أقسام المخزون"></div>
    <section id="inventory-results" class="inventory-results" aria-live="polite"></section>`;
  document.querySelector('#breadcrumbs').innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>المخزون والعُهد</strong>';
  const locked = Object.values(state.inventoryOverview?.references?.truncated ?? {}).some(Boolean);
  document.querySelector('#inventory-limit-note').hidden = !locked;
  const actions = document.querySelector('.inventory-actions');
  for (const [action, label] of INVENTORY_ACTIONS) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'button button-primary inventory-action';
    button.textContent = label; button.disabled = locked && !['create-material', 'create-warehouse'].includes(action);
    button.addEventListener('click', () => openInventoryDialog(action)); actions.append(button);
  }
  for (const [tab, label] of INVENTORY_TABS) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'admin-tab' + (state.inventoryTab === tab ? ' is-active' : '');
    button.setAttribute('role', 'tab'); button.setAttribute('aria-selected', String(state.inventoryTab === tab)); button.textContent = label;
    button.addEventListener('click', () => { state.inventoryTab = tab; renderInventoryTab(); });
    document.querySelector('.inventory-tabs').append(button);
  }
  document.querySelector('#inventory-refresh').addEventListener('click', () => loadInventoryOverview());
  renderInventoryTab();
}

async function loadInventoryOverview() {
  const results = document.querySelector('#inventory-results');
  if (results) results.innerHTML = '<div class="loading-state">جاري تحميل الأرصدة والحركات…</div>';
  try {
    state.inventoryOverview = await apiRequest('/api/v3/inventory/overview');
    renderInventoryConsole();
  } catch (error) {
    if (!results) return;
    results.replaceChildren();
    const message = document.createElement('p'); message.className = 'inline-error'; message.textContent = error.message; results.append(message);
  }
}

function inventoryCell(value) {
  const cell = document.createElement('td'); cell.textContent = value === undefined || value === null || value === '' ? '—' : String(value); return cell;
}

function inventoryTable(host, headings, rows, emptyMessage) {
  if (!rows.length) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    const copy = document.createElement('p'); copy.textContent = emptyMessage; empty.append(copy); host.append(empty); return;
  }
  const wrapper = document.createElement('div'); wrapper.className = 'table-scroll';
  const table = document.createElement('table'); const head = document.createElement('thead'); const headRow = document.createElement('tr');
  for (const heading of headings) { const cell = document.createElement('th'); cell.textContent = heading; headRow.append(cell); }
  head.append(headRow); table.append(head); const body = document.createElement('tbody');
  for (const row of rows) { const tr = document.createElement('tr'); for (const value of row) tr.append(inventoryCell(value)); body.append(tr); }
  table.append(body); wrapper.append(table); host.append(wrapper);
}

function formatPiasters(value) {
  const amount = BigInt(value ?? 0); const abs = amount < 0n ? -amount : amount;
  return `${amount < 0n ? '−' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')} ج.م`;
}

function piastersToInput(value) {
  if (value === undefined || value === null) return '';
  const amount = BigInt(value); return `${amount / 100n}.${(amount % 100n).toString().padStart(2, '0')}`;
}

function formatInventoryQuantity(value) {
  const text = String(value ?? '0');
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

function inventoryQuantityScaled4(value) {
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(String(value ?? ''));
  return match ? BigInt(match[1]) * 10_000n + BigInt((match[2] ?? '').padEnd(4, '0') || '0') : null;
}

function formatInventoryDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat('ar-EG', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Cairo' }).format(date);
}

function appendInventoryNote(host, message) {
  const note = document.createElement('p'); note.className = 'inventory-note'; note.textContent = message; host.append(note);
}

function renderInventoryTab() {
  const host = document.querySelector('#inventory-results');
  if (!host) return;
  host.replaceChildren(); const overview = state.inventoryOverview;
  if (!overview) { const loading = document.createElement('div'); loading.className = 'loading-state'; loading.textContent = 'مستنيين قراءة الأرصدة من قاعدة V3.'; host.append(loading); return; }
  document.querySelectorAll('.inventory-tabs .admin-tab').forEach((button, index) => {
    const active = INVENTORY_TABS[index][0] === state.inventoryTab;
    button.classList.toggle('is-active', active); button.setAttribute('aria-selected', String(active));
  });
  if (state.inventoryTab === 'stock') {
    const title = document.createElement('h2'); title.className = 'inventory-section-title'; title.textContent = 'مخزن الصيانة'; host.append(title);
    const stockRows = overview.stockBalances.filter((row) => row.warehouseKind === 'maintenance_stock');
    inventoryTable(host, ['كود المخزن', 'الخامة', 'الكمية', 'القيمة الدفترية'], stockRows.map((row) => [
      `${row.warehouseCode} · ${row.warehouseName}`, `${row.materialCode} · ${row.materialName}`,
      `${formatInventoryQuantity(row.quantity)} ${row.unit}`, formatPiasters(row.valuePiasters)
    ]), 'لا توجد أرصدة حالية في مخزن الصيانة.');
    if (overview.truncated.stockBalances) appendInventoryNote(host, 'نتائج أرصدة المخازن اتقصت عند 1000 صف.');
    const priceTitle = document.createElement('h2'); priceTitle.className = 'inventory-section-title'; priceTitle.textContent = 'آخر سعر شراء فعلي'; host.append(priceTitle);
    inventoryTable(host, ['الخامة', 'السعر للوحدة', 'ساري من'], overview.lastActualPrices.map((row) => [
      row.materialCode, `${formatPiasters(row.pricePiasters)} / ${row.unit}`, formatInventoryDate(row.effectiveFrom)
    ]), 'لسه مفيش أسعار شراء مسجلة.');
    const referenceTitle = document.createElement('h2'); referenceTitle.className = 'inventory-section-title'; referenceTitle.textContent = 'آخر سعر سوق مرجعي يدوي'; host.append(referenceTitle);
    inventoryTable(host, ['الخامة', 'السعر للوحدة', 'ساري من'], overview.lastReferencePrices.map((row) => [
      row.materialCode, `${formatPiasters(row.pricePiasters)} / ${row.unit}`, formatInventoryDate(row.effectiveFrom)
    ]), 'مفيش أسعار سوق مرجعية يدوية.');
    const workshopPurchasesTitle = document.createElement('h2'); workshopPurchasesTitle.className = 'inventory-section-title';
    workshopPurchasesTitle.textContent = 'مشتريات خامات الورشة من غير إضافة رصيد ألواح'; host.append(workshopPurchasesTitle);
    inventoryTable(host, ['التاريخ', 'الخامة', 'الكمية', 'المدفوع', 'السعر الفعلي للوحدة', 'المحمّل على الأوامر', 'غير الموزع'],
      (overview.workshopMaterialPurchases ?? []).map((row) => [
        formatInventoryDate(row.purchasedAt), `${row.materialCode} · ${row.materialName}`, `${formatInventoryQuantity(row.quantity)} ${row.unit}`,
        formatPiasters(row.totalPiasters), formatPiasters(row.unitCostPiasters), formatPiasters(row.allocatedPiasters), formatPiasters(row.unallocatedPiasters)
      ]), 'لا توجد مشتريات ورشة مسجلة.');
    for (const purchase of (overview.workshopMaterialPurchases ?? []).filter((row) => row.status === 'posted' && BigInt(row.unallocatedPiasters) > 0n)) {
      const card = document.createElement('div'); card.className = 'inventory-note';
      const summary = document.createElement('span'); summary.textContent = `${purchase.materialCode}: باقي ${formatPiasters(purchase.unallocatedPiasters)} غير موزع على استهلاك أمر ورشة.`;
      const allocate = document.createElement('button'); allocate.type = 'button'; allocate.className = 'button button-primary'; allocate.textContent = 'تحميل تكلفة على أمر';
      allocate.addEventListener('click', () => openInventoryDialog('allocate-workshop-cost', purchase));
      card.append(summary, allocate); host.append(card);
    }
  } else if (state.inventoryTab === 'custody') {
    const title = document.createElement('h2'); title.className = 'inventory-section-title'; title.textContent = 'العُهد النشطة'; host.append(title);
    const kinds = { cash: 'نقدية', material: 'مواد', tool: 'أدوات' };
    inventoryTable(host, ['الموظف', 'النوع', 'رصيد النقدية', 'تاريخ الفتح'], overview.custodyAccounts.map((row) => [
      `${row.employeeCode} · ${row.employeeName}`, kinds[row.kind] ?? row.kind,
      row.kind === 'cash' ? formatPiasters(row.cashBalancePiasters) : '—', formatInventoryDate(row.openedAt)
    ]), 'لا توجد عهد نشطة.');
    const materialTitle = document.createElement('h2'); materialTitle.className = 'inventory-section-title'; materialTitle.textContent = 'أرصدة المواد والأدوات مع الموظفين'; host.append(materialTitle);
    inventoryTable(host, ['الموظف', 'الخامة', 'الكمية', 'القيمة'], overview.custodyMaterials.map((row) => [
      `${row.employeeCode} · ${row.employeeName}`, `${row.materialCode} · ${row.materialName}`,
      `${formatInventoryQuantity(row.quantity)} ${row.unit}`, formatPiasters(row.valuePiasters)
    ]), 'لا توجد مواد أو أدوات بعهد الموظفين.');
    const settlementsTitle = document.createElement('h2'); settlementsTitle.className = 'inventory-section-title'; settlementsTitle.textContent = 'التسويات اليدوية'; host.append(settlementsTitle);
    inventoryTable(host, ['الموظف', 'النوع', 'التاريخ', 'رد نقدي', 'قيمة مواد مرتجعة', 'الحالة', 'ملاحظات'], overview.custodySettlements.map((row) => [
      `${row.employeeCode} · ${row.employeeName}`, row.kind === 'cash' ? 'نقدية' : row.kind === 'tool' ? 'أدوات' : 'مواد',
      formatInventoryDate(row.settledAt), formatPiasters(row.cashPiasters), formatPiasters(row.materialValuePiasters),
      row.status === 'draft' ? 'مسودة' : row.status === 'posted' ? 'مُرحّلة' : row.status, row.notes
    ]), 'لا توجد تسويات مسجلة.');
    for (const draft of overview.custodySettlements.filter((row) => row.status === 'draft')) {
      const card = document.createElement('div'); card.className = 'inventory-note';
      const summary = document.createElement('span'); summary.textContent = `مسودة ${draft.employeeCode}: نقدي ${formatPiasters(draft.cashPiasters)} · مواد ${formatPiasters(draft.materialValuePiasters)} · ${draft.lineCount} بند. راجعها قبل الترحيل.`;
      const post = document.createElement('button'); post.type = 'button'; post.className = 'button button-primary'; post.textContent = 'ترحيل التسوية';
      post.addEventListener('click', () => openInventoryDialog('post-settlement', draft));
      card.append(summary, post); host.append(card);
    }
    if (overview.truncated.custodyAccounts || overview.truncated.custodyMaterials) appendInventoryNote(host, 'نتائج العهد اتقصت عند 1000 صف.');
  } else if (state.inventoryTab === 'offcuts') {
    const title = document.createElement('h2'); title.className = 'inventory-section-title'; title.textContent = 'بواقي الألواح المسجلة'; host.append(title);
    const records = overview.offcuts ?? [];
    if (!records.length) {
      const empty = document.createElement('div'); empty.className = 'empty-state';
      const copy = document.createElement('p'); copy.textContent = 'مفيش بواقي مسجلة. سجّل فقط باقيًا فعليًا معروف المقاس والتكلفة.'; empty.append(copy); host.append(empty);
    } else {
      const wrapper = document.createElement('div'); wrapper.className = 'table-scroll';
      const table = document.createElement('table'); const head = document.createElement('thead'); const headRow = document.createElement('tr');
      for (const label of ['الخامة', 'المقاس الفعلي', 'الحالة', 'القيمة الدفترية', 'المخزن / الأمر', 'الإجراء']) { const th = document.createElement('th'); th.textContent = label; headRow.append(th); }
      head.append(headRow); table.append(head); const body = document.createElement('tbody');
      const statuses = { available: 'متاح', reserved: 'محجوز', consumed: 'مستهلك', scrapped: 'هالك', review: 'مراجعة' };
      const qualities = { usable: 'صالح', limited: 'محدود', scrap: 'هالك', review: 'مراجعة' };
      for (const item of records) {
        const row = document.createElement('tr');
        row.append(inventoryCell(`${item.materialCode} · ${item.materialName}`));
        row.append(inventoryCell(`${item.widthMm} × ${item.lengthMm} مم${item.thicknessMm ? ` · سُمك ${item.thicknessMm} مم` : ''} · ${item.shape?.color || 'لون غير مسجل'} · ${item.shape?.orientation || 'الاتجاه غير مسجل'}`));
        row.append(inventoryCell(`${statuses[item.status] ?? item.status} · ${qualities[item.quality] ?? item.quality}`));
        row.append(inventoryCell(formatPiasters(item.bookValuePiasters)));
        row.append(inventoryCell(`${item.warehouseCode ?? '—'}${item.workshopOrderNumber ? ` · ${item.workshopOrderNumber}` : ''}`));
        const actionCell = document.createElement('td');
        if (item.status === 'reserved' && item.allocationId) {
          const release = document.createElement('button'); release.type = 'button'; release.className = 'button button-quiet'; release.textContent = 'تحرير الحجز';
          release.addEventListener('click', () => openInventoryDialog('release-offcut', item)); actionCell.append(release);
        } else actionCell.textContent = '—';
        row.append(actionCell); body.append(row);
      }
      table.append(body); wrapper.append(table); host.append(wrapper);
    }
    appendInventoryNote(host, 'القيمة الدفترية متاحة للأدمن فقط. العامل لا يرى الأسعار. أمر تأكيد القص يسجل القياسات والهالك أو الباقي مرة واحدة؛ واجهة العامل المستقلة ستتصل بهذا الأمر ضمن Card20.');
    if (overview.truncated.offcuts) appendInventoryNote(host, 'قائمة البواقي اتقصت عند 1000 سجل.');
    const cutsTitle = document.createElement('h2'); cutsTitle.className = 'inventory-section-title'; cutsTitle.textContent = 'تأكيد القص وفرق المقاس والتكلفة'; host.append(cutsTitle);
    const cuts = overview.offcutCutConfirmations ?? [];
    inventoryTable(host,
      ['الأمر / الخامة', 'المخطط مم', 'الفعلي مم', 'الفرق مم', 'المتبقي', 'تكلفة المستهلك', 'قيمة المتبقي', 'مراجعة التكلفة', 'العامل / الوقت'],
      cuts.map((cut) => [
        `${cut.workshopOrderNumber} · ${cut.materialCode}`,
        `${cut.plannedWidthMm} × ${cut.plannedLengthMm}`,
        `${cut.actualWidthMm} × ${cut.actualLengthMm}${cut.actualRotation ? ' · مدوّر' : ''}`,
        `${cut.widthDifferenceMm} × ${cut.lengthDifferenceMm}`,
        cut.remainderOffcutId ? `${cut.remainderAreaMm2} مم² · ${cut.remainderSide === 'right' ? 'يمين' : 'أسفل'}` : 'هالك',
        formatPiasters(cut.consumedValuePiasters), formatPiasters(cut.remainderValuePiasters),
        cut.costStatus === 'pending' ? 'بانتظار اعتماد الأدمن' : cut.costStatus === 'posted' ? 'مُرحّلة' : 'لا يوجد ربط شراء',
        `${cut.confirmedByLogin} · ${formatInventoryDate(cut.confirmedAt)}`
      ]), 'لسه مفيش تأكيد قص مسجل.');
    for (const cut of cuts.filter((item) => item.costStatus === 'pending')) {
      const card = document.createElement('div'); card.className = 'inventory-note';
      const summary = document.createElement('span'); summary.textContent = `${cut.workshopOrderNumber} · تكلفة مستهلكة ${formatPiasters(cut.consumedValuePiasters)} · باقي ${formatPiasters(cut.remainderValuePiasters)}. راجع الأبعاد قبل ترحيل تكلفة المخزون.`;
      const postCost = document.createElement('button'); postCost.type = 'button'; postCost.className = 'button button-primary'; postCost.textContent = 'اعتماد التكلفة وترحيلها';
      postCost.addEventListener('click', () => openInventoryDialog('post-offcut-cost', cut));
      card.append(summary, postCost); host.append(card);
    }
    if (overview.truncated.offcutCutConfirmations) appendInventoryNote(host, 'سجل تأكيد القص اتقص عند 1000 حركة.');
  } else {
    const rows = [
      ...overview.recentStockMovements.map((row) => ({ date: row.occurredAt, kind: 'مخزون', source: row.movementKind,
        subject: `${row.materialCode} · ${row.warehouseCode}`,
        quantity: `${row.quantityDelta} ${overview.references.materials.find((m) => m.id === row.materialId)?.unit ?? ''}`,
        amount: formatPiasters(row.amountPiasters) })),
      ...overview.recentCustodyMovements.map((row) => ({ date: row.occurredAt, kind: 'عهدة', source: row.sourceType,
        subject: row.materialCode ? `${row.materialCode} · ${row.employeeCode}` : `نقدية · ${row.employeeCode}`,
        quantity: row.quantity === null ? '—' : `${row.direction === 'out' ? '−' : '+'}${formatInventoryQuantity(row.quantity)}`,
        amount: formatPiasters(row.amountPiasters) }))
    ].sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime()).slice(0, 100);
    inventoryTable(host, ['التاريخ', 'النوع', 'الحركة', 'الخامة / الموظف', 'الكمية', 'القيمة'], rows.map((row) => [
      formatInventoryDate(row.date), row.kind, row.source, row.subject, row.quantity, row.amount
    ]), 'لا توجد حركات مسجلة.');
  }
}

function inventorySelect(items, labelFor, includeNone = false) {
  const options = items.map((item) => ({ value: item.id, label: labelFor(item) }));
  if (includeNone) options.unshift({ value: 'none', label: 'بدون ربط' });
  return options;
}

function orderOptions(overview, includeNone = false) {
  const options = [
    ...overview.references.maintenanceOrders.map((row) => ({ value: `maintenance:${row.id}`, label: `صيانة · ${row.month} · ${row.id.slice(0, 8)}` })),
    ...overview.references.workshopOrders.map((row) => ({ value: `workshop:${row.id}`, label: `ورشة · ${row.displayNumber} · ${row.id.slice(0, 8)}` }))
  ];
  if (includeNone) options.unshift({ value: 'none', label: 'بدون ربط بأمر' });
  return options;
}

function inventoryDateField(label, name) {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return labelField(label, name, { type: 'date', required: true, value: `${part.year}-${part.month}-${part.day}` });
}

function currencyToPiasters(value, { allowZero = false } = {}) {
  const match = /^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?$/.exec(String(value ?? '').trim());
  if (!match) throw new Error('اكتب مبلغًا بالجنيه لحد قرشين، من غير فواصل أو رموز.');
  const cents = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0') || '0');
  if (cents > 9223372036854775807n || (!allowZero && cents <= 0n)) throw new Error('المبلغ لازم يكون أكبر من صفر وضمن الحد المسموح.');
  return cents.toString();
}

function splitOrderReference(value) {
  if (!value || value === 'none') return {};
  const [kind, id] = value.split(':');
  return kind === 'maintenance' ? { maintenanceOrderId: id } : { workshopOrderId: id };
}

async function pushInventoryOperation(command, entityType, payload, entityId = crypto.randomUUID()) {
  return pushOperation(command, entityType, payload, { operationId: crypto.randomUUID(), entityId, baseVersion: null });
}

function openInventoryDialog(action, record = null) {
  const overview = state.inventoryOverview;
  if (!overview) { showToast('حمّل أرصدة المخزون الأول.', true); return; }
  const refs = overview.references;
  const cashAccounts = overview.custodyAccounts.filter((account) => account.kind === 'cash');
  const materialAccounts = overview.custodyAccounts.filter((account) => ['material', 'tool'].includes(account.kind));
  const stockWarehouses = refs.warehouses.filter((warehouse) => warehouse.kind === 'maintenance_stock');
  const fields = []; let title; let submitLabel; let onSubmit;
  if (action === 'create-material') {
    title = 'إضافة خامة للمخزون'; submitLabel = 'إضافة الخامة';
    fields.push(labelField('كود الخامة', 'code', { required: true, placeholder: 'مثال WIRE-01' }));
    fields.push(labelField('اسم الخامة', 'name', { required: true, full: true }));
    fields.push(labelField('وحدة القياس', 'unit', { required: true, options: [
      { value: 'piece', label: 'قطعة' }, { value: 'meter', label: 'متر طولي' }, { value: 'square_meter', label: 'متر مربع' },
      { value: 'kilogram', label: 'كيلوجرام' }, { value: 'gram', label: 'جرام' }, { value: 'liter', label: 'لتر' },
      { value: 'roll', label: 'لفة' }, { value: 'set', label: 'طقم' }, { value: 'box', label: 'علبة' }, { value: 'unit', label: 'وحدة' }
    ] }));
    onSubmit = (values) => pushInventoryOperation('inventory.material.create', 'material', values);
  } else if (action === 'reference-price') {
    title = 'تحديث سعر السوق المرجعي'; submitLabel = 'حفظ السعر المرجعي';
    fields.push(labelField('الخامة', 'materialId', { required: true, options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name} (${row.unit})`), full: true }));
    fields.push(labelField('السعر بالجنيه للوحدة', 'price', { required: true, placeholder: 'مثال 42.50' }));
    fields.push(labelField('سبب تحديث السعر', 'reason', { required: true, full: true, placeholder: 'مصدر سعر السوق أو تاريخ العرض' }));
    onSubmit = (values) => {
      const material = refs.materials.find((item) => item.id === values.materialId);
      return pushInventoryOperation('inventory.reference-price.set', 'material_price', {
        materialId: values.materialId, unit: material?.unit, pricePiasters: currencyToPiasters(values.price, { allowZero: true }), reason: values.reason
      });
    };
  } else if (action === 'calculate-price') {
    title = 'حاسبة تكلفة تقديرية'; submitLabel = 'احسب التكلفة';
    const estimateNote = document.createElement('div'); estimateNote.className = 'inventory-note full';
    estimateNote.textContent = 'الحساب لا يغيّر سعر عميل. اكتب رقم عرض لحفظ نسخة تكلفة وسعر كمسودة داخل V3؛ النسخة القديمة لا تتغير تلقائيًا.'; fields.push(estimateNote);
    const materialField = labelField('الخامة', 'materialId', { required: true, options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name} (${row.unit})`), full: true });
    const actualPriceField = labelField('تكلفة الشراء الفعلية للوحدة بالجنيه', 'actualUnitCost', { required: true, placeholder: '0.00' });
    const referencePriceField = labelField('سعر السوق المرجعي للوحدة بالجنيه', 'referenceUnitPrice', { required: true, placeholder: '0.00' });
    const fillPrices = () => {
      const id = materialField.querySelector('select').value;
      actualPriceField.querySelector('input').value = piastersToInput(overview.lastActualPrices.find((row) => row.materialId === id)?.pricePiasters);
      referencePriceField.querySelector('input').value = piastersToInput(overview.lastReferencePrices.find((row) => row.materialId === id)?.pricePiasters);
    };
    materialField.querySelector('select').addEventListener('change', fillPrices);
    fields.push(materialField);
    fields.push(labelField('الكمية', 'quantity', { required: true, value: '1' }));
    fields.push(labelField('نسبة الاستخدام الفعلية %', 'physicalPercent', { required: true, value: '100' }));
    const billingRuleField = labelField('طريقة احتساب النسبة', 'billingRule', { required: true, options: [
      { value: 'exact', label: 'بالنسبة الفعلية' }, { value: 'sheet-5-percent', label: 'لوح: تقريب 5% وحد 85%' }
    ] });
    const remainderField = labelField('الباقي متصل وصالح لإعادة الاستخدام', 'reusableRemainder', { type: 'checkbox', full: true });
    remainderField.hidden = true;
    billingRuleField.querySelector('select').addEventListener('change', (event) => { remainderField.hidden = event.currentTarget.value !== 'sheet-5-percent'; });
    fields.push(billingRuleField, remainderField);
    fields.push(actualPriceField, referencePriceField);
    fields.push(labelField('نوع الشغل', 'complexity', { required: true, options: [{ value: 'standard', label: 'عادي × 3' }, { value: 'large_or_difficult', label: 'كبير أو صعب × 4' }] }));
    fields.push(labelField('مستلزمات بالجنيه', 'supplies', { placeholder: '0.00' }));
    fields.push(labelField('تغليف بالجنيه', 'packaging', { placeholder: '0.00' }));
    fields.push(labelField('نقل بالجنيه', 'transport', { placeholder: '0.00' }));
    fields.push(labelField('مباشر متفق عليه بالجنيه', 'direct', { placeholder: '0.00' }));
    fields.push(labelField('السعر النهائي اليدوي بالجنيه', 'finalPrice', { placeholder: 'اتركه فارغًا لاستخدام المقترح', full: true }));
    fields.push(labelField('وصف بند العرض (اختياري للحساب)', 'quoteDescription', { placeholder: 'مثال: ستاند أكريليك شفاف' }));
    fields.push(labelField('رقم عرض جديد لحفظ مسودة (اختياري)', 'quoteDisplayNumber', { placeholder: 'رقم فريد داخل V3' }));
    fields.push(labelField('معرّف عرض قديم لإصدار مراجعة (اختياري)', 'quotationId', { placeholder: 'UUID لعرض محفوظ في V3', full: true }));
    fields.push(labelField('قرار السعر المرجعي عند مراجعة عرض قديم', 'referenceDecision', { options: [
      { value: 'keep_current', label: 'الاحتفاظ بالنسخة الحالية' }, { value: 'use_latest_all', label: 'تحديث كل الخامات بالسعر المرجعي الحالي' },
      { value: 'use_latest_selected', label: 'تحديث الخامة المختارة فقط' }, { value: 'manual', label: 'إدخال يدوي موثق' }
    ] }));
    fields.push(labelField('سبب إصدار المراجعة', 'revisionReason', { placeholder: 'مطلوب عند مراجعة عرض قديم', full: true }));
    addPackagingEstimateFields(fields);
    onSubmit = async (values) => {
      const packagingEstimate = makePackagingEstimate(values);
      if (packagingEstimate && values.packaging) throw new Error('استخدم تقدير الرول أو مبلغ التغليف اليدوي، مش الاتنين معًا.');
      const pricingInput = {
        complexity: values.complexity,
        materials: [{ materialId: values.materialId, quantity: values.quantity,
          actualUnitCostPiasters: currencyToPiasters(values.actualUnitCost, { allowZero: true }),
          referenceUnitPricePiasters: currencyToPiasters(values.referenceUnitPrice, { allowZero: true }),
          physicalPercent: values.physicalPercent, billingRule: values.billingRule, reusableRemainder: values.reusableRemainder === 'on' }],
        pricingCosts: { suppliesPiasters: currencyToPiasters(values.supplies || '0', { allowZero: true }),
          packagingPiasters: packagingEstimate ? '0' : currencyToPiasters(values.packaging || '0', { allowZero: true }),
          transportPiasters: currencyToPiasters(values.transport || '0', { allowZero: true }),
          directPiasters: currencyToPiasters(values.direct || '0', { allowZero: true }) },
        finalPricePiasters: values.finalPrice ? currencyToPiasters(values.finalPrice, { allowZero: true }) : undefined
      };
      if (packagingEstimate) pricingInput.packagingEstimate = packagingEstimate;
      if (values.quotationId || values.quoteDisplayNumber) {
        if (!values.quoteDescription) throw new Error('اكتب وصف بند العرض قبل حفظ نسخة التسعير.');
        if (values.quotationId && values.quoteDisplayNumber) throw new Error('استخدم رقم عرض جديد أو معرّف عرض قديم، مش الاتنين معًا.');
        if (values.quotationId && ['use_latest_all', 'use_latest_selected'].includes(values.referenceDecision)) {
          const preview = await apiRequest(`/api/v3/pricing/quotes/${values.quotationId}/reference-changes`);
          if (preview.changedMaterials.length && !window.confirm(`السعر المرجعي هيغيّر أساس التسعير بمقدار ${formatPiasters(preview.impactPiasters)}. النسخة الحالية هتفضل محفوظة؛ إنشاء مراجعة جديدة؟`)) {
            throw new Error('اتلغى حفظ المراجعة؛ النسخة الحالية لسه محفوظة من غير تغيير.');
          }
        }
        const saveBody = values.quotationId
          ? { operationId: crypto.randomUUID(), quotationId: values.quotationId, description: values.quoteDescription,
              referenceDecision: values.referenceDecision, revisionReason: values.revisionReason, pricingInput,
              ...(values.referenceDecision === 'use_latest_selected' ? { selectedMaterialIds: [values.materialId] } : {}) }
          : { operationId: crypto.randomUUID(), displayNumber: values.quoteDisplayNumber, description: values.quoteDescription, pricingInput,
              componentDetails: [{ dimensions: { physicalPercent: values.physicalPercent } }] };
        const saved = await apiRequest('/api/v3/pricing/quotes', { method: 'POST', body: JSON.stringify(saveBody) });
        return { toastMessage: saved.keptCurrent
          ? `اتسجل قرار الاحتفاظ بعرض ${saved.displayNumber} · إصدار ${saved.version} من غير تغيير السعر.`
          : `اتحفظت مسودة ${saved.displayNumber} · إصدار ${saved.version} · السعر ${formatPiasters(saved.calculation.finalPricePiasters)} · التكلفة الفعلية ${formatPiasters(saved.calculation.actualCostPiasters)} · معرّف العرض ${saved.quotationId}.` };
      }
      const result = await apiRequest('/api/v3/pricing/calculate', { method: 'POST', body: JSON.stringify(pricingInput) });
      const note = result.warningBelowPricingCost ? ' · أقل من تكلفة التسعير' : '';
      return { toastMessage: `تكلفة التسعير ${formatPiasters(result.pricingCostPiasters)} · التكلفة الفعلية ${formatPiasters(result.actualCostPiasters)} · المقترح ${formatPiasters(result.proposedPricePiasters)} · الربح الفعلي ${formatPiasters(result.profitAgainstActualCostPiasters)}${note}.` };
    };
  } else if (action === 'estimate-packaging') {
    title = 'حاسبة التغليف الإرشادية'; submitLabel = 'احسب التغليف';
    addPackagingEstimateFields(fields);
    onSubmit = async (values) => {
      const packagingEstimate = makePackagingEstimate(values);
      if (!packagingEstimate) throw new Error('سجّل سعر رول فقاعات أو استرتش واحد على الأقل.');
      const result = await apiRequest('/api/v3/pricing/packaging-estimate', { method: 'POST', body: JSON.stringify(packagingEstimate) });
      return { toastMessage: `التغليف المقترح ${formatPiasters(result.totalPiasters)} · ${result.rolls.map((roll) => `${roll.kind === 'bubble' ? 'فقاعات' : 'استرتش'} ${roll.requiredLengthMeters} م`).join(' · ')}. التقدير لا يرحّل شراءً أو تكلفة فعلية.` };
    };
  } else if (action === 'create-warehouse') {
    title = 'إضافة مخزن'; submitLabel = 'إضافة المخزن';
    fields.push(labelField('نوع المخزن', 'kind', { required: true, value: 'maintenance_stock', options: [
      { value: 'maintenance_stock', label: 'مخزن صيانة' }, { value: 'offcuts', label: 'مخزن بواقي ألواح' }
    ] }));
    fields.push(labelField('كود المخزن', 'code', { required: true, placeholder: 'مثال MAIN-STORE' }));
    fields.push(labelField('اسم المخزن', 'name', { required: true, full: true }));
    fields.push(labelField('الموقع', 'location', { placeholder: 'اختياري', full: true }));
    onSubmit = (values) => {
      const payload = { ...values };
      if (!payload.location) delete payload.location;
      return pushInventoryOperation('inventory.warehouse.create', 'warehouse', payload);
    };
  } else if (action === 'create-offcut') {
    title = 'تسجيل باقي ألواح موجود'; submitLabel = 'تسجيل الباقي';
    const offcutWarehouses = refs.warehouses.filter((warehouse) => warehouse.kind === 'offcuts');
    const offcutMaterialField = labelField('الخامة', 'materialId', { required: true, options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name}`), full: true });
    fields.push(offcutMaterialField);
    fields.push(labelField('مخزن البواقي', 'warehouseId', { required: true, options: inventorySelect(offcutWarehouses, (row) => `${row.code} · ${row.name}`), full: true }));
    fields.push(labelField('العرض بالمليمتر', 'widthMm', { required: true, placeholder: 'مثال 450' }));
    fields.push(labelField('الطول بالمليمتر', 'lengthMm', { required: true, placeholder: 'مثال 900' }));
    fields.push(labelField('السُمك بالمليمتر، لو معروف', 'thicknessMm', { placeholder: 'اتركه فارغًا لو غير معروف' }));
    const bookValueField = labelField('التكلفة الدفترية بالجنيه', 'bookValue', { required: true, placeholder: 'التكلفة المحفوظة من اللوح الأصلي' });
    const sourcePurchases = (overview.workshopMaterialPurchases ?? []).filter((purchase) => purchase.status === 'posted' && BigInt(purchase.unallocatedPiasters) > 0n);
    const sourcePurchaseField = labelField('شراء خامة الورشة المرتبط، لو معروف', 'sourcePurchaseId', {
      options: inventorySelect(sourcePurchases, (purchase) => `${purchase.materialCode} · غير موزع ${formatPiasters(purchase.unallocatedPiasters)}`, true), full: true
    });
    const sourceQuantityField = labelField('كمية الشراء المخصصة للباقي', 'sourceQuantity', { placeholder: 'مثال 0.28 من لوح واحد' });
    const updateSourcePurchaseOptions = () => {
      const selectedMaterialId = offcutMaterialField.querySelector('select').value;
      const select = sourcePurchaseField.querySelector('select'); const previous = select.value;
      select.replaceChildren(new Option('اختار', ''), new Option('بدون ربط', 'none'));
      for (const purchase of sourcePurchases.filter((row) => row.materialId === selectedMaterialId)) {
        select.append(new Option(`${purchase.materialCode} · غير موزع ${formatPiasters(purchase.unallocatedPiasters)}`, purchase.id));
      }
      select.value = sourcePurchases.some((row) => row.id === previous && row.materialId === selectedMaterialId) ? previous : 'none';
      sourceQuantityField.querySelector('input').required = select.value !== 'none';
    };
    const updateSourceShare = () => {
      const purchase = sourcePurchases.find((row) => row.id === sourcePurchaseField.querySelector('select').value);
      if (!purchase) return;
      const amount = inventoryQuantityScaled4(sourceQuantityField.querySelector('input').value);
      const purchased = purchase ? inventoryQuantityScaled4(purchase.quantity) : null;
      const remaining = purchase ? inventoryQuantityScaled4(purchase.unallocatedQuantity) : null;
      if (amount === null || amount <= 0n || purchased === null || remaining === null || amount > remaining) {
        bookValueField.querySelector('input').value = '';
        return;
      }
      const total = BigInt(purchase.totalPiasters);
      const unallocated = BigInt(purchase.unallocatedPiasters);
      const value = amount === remaining ? unallocated : (total * amount + purchased / 2n) / purchased;
      bookValueField.querySelector('input').value = piastersToInput(value.toString());
    };
    sourcePurchaseField.querySelector('select').addEventListener('change', () => {
      sourceQuantityField.querySelector('input').required = sourcePurchaseField.querySelector('select').value !== 'none';
      updateSourceShare();
    });
    sourceQuantityField.querySelector('input').addEventListener('input', updateSourceShare);
    offcutMaterialField.querySelector('select').addEventListener('change', () => { updateSourcePurchaseOptions(); updateSourceShare(); });
    updateSourcePurchaseOptions();
    fields.push(bookValueField, sourcePurchaseField, sourceQuantityField);
    const sourceNote = document.createElement('div'); sourceNote.className = 'inventory-note full';
    sourceNote.textContent = 'لو اخترت شراءً، حدد جزء الكمية الفعلي للباقي واكتب قيمته الدفترية الدقيقة؛ النظام يطابقهما مع التكلفة غير الموزعة ويقيد القيمة كأصل مخزون.'; fields.push(sourceNote);
    fields.push(labelField('حالة الجودة', 'quality', { required: true, options: [{ value: 'usable', label: 'صالح لإعادة الاستخدام' }, { value: 'limited', label: 'محدود، لا يدخل في الحجز الآلي' }] }));
    fields.push(labelField('اللون', 'color', { required: true }));
    fields.push(labelField('اتجاه النسيج أو الطباعة', 'orientation', { required: true }));
    fields.push(labelField('مصدر معرفة الباقي والتكلفة', 'reason', { required: true, full: true }));
    onSubmit = (values) => pushInventoryOperation('inventory.offcut.create', 'offcut', {
      materialId: values.materialId, warehouseId: values.warehouseId, widthMm: values.widthMm, lengthMm: values.lengthMm,
      bookValuePiasters: currencyToPiasters(values.bookValue), quality: values.quality, color: values.color,
      orientation: values.orientation, reason: values.reason,
      ...(values.sourcePurchaseId && values.sourcePurchaseId !== 'none'
        ? { sourcePurchaseId: values.sourcePurchaseId, sourceQuantity: values.sourceQuantity } : {})
    });
  } else if (action === 'reserve-offcut') {
    title = 'اقتراح وحجز باقي مناسب لأمر ورشة'; submitLabel = 'اعرض البدائل واحجز';
    const note = document.createElement('div'); note.className = 'inventory-note full';
    note.textContent = 'الاقتراح يطابق الخامة والمقاس الفعلي، ويسمح بالدوران عند اختياره. لو الباقي اتحجز، اعرض بديلًا من القائمة من غير تغيير السعر.'; fields.push(note);
    fields.push(labelField('أمر الورشة المعتمد', 'workshopOrderId', { required: true,
      options: inventorySelect(refs.workshopOrders, (row) => `${row.displayNumber} · ${row.status}`), full: true }));
    fields.push(labelField('الخامة', 'materialId', { required: true,
      options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name}`), full: true }));
    fields.push(labelField('العرض المطلوب بالمليمتر', 'requiredWidthMm', { required: true, placeholder: 'مثال 300' }));
    fields.push(labelField('الطول المطلوب بالمليمتر', 'requiredLengthMm', { required: true, placeholder: 'مثال 450' }));
    fields.push(labelField('السُمك المطلوب بالمليمتر، لو معروف', 'requiredThicknessMm', { placeholder: 'اختياري' }));
    fields.push(labelField('السماح بتدوير الباقي 90 درجة', 'allowRotation', { type: 'checkbox', full: true }));
    onSubmit = async (values) => {
      const query = new URLSearchParams({ materialId: values.materialId, widthMm: values.requiredWidthMm,
        lengthMm: values.requiredLengthMm, allowRotation: values.allowRotation === 'on' ? 'true' : 'false' });
      if (values.requiredThicknessMm) query.set('thicknessMm', values.requiredThicknessMm);
      const result = await apiRequest(`/api/v3/inventory/offcuts?${query}`);
      if (!result.candidates.length) throw new Error('مفيش باقي متاح يدخل في المقاس ده. السعر يفضل كما هو؛ راجع مقاسًا آخر أو لوحًا جديدًا.');
      const currentSelection = values.offcutId;
      let selection = document.querySelector('#field-offcutId');
      let versionInput = form.querySelector('[name="expectedVersion"]');
      if (!selection) {
        const candidates = labelField('الباقي الأنسب المتاح', 'offcutId', { required: true,
          options: inventorySelect(result.candidates, (row) => `${row.materialCode} · ${row.widthMm} × ${row.lengthMm} مم · ${row.warehouseCode} · قيمة ${formatPiasters(row.bookValuePiasters)}`), full: true });
        versionInput = document.createElement('input'); versionInput.type = 'hidden'; versionInput.name = 'expectedVersion';
        candidates.append(versionInput); formFields.append(candidates); selection = candidates.querySelector('select');
        selection.addEventListener('change', () => {
          const candidate = result.candidates.find((row) => row.id === selection.value);
          versionInput.value = candidate ? String(candidate.version) : '';
        });
        throw new Error('اختار الباقي المقترح ثم اضغط حجز مرة تانية. السعر لم يتغير.');
      }
      const selected = result.candidates.find((row) => row.id === currentSelection);
      if (!selected) {
        const oldValue = currentSelection;
        selection.replaceChildren(new Option('اختار باقيًا متاحًا', ''));
        for (const candidate of result.candidates) selection.append(new Option(
          `${candidate.materialCode} · ${candidate.widthMm} × ${candidate.lengthMm} مم · ${candidate.warehouseCode} · قيمة ${formatPiasters(candidate.bookValuePiasters)}`,
          candidate.id));
        selection.value = '';
        versionInput.value = '';
        throw new Error(oldValue ? 'الباقي المحدد اتحجز من مستخدم آخر. اختار البديل المعروض ثم أعد المحاولة؛ السعر لم يتغير.' : 'اختار الباقي المقترح ثم اضغط حجز مرة تانية.');
      }
      try {
        await pushInventoryOperation('inventory.offcut.reserve', 'offcut_allocation', {
          offcutId: selected.id, workshopOrderId: values.workshopOrderId,
          requiredWidthMm: values.requiredWidthMm, requiredLengthMm: values.requiredLengthMm,
          ...(values.requiredThicknessMm ? { requiredThicknessMm: values.requiredThicknessMm } : {}),
          allowRotation: values.allowRotation === 'on', expectedVersion: selected.version
        });
      } catch (error) {
        const refreshed = await apiRequest(`/api/v3/inventory/offcuts?${query}`);
        if (!refreshed.candidates.some((candidate) => candidate.id === selected.id)) {
          selection.replaceChildren(new Option('اختار باقيًا بديلًا', ''));
          for (const candidate of refreshed.candidates) selection.append(new Option(
            `${candidate.materialCode} · ${candidate.widthMm} × ${candidate.lengthMm} مم · ${candidate.warehouseCode} · قيمة ${formatPiasters(candidate.bookValuePiasters)}`,
            candidate.id));
          selection.value = ''; versionInput.value = '';
          throw new Error('الباقي اتاخد في نفس اللحظة. ظهرت بدائل مناسبة؛ اختار واحدًا من غير ما السعر يتغير.');
        }
        throw error;
      }
    };
  } else if (action === 'release-offcut') {
    title = 'تحرير حجز باقي'; submitLabel = 'تحرير الحجز';
    fields.push(labelField('سبب تحرير الحجز', 'reason', { required: true, full: true, placeholder: 'إلغاء الأمر قبل بدء القص' }));
    onSubmit = (values) => pushInventoryOperation('inventory.offcut.release', 'offcut_allocation', {
      allocationId: record?.allocationId, reason: values.reason
    });
  } else if (action === 'open-account') {
    title = 'فتح عهدة لموظف'; submitLabel = 'فتح العهدة';
    fields.push(labelField('الموظف', 'employeeId', { required: true, options: inventorySelect(refs.employees, (row) => `${row.code} · ${row.name}`), full: true }));
    fields.push(labelField('نوع العهدة', 'kind', { required: true, options: [{ value: 'cash', label: 'نقدية' }, { value: 'material', label: 'مواد' }, { value: 'tool', label: 'أدوات' }] }));
    onSubmit = (values) => pushInventoryOperation('custody.account.open', 'custody_account', { employeeId: values.employeeId, kind: values.kind });
  } else if (action === 'cash-advance' || action === 'cash-return') {
    const advancing = action === 'cash-advance'; const dateName = advancing ? 'issueDate' : 'returnDate';
    title = advancing ? 'صرف سلفة عهدة نقدية' : 'رد نقدية للخزنة'; submitLabel = advancing ? 'صرف السلفة' : 'تسجيل الرد';
    fields.push(labelField('العهدة النقدية', 'custodyAccountId', { required: true, options: inventorySelect(cashAccounts, (row) => `${row.employeeCode} · ${row.employeeName}`), full: true }));
    fields.push(labelField('المبلغ بالجنيه', 'amount', { required: true, placeholder: 'مثال 1250.50' }));
    fields.push(inventoryDateField('التاريخ', dateName));
    onSubmit = (values) => pushInventoryOperation(advancing ? 'custody.cash.advance' : 'custody.cash.return', 'custody_movement', {
      custodyAccountId: values.custodyAccountId, amountPiasters: currencyToPiasters(values.amount), [dateName]: values[dateName]
    });
  } else if (action === 'custody-settlement') {
    title = 'إعداد مسودة تسوية عهدة'; submitLabel = 'حفظ المسودة للمراجعة';
    const accountField = labelField('عهدة الموظف', 'custodyAccountId', { required: true,
      options: inventorySelect(overview.custodyAccounts, (row) => `${row.employeeCode} · ${row.employeeName} · ${row.kind === 'cash' ? 'نقدية' : row.kind === 'tool' ? 'أدوات' : 'مواد'}`), full: true });
    const cashField = labelField('المبلغ المرتجع للخزنة بالجنيه', 'cashAmount', { placeholder: '0.00', value: '0.00' });
    const cashGroup = document.createElement('div'); cashGroup.className = 'full'; cashGroup.append(cashField);
    const materialGroup = document.createElement('div'); materialGroup.className = 'full inventory-settlement-lines'; materialGroup.hidden = true;
    const lineRows = [];
    let lineIndex = 0;
    const addLine = document.createElement('button'); addLine.type = 'button'; addLine.className = 'button button-quiet'; addLine.textContent = 'إضافة مادة أو أداة للتسوية';
    const createLine = () => {
      if (lineRows.length >= 50) { showToast('التسوية تقبل حتى 50 بندًا.', true); return; }
      const row = document.createElement('div'); row.className = 'inventory-settlement-line';
      const suffix = lineIndex++;
      const materialField = labelField('المادة أو الأداة', `settlementMaterial${suffix}`, { options: inventorySelect(refs.materials, (item) => `${item.code} · ${item.name} (${item.unit})`) });
      const quantityField = labelField('الكمية المرتجعة', `settlementQuantity${suffix}`, { placeholder: 'حتى 4 خانات عشرية' });
      const warehouseField = labelField('مخزن الصيانة', `settlementWarehouse${suffix}`, { options: inventorySelect(stockWarehouses, (item) => `${item.code} · ${item.name}`) });
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'button button-quiet'; remove.textContent = 'حذف البند';
      const entry = { row, materialField, quantityField, warehouseField };
      remove.addEventListener('click', () => { row.remove(); lineRows.splice(lineRows.indexOf(entry), 1); });
      row.append(materialField, quantityField, warehouseField, remove); materialGroup.append(row); lineRows.push(entry);
      return entry;
    };
    addLine.addEventListener('click', createLine);
    materialGroup.append(addLine);
    const note = document.createElement('div'); note.className = 'inventory-note full';
    note.textContent = 'تقدر ترد أكتر من خامة أو أداة في تسوية واحدة. الرصيد المتبقي يفضل مفتوحًا لحد تسوية لاحقة.';
    const switchKind = () => {
      const account = overview.custodyAccounts.find((row) => row.id === accountField.querySelector('select').value);
      const isCash = account?.kind === 'cash';
      cashGroup.hidden = !isCash; materialGroup.hidden = !account || isCash;
      cashField.querySelector('input').required = isCash;
      if (account && !isCash && lineRows.length === 0) createLine();
      for (const line of lineRows) {
        line.materialField.querySelector('select').required = Boolean(account && !isCash);
        line.quantityField.querySelector('input').required = Boolean(account && !isCash);
        line.warehouseField.querySelector('select').required = Boolean(account && !isCash);
      }
    };
    accountField.querySelector('select').addEventListener('change', switchKind);
    fields.push(accountField, cashGroup, note, materialGroup, inventoryDateField('تاريخ التسوية', 'settlementDate'));
    fields.push(labelField('ملاحظات', 'notes', { full: true, placeholder: 'اختياري' }));
    onSubmit = async (values) => {
      const account = overview.custodyAccounts.find((row) => row.id === values.custodyAccountId);
      const lines = lineRows.map((line) => ({
        materialId: line.materialField.querySelector('select').value,
        quantity: line.quantityField.querySelector('input').value,
        warehouseId: line.warehouseField.querySelector('select').value
      })).filter((line) => line.materialId && line.quantity && line.warehouseId);
      if (account && account.kind !== 'cash' && lines.length !== lineRows.length) throw new Error('كمّل كل بنود الإرجاع أو احذف البند الناقص.');
      const payload = {
        custodyAccountId: values.custodyAccountId, settlementDate: values.settlementDate,
        cashAmountPiasters: account?.kind === 'cash' ? currencyToPiasters(values.cashAmount || '0', { allowZero: true }) : '0',
        lines: account && account.kind !== 'cash' ? lines : [],
        ...(values.notes ? { notes: values.notes } : {})
      };
      await pushInventoryOperation('custody.settlement.create', 'custody_settlement', payload);
      return { toastMessage: 'المسودة اتحفظت. راجع المبلغ والكمية ثم رحّلها من جدول التسويات؛ العهدة تفضل مفتوحة.' };
    };
  } else if (action === 'post-settlement') {
    title = 'مراجعة وترحيل التسوية'; submitLabel = 'ترحيل بعد المراجعة';
    const review = document.createElement('div'); review.className = 'inventory-note full';
    review.textContent = `${record?.employeeCode} · رد نقدي ${formatPiasters(record?.cashPiasters)} · قيمة مواد ${formatPiasters(record?.materialValuePiasters)}. الترحيل ذري، وحساب العهدة لا يُغلق تلقائيًا.`;
    fields.push(review);
    onSubmit = () => pushInventoryOperation('custody.settlement.post', 'custody_settlement', { settlementId: record?.id });
  } else if (action === 'post-offcut-cost') {
    title = 'اعتماد تكلفة القص'; submitLabel = 'ترحيل التكلفة';
    const review = document.createElement('div'); review.className = 'inventory-note full';
    review.textContent = `${record?.workshopOrderNumber} · المستهلك ${formatPiasters(record?.consumedValuePiasters)} · الباقي ${formatPiasters(record?.remainderValuePiasters)}. الترحيل يقفل المراجعة ويحول تكلفة الجزء المستهلك لمصروف خامة.`;
    fields.push(review);
    onSubmit = () => pushInventoryOperation('workshop.offcut.cost.post', 'offcut_cut_confirmation',
      { confirmationId: record?.id }, record?.id);
  } else if (action === 'purchase') {
    title = 'شراء لمخزن الصيانة'; submitLabel = 'تسجيل الشراء';
    const sourceField = labelField('الدفع من', 'paidFrom', { required: true, options: [{ value: 'treasury', label: 'الخزنة' }, { value: 'custody', label: 'عهدة نقدية' }] });
    const accountField = labelField('عهدة الدفع', 'custodyAccountId', { options: inventorySelect(cashAccounts, (row) => `${row.employeeCode} · ${row.employeeName}`) });
    accountField.hidden = true;
    sourceField.querySelector('select').addEventListener('change', (event) => {
      accountField.hidden = event.currentTarget.value !== 'custody'; accountField.querySelector('select').required = !accountField.hidden;
    });
    fields.push(sourceField, accountField);
    fields.push(labelField('مخزن الصيانة', 'warehouseId', { required: true, options: inventorySelect(stockWarehouses, (row) => `${row.code} · ${row.name}`), full: true }));
    fields.push(labelField('الخامة', 'materialId', { required: true, options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name} (${row.unit})`), full: true }));
    fields.push(labelField('الكمية', 'quantity', { required: true, placeholder: 'حتى 4 خانات عشرية' }));
    fields.push(labelField('سعر الوحدة بالجنيه', 'unitCost', { required: true, placeholder: 'مثال 18.75' }));
    fields.push(labelField('اسم المورد', 'supplierName', { placeholder: 'اختياري' }));
    fields.push(inventoryDateField('تاريخ الشراء', 'purchaseDate'));
    fields.push(labelField('الأمر المرتبط', 'orderRef', { options: orderOptions(overview, true), full: true }));
    onSubmit = (values) => {
      const material = refs.materials.find((item) => item.id === values.materialId);
      return pushInventoryOperation('inventory.purchase.create', 'purchase', {
        warehouseId: values.warehouseId, purchaseDate: values.purchaseDate, paidFrom: values.paidFrom,
        ...(values.paidFrom === 'custody' ? { custodyAccountId: values.custodyAccountId } : {}),
        ...(values.supplierName ? { supplierName: values.supplierName } : {}), ...splitOrderReference(values.orderRef),
        lines: [{ materialId: values.materialId, quantity: values.quantity, unit: material?.unit, unitCostPiasters: currencyToPiasters(values.unitCost, { allowZero: true }) }]
      });
    };
  } else if (action === 'workshop-purchase') {
    title = 'شراء خامة للورشة بدون رصيد ألواح'; submitLabel = 'تسجيل الشراء';
    const note = document.createElement('div'); note.className = 'inventory-note full';
    note.textContent = 'قيمة الشراء تتسجل كتكلفة غير موزعة وتحدّث آخر سعر فعلي. العملية لا تضيف كمية لمخزن الألواح؛ وزّع تكلفة المستهلك على أمر الورشة بعد تسجيله.'; fields.push(note);
    const sourceField = labelField('الدفع من', 'paidFrom', { required: true, options: [{ value: 'treasury', label: 'الخزنة' }, { value: 'custody', label: 'عهدة نقدية' }] });
    const accountField = labelField('عهدة الدفع', 'custodyAccountId', { options: inventorySelect(cashAccounts, (row) => `${row.employeeCode} · ${row.employeeName}`) });
    accountField.hidden = true;
    sourceField.querySelector('select').addEventListener('change', (event) => {
      accountField.hidden = event.currentTarget.value !== 'custody'; accountField.querySelector('select').required = !accountField.hidden;
    });
    const materialField = labelField('الخامة', 'materialId', { required: true, options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name} (${row.unit})`), full: true });
    fields.push(sourceField, accountField, materialField);
    fields.push(labelField('الكمية المشتراة', 'quantity', { required: true, placeholder: 'حتى 4 خانات عشرية' }));
    fields.push(labelField('إجمالي المدفوع بالجنيه', 'totalCost', { required: true, placeholder: 'إجمالي الفاتورة النقدية' }));
    fields.push(inventoryDateField('تاريخ الشراء', 'purchaseDate'));
    fields.push(labelField('سبب أو مرجع الشراء', 'reason', { required: true, full: true }));
    onSubmit = (values) => {
      const material = refs.materials.find((item) => item.id === values.materialId);
      return pushInventoryOperation('workshop.material-purchase.create', 'workshop_material_purchase', {
        materialId: values.materialId, quantity: values.quantity, unit: material?.unit,
        totalPiasters: currencyToPiasters(values.totalCost), purchaseDate: values.purchaseDate,
        paidFrom: values.paidFrom, ...(values.paidFrom === 'custody' ? { custodyAccountId: values.custodyAccountId } : {}), reason: values.reason
      });
    };
  } else if (action === 'allocate-workshop-cost') {
    title = 'تحميل تكلفة الخامة على أمر الورشة'; submitLabel = 'تسجيل التكلفة المستهلكة';
    const note = document.createElement('div'); note.className = 'inventory-note full';
    note.textContent = `${record?.materialCode} · غير موزع ${formatPiasters(record?.unallocatedPiasters)}. حمّل الكمية المستهلكة فقط؛ المتبقي يفضل أصلًا غير موزع.`; fields.push(note);
    fields.push(labelField('أمر الورشة المعتمد', 'workshopOrderId', { required: true,
      options: inventorySelect(refs.workshopOrders, (row) => `${row.displayNumber} · ${row.status}`), full: true }));
    fields.push(labelField('الكمية المستهلكة', 'quantity', { required: true, placeholder: `المتبقي ${record?.quantity} ${record?.unit}` }));
    fields.push(inventoryDateField('تاريخ تحميل التكلفة', 'allocationDate'));
    fields.push(labelField('مركز التكلفة', 'costCenterId', { options: inventorySelect(refs.costCenters, (row) => `${row.code} · ${row.name}`), full: true }));
    fields.push(labelField('سبب التحميل', 'reason', { required: true, full: true }));
    onSubmit = (values) => pushInventoryOperation('workshop.material-cost.allocate', 'workshop_material_cost_allocation', {
      purchaseId: record?.id, workshopOrderId: values.workshopOrderId, quantity: values.quantity,
      allocationDate: values.allocationDate, ...(values.costCenterId ? { costCenterId: values.costCenterId } : {}), reason: values.reason
    });
  } else {
    const issuing = action === 'issue-material'; const consuming = action === 'consume-material';
    title = issuing ? 'صرف مواد أو أدوات لموظف' : consuming ? 'تسجيل استهلاك مواد' : 'إرجاع مواد أو أدوات للمخزن';
    submitLabel = issuing ? 'صرف المواد' : consuming ? 'تسجيل الاستهلاك' : 'تسجيل الإرجاع';
    const eligibleAccounts = consuming ? materialAccounts.filter((account) => account.kind === 'material') : materialAccounts;
    fields.push(labelField('عهدة الموظف', 'custodyAccountId', { required: true, options: inventorySelect(eligibleAccounts, (row) => `${row.employeeCode} · ${row.employeeName} · ${row.kind === 'tool' ? 'أدوات' : 'مواد'}`), full: true }));
    fields.push(labelField('الخامة أو الأداة', 'materialId', { required: true, options: inventorySelect(refs.materials, (row) => `${row.code} · ${row.name} (${row.unit})`), full: true }));
    fields.push(labelField('الكمية', 'quantity', { required: true, placeholder: 'حتى 4 خانات عشرية' }));
    fields.push(inventoryDateField('تاريخ الحركة', 'movementDate'));
    if (!consuming) fields.push(labelField('مخزن الصيانة', 'warehouseId', { required: true, options: inventorySelect(stockWarehouses, (row) => `${row.code} · ${row.name}`), full: true }));
    fields.push(labelField(consuming ? 'أمر الصيانة أو الورشة' : 'الأمر المرتبط', 'orderRef', { required: consuming, options: orderOptions(overview, !consuming), full: true }));
    if (consuming) fields.push(labelField('مركز التكلفة', 'costCenterId', { options: inventorySelect(refs.costCenters, (row) => `${row.code} · ${row.name}`), full: true }));
    onSubmit = (values) => pushInventoryOperation(issuing ? 'custody.material.issue' : consuming ? 'custody.material.consume' : 'custody.material.return', 'custody_movement', {
      custodyAccountId: values.custodyAccountId, materialId: values.materialId, quantity: values.quantity, movementDate: values.movementDate,
      ...(values.warehouseId ? { warehouseId: values.warehouseId } : {}), ...splitOrderReference(values.orderRef),
      ...(values.costCenterId ? { costCenterId: values.costCenterId } : {})
    });
  }
  openDialog(title, fields, onSubmit, submitLabel);
}

function labelField(label, name, { type = 'text', placeholder = '', required = false, full = false, options = null, value = '' } = {}) {
  const wrapper = document.createElement('div');
  wrapper.className = `field${full ? ' full' : ''}`;
  const labelNode = document.createElement('label');
  labelNode.htmlFor = `field-${name}`;
  labelNode.textContent = label;
  let input;
  if (options) {
    input = document.createElement('select');
    input.append(new Option('اختار', ''));
    for (const option of options) input.append(new Option(option.label, option.value));
  } else {
    input = document.createElement('input');
    input.type = type;
    if (type === 'number') input.step = 'any';
    input.placeholder = placeholder;
  }
  input.id = `field-${name}`;
  input.name = name;
  input.required = required;
  if (value !== '') input.value = value;
  wrapper.append(labelNode, input);
  return wrapper;
}

function openDialog(title, fields, onSubmit, submitLabel = 'حفظ في V3', operationContext = null) {
  document.querySelector('#dialog-title').textContent = title;
  formFields.replaceChildren(...fields);
  formError.textContent = '';
  submitRecord.textContent = submitLabel;
  form.onsubmit = async (event) => {
    event.preventDefault();
    submitRecord.disabled = true;
    formError.textContent = '';
    try {
      const values = Object.fromEntries(new FormData(form));
      const outcome = await onSubmit(values, operationContext);
      dialog.close();
      showToast(outcome?.toastMessage || 'تم حفظ التغيير داخل MADAR V3.');
      if (state.section === 'directory') { await loadReferenceLists(); await loadDirectory(); }
      else if (state.section === 'inventory') await loadInventoryOverview();
      else await loadAdminRecords();
    } catch (error) {
      if (error.operationRejected && operationContext) operationContext.operationId = crypto.randomUUID();
      formError.textContent = error.message;
    } finally {
      submitRecord.disabled = false;
    }
  };
  dialog.showModal();
}

function optionsFrom(items, labelFor) {
  return items.map((item) => ({ value: item.id, label: labelFor(item) }));
}

async function openCreateDialog() {
  const entity = state.entity;
  const meta = DIRECTORY[entity];
  const fields = [];
  let command;
  if (entity === 'clients') {
    command = 'directory.client.create';
    fields.push(labelField('كود العميل', 'clientCode', { required: true, placeholder: 'مثال CIB-01' }));
    fields.push(labelField('اسم العرض', 'name', { required: true, placeholder: 'اسم العميل' }));
    fields.push(labelField('الاسم بالعربي', 'nameAr', { placeholder: 'اختياري' }));
    fields.push(labelField('الاسم بالإنجليزي', 'nameEn', { placeholder: 'اختياري' }));
  } else if (entity === 'areas') {
    command = 'directory.area.create';
    fields.push(labelField('العميل', 'clientId', { required: true, options: optionsFrom(state.clients, (item) => `${item.clientCode} · ${item.name}`), full: true }));
    fields.push(labelField('اسم المنطقة', 'name', { required: true, full: true }));
  } else if (entity === 'sites') {
    command = 'directory.site.create';
    fields.push(labelField('المنطقة', 'areaId', { required: true, options: optionsFrom(state.areas, (item) => `${item.clientCode} · ${item.name}`), full: true }));
    fields.push(labelField('اسم الموقع', 'name', { required: true, full: true }));
    fields.push(labelField('خط العرض', 'latitude', { type: 'number', placeholder: 'اختياري' }));
    fields.push(labelField('خط الطول', 'longitude', { type: 'number', placeholder: 'اختياري' }));
    fields.push(labelField('العنوان', 'address', { full: true, placeholder: 'اختياري' }));
  } else {
    command = 'directory.machine.create';
    const clientField = labelField('العميل', 'clientId', { required: true, options: optionsFrom(state.clients, (item) => `${item.clientCode} · ${item.name}`) });
    const siteField = labelField('الموقع', 'siteId', { options: [{ value: 'none', label: 'بدون موقع' }] });
    const siteSelect = siteField.querySelector('select');
    clientField.querySelector('select').addEventListener('change', (event) => {
      const sites = state.sites.filter((site) => site.clientId === event.currentTarget.value);
      siteSelect.replaceChildren(new Option('اختار', ''), new Option('بدون موقع', 'none'));
      for (const site of sites) siteSelect.append(new Option(site.name, site.id));
    });
    fields.push(clientField);
    fields.push(siteField);
    fields.push(labelField('كود الماكينة', 'code', { required: true }));
    fields.push(labelField('الاسم بالعربي', 'nameAr', {}));
    fields.push(labelField('الاسم بالإنجليزي', 'nameEn', {}));
    fields.push(labelField('خط العرض', 'latitude', { type: 'number', placeholder: 'اختياري' }));
    fields.push(labelField('خط الطول', 'longitude', { type: 'number', placeholder: 'اختياري' }));
  }
  const context = { operationId: crypto.randomUUID(), entityId: crypto.randomUUID(), baseVersion: null };
  openDialog(`إضافة ${meta.singular}`, fields, async (values, operationContext) => {
    const payload = { ...values };
    for (const name of ['latitude', 'longitude']) {
      if (payload[name] === '') delete payload[name];
      else if (payload[name] !== undefined) payload[name] = Number(payload[name]);
    }
    if (payload.siteId === '' || payload.siteId === 'none') payload.siteId = null;
    const hasLatitude = payload.latitude !== undefined;
    const hasLongitude = payload.longitude !== undefined;
    if (hasLatitude !== hasLongitude) throw new Error('أدخل خط العرض والطول معًا، أو اتركهما فارغين.');
    await pushOperation(command, entity.slice(0, -1), payload, operationContext);
  }, `إضافة ${meta.singular}`, context);
}

async function openMachineChange(row, change) {
  if (change === 'code') {
    const fields = [
      labelField('الكود الجديد', 'newCode', { required: true, value: row.code }),
      labelField('سبب التغيير', 'reason', { required: true, full: true, placeholder: 'اكتب سببًا واضحًا للتغيير' })
    ];
    const context = { operationId: crypto.randomUUID(), entityId: row.id, baseVersion: row.version };
    openDialog('تغيير كود الماكينة', fields, async (values, operationContext) => {
      await pushOperation('directory.machine.code.change', 'machine', values, operationContext);
    }, 'حفظ الكود', context);
    return;
  }
  const sites = state.sites.filter((site) => site.clientId === row.clientId);
  const fields = [
    labelField('الموقع الجديد', 'siteId', {
      options: [{ value: 'none', label: 'بدون موقع' }, ...optionsFrom(sites, (site) => site.name)],
      value: row.siteId ?? 'none', full: true
    }),
    labelField('سبب التغيير', 'reason', { required: true, full: true, placeholder: 'اكتب سببًا واضحًا للتغيير' })
  ];
  const context = { operationId: crypto.randomUUID(), entityId: row.id, baseVersion: row.version };
  openDialog('تغيير موقع الماكينة', fields, async (values, operationContext) => {
    await pushOperation('directory.machine.site.change', 'machine', { ...values, siteId: values.siteId === 'none' ? null : values.siteId }, operationContext);
  }, 'حفظ الموقع', context);
}

async function openMachineHistory(row) {
  machineHistoryTitle.textContent = `تاريخ هوية ${row.code}`;
  machineHistoryContent.replaceChildren();
  const loading = document.createElement('p'); loading.className = 'conflict-meta'; loading.textContent = 'جاري تحميل سجل الهوية…';
  machineHistoryContent.append(loading);
  machineHistoryDialog.showModal();
  let cursor = null;
  const cursorStack = [];
  const load = async () => {
    machineHistoryContent.replaceChildren();
    const query = new URLSearchParams({ limit: '20' });
    if (cursor) query.set('cursor', cursor);
    const page = await apiRequest(`/api/v3/maintenance/machines/${row.id}/history?${query}`);
    if (!page.events.length) {
      const empty = document.createElement('p'); empty.className = 'conflict-meta'; empty.textContent = 'مفيش تغييرات كود أو موقع مسجلة للماكينة دي.';
      machineHistoryContent.append(empty);
    }
    for (const event of page.events) {
      const card = document.createElement('article'); card.className = 'machine-history-event';
      const heading = document.createElement('div'); heading.className = 'conflict-card-head';
      const field = document.createElement('strong'); field.textContent = event.fieldLabel;
      const time = document.createElement('time'); time.dateTime = event.effectiveAt; time.textContent = new Date(event.effectiveAt).toLocaleString('ar-EG');
      heading.append(field, time); card.append(heading);
      const valueLabel = (value) => {
        if (value === null) return '—';
        if (event.field === 'site_id') {
          const site = state.sites.find((item) => item.id === value);
          return site ? `${site.clientCode} · ${site.areaName} · ${site.name}` : value;
        }
        return value;
      };
      const values = document.createElement('p'); values.className = 'machine-history-values';
      values.textContent = `من ${valueLabel(event.oldValue)} إلى ${valueLabel(event.newValue)}`; card.append(values);
      const meta = document.createElement('p'); meta.className = 'conflict-meta';
      meta.textContent = `بواسطة ${event.actorLogin || 'حساب غير معروف'} · ${event.reason}`; card.append(meta);
      machineHistoryContent.append(card);
    }
    const pagination = document.createElement('div'); pagination.className = 'pagination';
    const note = document.createElement('span'); note.textContent = 'سجل الهوية يعرض تغييرات الكود والموقع فقط.';
    const actions = document.createElement('div'); actions.className = 'pagination-actions';
    const previous = document.createElement('button'); previous.type = 'button'; previous.className = 'button button-quiet'; previous.textContent = 'السابق';
    previous.disabled = cursorStack.length === 0;
    previous.addEventListener('click', () => { cursor = cursorStack.pop() ?? null; load().catch(showHistoryError); });
    const next = document.createElement('button'); next.type = 'button'; next.className = 'button button-quiet'; next.textContent = 'التالي';
    next.disabled = !page.nextCursor;
    next.addEventListener('click', () => { cursorStack.push(cursor); cursor = page.nextCursor; load().catch(showHistoryError); });
    actions.append(previous, next); pagination.append(note, actions); machineHistoryContent.append(pagination);
  };
  function showHistoryError(error) {
    machineHistoryContent.replaceChildren();
    const message = document.createElement('p'); message.className = 'inline-error'; message.textContent = error.message;
    machineHistoryContent.append(message);
  }
  try { await load(); } catch (error) { showHistoryError(error); }
}

async function pushOperation(command, entityType, payload, operationContext) {
  const envelope = {
    operationId: operationContext.operationId, entityType, entityId: operationContext.entityId, baseVersion: operationContext.baseVersion,
    schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const result = await apiRequest('/api/v3/sync/push', {
    method: 'POST', body: JSON.stringify({ operations: [{ command, envelope, payload }] })
  });
  const response = result.results?.[0]?.response;
  if (!response || response.status !== 'applied') {
    const error = new Error(response?.errorCode ? `تعذر حفظ العملية: ${response.errorCode}` : 'تعذر حفظ العملية.');
    error.operationRejected = true;
    throw error;
  }
  return response;
}

async function loadReferenceLists() {
  try {
    [state.clients, state.areas, state.sites] = await Promise.all([
      readAll('clients'), readAll('areas'), readAll('sites')
    ]);
  } catch { /* Main screen will report API errors when loaded. */ }
}

async function readAll(entity, filters = {}) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ entity, limit: '100', ...filters });
    if (cursor) query.set('cursor', cursor);
    const result = await apiRequest('/api/v3/maintenance/directory?' + query);
    items.push(...result.items);
    if (!result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return items;
}

function buildFilters() {
  const filters = document.querySelector('#filters');
  if (!filters) return;
  filters.replaceChildren();
  filters.append(selectFilter('العميل', 'filter-client', state.clients, (item) => `${item.clientCode} · ${item.name}`, state.clientId, (value) => {
    state.clientId = value; state.areaId = ''; buildFilters(); resetAndLoad();
  }));
  if (['sites', 'machines'].includes(state.entity)) {
    const areas = state.clientId ? state.areas.filter((area) => area.clientId === state.clientId) : state.areas;
    filters.append(selectFilter('المنطقة', 'filter-area', areas, (item) => item.name, state.areaId, (value) => {
      state.areaId = value; resetAndLoad();
    }));
  }
  const searchWrap = document.createElement('label');
  searchWrap.className = 'filter-field search-field';
  const caption = document.createElement('span'); caption.textContent = 'بحث في الدليل';
  const search = document.createElement('input');
  search.id = 'directory-search'; search.className = 'toolbar-control'; search.type = 'search'; search.placeholder = 'اكتب اسمًا أو كودًا · Ctrl+K'; search.value = state.search;
  search.setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  searchWrap.append(caption, search); filters.append(searchWrap);
  let timer;
  search.addEventListener('input', () => {
    state.search = search.value; window.clearTimeout(timer); timer = window.setTimeout(resetAndLoad, 240);
  });
  const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'button button-quiet'; reset.textContent = 'مسح الفلاتر';
  reset.addEventListener('click', () => { state.search = ''; state.clientId = ''; state.areaId = ''; buildFilters(); resetAndLoad(); });
  filters.append(reset);
  updateHeader();
}

function selectFilter(caption, id, items, labelFor, selected, onChange) {
  const wrapper = document.createElement('label'); wrapper.className = 'filter-field';
  const span = document.createElement('span'); span.textContent = caption;
  const select = document.createElement('select'); select.id = id; select.className = 'toolbar-control';
  select.append(new Option('كل السجلات', ''));
  for (const item of items) select.append(new Option(labelFor(item), item.id));
  select.value = selected;
  select.addEventListener('change', () => onChange(select.value));
  wrapper.append(span, select);
  return wrapper;
}

function updateHeader() {
  const meta = DIRECTORY[state.entity];
  document.querySelector('#page-title').textContent = meta.label;
  document.querySelector('#page-subtitle').textContent = meta.subtitle;
  document.querySelector('#create-label').textContent = meta.singular;
  document.querySelector('#breadcrumbs').innerHTML = `الصيانة <span aria-hidden="true">/</span> <strong>${meta.label}</strong>`;
}

async function resetAndLoad() {
  state.cursor = null; state.cursorStack = [];
  await loadDirectory();
}

async function loadDirectory() {
  const results = document.querySelector('#results');
  if (!results || state.section !== 'directory') return;
  document.querySelector('#service-banner').hidden = true;
  results.innerHTML = '<div class="loading-state"><span class="spinner" aria-hidden="true"></span><span>جاري تحميل السجلات…</span></div>';
  const filters = new URLSearchParams({ entity: state.entity, limit: '50' });
  if (state.search.trim()) filters.set('search', state.search.trim());
  if (state.clientId && state.entity !== 'clients') filters.set('clientId', state.clientId);
  if (state.areaId && ['sites', 'machines'].includes(state.entity)) filters.set('areaId', state.areaId);
  if (state.cursor) filters.set('cursor', state.cursor);
  try {
    state.page = await apiRequest('/api/v3/maintenance/directory?' + filters);
    renderResults();
  } catch (error) {
    document.querySelector('#service-banner').hidden = false;
    results.innerHTML = '';
    const box = document.createElement('div'); box.className = 'empty-state';
    box.innerHTML = '<div><div class="empty-mark">!</div><h3>تعذر تحميل دليل الصيانة</h3><p></p></div>';
    box.querySelector('p').textContent = error.message;
    results.append(box);
  }
}

function valueCell(row, fields) {
  const cell = document.createElement('td');
  const main = document.createElement('div'); main.className = 'record-primary'; main.textContent = fields[0] ?? '—';
  cell.append(main);
  if (fields[1]) { const second = document.createElement('div'); second.className = 'record-secondary'; second.textContent = fields[1]; cell.append(second); }
  return cell;
}

function renderResults() {
  const page = state.page;
  const results = document.querySelector('#results');
  results.replaceChildren();
  const head = document.createElement('div'); head.className = 'table-head';
  head.innerHTML = '<div><div class="table-title"></div><div class="table-caption"></div></div><span class="heading-kicker"><b>V3</b> بيانات محلية</span>';
  head.querySelector('.table-title').textContent = DIRECTORY[state.entity].label;
  head.querySelector('.table-caption').textContent = page.items.length ? `يعرض ${page.items.length} سجل في الصفحة` : 'لا توجد سجلات مطابقة للفلاتر.';
  results.append(head);
  if (!page.items.length) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    empty.innerHTML = '<div><div class="empty-mark">＋</div><h3>الدليل لسه فاضي</h3><p>أضف أول سجل من الزر أعلى الصفحة. كل السجلات الجديدة تروح لقاعدة V3 المحلية.</p></div>';
    results.append(empty);
  } else {
    const tableWrap = document.createElement('div'); tableWrap.className = 'table-scroll';
    const table = document.createElement('table');
    const thead = document.createElement('thead'); const header = document.createElement('tr');
    for (const label of columnsFor(state.entity)) { const th = document.createElement('th'); th.textContent = label; header.append(th); }
    thead.append(header); table.append(thead);
    const tbody = document.createElement('tbody');
    for (const row of page.items) tbody.append(renderRow(row));
    table.append(tbody); tableWrap.append(table); results.append(tableWrap);
  }
  const pagination = document.createElement('div'); pagination.className = 'pagination';
  const info = document.createElement('span'); info.textContent = 'الترتيب ثابت حسب معرّف السجل';
  const actions = document.createElement('div'); actions.className = 'pagination-actions';
  const prev = document.createElement('button'); prev.className = 'button button-quiet'; prev.textContent = 'السابق'; prev.disabled = state.cursorStack.length === 0;
  prev.addEventListener('click', async () => { state.cursor = state.cursorStack.pop() ?? null; await loadDirectory(); });
  const next = document.createElement('button'); next.className = 'button button-quiet'; next.textContent = 'التالي'; next.disabled = !page.hasMore || !page.nextCursor;
  next.addEventListener('click', async () => { state.cursorStack.push(state.cursor); state.cursor = page.nextCursor; await loadDirectory(); });
  actions.append(prev, next); pagination.append(info, actions); results.append(pagination);
}

function columnsFor(entity) {
  if (entity === 'clients') return ['الكود', 'اسم العميل', 'الحالة', 'النسخة'];
  if (entity === 'areas') return ['العميل', 'المنطقة', 'الحالة', 'النسخة'];
  if (entity === 'sites') return ['العميل', 'الموقع', 'المنطقة', 'الإحداثيات'];
  return ['كود الماكينة', 'العميل', 'الموقع', 'الحالة', 'إجراء'];
}

function statusPill(status) {
  const cell = document.createElement('td'); const pill = document.createElement('span'); pill.className = 'status-pill';
  pill.textContent = status === 'active' ? 'نشط' : status === 'inactive' ? 'غير نشط' : status;
  cell.append(pill); return cell;
}

function renderRow(row) {
  const tr = document.createElement('tr');
  if (state.entity === 'clients') {
    tr.append(valueCell(row, [row.clientCode, 'معرّف V3: ' + row.id]), valueCell(row, [row.name, row.nameAr || row.nameEn]), statusPill(row.status), valueCell(row, ['نسخة ' + row.version]));
  } else if (state.entity === 'areas') {
    tr.append(valueCell(row, [row.clientCode, row.clientName]), valueCell(row, [row.name, 'معرّف V3: ' + row.id]), statusPill(row.status), valueCell(row, ['نسخة ' + row.version]));
  } else if (state.entity === 'sites') {
    tr.append(valueCell(row, [row.clientCode, row.clientName]), valueCell(row, [row.name, row.address]), valueCell(row, [row.areaName]), valueCell(row, [row.latitude === null || row.latitude === undefined ? '—' : `${row.latitude}, ${row.longitude}`]));
  } else {
    tr.append(valueCell(row, [row.code, row.nameAr || row.nameEn || '']), valueCell(row, [row.clientCode, row.clientName]), valueCell(row, [row.siteName || 'بدون موقع', row.areaName]), statusPill(row.status));
    const actions = document.createElement('td'); const group = document.createElement('div'); group.className = 'row-actions';
    const code = document.createElement('button'); code.className = 'row-action'; code.textContent = 'تغيير الكود'; code.addEventListener('click', () => openMachineChange(row, 'code'));
    const site = document.createElement('button'); site.className = 'row-action'; site.textContent = 'تغيير الموقع'; site.addEventListener('click', () => openMachineChange(row, 'site'));
    const history = document.createElement('button'); history.className = 'row-action'; history.textContent = 'سجل الهوية'; history.addEventListener('click', () => openMachineHistory(row));
    group.append(code, site, history); actions.append(group); tr.append(actions);
  }
  return tr;
}

async function initialize() {
  try {
    await apiRequest('/api/v3/health');
    try {
      const setup = await apiRequest('/api/v3/setup/status');
      if (setup.setupRequired === true) {
        renderFirstAdmin();
        return;
      }
    } catch { /* A server without local runtime DB still serves the login shell. */ }
    renderLogin();
  } catch (error) {
    renderLogin(error.message);
  }
}

initialize();








function fmtEgp(piasters) {
  const num = Number(piasters || 0) / 100;
  return num.toLocaleString('ar-EG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ج.م';
}

function escapeHtmlSafe(v) {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function openSalesPaymentAllocationDialog(clientId, clientName) {
  const all = await apiRequest('/api/v3/sales/invoices?limit=100');
  const invoices = (all.invoices ?? [])
    .filter((row) => row.client_id === clientId && ['issued', 'partially_paid'].includes(row.status)
      && Number(row.remaining_piasters) > 0)
    .sort((a, b) => String(a.due_date || '9999-12-31').localeCompare(String(b.due_date || '9999-12-31'))
      || String(a.issued_at || '').localeCompare(String(b.issued_at || ''))
      || String(a.document_number).localeCompare(String(b.document_number)));
  if (!invoices.length) { alert('لا توجد فواتير مستحقة لهذا العميل.'); return; }
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const dialog = document.createElement('div');
  dialog.className = 'modal-card';
  const form = document.createElement('form');
  form.className = 'form-grid';
  form.innerHTML =
    '<h3>تحصيل وتوزيع على الفواتير — ' + escapeHtmlSafe(clientName) + '</h3>' +
    '<p class="muted">التوزيع المقترح يبدأ بالأقدم استحقاقًا ويتحدث من إجمالي التحصيل؛ يمكنك تعديله يدويًا. أي زيادة على قيمة فاتورة تظهر كرصيد دائن للعميل.</p>' +
    '<label><span>تاريخ التحصيل</span><input name="receivedDate" class="input" type="date" required value="' +
      new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }) + '"></label>' +
    '<div class="table-wrap"><table class="data-table"><thead><tr><th>الفاتورة (أقدم أولًا)</th><th>الاستحقاق</th><th>المتبقي</th><th>تخصيص التحصيل (ج.م)</th></tr></thead><tbody>' +
      invoices.map((row, index) =>
        '<tr><td>' + escapeHtmlSafe(row.document_number) + '<br><span class="muted">' + escapeHtmlSafe(row.status) + '</span></td>' +
        '<td>' + escapeHtmlSafe(String(row.due_date || '—').slice(0, 10)) + '</td>' +
        '<td>' + fmtEgp(row.remaining_piasters) + '</td><td><input class="input" type="number" min="0" step="0.01" ' +
          'name="allocation-' + index + '" data-invoice-id="' + escapeHtmlSafe(row.id) + '" data-remaining="' + escapeHtmlSafe(row.remaining_piasters) + '" value="0"></td></tr>'
      ).join('') +
    '</tbody></table></div>' +
    '<label><span>إجمالي التحصيل النقدي (ج.م)</span><input name="amountEgp" class="input" type="number" min="0.01" step="0.01" required></label>' +
    '<p class="inline-error" data-role="err" hidden></p>' +
    '<div class="v3-toolbar"><button type="submit" class="button button-primary">تسجيل سند التحصيل والتوزيع</button>' +
      '<button type="button" class="button button-quiet" data-role="cancel">إلغاء</button></div>';
  dialog.append(form);
  backdrop.append(dialog);
  document.body.append(backdrop);
  form.querySelector('[data-role="cancel"]').addEventListener('click', () => backdrop.remove());
  form.elements.amountEgp.addEventListener('input', () => {
    let unallocated = Math.max(0, Math.round(Number(form.elements.amountEgp.value) * 100) || 0);
    const inputs = [...form.querySelectorAll('[data-invoice-id]')];
    const suggestion = inputs.map((input) => {
      const due = Math.max(0, Number(input.getAttribute('data-remaining')) || 0);
      const amount = Math.min(due, unallocated);
      unallocated -= amount;
      return amount;
    });
    if (unallocated > 0 && suggestion.length) suggestion[0] += unallocated;
    inputs.forEach((input, index) => { input.value = (suggestion[index] / 100).toFixed(2); });
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = form.querySelector('[data-role="err"]');
    err.hidden = true;
    try {
      const amountPiasters = Math.round(Number(form.elements.amountEgp.value) * 100);
      if (!Number.isSafeInteger(amountPiasters) || amountPiasters <= 0) throw new Error('أدخل مبلغ تحصيل صحيحًا أكبر من صفر.');
      const allocations = [];
      let allocated = 0;
      form.querySelectorAll('[data-invoice-id]').forEach((input) => {
        const piasters = Math.round(Number(input.value || 0) * 100);
        if (!Number.isSafeInteger(piasters) || piasters < 0) throw new Error('تخصيص إحدى الفواتير غير صحيح.');
        if (piasters > 0) {
          allocations.push({ invoiceId: input.getAttribute('data-invoice-id'), amountPiasters: piasters });
          allocated += piasters;
        }
      });
      if (allocations.length === 0 || allocated !== amountPiasters) throw new Error('إجمالي التخصيص يجب أن يساوي مبلغ التحصيل بالكامل.');
      const response = await submitV3SyncOperation('sales.payment.collect', 'payment', crypto.randomUUID(), {
        clientId, receivedDate: form.elements.receivedDate.value, amountPiasters, allocations
      });
      if (response?.status !== 'applied') throw new Error('تعذر تسجيل التحصيل: ' + (response?.errorCode || 'خطأ غير معروف'));
      showToast('تم تسجيل سند التحصيل وتوزيعه على ' + allocations.length + ' فاتورة.');
      backdrop.remove();
      await renderInvoicesConsole();
    } catch (error) {
      err.textContent = error.message || 'تعذر تسجيل التحصيل.';
      err.hidden = false;
    }
  });
}

async function renderOverviewConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs'); if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>لوحة القيادة</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><div class="panel-head"><div><p class="eyebrow">MADAR V3</p><h2>لوحة القيادة</h2></div></div><p class="muted">جاري تحميل المؤشرات...</p></section>';
  try {
    const data = await apiRequest('/api/v3/dashboard/overview');
    const ops = data.operations ?? {};
    const fin = data.finance;
    const kpis = [
      ['العملاء', ops.clients ?? 0],
      ['المناطق', ops.areas ?? 0],
      ['الماكينات', ops.machines ?? 0],
      ['الدورات النشطة', ops.active_cycles ?? 0],
      ['الكروت المفتوحة', ops.open_cards ?? 0],
      ['الزيارات المكتملة', ops.completed_visits ?? 0],
      ['ورشة (انتظار)', ops.wk_queued ?? 0],
      ['ورشة (تنفيذ)', ops.wk_in_progress ?? 0],
      ['ورشة (جاهز)', ops.wk_ready ?? 0],
      ['ورشة (مسلّم)', ops.wk_delivered ?? 0],
      ['تعارضات معلقة', ops.pending_conflicts ?? 0],
      ['اعتمادات معلقة', ops.pending_approvals ?? 0]
    ];
    if (fin) {
      kpis.push(
        ['إجمالي الفواتير', fin.invoiceCount],
        ['قيمة الفواتير', fmtEgp(fin.invoiceTotalPiasters)],
        ['الوارد للخزنة', fmtEgp(fin.treasuryInPiasters)],
        ['المنصرف من الخزنة', fmtEgp(fin.treasuryOutPiasters)],
        ['صافي الخزنة', fmtEgp(fin.treasuryNetPiasters)]
      );
    }
    content.innerHTML = `
      <section class="panel">
        <div class="panel-head">
          <div><p class="eyebrow">نظرة شاملة مباشرة</p><h2>لوحة قيادة MADAR V3</h2></div>
          <button type="button" class="button button-quiet" id="overview-refresh">تحديث</button>
        </div>
        <div class="v3-kpi-grid">
          ${kpis.map(([label, val]) => `<article class="v3-kpi-card"><span class="v3-kpi-label">${escapeHtmlSafe(label)}</span><strong class="v3-kpi-value">${escapeHtmlSafe(val)}</strong></article>`).join('')}
        </div>
      </section>`;
    document.querySelector('#overview-refresh')?.addEventListener('click', renderOverviewConsole);
  } catch (err) {
    content.innerHTML = `<section class="panel"><h2>لوحة القيادة</h2><p class="inline-error">${escapeHtmlSafe(err.message)}</p></section>`;
  }
}

async function renderInvoicesConsole(statusFilter = '') {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs'); if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>المبيعات والفواتير</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><h2>المبيعات والفواتير</h2><p class="muted">جاري التحميل...</p></section>';
  try {
    const query = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
    const data = await apiRequest('/api/v3/sales/invoices' + query);
    const rows = data.invoices ?? [];
    let clients = [];
    try { clients = (await apiRequest('/api/v3/sales/clients')).clients ?? []; } catch { clients = []; }
    content.innerHTML = `
      <section class="panel v3-printable">
        <div class="panel-head">
          <div><p class="eyebrow">المبيعات والفواتير</p><h2>سجل الفواتير (${rows.length})</h2></div>
          <div class="v3-toolbar">
            <select id="inv-status-filter" class="input">
              <option value="">كل الحالات</option>
              <option value="issued" ${statusFilter === 'issued' ? 'selected' : ''}>صادرة</option>
              <option value="partially_paid" ${statusFilter === 'partially_paid' ? 'selected' : ''}>مدفوعة جزئيًا</option>
              <option value="paid" ${statusFilter === 'paid' ? 'selected' : ''}>مدفوعة</option>
              <option value="overpaid" ${statusFilter === 'overpaid' ? 'selected' : ''}>زائدة التحصيل</option>
              <option value="cancelled" ${statusFilter === 'cancelled' ? 'selected' : ''}>ملغاة</option>
            </select>
            <button type="button" class="button button-primary" id="inv-new">＋ فاتورة بيع جديدة</button>
            <button type="button" class="button button-quiet" id="inv-overdue">المتأخرات والتذكيرات</button>
            <button type="button" class="button button-quiet" id="inv-print">طباعة A4</button>
          </div>
        </div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>رقم الفاتورة</th><th>العميل</th><th>المصدر</th><th>الحالة</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي / الدائن</th><th>الاستحقاق</th><th>إجراء</th></tr></thead>
          <tbody>
            ${rows.length ? rows.map((r) => `<tr>
              <td>${escapeHtmlSafe(r.document_number)}</td>
              <td>${escapeHtmlSafe(r.client_name ?? '—')}</td>
              <td>${r.quotation_number ? 'عرض ' + escapeHtmlSafe(r.quotation_number) : (r.extra_cost_id ? 'تكلفة إضافية' : (r.work_order_id ? 'أمر ورشة' : 'بيع مباشر'))}</td>
              <td><span class="badge">${escapeHtmlSafe(({ issued: 'غير مدفوعة', partially_paid: 'جزئية', paid: 'مدفوعة', overpaid: 'زائدة', cancelled: 'ملغاة', reversed: 'معكوسة' })[r.status] ?? r.status)}</span></td>
              <td>${fmtEgp(r.total_piasters)}</td>
              <td>${fmtEgp(r.paid_piasters)}</td>
              <td>${fmtEgp(r.remaining_piasters)}</td>
              <td>${escapeHtmlSafe(String(r.due_date ?? '—').slice(0, 10))}</td>
              <td>
                <button type="button" class="button button-quiet" data-inv-pdf="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}">PDF</button>
                <button type="button" class="button button-quiet" data-inv-versions="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}">إصدارات المستند</button>
                <button type="button" class="button button-quiet" data-inv-files="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}">المرفقات</button>
                ${r.client_id ? `<button type="button" class="button button-quiet" data-inv-statement="${escapeHtmlSafe(r.client_id)}" data-inv-client-name="${escapeHtmlSafe(r.client_name ?? 'عميل')}">كشف العميل PDF</button>` : ''}
                <button type="button" class="button button-quiet" data-inv-resend="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}">إعادة إرسال</button>
                ${['issued', 'partially_paid'].includes(r.status)
                  ? `<button type="button" class="button button-primary" data-inv-pay="${escapeHtmlSafe(r.id)}" data-inv-client="${escapeHtmlSafe(r.client_id ?? '')}">تحصيل وتوزيع</button>`
                  : ''}
                ${['issued', 'partially_paid', 'paid', 'overpaid'].includes(r.status)
                  ? `<button type="button" class="button button-quiet" data-inv-cancel="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}" data-inv-paid="${escapeHtmlSafe(r.paid_piasters ?? 0)}">إلغاء / مردود</button>`
                  : ''}
                ${['paid', 'overpaid'].includes(r.status)
                  ? `<button type="button" class="button button-quiet" data-inv-additional="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}">فاتورة إضافية مرتبطة</button><button type="button" class="button button-quiet" data-inv-revise="${escapeHtmlSafe(r.id)}" data-inv-number="${escapeHtmlSafe(r.document_number)}">إصدار مراجعة موثق</button>`
                  : ''}
              </td>
            </tr>`).join('') : '<tr><td colspan="9">لا توجد فواتير مطابقة.</td></tr>'}
          </tbody>
        </table></div>
        <div id="inv-overdue-report" class="v3-section-gap"></div>
      </section>`;
    document.querySelector('#inv-status-filter')?.addEventListener('change', (e) => renderInvoicesConsole(e.target.value));
    document.querySelector('#inv-print')?.addEventListener('click', () => window.print());
    content.querySelectorAll('[data-inv-files]').forEach((button) => button.addEventListener('click', async () => {
      try { await openInvoiceFilesDialog(button.getAttribute('data-inv-files'), button.getAttribute('data-inv-number')); }
      catch (error) { alert(error.message || 'تعذر فتح مرفقات الفاتورة.'); }
    }));
    content.querySelectorAll('[data-inv-cancel]').forEach((button) => button.addEventListener('click', () => {
      const invoiceId = button.getAttribute('data-inv-cancel');
      const collectedEgp = (Number(button.getAttribute('data-inv-paid')) / 100).toFixed(2);
      openSimpleActionDialog({
        title: 'إلغاء فاتورة ' + button.getAttribute('data-inv-number') + ' مع تحديد المردود',
        submitLabel: 'تأكيد الإلغاء والقيد العكسي',
        fields: [
          { name: 'cancellationDate', label: 'تاريخ الإلغاء', type: 'date', value: new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }) },
          { name: 'refundedEgp', label: 'المبلغ المردود نقدًا (ج.م) — المقبوض ' + collectedEgp, type: 'number', value: collectedEgp },
          { name: 'reason', label: 'سبب الإلغاء', type: 'text' }
        ],
        onSubmit: async (values) => {
          const refundedPiasters = Math.round(Number(values.refundedEgp) * 100);
          if (!Number.isSafeInteger(refundedPiasters) || refundedPiasters < 0) throw new Error('أدخل مبلغ مردود صحيحًا.');
          const response = await submitV3SyncOperation('sales.invoice.cancel', 'invoice', invoiceId, {
            cancellationDate: values.cancellationDate,
            refundedPiasters,
            reason: values.reason
          });
          if (response?.status !== 'applied') throw new Error('تعذر إلغاء الفاتورة: ' + (response?.errorCode || 'خطأ غير معروف'));
          showToast('تم الإلغاء: مردود ' + fmtEgp(response.refundedPiasters) + '، محتفظ به ' +
            fmtEgp(response.retainedPiasters) + '، تكلفة فعلية ' + fmtEgp(response.actualCostPiasters) +
            '، أثر الربح ' + fmtEgp(response.orderProfitImpactPiasters) + '.');
          await renderInvoicesConsole(statusFilter);
        }
      });
    }));
    content.querySelectorAll('[data-inv-additional]').forEach((button) => button.addEventListener('click', () => {
      const invoiceId = button.getAttribute('data-inv-additional');
      const fields = [
        { name: 'invoiceDate', label: 'تاريخ الفاتورة الإضافية', type: 'date', value: new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }) },
        { name: 'dueDate', label: 'تاريخ الاستحقاق (اختياري)', type: 'date', required: false },
        { name: 'description', label: 'وصف الإضافة', type: 'text' },
        { name: 'quantity', label: 'الكمية', type: 'number', value: '1' },
        { name: 'unitPriceEgp', label: 'سعر الوحدة (ج.م)', type: 'number' },
        { name: 'discountEgp', label: 'خصم على الإجمالي (ج.م، اختياري)', type: 'number', required: false },
        { name: 'taxPercent', label: 'ضريبة القيمة المضافة % (اختياري، بلا نسبة افتراضية)', type: 'number', required: false }
      ];
      openSimpleActionDialog({
        title: 'فاتورة إضافية مرتبطة بـ' + button.getAttribute('data-inv-number'),
        submitLabel: 'إصدار فاتورة إضافية جديدة',
        fields,
        onSubmit: async (values) => {
          const unitPricePiasters = Math.round(Number(values.unitPriceEgp) * 100);
          const discountPiasters = values.discountEgp === '' ? undefined : Math.round(Number(values.discountEgp) * 100);
          const taxRateBps = values.taxPercent === '' ? undefined : Math.round(Number(values.taxPercent) * 100);
          const quantity = String(values.quantity || '').trim();
          if (!Number.isSafeInteger(unitPricePiasters) || unitPricePiasters <= 0
              || (discountPiasters !== undefined && (!Number.isSafeInteger(discountPiasters) || discountPiasters < 0))
              || (taxRateBps !== undefined && (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10_000))) {
            throw new Error('راجع السعر والخصم ونسبة الضريبة المدخلة.');
          }
          const payload = {
            sourceInvoiceId: invoiceId, invoiceDate: values.invoiceDate,
            items: [{ description: values.description, quantity, unitPricePiasters }]
          };
          if (values.dueDate) payload.dueDate = values.dueDate;
          if (discountPiasters !== undefined) payload.discountPiasters = discountPiasters;
          if (taxRateBps !== undefined) payload.taxRateBps = taxRateBps;
          const result = await submitV3SyncOperation('sales.invoice.additional-issue', 'invoice', crypto.randomUUID(), payload);
          if (result?.status !== 'applied' || !result.invoiceId) throw new Error('تعذر إصدار الفاتورة الإضافية.');
          showToast('صدرت فاتورة إضافية جديدة ' + result.documentNumber + ' مرتبطة بالأصل؛ لم يُعدّل المستند المسدد.');
          await renderInvoicesConsole(statusFilter);
        }
      });
    }));
    content.querySelectorAll('[data-inv-revise]').forEach((button) => button.addEventListener('click', async () => {
      const invoiceId = button.getAttribute('data-inv-revise');
      try {
        const original = await apiRequest('/api/v3/sales/invoices/' + encodeURIComponent(invoiceId) + '/document');
        const fields = [
          { name: 'reason', label: 'سبب إصدار المراجعة', type: 'text' },
          ...(original.items ?? []).map((item, index) => ({
            name: 'description-' + index, label: 'وصف البند ' + (index + 1) + ' (الكمية والسعر ثابتان)', type: 'text', value: item.description
          }))
        ];
        openSimpleActionDialog({
          title: 'إصدار مراجعة موثق للفاتورة ' + button.getAttribute('data-inv-number'),
          submitLabel: 'حفظ المراجعة دون تغيير القيم المالية',
          fields,
          onSubmit: async (values) => {
            const itemDescriptions = (original.items ?? []).map((_, index) => values['description-' + index]);
            const result = await submitV3SyncOperation('sales.invoice.document-revise', 'invoice', invoiceId, {
              reason: values.reason, itemDescriptions
            }, original.entityVersion);
            if (result?.status !== 'applied') throw new Error('تعذر حفظ إصدار المراجعة.');
            showToast('حُفظ إصدار مراجعة ' + result.version + ' مع بقاء القيم المالية كما هي. يمكن تنزيله مع رقم الإصدار.');
            await renderInvoicesConsole(statusFilter);
          }
        });
      } catch (error) { alert(error.message || 'تعذر تحميل تفاصيل الفاتورة لإصدار مراجعة.'); }
    }));
    document.querySelector('#inv-overdue')?.addEventListener('click', async () => {
      const box = document.querySelector('#inv-overdue-report');
      if (!box) return;
      box.innerHTML = '<p class="muted">جاري مراجعة الفواتير المستحقة والمتأخرة...</p>';
      try {
        const data = await apiRequest('/api/v3/sales/overdue?limit=200');
        const overdue = data.invoices ?? [];
        box.innerHTML =
          '<div class="panel-head"><div><p class="eyebrow">تذكير محلي للأدمن</p><h3>الفواتير المتأخرة (' + overdue.length + ')</h3>' +
          '<p class="muted">سجّل تذكيرًا داخليًا مرة واحدة لكل فاتورة متأخرة؛ لا ترسل رسائل أو إشعارات خارجية تلقائيًا.</p></div>' +
          '<button type="button" class="button button-primary" id="inv-generate-overdue-reminders">تسجيل التذكيرات محليًا</button></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>العميل</th><th>الفاتورة</th><th>الاستحقاق</th><th>الإجمالي</th><th>المتبقي</th><th>الإجراء</th></tr></thead><tbody>' +
          (overdue.length ? overdue.map((row) =>
            '<tr><td>' + escapeHtmlSafe(row.clientName) + '</td><td>' + escapeHtmlSafe(row.documentNumber) + '</td><td>' +
            escapeHtmlSafe(row.dueDate) + '</td><td>' + fmtEgp(row.totalPiasters) + '</td><td>' + fmtEgp(row.remainingPiasters) +
            '</td><td><button type="button" class="button button-quiet" data-overdue-statement="' + escapeHtmlSafe(row.clientId) + '" data-overdue-name="' + escapeHtmlSafe(row.clientName) + '">كشف العميل PDF</button></td></tr>'
          ).join('') : '<tr><td colspan="6">لا توجد فواتير متأخرة بمبالغ مستحقة.</td></tr>') +
          '</tbody></table></div>';
        box.querySelectorAll('[data-overdue-statement]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const clientId = btn.getAttribute('data-overdue-statement');
            const clientName = btn.getAttribute('data-overdue-name');
            try {
              await downloadAuthorizedFile('/api/v3/sales/customers/' + encodeURIComponent(clientId) + '/statement/pdf',
                'MADAR-V3-customer-statement-' + clientId + '.pdf', 'تم تجهيز كشف العميل ' + clientName + ' PDF.');
            } catch (err) { alert(err.message || 'تعذر تحميل كشف الحساب.'); }
          });
        });
        box.querySelector('#inv-generate-overdue-reminders')?.addEventListener('click', async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          try {
            const result = await submitV3SyncOperation(
              'sales.overdue.reminders.generate', 'sales_reminder_batch', crypto.randomUUID(), {}
            );
            if (result?.status !== 'applied') throw new Error('تعذر تسجيل التذكيرات محليًا.');
            showToast(`تم تسجيل ${result.generatedCount ?? 0} تذكير محلي للأدمن؛ لم يُرسل أي إشعار خارجي.`);
          } catch (err) {
            button.disabled = false;
            alert(err.message || 'تعذر تسجيل التذكيرات.');
          }
        });
      } catch (err) {
        box.innerHTML = '<p class="inline-error">' + escapeHtmlSafe(err.message) + '</p>';
      }
    });
    content.querySelectorAll('[data-inv-statement]').forEach((btn) => btn.addEventListener('click', async () => {
      const clientId = btn.getAttribute('data-inv-statement');
      const clientName = btn.getAttribute('data-inv-client-name');
      try {
        await downloadAuthorizedFile('/api/v3/sales/customers/' + encodeURIComponent(clientId) + '/statement/pdf',
          'MADAR-V3-customer-statement-' + clientId + '.pdf', 'تم تجهيز كشف العميل ' + clientName + ' PDF.');
      } catch (err) { alert(err.message || 'تعذر تحميل كشف الحساب.'); }
    }));
    document.querySelector('#inv-new')?.addEventListener('click', () => {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
      openSimpleActionDialog({
        title: 'إصدار فاتورة بيع مباشرة',
        submitLabel: 'إصدار الفاتورة',
        fields: [
          { name: 'clientId', label: 'العميل', type: 'select', required: false, options: [{ value: '', label: 'عميل نقدي (Walk-in)' }, ...clients.map((c) => ({ value: c.id, label: `${c.code} — ${c.name}` }))] },
          { name: 'invoiceDate', label: 'تاريخ الفاتورة', type: 'date', value: today },
          { name: 'dueDate', label: 'تاريخ الاستحقاق (اختياري)', type: 'date', required: false },
          { name: 'description', label: 'وصف الصنف / الخدمة', type: 'text', placeholder: 'استاند أكريليك شفاف 10×7 سم' },
          { name: 'quantity', label: 'الكمية', type: 'number', value: '1' },
          { name: 'unitPriceEgp', label: 'سعر الوحدة (ج.م)', type: 'number', placeholder: '300' },
          { name: 'taxPercent', label: 'نسبة الضريبة % (اختياري)', type: 'number', value: '0', required: false }
        ],
        onSubmit: async (vals) => {
          const qty = Number(vals.quantity);
          const unitPiasters = Math.round(Number(vals.unitPriceEgp) * 100);
          const taxPercent = Number(vals.taxPercent || 0);
          const description = String(vals.description || '').trim();
          if (!description) throw new Error('وصف الصنف مطلوب.');
          if (!Number.isFinite(qty) || qty <= 0) throw new Error('الكمية لازم تكون أكبر من صفر.');
          if (!Number.isSafeInteger(unitPiasters) || unitPiasters <= 0) throw new Error('سعر الوحدة لازم يكون أكبر من صفر.');
          if (!Number.isFinite(taxPercent) || taxPercent < 0 || taxPercent > 100) throw new Error('نسبة الضريبة لازم تكون بين 0 و100.');
          const payload = {
            invoiceDate: vals.invoiceDate || today,
            dueDate: vals.dueDate ? vals.dueDate : null,
            items: [{ description, quantity: Number.isInteger(qty) ? qty : Number(qty.toFixed(4)), unitPricePiasters: unitPiasters }]
          };
          if (vals.clientId) payload.clientId = vals.clientId;
          if (taxPercent > 0) payload.taxRateBps = Math.round(taxPercent * 100);
          const response = await submitV3SyncOperation('sales.invoice.quick-issue', 'invoice', crypto.randomUUID(), payload);
          showToast(`تم إصدار الفاتورة ${response?.details?.documentNumber || ''} برقم نهائي.`);
          await renderInvoicesConsole(statusFilter);
        }
      });
    });
    content.querySelectorAll('[data-inv-pdf]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await downloadInvoicePdf(btn.getAttribute('data-inv-pdf'), btn.getAttribute('data-inv-number'));
        } catch (err) {
          alert(err.message || 'تعذر تحميل ملف الفاتورة.');
        } finally {
          btn.disabled = false;
        }
      });
    });
    content.querySelectorAll('[data-inv-versions]').forEach((btn) => btn.addEventListener('click', async () => {
      const invoiceId = btn.getAttribute('data-inv-versions');
      const documentNumber = btn.getAttribute('data-inv-number');
      btn.disabled = true;
      try {
        const result = await apiRequest(`/api/v3/sales/invoices/${encodeURIComponent(invoiceId)}/versions`);
        const versions = result.versions ?? [];
        if (!versions.length) throw new Error('لا توجد إصدارات محفوظة لهذا المستند.');
        openSimpleActionDialog({
          title: 'الإصدارات المحفوظة · ' + documentNumber,
          submitLabel: 'تنزيل PDF لهذا الإصدار',
          fields: [{
            name: 'version', label: 'الإصدار (كل إصدار يحتفظ بنسخته)', type: 'select',
            options: versions.map((entry) => ({
              value: String(entry.version),
              label: `إصدار ${entry.version} · ${entry.reason} · ${new Date(entry.changedAt).toLocaleString('ar-EG')}`
            }))
          }],
          onSubmit: async (values) => {
            const selected = Number(values.version);
            if (!versions.some((entry) => entry.version === selected)) throw new Error('الإصدار المطلوب غير موجود.');
            await downloadInvoicePdf(invoiceId, documentNumber, selected);
          }
        });
      } catch (err) {
        alert(err.message || 'تعذر تحميل قائمة الإصدارات.');
      } finally { btn.disabled = false; }
    }));
    content.querySelectorAll('[data-inv-resend]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await resendInvoiceManually(btn.getAttribute('data-inv-resend'), btn.getAttribute('data-inv-number'));
        } catch (err) {
          alert(err.message || 'تعذر تسجيل إعادة إرسال الفاتورة.');
        } finally {
          btn.disabled = false;
        }
      });
    });
    content.querySelectorAll('[data-inv-pay]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const clientId = btn.getAttribute('data-inv-client');
        const clientName = btn.closest('tr')?.children?.[1]?.textContent?.trim() || 'العميل';
        openSalesPaymentAllocationDialog(clientId, clientName).catch((err) => alert(err.message || 'تعذر فتح شاشة التحصيل.'));
      });
    });
  } catch (err) {
    content.innerHTML = `<section class="panel"><h2>المبيعات والفواتير</h2><p class="inline-error">${escapeHtmlSafe(err.message)}</p></section>`;
  }
}

async function renderTreasuryConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs'); if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>الخزنة والمالية</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><h2>الخزنة والمالية</h2><p class="muted">جاري التحميل...</p></section>';
  try {
    const data = await apiRequest('/api/v3/treasury/overview');
    const t = data.totals ?? {};
    const rows = data.entries ?? [];
    content.innerHTML = `
      <section class="panel">
        <div class="panel-head">
          <div><p class="eyebrow">الخزنة والدفتر</p><h2>حركة الخزنة والمالية</h2></div>
          <div class="v3-toolbar">
            <button type="button" class="button button-primary" id="tr-new-receipt">＋ إيراد نقدي</button>
            <button type="button" class="button button-quiet" id="tr-new-expense">＋ مصروف</button>
            <button type="button" class="button button-quiet" id="tr-profitability">تقارير الربحية والفترات</button>
            <button type="button" class="button button-quiet" id="tr-refresh">تحديث</button>
          </div>
        </div>
        <div class="v3-kpi-grid">
          <article class="v3-kpi-card"><span class="v3-kpi-label">إجمالي الوارد</span><strong class="v3-kpi-value">${fmtEgp(t.totalInPiasters)}</strong></article>
          <article class="v3-kpi-card"><span class="v3-kpi-label">إجمالي المنصرف</span><strong class="v3-kpi-value">${fmtEgp(t.totalOutPiasters)}</strong></article>
          <article class="v3-kpi-card"><span class="v3-kpi-label">صافي الرصيد</span><strong class="v3-kpi-value">${fmtEgp(t.netPiasters)}</strong></article>
          <article class="v3-kpi-card"><span class="v3-kpi-label">عدد الحركات</span><strong class="v3-kpi-value">${escapeHtmlSafe(t.totalEntries ?? 0)}</strong></article>
        </div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>الاتجاه</th><th>النوع</th><th>المبلغ</th><th>الحالة</th><th>التاريخ</th></tr></thead>
          <tbody>
            ${rows.map((r) => `<tr><td>${r.direction === 'in' ? 'وارد' : 'منصرف'}</td><td>${escapeHtmlSafe(r.kind)}</td><td>${fmtEgp(r.amount_piasters)}</td><td><span class="badge">${escapeHtmlSafe(r.status)}</span></td><td>${escapeHtmlSafe(String(r.occurred_at ?? '').slice(0, 10))}</td></tr>`).join('')}
          </tbody>
        </table></div>
        <div id="finance-profitability-report" class="v3-section-gap"></div>
      </section>`;
    document.querySelector('#tr-refresh')?.addEventListener('click', renderTreasuryConsole);
    document.querySelector('#tr-profitability')?.addEventListener('click', () => {
      openSimpleActionDialog({
        title: 'تقرير الربحية والفترات',
        submitLabel: 'عرض التقرير',
        fields: [
          { name: 'fromMonth', label: 'من شهر (YYYY-MM)', type: 'text', value: new Date().toISOString().slice(0, 7) },
          { name: 'toMonth', label: 'إلى شهر (YYYY-MM)', type: 'text', value: new Date().toISOString().slice(0, 7) }
        ],
        onSubmit: async (vals) => {
          const fromMonth = String(vals.fromMonth || '').trim();
          const toMonth = String(vals.toMonth || '').trim();
          const report = await apiRequest('/api/v3/finance/profitability?fromMonth=' + encodeURIComponent(fromMonth) + '&toMonth=' + encodeURIComponent(toMonth));
          const box = document.querySelector('#finance-profitability-report');
          if (!box) return;
          const pnl = report.profitAndLoss ?? {};
          const treasury = report.treasury ?? {};
          const receivables = report.receivables ?? {};
          const centers = report.costCenters ?? [];
          const orders = report.orderProfitability ?? [];
          const percent = (value) => value === null || value === undefined ? 'غير متاح' : escapeHtmlSafe(value) + '%';
          box.innerHTML =
            '<div class="panel-head"><div><p class="eyebrow">تقرير مالي منفصل</p><h3>نتائج الفترة ' + escapeHtmlSafe(fromMonth) + ' — ' + escapeHtmlSafe(toMonth) + '</h3></div></div>' +
            '<h4>الأرباح والخسائر (قيود مرحلة)</h4>' +
            '<div class="v3-kpi-grid">' +
              '<article class="v3-kpi-card"><span class="v3-kpi-label">الإيرادات</span><strong class="v3-kpi-value">' + fmtEgp(pnl.revenuePiasters) + '</strong></article>' +
              '<article class="v3-kpi-card"><span class="v3-kpi-label">المصروفات</span><strong class="v3-kpi-value">' + fmtEgp(pnl.expensePiasters) + '</strong></article>' +
              '<article class="v3-kpi-card"><span class="v3-kpi-label">صافي الربح</span><strong class="v3-kpi-value">' + fmtEgp(pnl.netProfitPiasters) + '</strong></article>' +
              '<article class="v3-kpi-card"><span class="v3-kpi-label">هامش الربح / الزيادة على التكلفة</span><strong class="v3-kpi-value">' + percent(pnl.profitMarginPercent) + ' / ' + percent(pnl.markupOnCostPercent) + '</strong></article>' +
            '</div>' +
            '<h4>حركة الخزنة (نقد فعلي)</h4><p>وارد ' + fmtEgp(treasury.inflowPiasters) + ' — منصرف ' + fmtEgp(treasury.outflowPiasters) + ' — الصافي ' + fmtEgp(treasury.netMovementPiasters) + '</p>' +
            '<h4>المستحقات (فواتير البيع وتخصيصات التحصيل)</h4><p>فواتير ' + fmtEgp(receivables.invoicedPiasters) + ' — مخصص للتحصيل ' + fmtEgp(receivables.allocatedPiasters) + ' — متبقي ' + fmtEgp(receivables.remainingPiasters) + ' — رصيد دائن للعميل ' + fmtEgp(receivables.customerCreditPiasters) + '</p>' +
            '<h4>ربحية الأقسام قبل/بعد التوزيع الإداري</h4>' +
            '<div class="table-wrap"><table class="data-table"><thead><tr><th>المركز</th><th>الإيراد</th><th>التكلفة شاملة الأجور</th><th>توزيع إداري</th><th>الربح قبل</th><th>الربح بعد</th><th>الهامش قبل/بعد</th></tr></thead><tbody>' +
              (centers.length ? centers.map((row) => '<tr><td>' + escapeHtmlSafe(row.name) + '</td><td>' + fmtEgp(row.revenuePiasters) + '</td><td>' + fmtEgp(row.expensePiasters) + '</td><td>' + fmtEgp(row.allocatedAdminPiasters) + '</td><td>' + fmtEgp(row.profitBeforeAdminPiasters) + '</td><td>' + fmtEgp(row.profitAfterAdminPiasters) + '</td><td>' + percent(row.profitMarginPercent) + ' / ' + percent(row.profitMarginAfterAdminPercent) + '</td></tr>').join('') : '<tr><td colspan="7">لا توجد مراكز تكلفة نشطة.</td></tr>') +
            '</tbody></table></div>' +
            '<h4>الربح المباشر لأوامر الورشة</h4>' +
            '<div class="table-wrap"><table class="data-table"><thead><tr><th>الأمر</th><th>الحالة</th><th>إيراد الفواتير المرتبطة</th><th>تكلفة خامة/إضافية مرحلة ومعتمدة</th><th>الربح المباشر</th><th>الهامش</th></tr></thead><tbody>' +
              (orders.length ? orders.map((row) => '<tr><td>' + escapeHtmlSafe(row.displayNumber) + '</td><td>' + escapeHtmlSafe(row.status) + '</td><td>' + fmtEgp(row.revenuePiasters) + '</td><td>' + fmtEgp(row.directCostPiasters) + '</td><td>' + fmtEgp(row.directProfitPiasters) + '</td><td>' + percent(row.profitMarginPercent) + '</td></tr>').join('') : '<tr><td colspan="6">لا توجد أوامر ذات تكاليف مباشرة مرحلة أو فواتير مرتبطة ضمن الفترة.</td></tr>') +
            '</tbody></table></div>';
          showToast('تم تحميل التقرير؛ النقد والمستحقات والربح معروضة كمقاييس منفصلة.');
        }
      });
    });
    document.querySelector('#tr-new-receipt')?.addEventListener('click', () => {
      openSimpleActionDialog({
        title: 'تسجيل إيراد نقدي في الخزنة',
        submitLabel: 'تسجيل الإيراد',
        fields: [
          { name: 'amountEgp', label: 'المبلغ (ج.م)', type: 'number', placeholder: '1000' },
          { name: 'note', label: 'البيان', type: 'text', placeholder: 'تحصيل عام' }
        ],
        onSubmit: async (vals) => {
          const piasters = Math.round(Number(vals.amountEgp) * 100);
          if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل مبلغًا صحيحًا أكبر من صفر.');
          await submitV3SyncOperation('treasury.receipt.create', 'treasury_entry', crypto.randomUUID(), {
            amountPiasters: piasters,
            description: String(vals.note || '').trim() || 'إيراد نقدي',
            occurredAt: new Date().toISOString()
          });
          await renderTreasuryConsole();
        }
      });
    });
    document.querySelector('#tr-new-expense')?.addEventListener('click', () => {
      openSimpleActionDialog({
        title: 'تسجيل مصروف من الخزنة',
        submitLabel: 'تسجيل المصروف',
        fields: [
          { name: 'amountEgp', label: 'المبلغ (ج.م)', type: 'number', placeholder: '250' },
          { name: 'category', label: 'التصنيف', type: 'text', placeholder: 'نثريات تشغيل' },
          { name: 'note', label: 'البيان', type: 'text', placeholder: 'تفاصيل المصروف' }
        ],
        onSubmit: async (vals) => {
          const piasters = Math.round(Number(vals.amountEgp) * 100);
          if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل مبلغًا صحيحًا أكبر من صفر.');
          await submitV3SyncOperation('treasury.expense.create', 'treasury_entry', crypto.randomUUID(), {
            amountPiasters: piasters,
            category: String(vals.category || '').trim() || 'operating',
            description: String(vals.note || '').trim() || 'مصروف خزنة',
            occurredAt: new Date().toISOString()
          });
          await renderTreasuryConsole();
        }
      });
    });
  } catch (err) {
    content.innerHTML = `<section class="panel"><h2>الخزنة والمالية</h2><p class="inline-error">${escapeHtmlSafe(err.message)}</p></section>`;
  }
}

async function renderWorkshopConsole(statusFilter = '') {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs'); if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>أوامر الورشة</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><h2>أوامر الورشة</h2><p class="muted">جاري التحميل...</p></section>';
  try {
    const query = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
    const data = await apiRequest('/api/v3/workshop/orders/admin' + query);
    const rows = data.orders ?? [];
    let extraCosts = [];
    try { extraCosts = (await apiRequest('/api/v3/workshop/extra-costs?limit=100')).extraCosts ?? []; } catch { extraCosts = []; }
    content.innerHTML = `
      <section class="panel">
        <div class="panel-head">
          <div><p class="eyebrow">التشغيل والإنتاج</p><h2>أوامر الورشة (${rows.length})</h2></div>
          <select id="wk-status-filter" class="input">
            <option value="">كل الحالات</option>
            <option value="queued" ${statusFilter === 'queued' ? 'selected' : ''}>في الانتظار</option>
            <option value="in_progress" ${statusFilter === 'in_progress' ? 'selected' : ''}>قيد التنفيذ</option>
            <option value="ready" ${statusFilter === 'ready' ? 'selected' : ''}>جاهز للتسليم</option>
            <option value="delivered" ${statusFilter === 'delivered' ? 'selected' : ''}>تم التسليم</option>
          </select>
        </div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>رقم الأمر</th><th>الوصف</th><th>الكمية</th><th>الموظف</th><th>الحالة</th><th>إجراء</th></tr></thead>
          <tbody>
            ${rows.length ? rows.map((r) => `<tr><td>${escapeHtmlSafe(r.display_number)}</td><td>${escapeHtmlSafe(r.accepted_scope?.itemDescription ?? '—')}</td><td>${escapeHtmlSafe(r.accepted_scope?.quantity ?? '—')}</td><td>${escapeHtmlSafe(r.employee_name ?? 'غير معين')}</td><td><span class="badge">${escapeHtmlSafe(r.status)}</span></td><td>${
      r.status === 'queued'
        ? '<button type="button" class="button button-quiet" data-wk-action="accept" data-wk-id="' + escapeHtmlSafe(r.id) + '" data-wk-ver="' + escapeHtmlSafe(r.version ?? 1) + '">استلام</button>'
        : r.status === 'in_progress'
          ? '<button type="button" class="button button-quiet" data-wk-action="complete" data-wk-id="' + escapeHtmlSafe(r.id) + '" data-wk-ver="' + escapeHtmlSafe(r.version ?? 1) + '">إنهاء</button>'
          : r.status === 'ready'
            ? '<button type="button" class="button button-primary" data-wk-action="deliver" data-wk-id="' + escapeHtmlSafe(r.id) + '" data-wk-ver="' + escapeHtmlSafe(r.version ?? 1) + '">تأكيد التسليم</button>'
            : '—'
    }</td></tr>`).join('') : '<tr><td colspan="6">لا توجد أوامر مطابقة.</td></tr>'}
          </tbody>
        </table></div>
        <div class="panel-head v3-section-gap"><div><p class="eyebrow">المصروفات الإضافية وتوزيع التكلفة</p><h3>تكاليف إضافية (${extraCosts.length})</h3></div></div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>أمر الورشة</th><th>التصنيف</th><th>المبلغ</th><th>نصيب العميل</th><th>نصيب الشركة / أثر الربح</th><th>الفاتورة الإضافية</th><th>إجراء</th></tr></thead>
          <tbody>
            ${extraCosts.length ? extraCosts.map((ec) => `<tr>
              <td>${escapeHtmlSafe(ec.workOrderNumber ?? '—')}</td>
              <td>${escapeHtmlSafe(ec.category ?? '—')}</td>
              <td>${fmtEgp(ec.amountPiasters)}</td>
              <td>${ec.approved ? fmtEgp(ec.customerSharePiasters ?? 0) : 'بانتظار الاعتماد'}</td>
              <td>${ec.approved ? `${fmtEgp(ec.companySharePiasters ?? 0)} <span class="muted">(الأثر ${fmtEgp(ec.profitImpactPiasters ?? 0)})</span>` : '—'}</td>
              <td>${ec.additionalInvoiceId ? `${escapeHtmlSafe(ec.additionalInvoiceNumber ?? '—')} <button type="button" class="button button-quiet" data-ec-pdf="${escapeHtmlSafe(ec.additionalInvoiceId)}" data-ec-number="${escapeHtmlSafe(ec.additionalInvoiceNumber ?? '')}">PDF</button>` : '—'}</td>
              <td>${!ec.approved ? `<button type="button" class="button button-primary" data-ec-approve="${escapeHtmlSafe(ec.id)}" data-ec-amount="${escapeHtmlSafe(ec.amountPiasters ?? 0)}">اعتماد وتوزيع</button>` : 'تم الاعتماد'}</td>
            </tr>`).join('') : '<tr><td colspan="7">لا توجد مصروفات إضافية مسجلة.</td></tr>'}
          </tbody>
        </table></div>
      </section>`;
    document.querySelector('#wk-status-filter')?.addEventListener('change', (e) => renderWorkshopConsole(e.target.value));
    content.querySelectorAll('[data-wk-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.getAttribute('data-wk-action');
        const id = btn.getAttribute('data-wk-id');
        const ver = Number(btn.getAttribute('data-wk-ver')) || 1;
        const cmd = action === 'accept' ? 'workshop.order.accept'
          : action === 'complete' ? 'workshop.order.complete' : 'workshop.delivery.confirm';
        const payload = action === 'deliver'
          ? { workOrderId: id, acceptedByCustomer: true, deliveredAt: new Date().toISOString() }
          : { workOrderId: id };
        try {
          await submitV3SyncOperation(cmd, 'workshop_order', id, payload, ver);
          await renderWorkshopConsole(statusFilter);
        } catch (err) {
          alert(err.message || 'تعذر تنفيذ إجراء أمر الورشة.');
        }
      });
    });
    content.querySelectorAll('[data-ec-approve]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ecId = btn.getAttribute('data-ec-approve');
        const maxEgp = (Number(btn.getAttribute('data-ec-amount')) || 0) / 100;
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
        openSimpleActionDialog({
          title: 'اعتماد المصروف الإضافي وتوزيع التكلفة',
          submitLabel: 'اعتماد',
          fields: [
            { name: 'customerShareEgp', label: `نصيب العميل من المبلغ (حتى ${maxEgp.toFixed(2)} ج.م)`, type: 'number', value: '0' },
            { name: 'invoiceDate', label: 'تاريخ الاعتماد / الفاتورة الإضافية', type: 'date', value: today }
          ],
          onSubmit: async (vals) => {
            const customerShare = Math.round(Number(vals.customerShareEgp) * 100);
            const maxPiasters = Number(btn.getAttribute('data-ec-amount')) || 0;
            if (!Number.isSafeInteger(customerShare) || customerShare < 0) throw new Error('نصيب العميل لازم يكون مبلغًا صحيحًا غير سالب.');
            if (customerShare > maxPiasters) throw new Error('نصيب العميل أكبر من قيمة المصروف الإضافي.');
            const response = await submitV3SyncOperation('workshop.extra-cost.approve', 'order_extra_cost', ecId, {
              extraCostId: ecId,
              customerSharePiasters: customerShare,
              invoiceDate: vals.invoiceDate || today
            });
            const d = response?.details;
            showToast(d?.additionalInvoiceDocumentNumber
              ? `تم الاعتماد وإصدار الفاتورة الإضافية ${d.additionalInvoiceDocumentNumber}.`
              : 'تم اعتماد المصروف الإضافي وتحميله على الشركة.');
            await renderWorkshopConsole(statusFilter);
          }
        });
      });
    });
    content.querySelectorAll('[data-ec-pdf]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await downloadInvoicePdf(btn.getAttribute('data-ec-pdf'), btn.getAttribute('data-ec-number'));
        } catch (err) {
          alert(err.message || 'تعذر تحميل ملف الفاتورة الإضافية.');
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    content.innerHTML = `<section class="panel"><h2>أوامر الورشة</h2><p class="inline-error">${escapeHtmlSafe(err.message)}</p></section>`;
  }
}

async function renderHealthCenterConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs'); if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>مركز صحة النظام</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><h2>مركز صحة النظام</h2><p class="muted">جاري الفحص...</p></section>';
  try {
    const data = await apiRequest('/api/v3/admin/health-center');
    let emergency = null;
    try { emergency = await apiRequest('/api/v3/admin/emergency/status'); } catch { emergency = null; }
    const checks = data.checks ?? [];
    content.innerHTML = `
      <section class="panel">
        <div class="panel-head">
          <div><p class="eyebrow">المرحلة 27 · وضع معزول</p><h2>مركز صحة النظام: ${escapeHtmlSafe(data.status)}</h2></div>
          <button type="button" class="button button-quiet" id="hc-refresh">إعادة الفحص</button>
        </div>
        <div class="v3-kpi-grid">
          <article class="v3-kpi-card"><span class="v3-kpi-label">قاعدة البيانات</span><strong class="v3-kpi-value">${escapeHtmlSafe(data.database?.name ?? '—')}</strong></article>
          <article class="v3-kpi-card"><span class="v3-kpi-label">زمن الاستجابة</span><strong class="v3-kpi-value">${escapeHtmlSafe(data.database?.latencyMs ?? 0)} ms</strong></article>
          <article class="v3-kpi-card"><span class="v3-kpi-label">إصدار المخطط</span><strong class="v3-kpi-value">v${escapeHtmlSafe(data.database?.schemaVersion ?? '—')}</strong></article>
          <article class="v3-kpi-card"><span class="v3-kpi-label">المراقبة الخارجية</span><strong class="v3-kpi-value">معطلة (آمن)</strong></article>
        </div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>الفحص</th><th>الحالة</th><th>التفاصيل</th></tr></thead>
          <tbody>
            ${checks.map((c) => `<tr><td>${escapeHtmlSafe(c.label)}</td><td><span class="badge">${escapeHtmlSafe(c.status)}</span></td><td>${escapeHtmlSafe(c.detail)}</td></tr>`).join('')}
          </tbody>
        </table></div>
        ${emergency ? (
          '<div class="panel-head v3-section-gap"><div><p class="eyebrow">المرحلة 24 · الطوارئ والشبكة المحلية</p><h3>منسق الطوارئ (LAN)</h3></div></div>' +
          '<div class="v3-kpi-grid">' +
          '<article class="v3-kpi-card"><span class="v3-kpi-label">وضع التشغيل</span><strong class="v3-kpi-value">' + escapeHtmlSafe(emergency.mode) + '</strong></article>' +
          '<article class="v3-kpi-card"><span class="v3-kpi-label">هدف المزامنة</span><strong class="v3-kpi-value">' + escapeHtmlSafe(emergency.syncTarget) + '</strong></article>' +
          '<article class="v3-kpi-card"><span class="v3-kpi-label">الأجهزة النشطة</span><strong class="v3-kpi-value">' + escapeHtmlSafe(emergency.activePeerCount ?? 0) + '</strong></article>' +
          '<article class="v3-kpi-card"><span class="v3-kpi-label">حالة الحصة والمساحة</span><strong class="v3-kpi-value">' + escapeHtmlSafe(emergency.quota?.mode ?? "normal") + '</strong></article>' +
          '</div>'
        ) : ''}
        <div class="panel-head v3-section-gap">
          <div><p class="eyebrow">المرحلة 07 · معاينة فقط</p><h3>سجلات ملفات غير مرتبطة</h3></div>
          <button type="button" class="button button-quiet" id="unlinked-files-preview">معاينة السجلات</button>
        </div>
        <p class="muted">يعرض سجلات الفهرس التي لا ترتبط بسجلات أعمال معروفة. لا يفحص ملفات القرص ولا يحذف أو يغيّر أي ملف.</p>
        <div id="unlinked-files-results" aria-live="polite"><p class="muted">اضغط «معاينة السجلات» لقراءة قائمة محدودة.</p></div>
        <div class="panel-head v3-section-gap">
          <div><p class="eyebrow">مراجعة محلية موثوقة</p><h3>فحص محتوى الملفات المعلقة</h3></div>
          <button type="button" class="button button-quiet" id="file-review-refresh">تحديث القائمة</button>
        </div>
        <p class="muted">يستخدم Microsoft Defender عبر AMSI على هذا الجهاز. لا يُقبل الملف ولا يصبح قابلًا للتنزيل إلا بعد نتيجة نظيفة مسجلة؛ تعذر الفحص يُبقيه محجوبًا.</p>
        <div id="file-review-status" aria-live="polite"></div>
        <div id="file-review-results" aria-live="polite"><p class="muted">جاري تحميل الملفات المعلقة...</p></div>
      </section>`;
    document.querySelector('#hc-refresh')?.addEventListener('click', renderHealthCenterConsole);
    document.querySelector('#unlinked-files-preview')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const results = document.querySelector('#unlinked-files-results');
      if (!button || !results) return;
      button.disabled = true;
      results.innerHTML = '<p class="muted">جاري قراءة المعاينة...</p>';
      try {
        const preview = await apiRequest('/api/v3/admin/files/unlinked?limit=100');
        const files = Array.isArray(preview.files) ? preview.files : [];
        results.innerHTML = files.length ? `
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>اسم الملف</th><th>الحجم</th><th>فحص المحتوى</th><th>تاريخ السجل</th><th>التصنيف</th></tr></thead>
            <tbody>${files.map((file) => `<tr>
              <td>${escapeHtmlSafe(file.displayName)}<br><small>${escapeHtmlSafe(file.fileId)}</small></td>
              <td>${escapeHtmlSafe(formatBytes(file.byteSize))}</td>
              <td>${escapeHtmlSafe(file.scanState)}</td>
              <td>${escapeHtmlSafe(formatDateTime(file.createdAt))}</td>
              <td>${escapeHtmlSafe(file.classification)}</td>
            </tr>`).join('')}</tbody>
          </table></div>
          <p class="muted">عدد النتائج: ${files.length} · فحص التخزين: غير منفذ · الحذف: غير متاح.</p>
        ` : '<p class="empty-state">لا توجد سجلات ملفات غير مرتبطة ضمن هذه المعاينة.</p>';
      } catch (error) {
        results.innerHTML = `<p class="inline-error">${escapeHtmlSafe(error.message || 'تعذر تحميل المعاينة.')}</p>`;
      } finally {
        button.disabled = false;
      }
    });
    const reviewResults = document.querySelector('#file-review-results');
    const reviewStatus = document.querySelector('#file-review-status');
    const refreshPendingReviews = async () => {
      if (!reviewResults) return;
      reviewResults.innerHTML = '<p class="muted">جاري تحميل الملفات المعلقة...</p>';
      try {
        const result = await apiRequest('/api/v3/admin/files/pending-scan?limit=100');
        const files = Array.isArray(result.files) ? result.files : [];
        reviewResults.innerHTML = files.length ? `
          <div class="table-wrap"><table class="data-table">
            <thead><tr><th>الملف</th><th>الحجم</th><th>روابط نشطة</th><th>الحالة</th><th>الإجراء</th></tr></thead>
            <tbody>${files.map((file) => `<tr>
              <td>${escapeHtmlSafe(file.displayName)}<br><small>${escapeHtmlSafe(file.fileId)}</small></td>
              <td>${escapeHtmlSafe(formatBytes(file.byteSize))}</td>
              <td>${escapeHtmlSafe(file.activeLinkCount)}</td>
              <td>${escapeHtmlSafe(file.scanState)}</td>
              <td><button type="button" class="button button-quiet" data-file-content-scan="${escapeHtmlSafe(file.fileId)}">فحص الآن</button></td>
            </tr>`).join('')}</tbody>
          </table></div>
          <p class="muted">المعروض ${files.length} كحد أقصى. الملفات غير المدرجة لا تُقبل تلقائيًا.</p>
        ` : '<p class="empty-state">لا توجد ملفات محلية معلقة للفحص.</p>';
        reviewResults.querySelectorAll('[data-file-content-scan]').forEach((scanButton) => {
          scanButton.addEventListener('click', async () => {
            scanButton.disabled = true;
            if (reviewStatus) reviewStatus.innerHTML = '<p class="muted">جاري فحص البايتات المفكوكة في الذاكرة محليًا...</p>';
            try {
              const fileId = scanButton.getAttribute('data-file-content-scan');
              const scanned = await apiRequest(`/api/v3/admin/files/${encodeURIComponent(fileId)}/scan`, {
                method: 'POST',
                body: JSON.stringify({})
              });
              if (reviewStatus) {
                const accepted = scanned.scanState === 'accepted';
                reviewStatus.innerHTML = `<p class="${accepted ? 'success-note' : 'inline-error'}">${accepted ? 'نتيجة نظيفة؛ تم قبول الملف وتسجيل المراجعة.' : 'تم عزل الملف بعد اكتشاف محتوى مرفوض.'} · ${escapeHtmlSafe(scanned.engine)} · تعريف ${escapeHtmlSafe(scanned.signatureVersion)}</p>`;
              }
              await refreshPendingReviews();
            } catch (error) {
              if (reviewStatus) reviewStatus.innerHTML = `<p class="inline-error">${escapeHtmlSafe(error.message || 'تعذر فحص الملف؛ سيظل محجوبًا.')}</p>`;
              scanButton.disabled = false;
            }
          });
        });
      } catch (error) {
        reviewResults.innerHTML = `<p class="inline-error">${escapeHtmlSafe(error.message || 'تعذر تحميل الملفات المعلقة.')}</p>`;
      }
    };
    document.querySelector('#file-review-refresh')?.addEventListener('click', refreshPendingReviews);
    await refreshPendingReviews();
  } catch (err) {
    content.innerHTML = `<section class="panel"><h2>مركز صحة النظام</h2><p class="inline-error">${escapeHtmlSafe(err.message)}</p></section>`;
  }
}


async function submitV3SyncOperation(command, entityType, entityId, payload, baseVersion = null) {
  const result = await apiRequest('/api/v3/sync/push', {
    method: 'POST',
    body: JSON.stringify({
      operations: [{
        command,
        envelope: {
          operationId: crypto.randomUUID(),
          entityType,
          entityId: entityId || crypto.randomUUID(),
          schemaVersion: 1,
          baseVersion: baseVersion === null ? null : Number(baseVersion),
          occurredAt: new Date().toISOString()
        },
        payload
      }]
    })
  });
  const first = result?.results?.[0];
  if (!first || first.error) {
    throw new Error(first?.error?.message || 'تعذر تنفيذ العملية.');
  }
  return first.response;
}

function openSimpleActionDialog({ title, fields, submitLabel, onSubmit }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const dialog = document.createElement('div');
  dialog.className = 'modal-card';
  const form = document.createElement('form');
  form.className = 'form-grid';
  form.innerHTML = '<h3>' + escapeHtmlSafe(title) + '</h3>' +
    fields.map((f) =>
      '<label><span>' + escapeHtmlSafe(f.label) + '</span>' +
      (f.type === 'select'
        ? '<select name="' + escapeHtmlSafe(f.name) + '" class="input">' +
            f.options.map((o) => '<option value="' + escapeHtmlSafe(o.value) + '">' + escapeHtmlSafe(o.label) + '</option>').join('') +
          '</select>'
        : '<input name="' + escapeHtmlSafe(f.name) + '" class="input" type="' + escapeHtmlSafe(f.type || 'text') + '"' +
          (f.required !== false ? ' required' : '') +
          (f.placeholder ? ' placeholder="' + escapeHtmlSafe(f.placeholder) + '"' : '') +
          (f.value !== undefined ? ' value="' + escapeHtmlSafe(f.value) + '"' : '') + '>') +
      '</label>'
    ).join('') +
    '<p class="inline-error" data-role="err" hidden></p>' +
    '<div class="v3-toolbar"><button type="submit" class="button button-primary">' + escapeHtmlSafe(submitLabel || 'حفظ') + '</button>' +
    '<button type="button" class="button button-quiet" data-role="cancel">إلغاء</button></div>';
  dialog.append(form);
  backdrop.append(dialog);
  document.body.append(backdrop);
  form.querySelector('[data-role="cancel"]').addEventListener('click', () => backdrop.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = form.querySelector('[data-role="err"]');
    errEl.hidden = true;
    const values = Object.fromEntries(new FormData(form).entries());
    try {
      await onSubmit(values);
      backdrop.remove();
    } catch (err) {
      errEl.textContent = err.message || 'تعذر حفظ العملية.';
      errEl.hidden = false;
    }
  });
}


async function renderQuotationsConsole(statusFilter = '') {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs');
  if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>عروض الأسعار</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><h2>عروض الأسعار</h2><p class="muted">جاري التحميل...</p></section>';
  try {
    const query = statusFilter ? '?status=' + encodeURIComponent(statusFilter) : '';
    const data = await apiRequest('/api/v3/sales/quotations' + query);
    const rows = data.quotations ?? [];
    content.innerHTML =
      '<section class="panel">' +
        '<div class="panel-head">' +
          '<div><p class="eyebrow">المبيعات والورشة</p><h2>عروض الأسعار (' + rows.length + ')</h2></div>' +
          '<div class="v3-toolbar">' +
            '<select id="qt-status-filter" class="input">' +
              '<option value="">كل الحالات</option>' +
              '<option value="draft"' + (statusFilter === 'draft' ? ' selected' : '') + '>مسودة</option>' +
              '<option value="converted"' + (statusFilter === 'converted' ? ' selected' : '') + '>محوّل لأمر ورشة</option>' +
            '</select>' +
            '<button type="button" class="button button-primary" id="qt-new">＋ عرض سعر جديد</button>' +
          '</div>' +
        '</div>' +
        '<div class="table-wrap"><table class="data-table">' +
          '<thead><tr><th>رقم العرض</th><th>الوصف</th><th>الكمية</th><th>الإجمالي</th><th>الحالة</th><th>أمر الورشة</th><th>الفاتورة</th><th>إجراء</th></tr></thead>' +
          '<tbody>' +
            (rows.length ? rows.map((r) =>
              '<tr>' +
                '<td>' + escapeHtmlSafe(r.display_number) + '</td>' +
                '<td>' + escapeHtmlSafe(r.item_description ?? '—') + '</td>' +
                '<td>' + escapeHtmlSafe(r.quantity ?? '—') + '</td>' +
                '<td>' + fmtEgp(r.line_total_piasters) + '</td>' +
                '<td><span class="badge">' + escapeHtmlSafe(r.status) + '</span></td>' +
                '<td>' + escapeHtmlSafe(r.work_order_number ?? '—') + '</td>' +
                '<td>' + (r.invoice_id
                  ? escapeHtmlSafe(r.invoice_number ?? '—') +
                    ' <button type="button" class="button button-quiet" data-qt-pdf="' + escapeHtmlSafe(r.invoice_id) + '" data-qt-number="' + escapeHtmlSafe(r.invoice_number ?? '') + '">PDF</button>' +
                    ' <button type="button" class="button button-quiet" data-qt-resend="' + escapeHtmlSafe(r.invoice_id) + '" data-qt-number="' + escapeHtmlSafe(r.invoice_number ?? '') + '">إعادة إرسال</button>'
                  : '—') + '</td>' +
                '<td>' + (!r.work_order_id
                  ? '<button type="button" class="button button-primary" data-qt-approve="' + escapeHtmlSafe(r.id) + '">اعتماد وتحويل</button>'
                  : 'تم التحويل') + '</td>' +
              '</tr>'
            ).join('') : '<tr><td colspan="8">لا توجد عروض أسعار مطابقة.</td></tr>') +
          '</tbody>' +
        '</table></div>' +
      '</section>';
    document.querySelector('#qt-status-filter')?.addEventListener('change', (e) => renderQuotationsConsole(e.target.value));
    document.querySelector('#qt-new')?.addEventListener('click', () => {
      openSimpleActionDialog({
        title: 'إنشاء عرض سعر جديد',
        submitLabel: 'حفظ عرض السعر',
        fields: [
          { name: 'displayNumber', label: 'رقم العرض', type: 'text', placeholder: 'Q-2026-101' },
          { name: 'description', label: 'وصف الصنف / العمل', type: 'text', placeholder: 'استاند أكريليك شفاف 10×7 سم بقاعدة خشب' },
          { name: 'quantity', label: 'الكمية', type: 'number', value: '10' },
          { name: 'unitPriceEgp', label: 'سعر الوحدة (ج.م)', type: 'number', placeholder: '300' }
        ],
        onSubmit: async (vals) => {
          const qty = Number(vals.quantity);
          const unitPiasters = Math.round(Number(vals.unitPriceEgp) * 100);
          if (!Number.isFinite(qty) || qty <= 0) throw new Error('الكمية لازم تكون أكبر من صفر.');
          if (!Number.isSafeInteger(unitPiasters) || unitPiasters <= 0) throw new Error('سعر الوحدة لازم يكون أكبر من صفر.');
          const qId = crypto.randomUUID();
          await submitV3SyncOperation('quotation.create', 'quotation', qId, {
            displayNumber: String(vals.displayNumber || '').trim(),
            description: String(vals.description || '').trim(),
            quantity: qty,
            unitPricePiasters: unitPiasters
          });
          await renderQuotationsConsole(statusFilter);
        }
      });
    });
    content.querySelectorAll('[data-qt-approve]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const qId = btn.getAttribute('data-qt-approve');
        btn.disabled = true;
        try {
          const response = await submitV3SyncOperation('quotation.approve', 'quotation', qId, { quotationId: qId });
          const invoiceNumber = response?.details?.documentNumber;
          showToast(invoiceNumber ? `تم اعتماد العرض وإنشاء أمر الورشة والفاتورة ${invoiceNumber}.` : 'تم اعتماد العرض.');
          await renderQuotationsConsole(statusFilter);
        } catch (err) {
          btn.disabled = false;
          alert(err.message || 'تعذر اعتماد عرض السعر.');
        }
      });
    });
    content.querySelectorAll('[data-qt-pdf]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await downloadInvoicePdf(btn.getAttribute('data-qt-pdf'), btn.getAttribute('data-qt-number'));
        } catch (err) {
          alert(err.message || 'تعذر تحميل ملف الفاتورة.');
        } finally {
          btn.disabled = false;
        }
      });
    });
    content.querySelectorAll('[data-qt-resend]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await resendInvoiceManually(btn.getAttribute('data-qt-resend'), btn.getAttribute('data-qt-number'));
        } catch (err) {
          alert(err.message || 'تعذر تسجيل إعادة إرسال الفاتورة.');
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    content.innerHTML = '<section class="panel"><h2>عروض الأسعار</h2><p class="inline-error">' + escapeHtmlSafe(err.message) + '</p></section>';
  }
}


async function renderPayrollConsole() {
  const content = document.querySelector('.content');
  if (!content) return;
  const bc = document.querySelector('#breadcrumbs');
  if (bc) bc.innerHTML = 'إدارة النظام <span aria-hidden="true">/</span> <strong>الرواتب والسُلف</strong>';
  const createButton = document.querySelector('#create-button');
  if (createButton) createButton.hidden = true;
  content.innerHTML = '<section class="panel"><h2>الرواتب والسُلف</h2><p class="muted">جاري التحميل...</p></section>';
  try {
    const data = await apiRequest('/api/v3/payroll/overview');
    const runs = data.runs ?? [];
    const advances = data.advances ?? [];
    const employees = data.employees ?? [];
    content.innerHTML =
      '<section class="panel">' +
        '<div class="panel-head">' +
          '<div><p class="eyebrow">شؤون الموظفين والأجور</p><h2>مسير الرواتب الشهري (' + runs.length + ')</h2></div>' +
          '<div class="v3-toolbar">' +
            '<button type="button" class="button button-primary" id="pay-new-run">＋ تحضير مسير شهر</button>' +
            '<button type="button" class="button button-quiet" id="pay-new-adv">＋ صرف سُلفة</button>' +
            '<button type="button" class="button button-quiet" id="pay-new-salary">＋ سجل أجر</button>' +
            '<button type="button" class="button button-quiet" id="pay-new-adjustment">＋ حركة أجر</button>' +
            '<button type="button" class="button button-quiet" id="pay-cost-centers">تقرير مراكز التكلفة</button>' +
            '<button type="button" class="button button-quiet" id="pay-refresh">تحديث</button>' +
          '</div>' +
        '</div>' +
        '<div class="table-wrap"><table class="data-table">' +
          '<thead><tr><th>الشهر</th><th>عدد الموظفين</th><th>الصافي</th><th>المدفوع</th><th>الحالة</th><th>إجراء</th></tr></thead>' +
          '<tbody>' +
            (runs.length ? runs.map((r) =>
              '<tr>' +
                '<td>' + escapeHtmlSafe(r.month) + '</td>' +
                '<td>' + escapeHtmlSafe(r.line_count ?? 0) + '</td>' +
                '<td>' + fmtEgp(r.total_net_piasters) + '</td>' +
                '<td>' + fmtEgp(r.total_paid_piasters) + '</td>' +
                '<td><span class="badge">' + escapeHtmlSafe(r.status) + '</span></td>' +
                '<td><div class="v3-toolbar">' +
                  (r.status === 'prepared'
                    ? '<button type="button" class="button button-primary" data-pay-approve="' + escapeHtmlSafe(r.id) + '">اعتماد المسير</button>'
                    : '') +
                  '<button type="button" class="button button-quiet" data-pay-report="' + escapeHtmlSafe(r.id) + '">تفاصيل ودفع</button>' +
                  '<button type="button" class="button button-quiet" data-pay-pdf="' + escapeHtmlSafe(r.id) + '" data-pay-month="' + escapeHtmlSafe(r.month) + '">PDF</button>' +
                  '<button type="button" class="button button-quiet" data-pay-xlsx="' + escapeHtmlSafe(r.id) + '" data-pay-month="' + escapeHtmlSafe(r.month) + '">Excel</button>' +
                '</div></td>' +
              '</tr>'
            ).join('') : '<tr><td colspan="6">لا توجد مسيرات رواتب مسجلة.</td></tr>') +
          '</tbody>' +
        '</table></div>' +
        '<div id="pay-run-detail" class="v3-section-gap"></div>' +
        '<div class="panel-head v3-section-gap"><div><p class="eyebrow">السُلف المفتوحة</p><h3>سجل السُلف (' + advances.length + ')</h3></div></div>' +
        '<div class="table-wrap"><table class="data-table">' +
          '<thead><tr><th>الموظف</th><th>المبلغ</th><th>الحالة</th><th>تاريخ الصرف</th></tr></thead>' +
          '<tbody>' +
            (advances.length ? advances.map((adv) =>
              '<tr><td>' + escapeHtmlSafe(adv.employee_name ?? '—') + '</td><td>' + fmtEgp(adv.principal_piasters) + '</td><td><span class="badge">' + escapeHtmlSafe(adv.status) + '</span></td><td>' + escapeHtmlSafe(String(adv.issued_at ?? '').slice(0, 10)) + '</td></tr>'
            ).join('') : '<tr><td colspan="4">لا توجد سُلف مسجلة.</td></tr>') +
          '</tbody>' +
        '</table></div>' +
        '<div class="panel-head v3-section-gap"><div><p class="eyebrow">ملفات الموظفين</p><h3>الموظفون النشطون (' + employees.length + ')</h3></div></div>' +
        '<div class="table-wrap"><table class="data-table">' +
          '<thead><tr><th>الكود</th><th>الاسم</th><th>إجراءات</th></tr></thead>' +
          '<tbody>' +
            (employees.length ? employees.map((emp) =>
              '<tr><td>' + escapeHtmlSafe(emp.employee_code) + '</td><td>' + escapeHtmlSafe(emp.full_name) + '</td>' +
              '<td><div class="v3-toolbar">' +
                '<button type="button" class="button button-quiet" data-pay-file="' + escapeHtmlSafe(emp.id) + '">ملف الموظف</button>' +
                '<button type="button" class="button button-quiet" data-pay-salary="' + escapeHtmlSafe(emp.id) + '">سجل أجر</button>' +
                '<button type="button" class="button button-quiet" data-pay-adjust="' + escapeHtmlSafe(emp.id) + '">حركة أجر</button>' +
              '</div></td></tr>'
            ).join('') : '<tr><td colspan="3">لا يوجد موظفون نشطون.</td></tr>') +
          '</tbody>' +
        '</table></div>' +
        '<div id="pay-employee-file" class="v3-section-gap"></div>' +
        '<div id="pay-cost-center-report" class="v3-section-gap"></div>' +
      '</section>';
    document.querySelector('#pay-refresh')?.addEventListener('click', renderPayrollConsole);
    document.querySelector('#pay-new-run')?.addEventListener('click', () => {
      openSimpleActionDialog({
        title: 'تحضير مسير رواتب شهر',
        submitLabel: 'تحضير المسير',
        fields: [{ name: 'month', label: 'الشهر (YYYY-MM)', type: 'text', value: new Date().toISOString().slice(0, 7) }],
        onSubmit: async (vals) => {
          const runId = crypto.randomUUID();
          await submitV3SyncOperation('payroll.run.prepare', 'payroll_run', runId, { month: String(vals.month || '').trim() });
          await renderPayrollConsole();
        }
      });
    });
    document.querySelector('#pay-new-adv')?.addEventListener('click', () => {
      if (!employees.length) { alert('لا يوجد موظفون نشطون لصرف سُلفة.'); return; }
      openSimpleActionDialog({
        title: 'صرف سُلفة موظف',
        submitLabel: 'تسجيل السُلفة',
        fields: [
          { name: 'employeeId', label: 'الموظف', type: 'select', options: employees.map((e) => ({ value: e.id, label: e.full_name + ' (' + e.employee_code + ')' })) },
          { name: 'amountEgp', label: 'المبلغ (ج.م)', type: 'number', placeholder: '1000' },
          { name: 'firstDueMonth', label: 'شهر أول استحقاق (YYYY-MM)', type: 'text', value: new Date().toISOString().slice(0, 7) },
          { name: 'mode', label: 'طريقة السداد', type: 'select', options: [
            { value: 'first_available_salary', label: 'خصم كامل من أول راتب' },
            { value: 'fixed_installment_count', label: 'تقسيط على عدد أشهر' }
          ] },
          { name: 'installments', label: 'عدد الأقساط (لو التقسيط)', type: 'number', value: '1' }
        ],
        onSubmit: async (vals) => {
          const piasters = Math.round(Number(vals.amountEgp) * 100);
          if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل مبلغًا صحيحًا أكبر من صفر.');
          const mode = String(vals.mode || 'first_available_salary');
          const payload = {
            employeeId: vals.employeeId,
            amountPiasters: piasters,
            firstDueMonth: String(vals.firstDueMonth || '').trim(),
            mode,
            ...(vals.reason ? { reason: String(vals.reason).trim() } : {})
          };
          if (mode === 'fixed_installment_count') payload.installmentCount = Math.max(1, Math.round(Number(vals.installments) || 1));
          const response = await submitV3SyncOperation('employee.advance.issue', 'advance', crypto.randomUUID(), payload);
          if (response?.status !== 'applied') throw new Error('تعذر تسجيل السُلفة: ' + (response?.errorCode || 'خطأ غير معروف'));
          showToast('تم تسجيل صرف السُلفة.');
          await renderPayrollConsole();
        }
      });
    });
    const findEmployee = (id) => employees.find((e) => e.id === id) || null;
    const openSalaryDialog = (employeeId) => {
      const known = findEmployee(employeeId);
      openSimpleActionDialog({
        title: known ? ('اعتماد سجل أجر — ' + known.full_name) : 'اعتماد سجل أجر موظف',
        submitLabel: 'اعتماد الأجر',
        fields: [
          ...(known ? [] : [{ name: 'employeeId', label: 'الموظف', type: 'select', options: employees.map((e) => ({ value: e.id, label: e.full_name + ' (' + e.employee_code + ')' })) }]),
          { name: 'effectiveMonth', label: 'شهر السريان (YYYY-MM)', type: 'text', value: new Date().toISOString().slice(0, 7) },
          { name: 'basicEgp', label: 'الأجر الأساسي (ج.م)', type: 'number', placeholder: '6000' },
          { name: 'reason', label: 'السبب / ملاحظة', type: 'text', value: 'اعتماد عقد' }
        ],
        onSubmit: async (vals) => {
          const targetEmployeeId = known ? known.id : vals.employeeId;
          const piasters = Math.round(Number(vals.basicEgp) * 100);
          if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل أجرًا صحيحًا أكبر من صفر.');
          const response = await submitV3SyncOperation('payroll.salary.approve', 'salary_history', crypto.randomUUID(), {
            employeeId: targetEmployeeId,
            effectiveMonth: String(vals.effectiveMonth || '').trim(),
            basicPiasters: piasters,
            reason: String(vals.reason || '').trim()
          });
          if (response?.status !== 'applied') throw new Error('تعذر اعتماد سجل الأجر: ' + (response?.errorCode || 'خطأ غير معروف'));
          showToast('تم اعتماد سجل الأجر.');
          await renderPayrollConsole();
        }
      });
    };
    const openAdjustmentDialog = (employeeId) => {
      const known = findEmployee(employeeId);
      openSimpleActionDialog({
        title: known ? ('تسجيل حركة أجر — ' + known.full_name) : 'تسجيل حركة أجر',
        submitLabel: 'تسجيل الحركة',
        fields: [
          ...(known ? [] : [{ name: 'employeeId', label: 'الموظف', type: 'select', options: employees.map((e) => ({ value: e.id, label: e.full_name + ' (' + e.employee_code + ')' })) }]),
          { name: 'adjustmentDate', label: 'التاريخ (YYYY-MM-DD)', type: 'text', value: new Date().toISOString().slice(0, 10) },
          { name: 'kind', label: 'نوع الحركة', type: 'select', options: [
            { value: 'bonus', label: 'مكافأة' }, { value: 'deduction', label: 'خصم نقدي' },
            { value: 'overtime', label: 'ساعات إضافية' }, { value: 'absence', label: 'غياب (أيام)' }
          ] },
          { name: 'amountEgp', label: 'المبلغ للمكافأة/الخصم (ج.م)', type: 'text', required: false, placeholder: '300' },
          { name: 'hours', label: 'الساعات الإضافية', type: 'text', required: false, placeholder: '9' },
          { name: 'days', label: 'أيام الغياب (نصف يوم مسموح)', type: 'text', required: false, placeholder: '1.5' },
          { name: 'reason', label: 'السبب', type: 'text', placeholder: 'مكافأة أداء' }
        ],
        onSubmit: async (vals) => {
          const targetEmployeeId = known ? known.id : vals.employeeId;
          const kind = String(vals.kind || '');
          const payload = {
            employeeId: targetEmployeeId,
            adjustmentDate: String(vals.adjustmentDate || '').trim(),
            kind,
            reason: String(vals.reason || '').trim()
          };
          if (kind === 'bonus' || kind === 'deduction') {
            const piasters = Math.round(Number(vals.amountEgp) * 100);
            if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل مبلغًا صحيحًا أكبر من صفر.');
            payload.amountPiasters = piasters;
          } else if (kind === 'overtime') {
            const hours = Number(vals.hours);
            if (!Number.isSafeInteger(hours) || hours <= 0) throw new Error('أدخل عدد ساعات صحيحًا أكبر من صفر.');
            payload.hours = hours;
          } else if (kind === 'absence') {
            const days = Number(vals.days);
            if (!Number.isFinite(days) || days <= 0) throw new Error('أدخل أيام غياب صحيحة أكبر من صفر.');
            payload.days = days;
          }
          const response = await submitV3SyncOperation('payroll.adjustment.record', 'payroll_adjustment', crypto.randomUUID(), payload);
          if (response?.status !== 'applied') throw new Error('تعذر تسجيل حركة الأجر: ' + (response?.errorCode || 'خطأ غير معروف'));
          showToast('تم تسجيل حركة الأجر.');
          await renderPayrollConsole();
        }
      });
    };
    const openRunDetail = async (runId) => {
      const box = document.querySelector('#pay-run-detail');
      if (!box) return;
      box.innerHTML = '<p class="muted">جاري تحميل تفاصيل المسير...</p>';
      try {
        const report = await apiRequest('/api/v3/payroll/runs/' + encodeURIComponent(runId) + '/report');
        const run = report.run;
        const lines = report.lines ?? [];
        box.innerHTML =
          '<div class="panel-head"><div><p class="eyebrow">تفاصيل مسير ' + escapeHtmlSafe(run.month) + '</p>' +
          '<h3>سطور الرواتب (' + lines.length + ') — ' + escapeHtmlSafe(run.statusLabel || run.status) + '</h3></div>' +
          '<div class="v3-toolbar">' +
            '<button type="button" class="button button-quiet" data-run-pdf="' + escapeHtmlSafe(runId) + '" data-month="' + escapeHtmlSafe(run.month) + '">PDF</button>' +
            '<button type="button" class="button button-quiet" data-run-xlsx="' + escapeHtmlSafe(runId) + '" data-month="' + escapeHtmlSafe(run.month) + '">Excel</button>' +
          '</div></div>' +
          '<div class="table-wrap"><table class="data-table">' +
            '<thead><tr><th>الموظف</th><th>القسم / مركز التكلفة</th><th>الأساسي</th><th>الإضافي</th><th>الخصومات</th><th>السلف</th><th>الصافي</th><th>المدفوع</th><th>التسوية</th><th>المتبقي</th><th>إجراء</th></tr></thead>' +
            '<tbody>' +
              (lines.length ? lines.map((line) =>
                '<tr>' +
                  '<td>' + escapeHtmlSafe(line.employeeName) + ' <span class="muted">(' + escapeHtmlSafe(line.employeeCode) + ')</span></td>' +
                  '<td>' + escapeHtmlSafe(line.departmentName) + ' / ' + escapeHtmlSafe(line.costCenterName) + '</td>' +
                  '<td>' + fmtEgp(line.basicPiasters) + '</td>' +
                  '<td>' + fmtEgp(line.additionsPiasters) + '</td>' +
                  '<td>' + fmtEgp(line.deductionsPiasters) + '</td>' +
                  '<td>' + fmtEgp(line.advancePiasters) + '</td>' +
                  '<td>' + fmtEgp(line.netPiasters) + '</td>' +
                  '<td>' + fmtEgp(line.paidPiasters) + '</td>' +
                  '<td>' + fmtEgp(line.settledPiasters) + '</td>' +
                  '<td>' + fmtEgp(line.remainingPiasters) + '</td>' +
                  '<td><div class="v3-toolbar">' +
                    (line.remainingPiasters > 0 && ['approved', 'partially_paid'].includes(run.status)
                      ? '<button type="button" class="button button-primary" data-line-pay="' + escapeHtmlSafe(line.id) + '" data-line-remaining="' + escapeHtmlSafe(line.remainingPiasters) + '" data-line-name="' + escapeHtmlSafe(line.employeeName) + '">دفع</button>' : '') +
                    (line.remainingPiasters > 0 && line.settledPiasters === 0 && ['approved', 'partially_paid'].includes(run.status)
                      ? '<button type="button" class="button button-quiet" data-line-settle="' + escapeHtmlSafe(line.id) + '" data-line-remaining="' + escapeHtmlSafe(line.remainingPiasters) + '" data-line-name="' + escapeHtmlSafe(line.employeeName) + '">تسوية نهائية</button>' : '') +
                    '<button type="button" class="button button-quiet" data-payslip-pdf="' + escapeHtmlSafe(line.employeeId) + '" data-payslip-month="' + escapeHtmlSafe(run.month) + '" data-payslip-name="' + escapeHtmlSafe(line.employeeCode) + '">كشف PDF</button>' +
                    '<button type="button" class="button button-quiet" data-payslip-xlsx="' + escapeHtmlSafe(line.employeeId) + '" data-payslip-month="' + escapeHtmlSafe(run.month) + '" data-payslip-name="' + escapeHtmlSafe(line.employeeCode) + '">كشف Excel</button>' +
                  '</div></td>' +
                '</tr>'
              ).join('') : '<tr><td colspan="11">لا توجد سطور في المسير.</td></tr>') +
            '</tbody>' +
          '</table></div>';
        box.querySelectorAll('[data-run-pdf]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.getAttribute('data-run-pdf');
            const month = btn.getAttribute('data-month');
            try { await downloadAuthorizedFile('/api/v3/payroll/runs/' + encodeURIComponent(id) + '/report/pdf', 'MADAR-V3-payroll-' + month + '.pdf', 'تم تجهيز مسير الرواتب PDF.'); }
            catch (err) { alert(err.message || 'تعذر تحميل PDF.'); }
          });
        });
        box.querySelectorAll('[data-run-xlsx]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.getAttribute('data-run-xlsx');
            const month = btn.getAttribute('data-month');
            try { await downloadAuthorizedFile('/api/v3/payroll/runs/' + encodeURIComponent(id) + '/report/xlsx', 'MADAR-V3-payroll-' + month + '.xlsx', 'تم تجهيز مسير الرواتب Excel.'); }
            catch (err) { alert(err.message || 'تعذر تحميل Excel.'); }
          });
        });
        box.querySelectorAll('[data-line-pay]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const lineId = btn.getAttribute('data-line-pay');
            const remaining = Number(btn.getAttribute('data-line-remaining'));
            const name = btn.getAttribute('data-line-name');
            openSimpleActionDialog({
              title: 'تسجيل دفعة راتب — ' + name,
              submitLabel: 'تسجيل الدفعة',
              fields: [{ name: 'amountEgp', label: 'المبلغ (ج.م)', type: 'number', value: String(remaining / 100) }],
              onSubmit: async (vals) => {
                const piasters = Math.round(Number(vals.amountEgp) * 100);
                if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل مبلغًا صحيحًا أكبر من صفر.');
                const response = await submitV3SyncOperation('payroll.payment.create', 'payroll_payment', crypto.randomUUID(), {
                  payrollLineId: lineId, amountPiasters: piasters
                });
                if (response?.status !== 'applied') throw new Error('تعذر تسجيل الدفعة: ' + (response?.errorCode || 'خطأ غير معروف'));
                showToast('تم تسجيل دفعة الراتب.');
                await renderPayrollConsole();
              }
            });
          });
        });
        box.querySelectorAll('[data-line-settle]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const lineId = btn.getAttribute('data-line-settle');
            const remaining = Number(btn.getAttribute('data-line-remaining'));
            const name = btn.getAttribute('data-line-name');
            openSimpleActionDialog({
              title: 'تسوية نهائية لراتب — ' + name,
              submitLabel: 'اعتماد التسوية النهائية',
              fields: [
                { name: 'amountEgp', label: 'المبلغ (ج.م)', type: 'number', value: String(remaining / 100) },
                { name: 'notes', label: 'ملاحظات التسوية', type: 'text', value: 'تسوية نهائية' }
              ],
              onSubmit: async (vals) => {
                const piasters = Math.round(Number(vals.amountEgp) * 100);
                if (!Number.isSafeInteger(piasters) || piasters <= 0) throw new Error('أدخل مبلغًا صحيحًا أكبر من صفر.');
                const response = await submitV3SyncOperation('payroll.line.settle', 'payroll_settlement', crypto.randomUUID(), {
                  payrollLineId: lineId, amountPiasters: piasters, notes: String(vals.notes || '').trim()
                });
                if (response?.status !== 'applied') throw new Error('تعذر تنفيذ التسوية النهائية: ' + (response?.errorCode || 'خطأ غير معروف'));
                showToast('تمت التسوية النهائية لسطر الراتب.');
                await renderPayrollConsole();
              }
            });
          });
        });
        box.querySelectorAll('[data-payslip-pdf]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const employeeId = btn.getAttribute('data-payslip-pdf');
            const month = btn.getAttribute('data-payslip-month');
            const code = btn.getAttribute('data-payslip-name');
            try { await downloadAuthorizedFile('/api/v3/payroll/employees/' + encodeURIComponent(employeeId) + '/payslips/' + encodeURIComponent(month) + '/pdf', 'MADAR-V3-payslip-' + code + '-' + month + '.pdf', 'تم تجهيز كشف الراتب PDF.'); }
            catch (err) { alert(err.message || 'تعذر تحميل كشف الراتب.'); }
          });
        });
        box.querySelectorAll('[data-payslip-xlsx]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const employeeId = btn.getAttribute('data-payslip-xlsx');
            const month = btn.getAttribute('data-payslip-month');
            const code = btn.getAttribute('data-payslip-name');
            try { await downloadAuthorizedFile('/api/v3/payroll/employees/' + encodeURIComponent(employeeId) + '/payslips/' + encodeURIComponent(month) + '/xlsx', 'MADAR-V3-payslip-' + code + '-' + month + '.xlsx', 'تم تجهيز كشف الراتب Excel.'); }
            catch (err) { alert(err.message || 'تعذر تحميل كشف الراتب Excel.'); }
          });
        });
      } catch (err) {
        box.innerHTML = '<p class="inline-error">' + escapeHtmlSafe(err.message) + '</p>';
      }
    };
    const openEmployeeFile = async (employeeId) => {
      const box = document.querySelector('#pay-employee-file');
      if (!box) return;
      box.innerHTML = '<p class="muted">جاري تحميل ملف الموظف...</p>';
      try {
        const file = await apiRequest('/api/v3/payroll/employees/' + encodeURIComponent(employeeId) + '/file');
        const emp = file.employee;
        const salaries = file.salaryHistory ?? [];
        const adjustments = file.adjustments ?? [];
        const lines = file.payrollLines ?? [];
        const settlements = file.settlements ?? [];
        const advancesList = file.advances ?? [];
        box.innerHTML =
          '<div class="panel-head"><div><p class="eyebrow">ملف موظف</p><h3>' + escapeHtmlSafe(emp.fullName) + ' (' + escapeHtmlSafe(emp.code) + ')</h3>' +
          '<p class="muted">' + escapeHtmlSafe(emp.departmentName) + ' / مركز التكلفة: ' + escapeHtmlSafe(emp.costCenterName) + ' (' + escapeHtmlSafe(emp.costCenterCode) + ') — تاريخ التعيين: ' + escapeHtmlSafe(emp.startDate || '—') + '</p></div></div>' +
          '<h4>سجل الأجور (' + salaries.length + ')</h4>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>شهر السريان</th><th>الأساسي الشهري</th><th>اعتمده</th><th>تاريخ الاعتماد</th></tr></thead><tbody>' +
            (salaries.length ? salaries.map((row) =>
              '<tr><td>' + escapeHtmlSafe(row.effectiveMonth) + '</td><td>' + fmtEgp(row.basicPiasters) + '</td><td>' + escapeHtmlSafe(row.approvedByLogin || '—') + '</td><td>' + escapeHtmlSafe(String(row.createdAt || '').slice(0, 10)) + '</td></tr>'
            ).join('') : '<tr><td colspan="4">لا يوجد سجل أجور معتمد.</td></tr>') +
          '</tbody></table></div>' +
          '<h4>حركات الأجر (' + adjustments.length + ')</h4>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>التاريخ</th><th>النوع</th><th>المبلغ</th><th>أيام</th><th>ساعات</th><th>السبب</th></tr></thead><tbody>' +
            (adjustments.length ? adjustments.map((row) =>
              '<tr><td>' + escapeHtmlSafe(row.adjustmentDate) + '</td><td>' + escapeHtmlSafe(row.kindLabel) + '</td><td>' + fmtEgp(row.amountPiasters) + '</td><td>' + escapeHtmlSafe(row.days ?? '—') + '</td><td>' + escapeHtmlSafe(row.hours ?? '—') + '</td><td>' + escapeHtmlSafe(row.reason) + '</td></tr>'
            ).join('') : '<tr><td colspan="6">لا توجد حركات أجر.</td></tr>') +
          '</tbody></table></div>' +
          '<h4>كشوف الرواتب الشهرية (' + lines.length + ')</h4>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>الشهر</th><th>الأساسي</th><th>الإضافي</th><th>الخصومات</th><th>السلف</th><th>الصافي</th><th>المدفوع</th><th>التسوية</th><th>المتبقي</th><th>كشف الراتب</th></tr></thead><tbody>' +
            (lines.length ? lines.map((row) =>
              '<tr><td>' + escapeHtmlSafe(row.month) + '</td><td>' + fmtEgp(row.basicPiasters) + '</td><td>' + fmtEgp(row.additionsPiasters) + '</td><td>' + fmtEgp(row.deductionsPiasters) + '</td><td>' + fmtEgp(row.advancePiasters) + '</td><td>' + fmtEgp(row.netPiasters) + '</td><td>' + fmtEgp(row.paidPiasters) + '</td><td>' + fmtEgp(row.settledPiasters) + '</td><td>' + fmtEgp(row.remainingPiasters) + '</td>' +
              '<td><div class="v3-toolbar">' +
                '<button type="button" class="button button-quiet" data-emp-payslip-pdf="' + escapeHtmlSafe(emp.id) + '" data-emp-month="' + escapeHtmlSafe(row.month) + '" data-emp-code="' + escapeHtmlSafe(emp.code) + '">PDF</button>' +
                '<button type="button" class="button button-quiet" data-emp-payslip-xlsx="' + escapeHtmlSafe(emp.id) + '" data-emp-month="' + escapeHtmlSafe(row.month) + '" data-emp-code="' + escapeHtmlSafe(emp.code) + '">Excel</button>' +
              '</div></td></tr>'
            ).join('') : '<tr><td colspan="10">لا توجد كشوف رواتب محسوبة.</td></tr>') +
          '</tbody></table></div>' +
          '<h4>السُلف (' + advancesList.length + ') والتسويات النهائية (' + settlements.length + ')</h4>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>تاريخ الصرف</th><th>قيمة السلفة</th><th>المجدول</th><th>المسدد/المخصوم</th><th>المتبقي</th><th>السبب</th></tr></thead><tbody>' +
            (advancesList.length ? advancesList.map((row) =>
              '<tr><td>' + escapeHtmlSafe(String(row.issuedAt || '').slice(0, 10)) + '</td><td>' + fmtEgp(row.issuedPiasters) + '</td><td>' + fmtEgp(row.scheduledPiasters) + '</td><td>' + fmtEgp(row.appliedPiasters) + '</td><td>' + fmtEgp(row.remainingPiasters) + '</td><td>' + escapeHtmlSafe(row.reason || '—') + '</td></tr>'
            ).join('') : '<tr><td colspan="6">لا توجد سُلف.</td></tr>') +
          '</tbody></table></div>';
        box.querySelectorAll('[data-emp-payslip-pdf]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const empId = btn.getAttribute('data-emp-payslip-pdf');
            const month = btn.getAttribute('data-emp-month');
            const code = btn.getAttribute('data-emp-code');
            try { await downloadAuthorizedFile('/api/v3/payroll/employees/' + encodeURIComponent(empId) + '/payslips/' + encodeURIComponent(month) + '/pdf', 'MADAR-V3-payslip-' + code + '-' + month + '.pdf', 'تم تجهيز كشف الراتب PDF.'); }
            catch (err) { alert(err.message || 'تعذر تحميل كشف الراتب.'); }
          });
        });
        box.querySelectorAll('[data-emp-payslip-xlsx]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const empId = btn.getAttribute('data-emp-payslip-xlsx');
            const month = btn.getAttribute('data-emp-month');
            const code = btn.getAttribute('data-emp-code');
            try { await downloadAuthorizedFile('/api/v3/payroll/employees/' + encodeURIComponent(empId) + '/payslips/' + encodeURIComponent(month) + '/xlsx', 'MADAR-V3-payslip-' + code + '-' + month + '.xlsx', 'تم تجهيز كشف الراتب Excel.'); }
            catch (err) { alert(err.message || 'تعذر تحميل كشف الراتب Excel.'); }
          });
        });
      } catch (err) {
        box.innerHTML = '<p class="inline-error">' + escapeHtmlSafe(err.message) + '</p>';
      }
    };
    const loadCostCenters = async (month) => {
      const box = document.querySelector('#pay-cost-center-report');
      if (!box) return;
      box.innerHTML = '<p class="muted">جاري تحميل تقرير مراكز التكلفة...</p>';
      try {
        const query = month ? ('?month=' + encodeURIComponent(month)) : '';
        const report = await apiRequest('/api/v3/payroll/cost-centers' + query);
        const rows = report.costCenters ?? [];
        const totals = report.totals ?? {};
        box.innerHTML =
          '<div class="panel-head"><div><p class="eyebrow">تكلفة الموظفين حسب المركز</p><h3>تقرير الرواتب حسب مراكز التكلفة' + (report.month ? ' — ' + escapeHtmlSafe(report.month) : '') + '</h3></div>' +
          '<div class="v3-toolbar">' +
            '<button type="button" class="button button-quiet" data-cc-pdf="' + escapeHtmlSafe(report.month || '') + '">PDF</button>' +
            '<button type="button" class="button button-quiet" data-cc-xlsx="' + escapeHtmlSafe(report.month || '') + '">Excel</button>' +
          '</div></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>كود المركز</th><th>المركز</th><th>الموظفون</th><th>الأساسي</th><th>الإضافي</th><th>الخصومات</th><th>السلف</th><th>الصافي</th></tr></thead><tbody>' +
            (rows.length ? rows.map((row) =>
              '<tr><td>' + escapeHtmlSafe(row.costCenterCode) + '</td><td>' + escapeHtmlSafe(row.costCenterName) + '</td><td>' + escapeHtmlSafe(row.employeeCount) + '</td><td>' + fmtEgp(row.basicPiasters) + '</td><td>' + fmtEgp(row.additionsPiasters) + '</td><td>' + fmtEgp(row.deductionsPiasters) + '</td><td>' + fmtEgp(row.advancePiasters) + '</td><td>' + fmtEgp(row.netPiasters) + '</td></tr>'
            ).join('') + '<tr><td colspan="2"><strong>الإجمالي</strong></td><td><strong>' + escapeHtmlSafe(totals.employeeCount ?? 0) + '</strong></td><td><strong>' + fmtEgp(totals.basicPiasters) + '</strong></td><td><strong>' + fmtEgp(totals.additionsPiasters) + '</strong></td><td><strong>' + fmtEgp(totals.deductionsPiasters) + '</strong></td><td><strong>' + fmtEgp(totals.advancePiasters) + '</strong></td><td><strong>' + fmtEgp(totals.netPiasters) + '</strong></td></tr>'
              : '<tr><td colspan="8">لا توجد بيانات رواتب.</td></tr>') +
          '</tbody></table></div>';
        const dl = async (suffix) => {
          const q = report.month ? ('?month=' + encodeURIComponent(report.month)) : '';
          try { await downloadAuthorizedFile('/api/v3/payroll/cost-centers/' + suffix + q, 'MADAR-V3-payroll-cost-centers' + (report.month ? '-' + report.month : '') + '.' + suffix, 'تم تجهيز تقرير مراكز التكلفة.'); }
          catch (err) { alert(err.message || 'تعذر تحميل التقرير.'); }
        };
        box.querySelectorAll('[data-cc-pdf]').forEach((btn) => btn.addEventListener('click', () => dl('pdf')));
        box.querySelectorAll('[data-cc-xlsx]').forEach((btn) => btn.addEventListener('click', () => dl('xlsx')));
      } catch (err) {
        box.innerHTML = '<p class="inline-error">' + escapeHtmlSafe(err.message) + '</p>';
      }
    };
    document.querySelector('#pay-new-salary')?.addEventListener('click', () => {
      if (!employees.length) { alert('لا يوجد موظفون نشطون لتسجيل الأجور.'); return; }
      openSalaryDialog(null);
    });
    document.querySelector('#pay-new-adjustment')?.addEventListener('click', () => {
      if (!employees.length) { alert('لا يوجد موظفون نشطون لتسجيل الحركات.'); return; }
      openAdjustmentDialog(null);
    });
    document.querySelector('#pay-cost-centers')?.addEventListener('click', () => {
      openSimpleActionDialog({
        title: 'تقرير مراكز التكلفة',
        submitLabel: 'عرض التقرير',
        fields: [{ name: 'month', label: 'الشهر (YYYY-MM) أو اتركه فارغًا لكل الفترات', type: 'text', required: false, value: new Date().toISOString().slice(0, 7) }],
        onSubmit: async (vals) => { await loadCostCenters(String(vals.month || '').trim()); }
      });
    });
    content.querySelectorAll('[data-pay-report]').forEach((btn) => btn.addEventListener('click', () => openRunDetail(btn.getAttribute('data-pay-report'))));
    content.querySelectorAll('[data-pay-pdf]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-pay-pdf');
      const month = btn.getAttribute('data-pay-month');
      try { await downloadAuthorizedFile('/api/v3/payroll/runs/' + encodeURIComponent(id) + '/report/pdf', 'MADAR-V3-payroll-' + month + '.pdf', 'تم تجهيز مسير الرواتب PDF.'); }
      catch (err) { alert(err.message || 'تعذر تحميل PDF.'); }
    }));
    content.querySelectorAll('[data-pay-xlsx]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-pay-xlsx');
      const month = btn.getAttribute('data-pay-month');
      try { await downloadAuthorizedFile('/api/v3/payroll/runs/' + encodeURIComponent(id) + '/report/xlsx', 'MADAR-V3-payroll-' + month + '.xlsx', 'تم تجهيز مسير الرواتب Excel.'); }
      catch (err) { alert(err.message || 'تعذر تحميل Excel.'); }
    }));
    content.querySelectorAll('[data-pay-salary]').forEach((btn) => btn.addEventListener('click', () => openSalaryDialog(btn.getAttribute('data-pay-salary'))));
    content.querySelectorAll('[data-pay-adjust]').forEach((btn) => btn.addEventListener('click', () => openAdjustmentDialog(btn.getAttribute('data-pay-adjust'))));
    content.querySelectorAll('[data-pay-file]').forEach((btn) => btn.addEventListener('click', () => openEmployeeFile(btn.getAttribute('data-pay-file'))));
    content.querySelectorAll('[data-pay-approve]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const runId = btn.getAttribute('data-pay-approve');
        btn.disabled = true;
        try {
          await submitV3SyncOperation('payroll.run.approve', 'payroll_run', runId, { payrollRunId: runId });
          await renderPayrollConsole();
        } catch (err) {
          btn.disabled = false;
          alert(err.message || 'تعذر اعتماد مسير الرواتب.');
        }
      });
    });
  } catch (err) {
    content.innerHTML = '<section class="panel"><h2>الرواتب والسُلف</h2><p class="inline-error">' + escapeHtmlSafe(err.message) + '</p></section>';
  }
}
