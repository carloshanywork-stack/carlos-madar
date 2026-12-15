const labels = {
  queued: 'في الانتظار',
  sending: 'قيد الإرسال',
  received: 'وصلت للخادم',
  pending_admin: 'مراجعة أدمن',
  conflict: 'تعارض',
  rejected: 'مرفوضة',
  applied: 'مطبقة'
};

function render(status) {
  document.querySelector('#app-version').textContent = 'الإصدار ' + status.version;
  const connected = status.connection === 'api_shell_only';
  document.querySelector('#connection-dot').classList.toggle('online', connected);
  document.querySelector('#connection-label').textContent = connected ? 'واجهة V3 تستجيب' : 'غير متصل';
  document.querySelector('#connection-details').textContent = connected
    ? 'واجهة V3 المحلية ردّت؛ يلزم الدخول للتحقق من صلاحيات وخدمات الأعمال.'
    : 'التطبيق لا يتصل بأي خادم تلقائيًا. استخدم الفحص اليدوي للعنوان المحلي المحجوز لـV3.';
  document.querySelector('#last-connection').textContent = status.lastCheckedAt
    ? 'آخر فحص: ' + new Date(status.lastCheckedAt).toLocaleString('ar-EG')
    : 'لم يتم فحص الاتصال بعد.';
  const pending = ['queued', 'sending', 'received', 'pending_admin', 'conflict', 'rejected']
    .reduce((total, code) => total + status.queue.statuses[code], 0);
  document.querySelector('#pending-count').textContent = new Intl.NumberFormat('ar-EG').format(pending);
  const breakdown = document.querySelector('#queue-breakdown');
  breakdown.replaceChildren();
  for (const code of ['queued', 'sending', 'received', 'pending_admin', 'conflict', 'rejected', 'applied']) {
    const item = document.createElement('li');
    item.textContent = labels[code] + ': ' + new Intl.NumberFormat('ar-EG').format(status.queue.statuses[code]);
    breakdown.append(item);
  }
  document.querySelector('#draft-count').textContent = 'المسودات المحلية: ' + new Intl.NumberFormat('ar-EG').format(status.queue.drafts);
  document.querySelector('#storage-protection').textContent = status.protectedStorage
    ? 'مفتاح التشفير محمي بواسطة Windows safeStorage.'
    : 'حماية المفتاح غير متاحة؛ التخزين مقفول.';
  document.querySelector('#disk-space').textContent = status.diskSpace.availableBytes === null
    ? 'المساحة المتاحة غير معروفة.'
    : 'المساحة المتاحة: ' + new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 1 }).format(status.diskSpace.availableBytes / (1024 ** 3)) + ' جيجابايت (' + new Intl.NumberFormat('ar-EG').format(status.diskSpace.availablePercent) + '٪)';
  const diskWarning = document.querySelector('#disk-warning');
  diskWarning.hidden = !status.diskSpace.lowSpace;
  diskWarning.textContent = status.diskSpace.lowSpace
    ? 'المساحة الحرة أقل من 10٪. وفّر مساحة قبل متابعة العمل؛ لا يتم حذف بيانات V3 تلقائيًا.'
    : '';
}

async function refresh() {
  render(await window.madarV3Desktop.getLocalStatus());
}

document.querySelector('#check-connection').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const error = document.querySelector('#connection-error');
  button.disabled = true;
  button.textContent = 'جاري الفحص…';
  error.textContent = '';
  try {
    const status = await window.madarV3Desktop.checkLocalApi();
    render(status);
    if (status.connection !== 'api_shell_only') error.textContent = 'تعذر التحقق من واجهة V3 المحلية.';
  } catch {
    error.textContent = 'تعذر فحص اتصال V3 المحلي.';
  } finally {
    button.disabled = false;
    button.textContent = 'فحص واجهة V3 المحلية';
  }
});

refresh().catch(() => {
  document.querySelector('#storage-protection').textContent = 'التخزين المحلي غير متاح؛ لا تحفظ بيانات.';
});

const loginForm = document.querySelector('#login-form');
const loginButton = document.querySelector('#login-button');
const loginName = document.querySelector('#login-name');
const loginPassword = document.querySelector('#login-password');
const authProfile = document.querySelector('#auth-profile');
const authRole = document.querySelector('#auth-role');
const authStatus = document.querySelector('#auth-status');
const logoutButton = document.querySelector('#logout-button');

const authMessages = Object.freeze({
  signed_out: 'سجّل الدخول بحساب MADAR V3 المعتمد على Windows.',
  device_pending: 'طلب اعتماد هذا الجهاز اتبعت للأدمن؛ الدخول متاح بعد الموافقة.',
  offline: 'واجهة V3 المحلية غير متاحة حاليًا. الجلسة المحفوظة تظل مشفرة على الجهاز.',
  AUTH_NOT_CONFIGURED: 'خدمة الدخول مش مهيأة في تشغيل V3 المحلي ده.',
  LOGIN_REJECTED: 'بيانات الدخول أو اعتماد التطبيق غير صحيح.',
  UNAUTHENTICATED: 'الجلسة انتهت. سجّل الدخول مرة تانية.',
  API_UNAVAILABLE: 'تعذر الاتصال بواجهة MADAR V3 المحلية.',
  API_RESPONSE_INVALID: 'استجابة واجهة V3 المحلية غير صالحة.',
  SECURE_STORAGE_UNAVAILABLE: 'تخزين جلسة الدخول الآمن غير متاح على Windows.',
  SESSION_REJECTED: 'الخادم رفض الجلسة أو بيانات الدور.'
});

function renderAuth(status) {
  const authenticated = status?.status === 'authenticated';
  loginForm.hidden = authenticated;
  authProfile.hidden = !authenticated;
  if (authenticated) {
    authRole.textContent = status.profile.role === 'admin' ? 'مدير MADAR V3' : 'تشغيل الورشة';
    authStatus.textContent = 'تم التحقق من الحساب والجهاز بواسطة واجهة V3.';
    return;
  }
  const key = status?.status === 'error' ? status.code : status?.status;
  authStatus.textContent = authMessages[key] ?? 'تعذر التحقق من جلسة MADAR V3.';
}

async function refreshAuthStatus() {
  try {
    renderAuth(await window.madarV3Desktop.getAuthStatus());
  } catch {
    renderAuth({ status: 'error', code: 'API_UNAVAILABLE' });
  }
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginButton.disabled = true;
  loginButton.textContent = 'جاري التحقق…';
  authStatus.textContent = '';
  try {
    const result = await window.madarV3Desktop.login({
      login: loginName.value,
      password: loginPassword.value
    });
    loginPassword.value = '';
    renderAuth(result);
    if (result?.status === 'authenticated') loginName.value = '';
  } catch {
    loginPassword.value = '';
    renderAuth({ status: 'error', code: 'API_UNAVAILABLE' });
  } finally {
    loginButton.disabled = false;
    loginButton.textContent = 'تسجيل الدخول';
  }
});

const openWorkspaceButton = document.querySelector('#open-workspace-button');
openWorkspaceButton?.addEventListener('click', async () => {
  try {
    await window.madarV3Desktop.openWorkspace();
  } catch {
    authStatus.textContent = 'تعذر فتح مساحة عمل MADAR V3 المحلية.';
  }
});

logoutButton.addEventListener('click', async () => {
  logoutButton.disabled = true;
  authStatus.textContent = 'جاري إنهاء الجلسة…';
  try {
    const result = await window.madarV3Desktop.logout();
    renderAuth(result?.status === 'signed_out' ? result : (result ?? { status: 'error', code: 'API_UNAVAILABLE' }));
  } catch {
    renderAuth({ status: 'error', code: 'API_UNAVAILABLE' });
  } finally {
    logoutButton.disabled = false;
  }
});

refreshAuthStatus();

const diagnosticForm = document.querySelector('#diagnostic-form');
const diagnosticPreview = document.querySelector('#diagnostic-preview');
const diagnosticSaveButton = document.querySelector('#diagnostic-save-button');
const diagnosticStatus = document.querySelector('#diagnostic-status');
let diagnosticPreviewToken = null;

function clearDiagnosticPreview() {
  diagnosticPreviewToken = null;
  diagnosticPreview.textContent = '';
  diagnosticPreview.hidden = true;
  diagnosticSaveButton.disabled = true;
}

diagnosticForm.addEventListener('input', clearDiagnosticPreview);
diagnosticForm.addEventListener('change', clearDiagnosticPreview);
diagnosticForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const description = document.querySelector('#diagnostic-description').value;
  const reviewed = document.querySelector('#diagnostic-reviewed').checked;
  if (description.trim() && !reviewed) {
    diagnosticStatus.textContent = 'راجع الوصف وحدد مربع المراجعة قبل المعاينة.';
    return;
  }
  const previewButton = document.querySelector('#diagnostic-preview-button');
  previewButton.disabled = true;
  diagnosticStatus.textContent = 'جارٍ تجهيز معاينة آمنة…';
  try {
    const preview = await window.madarV3Desktop.previewDiagnostic({
      screenCode: document.querySelector('#diagnostic-screen').value,
      errorCode: document.querySelector('#diagnostic-error').value,
      descriptionCategory: document.querySelector('#diagnostic-category').value,
      description,
      descriptionReviewed: reviewed
    });
    diagnosticPreviewToken = preview.token;
    diagnosticPreview.textContent = JSON.stringify(preview.report, null, 2);
    diagnosticPreview.hidden = false;
    diagnosticSaveButton.disabled = false;
    diagnosticStatus.textContent = 'راجع كل المحتوى. الحفظ يفتح نافذة اختيار ملف ولا يرسل التقرير.';
  } catch {
    clearDiagnosticPreview();
    diagnosticStatus.textContent = 'تعذر تجهيز التقرير. راجع الحقول وحاول مرة أخرى.';
  } finally {
    previewButton.disabled = false;
  }
});

diagnosticSaveButton.addEventListener('click', async () => {
  if (!diagnosticPreviewToken) return;
  diagnosticSaveButton.disabled = true;
  diagnosticStatus.textContent = 'اختار مكان الحفظ في النافذة الآمنة…';
  try {
    const result = await window.madarV3Desktop.saveDiagnostic(diagnosticPreviewToken);
    if (result.status === 'saved') {
      diagnosticPreviewToken = null;
      diagnosticStatus.textContent = 'اتحفظ التقرير يدويًا: ' + result.fileName;
    } else if (result.status === 'canceled') {
      diagnosticSaveButton.disabled = false;
      diagnosticStatus.textContent = 'تم إلغاء الحفظ؛ التقرير لم يُكتب على القرص.';
    } else if (result.code === 'DIAGNOSTIC_FILE_EXISTS' || result.code === 'DIAGNOSTIC_SAVE_FAILED') {
      diagnosticSaveButton.disabled = false;
      diagnosticStatus.textContent = result.code === 'DIAGNOSTIC_FILE_EXISTS'
        ? 'الملف موجود أو غير قابل للاستبدال؛ اختار اسمًا أو مكانًا مختلفًا.'
        : 'تعذر الحفظ؛ اختار مكانًا آخر أو حاول مرة ثانية.';
    } else {
      diagnosticPreviewToken = null;
      diagnosticStatus.textContent = 'لم يُحفظ التقرير. جهّز معاينة جديدة وحاول مرة أخرى.';
    }
  } catch {
    diagnosticPreviewToken = null;
    diagnosticStatus.textContent = 'تعذر حفظ التقرير. جهّز معاينة جديدة وحاول مرة أخرى.';
  }
});
