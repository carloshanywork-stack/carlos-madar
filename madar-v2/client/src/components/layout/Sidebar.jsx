import { NavLink, useLocation } from 'react-router-dom';
import Icon from '../ui/Icon.jsx';

const navigationGroups = [
  {
    label: 'مساحة اليوم',
    items: [
      { path: '/', label: 'لوحة المتابعة', icon: 'grid', end: true },
    ],
  },
  {
    label: 'الميدان والفريق',
    items: [
      { path: '/clients', label: 'العملاء', icon: 'users' },
      { path: '/maintenance', label: 'الصيانة الميدانية', icon: 'wrench' },
      { path: '/supervisor', label: 'رادار المشرف', icon: 'map', role: ['admin', 'supervisor'] },
      { path: '/attendance', label: 'متابعة الموظفين', icon: 'fingerprint', role: ['admin', 'supervisor', 'finance', 'accountant'] },
    ],
  },
  {
    label: 'الورشة والمواد',
    items: [
      { path: '/workshop', label: 'أمر التشغيل', icon: 'factory' },
      { path: '/my-workshop', label: 'شغلي في الورشة', icon: 'wrench' },
      { path: '/warehouse', label: 'المخزون والمواد', icon: 'boxes' },
    ],
  },
  {
    label: 'المال والسجلات',
    items: [
      { path: '/finance', label: 'الفواتير', icon: 'wallet', role: ['admin', 'finance', 'accountant'] },
      { path: '/accounting', label: 'الخزينة والمحاسبة', icon: 'chart', role: ['admin', 'finance', 'accountant'] },
      { path: '/archive', label: 'الأرشيف والتقارير', icon: 'archive' },
    ],
  },
  {
    label: 'إدارة النظام',
    items: [
      { path: '/rep-support', label: 'دعم تطبيق المندوبين', icon: 'bell', role: ['admin', 'supervisor'] },
      { path: '/settings', label: 'إعدادات النظام', icon: 'settings', role: ['admin', 'supervisor'] },
    ],
  },
];

export default function Sidebar({ open, onNavigate, user }) {
  const location = useLocation();
  const visibleGroups = navigationGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => !item.role || item.role.includes(user?.role)),
    }))
    .filter((group) => group.items.length > 0);
  return (
    <>
      <div className={`madar-mobile-scrim ${open ? 'visible' : ''}`} onClick={onNavigate} aria-hidden="true" />
      <aside className={`madar-sidebar ${open ? 'open' : ''}`}>
        <div className="madar-brand">
          <span className="madar-brand-mark" style={{ overflow: 'hidden', padding: 2 }}>
            <img src="/icon.svg" alt="شعار مدار" style={{ width: '100%', height: '100%', display: 'block' }} />
          </span>
          <span className="madar-brand-copy">
            <span className="madar-brand-name"><span lang="ar">مدار</span><span className="madar-brand-latin" lang="en" dir="ltr">MADAR</span></span>
            <span className="madar-brand-subtitle">إدارة التشغيل والصيانة</span>
          </span>
        </div>
        <nav className="madar-nav" aria-label="التنقل الرئيسي">
          {visibleGroups.map((group) => (
            <div className="madar-nav-group" key={group.label}>
              <div className="madar-nav-group-label">{group.label}</div>
              <div className="madar-nav-group-items">
                {group.items.map((item) => {
                  const nested = item.path !== '/' && location.pathname.startsWith(`${item.path}/`);
                  return (
                    <NavLink
                      key={item.path}
                      to={item.path}
                      end={item.end}
                      onClick={onNavigate}
                      className={({ isActive }) => `madar-nav-link ${isActive || nested ? 'active' : ''}`}
                    >
                      <Icon name={item.icon} size={17} />
                      <span className="madar-nav-label">{item.label}</span>
                    </NavLink>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
        <div className="madar-sidebar-bottom">
          <div className="madar-release-card">
            <div className="madar-release-title"><span className="madar-release-dot" /> النظام يعمل</div>
            <span className="madar-release-version">MADAR v2.0.0-release</span>
          </div>
        </div>
      </aside>
    </>
  );
}
