import { useLocation, useNavigate } from 'react-router-dom';
import Tabs from '../../components/ui/Tabs.jsx';
import AccountingPage from '../accounting/AccountingPage.jsx';
import AttendanceDashboardPage from '../attendance/AttendanceDashboardPage.jsx';
import StaffDirectoryPage from './StaffDirectoryPage.jsx';
import { resolveStaffHubTab } from './staff-hub-tabs.js';

export default function StaffHubPage({ isAdmin = false }) {
  const location = useLocation();
  const navigate = useNavigate();
  const selection = resolveStaffHubTab(new URLSearchParams(location.search).get('tab'), { isAdmin });
  const items = [
    { value: 'attendance', label: 'الحضور والورديات' },
    ...(isAdmin ? [
      { value: 'employees', label: 'دليل الموظفين' },
      { value: 'payroll', label: 'مسير الرواتب' },
    ] : []),
  ];

  function selectSection(section) {
    const query = section === 'attendance' ? 'attendance' : section;
    navigate(`/attendance?tab=${query}`);
  }

  return (
    <>
      <div className="madar-section">
        <Tabs items={items} value={selection.section} onChange={selectSection} ariaLabel="متابعة الموظفين" />
      </div>
      {selection.section === 'employees' && isAdmin && <StaffDirectoryPage />}
      {selection.section === 'payroll' && isAdmin && <AccountingPage isAdmin embeddedTab="payroll" />}
      {selection.section === 'attendance' && (
        <AttendanceDashboardPage
          key={selection.attendanceTab}
          isAdmin={isAdmin}
          initialTab={selection.attendanceTab}
          onTabChange={(tab) => navigate(`/attendance?tab=${tab}`, { replace: true })}
        />
      )}
    </>
  );
}
