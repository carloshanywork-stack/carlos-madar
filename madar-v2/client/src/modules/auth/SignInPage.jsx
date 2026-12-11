import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { isNativeRepApp, saveNativeSession } from '../rep/native-session.js';
import Icon from '../../components/ui/Icon.jsx';

export default function SignInPage({ setupRequired, initialError = '', onLoginSuccess, theme, onThemeToggle }) {
  const [form, setForm] = useState({ fullName: '', username: '', password: '', confirmPassword: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(initialError);
  const [serverState, setServerState] = useState('checking');

  useEffect(() => {
    if (initialError) setError(initialError);
  }, [initialError]);

  useEffect(() => {
    let active = true;
    const checkServer = async () => {
      if (!navigator.onLine) {
        if (active) setServerState('offline');
        return;
      }
      try {
        await api.get('/api/health', { timeoutMs: 4000 });
        if (active) setServerState('online');
      } catch {
        if (active) setServerState('offline');
      }
    };
    const onOnline = () => { void checkServer(); };
    const onOffline = () => setServerState('offline');
    void checkServer();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      active = false;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const update = (field) => (event) => {
    setForm((current) => ({ ...current, [field]: event.target.value }));
    if (error) setError('');
  };

  const submit = async (event) => {
    event.preventDefault();
    if (setupRequired && form.password !== form.confirmPassword) {
      setError('The passwords do not match.');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      let result;
      if (setupRequired) {
        result = await api.post('/api/auth/setup', {
          fullName: form.fullName,
          username: form.username,
          password: form.password,
        });
      } else {
        result = await api.post('/api/auth/login', {
          username: form.username.trim(),
          password: form.password,
        });
        if (result.user?.role === 'rep') {
          if (isNativeRepApp() && result.token) {
            await saveNativeSession(result.token, result.user);
          } else {
            await api.post('/api/auth/logout').catch(() => { });
            setError('هذا التطبيق مخصص للإدارة والمشرفين فقط. يرجى استخدام تطبيق مدار للمناديب.');
            return;
          }
        }
      }
      onLoginSuccess(result.user);
    } catch (requestError) {
      setError(requestError.message || 'Unable to sign in. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="auth-screen" dir="rtl">
      <header className="auth-header">
        <div className="auth-wordmark" aria-label="تسجيل الدخول إلى مدار">
          <span className="auth-brand-mark" style={{ overflow: 'hidden', padding: 2 }}>
            <img src="/icon.svg" alt="شعار مدار" style={{ width: '100%', height: '100%', display: 'block' }} />
          </span>
          <span className="auth-brand-copy"><strong><span lang="ar">مدار</span><span lang="en" dir="ltr">MADAR</span></strong><small>إدارة التشغيل والصيانة · مساحة عمل آمنة</small></span>
        </div>
        <button
          className="auth-theme-toggle"
          type="button"
          onClick={onThemeToggle}
          aria-label={theme === 'dark' ? 'التبديل إلى المظهر الفاتح' : 'التبديل إلى المظهر الداكن'}
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={16} />
          {theme === 'dark' ? 'المظهر الفاتح' : 'المظهر الداكن'}
        </button>
      </header>

      <section className="auth-layout" aria-label={setupRequired ? 'Administrator setup' : 'Sign in'}>
        <div className="auth-story">
          <div className="auth-story-content">
            <span className="auth-eyebrow"><span className="auth-eyebrow-dot" /> نظام إدارة التشغيل والصيانة</span>
            <h1>الصيانة الميدانية وأعمال الورشة</h1>
            <p>تابع أوامر العمل والماكينات والمخزون من مساحة تشغيل واحدة.</p>
            <div className="auth-story-points">
              <span><i>1</i> أوامر الصيانة وسجل الماكينات</span>
              <span><i>2</i> متابعة خط سير المندوب</span>
              <span><i>3</i> أوامر التشغيل والمخزون</span>
            </div>
            <div className="auth-process" aria-label="مسار الصيانة الميدانية">
              <div className="auth-process-stop"><i /><span>موقع الماكينة</span></div>
              <span className="auth-process-line" aria-hidden="true" />
              <div className="auth-process-stop"><i /><span>المندوب</span></div>
              <span className="auth-process-line" aria-hidden="true" />
              <div className="auth-process-stop"><i className="end" /><span>سجل الصيانة</span></div>
            </div>
          </div>
          <div className="auth-story-foot"><span>MADAR V2</span><span>نظام محلي لإدارة التشغيل</span></div>
        </div>

        <div className="auth-card-wrap">
          <div className="auth-card">
            <div className="auth-card-kicker">{setupRequired ? 'الإعداد لأول مرة' : 'مساحة عمل آمنة'}</div>
            <h2>{setupRequired ? 'إنشاء حساب المدير' : 'تسجيل الدخول إلى مدار'}</h2>
            <p className="auth-card-description" dir="rtl">
              {setupRequired
                ? 'أنشئ حساب المدير لتأمين مساحة عمل MADAR.'
                : 'سجّل الدخول للمتابعة إلى حسابك.'}
            </p>

            <div className={`auth-server-status ${serverState === 'online' ? 'online' : ''} ${serverState === 'checking' ? 'checking' : ''}`} role="status">
              <i />{serverState === 'online' ? 'الخادم متصل وجاهز لتسجيل الدخول' : serverState === 'checking' ? 'جارٍ فحص اتصال الخادم…' : 'الخادم غير متاح · يلزم الاتصال لتسجيل الدخول'}
            </div>

            <form className="auth-form" dir="rtl" onSubmit={submit}>
              {setupRequired && (
                <label className="auth-field">
                  <span>الاسم الكامل</span>
                  <input
                    autoComplete="name"
                    autoFocus
                    maxLength={120}
                    name="fullName"
                    onChange={update('fullName')}
                    placeholder="الاسم الكامل"
                    required
                    value={form.fullName}
                  />
                </label>
              )}

              <label className="auth-field">
                <span>اسم المستخدم / كود المندوب</span>
                <input
                  dir="ltr"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoFocus={!setupRequired}
                  maxLength={64}
                  name="username"
                  onChange={update('username')}
                  placeholder="أدخل اسم المستخدم أو كود المندوب"
                  required
                  value={form.username}
                />
              </label>

              <label className="auth-field">
                <span>كلمة المرور</span>
                <span className="auth-password-input">
                  <input
                    dir="ltr"
                    autoComplete={setupRequired ? 'new-password' : 'current-password'}
                    maxLength={72}
                    minLength={setupRequired ? 4 : 1}
                    name="password"
                    onChange={update('password')}
                    placeholder={setupRequired ? '4 خانات على الأقل' : 'أدخل كلمة المرور'}
                    required
                    type={showPassword ? 'text' : 'password'}
                    value={form.password}
                  />
                  <button type="button" onClick={() => setShowPassword((visible) => !visible)}>
                    {showPassword ? 'إخفاء' : 'إظهار'}
                  </button>
                </span>
                {setupRequired && <small>استخدم 4 خانات على الأقل. سيكون لهذا الحساب صلاحيات المدير.</small>}
              </label>

              {setupRequired && (
                <label className="auth-field">
                  <span>تأكيد كلمة المرور</span>
                  <input
                    autoComplete="new-password"
                    maxLength={72}
                    minLength={4}
                    name="confirmPassword"
                    onChange={update('confirmPassword')}
                    placeholder="أعد إدخال كلمة المرور"
                    required
                    dir="ltr"
                    type={showPassword ? 'text' : 'password'}
                    value={form.confirmPassword}
                  />
                </label>
              )}

              {error && <p className="auth-error" role="alert">{error}</p>}

              <button className="auth-submit" disabled={submitting} type="submit">
                {submitting && <span className="auth-submit-spinner" aria-hidden="true" />}
                {submitting ? 'جارٍ تسجيل الدخول...' : setupRequired ? 'إنشاء حساب المدير' : 'تسجيل الدخول'}
                {!submitting && <span aria-hidden="true">←</span>}
              </button>
            </form>

            <div className="auth-security-note">
              <span className="auth-security-icon" aria-hidden="true">⌑</span>
              <span><strong>جلسة محمية</strong><small>يُحفظ تسجيل الدخول في ملف ارتباط محمي من نوع HTTP-only. لا يُخزّن التوكن في الهاتف.</small></span>
            </div>

            <div className="auth-download-links" style={{ marginTop: '16px', display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' }}>
              <a href="/download/apk?target=system" download="madar-manager.apk" className="madar-button madar-button-secondary madar-button-small" style={{ textDecoration: 'none', fontSize: '0.8rem', padding: '6px 12px' }}>
                <span>تنزيل تطبيق الإدارة (APK)</span>
              </a>
              <a href="/download/apk?target=rep" download="madar-rep.apk" className="madar-button madar-button-secondary madar-button-small" style={{ textDecoration: 'none', fontSize: '0.8rem', padding: '6px 12px' }}>
                <span>تنزيل تطبيق المناديب (APK)</span>
              </a>
            </div>
          </div>
          <p className="auth-local-note"><span /> مساحة عمل خاصة <b>·</b> بيانات محلية</p>
        </div>
      </section>

      <footer className="auth-footer"><span>MADAR V2</span><span>نظام إدارة التشغيل والصيانة</span></footer>
    </main>
  );
}
