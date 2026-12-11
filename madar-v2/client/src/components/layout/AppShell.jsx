import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import Sidebar from './Sidebar.jsx';
import Topbar from './Topbar.jsx';
import Icon from '../ui/Icon.jsx';

const mobileShortcuts = [
  { path: '/', label: 'اليوم', icon: 'grid', end: true },
  { path: '/maintenance', label: 'الصيانة', icon: 'wrench' },
  { path: '/workshop', label: 'الورشة', icon: 'factory' },
];

export default function AppShell({ children, user, onLogout, theme, onThemeToggle }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = () => setMenuOpen(false);
  return (
    <div className="madar-app-shell">
      <Sidebar open={menuOpen} onNavigate={closeMenu} user={user} />
      <div className="madar-workspace">
        <Topbar
          onMenuClick={() => setMenuOpen(true)}
          user={user}
          onLogout={onLogout}
          theme={theme}
          onThemeToggle={onThemeToggle}
        />
        <main className="madar-main">{children}</main>
        <footer className="madar-footer"><span>MADAR V2</span><span>نظام محلي لإدارة التشغيل والصيانة</span></footer>
      </div>
      <nav className="madar-bottom-nav" aria-label="التنقل السريع">
        {mobileShortcuts.map((item) => (
          <NavLink
            key={item.path}
            to={item.path}
            end={item.end}
            onClick={closeMenu}
            className={({ isActive }) => `madar-bottom-nav-link${isActive ? ' active' : ''}`}
          >
            <Icon name={item.icon} size={19} />
            <span>{item.label}</span>
          </NavLink>
        ))}
        <button
          type="button"
          className={`madar-bottom-nav-link${menuOpen ? ' active' : ''}`}
          aria-label="المزيد من أقسام النظام"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(true)}
        >
          <Icon name="menu" size={19} />
          <span>المزيد</span>
        </button>
      </nav>
    </div>
  );
}
