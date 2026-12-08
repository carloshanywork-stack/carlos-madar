import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import AppShell from './components/layout/AppShell.jsx';
import LoadingState from './components/ui/LoadingState.jsx';
import SignInPage from './modules/auth/SignInPage.jsx';
import { api } from './lib/api.js';
import { hardReloadWithCacheReset, isChunkLoadError, recoverFromChunkError } from './lib/chunk-recovery.js';
import { mediaCache } from './lib/cache/media-cache.js';
import { clearNativeSession, isNativeRepApp } from './modules/rep/native-session.js';
import NativePermissionGate from './NativePermissionGate.jsx';

const RepApp = lazy(() => import('./modules/rep/RepApp.jsx'));
const SupervisorRadarPage = lazy(() => import('./modules/supervisor/SupervisorRadarPage.jsx'));
const RepSupportAdminPage = lazy(() => import('./modules/system/RepSupportAdminPage.jsx'));

const DashboardPage = lazy(() => import('./modules/dashboard/OverviewPage.jsx'));
const ClientsPage = lazy(() => import('./modules/clients/ClientsPage.jsx'));
const MaintenancePage = lazy(() => import('./modules/maintenance/MaintenancePage.jsx'));
const MaintenanceOrderDetail = lazy(() => import('./modules/maintenance/OrderDetail.jsx'));
const WorkshopPage = lazy(() => import('./modules/workshop/WorkshopPage.jsx'));
const WorkshopOrderDetail = lazy(() => import('./modules/workshop/WorkshopOrderDetail.jsx'));
const TechnicianWorkspacePage = lazy(() => import('./modules/workshop/TechnicianWorkspacePage.jsx'));
const WarehousePage = lazy(() => import('./modules/warehouse/WarehousePage.jsx'));
const FinancePage = lazy(() => import('./modules/finance/FinancePage.jsx'));
const AccountingPage = lazy(() => import('./modules/accounting/AccountingPage.jsx'));
const StaffHubPage = lazy(() => import('./modules/employees/StaffHubPage.jsx'));
const ArchivePage = lazy(() => import('./modules/archive/ArchivePage.jsx'));
const SettingsPage = lazy(() => import('./modules/settings/SettingsPage.jsx'));
const NotFoundPage = lazy(() => import('./modules/system/NotFoundPage.jsx'));

function savedTheme() {
  try {
    const preference = window.localStorage.getItem('madar-v2-theme');
    if (preference === 'dark' || preference === 'light') return preference;
  } catch {
    // Fall back to the operating-system preference when browser storage is unavailable.
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
}

function readCachedRep() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem('madar-rep-profile') ?? 'null');
    return parsed?.role === 'rep' && Number.isSafeInteger(Number(parsed.id)) ? parsed : null;
  } catch {
    return null;
  }
}

function cacheRepProfile(user) {
  if (user?.role !== 'rep') return;
  try { window.localStorage.setItem('madar-rep-profile', JSON.stringify(user)); } catch { /* Offline queue is still separated by its IndexedDB rep ID. */ }
}

function clearCachedRepProfile() {
  try { window.localStorage.removeItem('madar-rep-profile'); } catch { /* Lockout still clears the in-memory session. */ }
}

function BusinessRoutes({ user }) {
  const location = useLocation();
  const role = user?.role;
  const canViewSupervisor = ['admin', 'supervisor'].includes(role);
  const canViewFinance = ['admin', 'finance', 'accountant'].includes(role);
  const canViewAttendance = ['admin', 'supervisor', 'finance', 'accountant'].includes(role);
  const canMutateWarehouse = ['admin', 'operations', 'purchasing'].includes(role);
  const canMutateWorkshop = ['admin', 'operations'].includes(role);
  const accountingTab = new URLSearchParams(location.search).get('tab');
  const staffHubAccountingTabs = new Set(['staff', 'employees', 'employee', 'directory', 'attendance', 'live', 'overtime', 'monthly', 'payroll']);
  const legacyAccountingTab = staffHubAccountingTabs.has(accountingTab);
  return (
    <RoutePageErrorBoundary key={`${location.pathname}${location.search}`}>
      <Suspense fallback={<LoadingState label="جارٍ تحميل الصفحة" />}>
        <Routes>
          <Route path="/" element={<DashboardPage canViewFinance={canViewFinance} />} />
          <Route path="/clients" element={<ClientsPage canViewFinancialDetails={canViewFinance} />} />
          <Route path="/maintenance" element={<MaintenancePage isAdmin={user?.role === 'admin'} />} />
          <Route path="/maintenance/:id" element={<MaintenanceOrderDetail />} />
          <Route path="/supervisor" element={canViewSupervisor ? <SupervisorRadarPage /> : <Navigate to="/" replace />} />
          <Route path="/attendance" element={canViewAttendance ? <StaffHubPage isAdmin={role === 'admin'} /> : <Navigate to="/" replace />} />
          <Route path="/workshop" element={<WorkshopPage canMutate={canMutateWorkshop} canViewFinance={canViewFinance} canManageCatalog={canMutateWarehouse} />} />
          <Route path="/workshop/procurement" element={<WorkshopPage canMutate={canMutateWorkshop} canViewFinance={canViewFinance} canManageCatalog={canMutateWarehouse} defaultStage="procurement" />} />
          <Route path="/workshop/:id" element={<WorkshopOrderDetail canMutate={canMutateWorkshop} canViewFinance={canViewFinance} />} />
          <Route path="/my-workshop" element={<TechnicianWorkspacePage />} />
          <Route path="/warehouse" element={<WarehousePage canMutate={canMutateWarehouse} canViewFinancialDetails={canViewFinance} />} />
          <Route path="/finance" element={canViewFinance ? <FinancePage /> : <Navigate to="/" replace />} />
          <Route path="/accounting" element={canViewFinance ? legacyAccountingTab
            ? <Navigate to={`/attendance?tab=${encodeURIComponent(accountingTab)}`} replace />
            : <AccountingPage isAdmin={role === 'admin'} initialTab={['tools', 'treasury', 'ledger'].includes(accountingTab) ? accountingTab : 'treasury'} />
            : <Navigate to="/" replace />} />
          <Route path="/staff" element={<Navigate to="/attendance?tab=employees" replace />} />
          <Route path="/rep-support" element={canViewSupervisor ? <RepSupportAdminPage isAdmin={role === 'admin'} /> : <Navigate to="/" replace />} />
          <Route path="/archive" element={<ArchivePage isAdmin={role === 'admin'} />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </RoutePageErrorBoundary>
  );
}

class RoutePageErrorBoundary extends React.Component {
  state = { failed: false, errorMessage: '' };

  static getDerivedStateFromError(error) {
    return {
      failed: true,
      errorMessage: error?.message ? String(error.message) : '',
    };
  }

  componentDidCatch(error, info) {
    console.error(`MADAR route failed to render: ${window.location.pathname}`, error, info.componentStack);
    if (isChunkLoadError(error)) {
      recoverFromChunkError(window);
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="madar-panel madar-panel-pad madar-section" role="alert">
        <h1 className="madar-section-title">تعذر فتح هذا القسم</h1>
        <p className="madar-muted">حدث خطأ أثناء تحميل الصفحة. لم يتم تغيير أي بيانات.</p>
        {this.state.errorMessage && (
          <p className="madar-small madar-muted" dir="ltr" style={{ unicodeBidi: 'plaintext', marginBottom: '0.75rem' }}>
            {this.state.errorMessage}
          </p>
        )}
        <div className="madar-inline-wrap">
          <button
            className="madar-button madar-button-secondary"
            type="button"
            onClick={() => { void hardReloadWithCacheReset(window); }}
          >
            إعادة تحميل الصفحة
          </button>
          <button
            className="madar-button madar-button-ghost"
            type="button"
            onClick={() => window.location.assign('/')}
          >
            العودة للرئيسية
          </button>
        </div>
      </section>
    );
  }
}

function AuthenticatedApplication() {
  const location = useLocation();
  const [theme, setTheme] = useState(savedTheme);
  const [user, setUser] = useState(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const [offlineOnly, setOfflineOnly] = useState(false);

  const fetchAuthStatus = useCallback(async () => {
    setLoading(true);
    try {
      const status = await api.get('/api/auth/status');
      const authenticatedUser = status.authenticated ? status.user : null;
      if (authenticatedUser?.role === 'rep') {
        try { await api.post('/api/auth/logout'); } catch { }
        setUser(null);
        setOfflineOnly(false);
        setSetupRequired(false);
        setAuthError('هذا التطبيق مخصص للإدارة والمشرفين فقط. يرجى استخدام تطبيق مدار للمناديب.');
        return;
      }
      setUser(authenticatedUser);
      if (authenticatedUser?.id) {
        mediaCache.setSessionContext({ serverOrigin: window.location.origin, userId: authenticatedUser.id });
      } else {
        mediaCache.setSessionContext({ serverOrigin: window.location.origin, userId: null });
      }
      cacheRepProfile(authenticatedUser);
      setOfflineOnly(false);
      setSetupRequired(Boolean(status.setupRequired));
      if (status.message === 'تم تعطيل حسابك من قبل الإدارة') {
        clearCachedRepProfile();
        setAuthError(status.message);
      } else {
        setAuthError('');
      }
    } catch (error) {
      const cachedRep = readCachedRep();
      setUser(cachedRep);
      setOfflineOnly(Boolean(cachedRep));
      setSetupRequired(false);
      setAuthError(error.message || 'تعذر الاتصال بخدمة تسجيل الدخول.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAuthStatus();
  }, [fetchAuthStatus]);

  useEffect(() => {
    if (!offlineOnly) return undefined;
    let checking = false;
    const revalidate = async () => {
      if (checking || !navigator.onLine) return;
      checking = true;
      try {
        const status = await api.get('/api/auth/status');
        const authenticatedUser = status.authenticated ? status.user : null;
        setUser(authenticatedUser);
        cacheRepProfile(authenticatedUser);
        setOfflineOnly(false);
        if (status.message === 'تم تعطيل حسابك من قبل الإدارة') clearCachedRepProfile();
        setAuthError(status.message || (status.authenticated ? '' : 'انتهت الجلسة. سجّل الدخول مجدداً لمزامنة الزيارات.'));
      } catch {
        // The offline cached profile is only a local workspace, never an API credential.
      } finally {
        checking = false;
      }
    };
    const onOnline = () => { void revalidate(); };
    window.addEventListener('online', onOnline);
    const interval = window.setInterval(revalidate, 30000);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('online', onOnline);
    };
  }, [offlineOnly]);

  useEffect(() => {
    const handleDisabledRep = (event) => {
      clearCachedRepProfile();
      setUser(null);
      setOfflineOnly(false);
      setSetupRequired(false);
      setAuthError(event.detail?.message || 'تم تعطيل حسابك من قبل الإدارة');
    };
    window.addEventListener('madar-rep-account-disabled', handleDisabledRep);
    return () => window.removeEventListener('madar-rep-account-disabled', handleDisabledRep);
  }, []);

  useEffect(() => {
    if (offlineOnly) return undefined;
    const onExpired = () => {
      mediaCache.revokeAllObjectUrls();
      void fetchAuthStatus();
    };
    window.addEventListener('madar-auth-expired', onExpired);
    return () => window.removeEventListener('madar-auth-expired', onExpired);
  }, [fetchAuthStatus, offlineOnly]);

  useEffect(() => {
    if (offlineOnly || user?.role !== 'admin') return undefined;
    // The bell owns notification persistence and rendering; this stream only
    // nudges it to refetch after a business event. The cursor is still stored so
    // a reconnect replays only events the admin has not seen.
    const cursorKey = `madar-supervisor-notices:${user.id}:cursor`;
    let cursor = 0;
    try { cursor = Number(localStorage.getItem(cursorKey) || 0); } catch { cursor = 0; }
    const events = new EventSource(`/api/supervisor/events?lastEventId=${Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0}`, { withCredentials: true });
    const onOperationsEvent = (message) => {
      try {
        const event = JSON.parse(message.data);
        window.dispatchEvent(new CustomEvent('madar:operations-event', { detail: event }));
        if (Number.isSafeInteger(event.id) && event.id > 0) {
          try { localStorage.setItem(cursorKey, String(event.id)); } catch { /* API reconciliation still works. */ }
        }
        if (event.type !== 'rep.tracking.updated' && !event.type?.startsWith('system.')) {
          window.dispatchEvent(new CustomEvent('madar:notifications-changed'));
        }
      } catch {
        // Ignore malformed event frames; the regular API refresh remains available.
      }
    };
    const reconcile = () => {
      window.dispatchEvent(new CustomEvent('madar:operations-event', { detail: { type: 'system.reconcile-required' } }));
      window.dispatchEvent(new CustomEvent('madar:notifications-changed'));
    };
    events.addEventListener('open', reconcile);
    events.addEventListener('operations', onOperationsEvent);
    return () => {
      events.removeEventListener('open', reconcile);
      events.removeEventListener('operations', onOperationsEvent);
      events.close();
    };
  }, [offlineOnly, user?.role, user?.id]);

  useEffect(() => {
    try {
      window.localStorage.setItem('madar-v2-theme', theme);
    } catch {
      // Theme remains available for this page even when browser storage is disabled.
    }
  }, [theme]);

  useEffect(() => {
    const authenticated = Boolean(user);
    document.documentElement.lang = 'ar';
    document.documentElement.dir = 'rtl';
    document.title = user?.role === 'rep'
      ? 'مدار مناديب'
      : 'MADAR · نظام إدارة التشغيل والصيانة';
    document.querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', user?.role === 'rep' ? '#126b57' : theme === 'dark' ? '#101925' : '#f4f6f7');
  }, [user, theme]);

  const toggleTheme = () => setTheme((current) => current === 'dark' ? 'light' : 'dark');

  const loginSuccess = async (authenticatedUser) => {
    if (authenticatedUser?.role === 'rep') {
      try { await api.post('/api/auth/logout'); } catch { }
      setUser(null);
      setAuthError('هذا التطبيق مخصص للإدارة والمشرفين فقط. يرجى استخدام تطبيق مدار للمناديب.');
      return;
    }
    setUser(authenticatedUser);
    if (authenticatedUser?.id) {
      mediaCache.setSessionContext({ serverOrigin: window.location.origin, userId: authenticatedUser.id });
    }
    cacheRepProfile(authenticatedUser);
    setOfflineOnly(false);
    setSetupRequired(false);
    setAuthError('');
  };

  const logout = async () => {
    try {
      await api.post('/api/auth/logout');
    } catch {
      // Leave the workspace locally; the next status check will validate the server session.
    } finally {
      await mediaCache.onLogout();
      if (user?.role === 'rep') {
        if (isNativeRepApp()) await clearNativeSession().catch(() => undefined);
        try {
          const cachedRep = readCachedRep();
          if (Number(cachedRep?.id) === Number(user.id)) window.localStorage.removeItem('madar-rep-profile');
        } catch { /* Keep logout available when local storage is unavailable. */ }
      }
      setUser(null);
      setOfflineOnly(false);
    }
  };

  return (
    <div id="madar-app" dir="rtl" data-theme={theme}>
      {loading ? <LoadingState label="جارٍ التحقق من تسجيل الدخول..." /> : !user ? (
        <SignInPage
          setupRequired={setupRequired}
          initialError={authError}
          onLoginSuccess={loginSuccess}
          theme={theme}
          onThemeToggle={toggleTheme}
        />
      ) : user.role === 'rep' ? (
        <SignInPage
          setupRequired={false}
          initialError="هذا التطبيق مخصص للإدارة والمشرفين فقط. يرجى استخدام تطبيق مدار للمناديب."
          onLoginSuccess={loginSuccess}
          theme={theme}
          onThemeToggle={toggleTheme}
        />
      ) : location.pathname === '/login' ? (
        <Navigate to="/" replace />
      ) : (
        <AppShell
          user={user}
          onLogout={logout}
          theme={theme}
          onThemeToggle={toggleTheme}
        >
          <BusinessRoutes user={user} />
        </AppShell>
      )}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <NativePermissionGate>
        <AuthenticatedApplication />
      </NativePermissionGate>
    </BrowserRouter>
  );
}
