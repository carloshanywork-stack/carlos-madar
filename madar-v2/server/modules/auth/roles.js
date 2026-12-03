// Single source of truth for login roles shared by the schema migration,
// the server-side validators, and (mirrored) the client role pickers.
//
// `rep` is a field-only account that is created through the representatives
// workflow; every other role is a system role with a dashboard login.
export const USER_ROLES = Object.freeze([
  'admin',
  'supervisor',
  'sales',
  'operations',
  'purchasing',
  'finance',
  'accountant',
  'rep',
]);

export const SYSTEM_ROLES = Object.freeze(USER_ROLES.filter((role) => role !== 'rep'));

export const ROLE_DEPARTMENTS = Object.freeze({
  admin: { department: 'Administration', departmentLabel: null },
  supervisor: { department: 'Administration', departmentLabel: null },
  operations: { department: 'Maintenance', departmentLabel: null },
  rep: { department: 'Maintenance', departmentLabel: null },
  sales: { department: 'Finance', departmentLabel: 'Sales' },
  purchasing: { department: 'Warehouse', departmentLabel: null },
  finance: { department: 'Finance', departmentLabel: null },
  accountant: { department: 'Finance', departmentLabel: null },
});
