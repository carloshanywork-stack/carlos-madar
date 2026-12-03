const attendanceTabs = new Set(['live', 'attendance', 'overtime', 'monthly']);
const employeeTabs = new Set(['staff', 'employee', 'employees', 'directory']);

export function resolveStaffHubTab(value, { isAdmin = false } = {}) {
  const requested = String(value ?? '').trim().toLowerCase();

  if (employeeTabs.has(requested)) {
    return { section: isAdmin ? 'employees' : 'attendance', attendanceTab: 'live' };
  }
  if (requested === 'payroll') {
    return { section: isAdmin ? 'payroll' : 'attendance', attendanceTab: 'live' };
  }
  if (attendanceTabs.has(requested)) {
    return { section: 'attendance', attendanceTab: requested === 'attendance' ? 'live' : requested };
  }
  return { section: 'attendance', attendanceTab: 'live' };
}
