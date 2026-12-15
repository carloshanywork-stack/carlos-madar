import { randomUUID } from 'node:crypto';

const ROLES = Object.freeze([
  ['admin', 'أدمن'],
  ['operations', 'الورشة'],
  ['rep', 'مندوب']
]);

const PERMISSIONS = Object.freeze([
  ['devices.manage', 'device', 'manage'],
  ['visit.create', 'visit', 'create'],
  ['payroll.manage', 'payroll', 'manage'],
  ['finance.manage', 'finance', 'manage'],
  ['maintenance.manage', 'maintenance', 'manage'],
  ['maintenance.work.read', 'maintenance_work', 'read'],
  ['audit.read', 'audit', 'read'],
  ['sync.pull', 'sync', 'pull'],
  ['directory.manage', 'directory', 'manage'],
  ['file.upload', 'file', 'upload'],
  ['users.manage', 'users', 'manage'],
  ['conflicts.manage', 'conflicts', 'manage'],
  ['approvals.manage', 'approvals', 'manage'],
  ['workshop.production', 'workshop', 'production'],
  ['diagnostics.read', 'diagnostics', 'read'],
  ['diagnostics.manage', 'diagnostics', 'manage']
]);

const GRANTS = Object.freeze({
  admin: Object.freeze(PERMISSIONS.map(([code]) => code)),
  operations: Object.freeze(['workshop.production']),
  rep: Object.freeze(['visit.create', 'maintenance.work.read', 'sync.pull', 'file.upload'])
});

export async function seedSystemAuthorization(db) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('database adapter must provide transaction(callback)');
  return db.transaction(async (tx) => {
    for (const [code, name] of ROLES) {
      await tx.query('INSERT INTO roles (id, code, name) VALUES ($1, $2, $3) ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name', [randomUUID(), code, name]);
    }
    for (const [code, scope, action] of PERMISSIONS) {
      await tx.query('INSERT INTO permissions (id, code, scope, action) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING', [randomUUID(), code, scope, action]);
    }
    for (const [roleCode, permissionCodes] of Object.entries(GRANTS)) {
      for (const permissionCode of permissionCodes) {
        await tx.query(`
          INSERT INTO role_permissions (role_id, permission_id)
          SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
          WHERE r.code=$1 AND p.code=$2
          ON CONFLICT DO NOTHING
        `, [roleCode, permissionCode]);
      }
    }
    const counts = await tx.query(`
      SELECT (SELECT COUNT(*)::int FROM roles) AS roles,
             (SELECT COUNT(*)::int FROM permissions) AS permissions,
             (SELECT COUNT(*)::int FROM role_permissions WHERE role_id=(SELECT id FROM roles WHERE code='admin')) AS admin_grants
    `);
    return Object.freeze(counts.rows[0]);
  });
}




