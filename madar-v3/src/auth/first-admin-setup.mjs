import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { hashPassword } from './sessions.mjs';

const INSTALLATION_RE = /^[A-Za-z0-9._:-]{8,160}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function invalidSetup() {
  return new DomainError('INVALID_FIRST_ADMIN_SETUP', 400, 'بيانات إعداد أول أدمن مش صالحة.');
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['login', 'password', 'passwordConfirmation', 'installationId'].includes(key))) {
    throw invalidSetup();
  }
  if (typeof input.login !== 'string' || typeof input.password !== 'string'
      || typeof input.passwordConfirmation !== 'string' || typeof input.installationId !== 'string') throw invalidSetup();
  const login = input.login.normalize('NFKC').trim();
  const loginKey = login.toLocaleLowerCase('en');
  if (!login || login.length > 160 || CONTROL_RE.test(login)
      || input.password.length < 12 || input.password.length > 256
      || input.password !== input.passwordConfirmation
      || !INSTALLATION_RE.test(input.installationId)) throw invalidSetup();
  return { login, loginKey, password: input.password, installationId: input.installationId };
}

export async function getFirstAdminSetupStatus(db) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  const result = await db.query(`
    SELECT EXISTS (
      SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
      WHERE r.code='admin'
    ) AS configured
  `);
  return Object.freeze({ setupRequired: result.rows[0]?.configured !== true });
}

export async function createFirstAdmin(db, input) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('database adapter must provide transaction(callback)');
  const details = validateInput(input);
  const passwordHash = await hashPassword(details.password);
  const userId = randomUUID();
  const deviceId = randomUUID();

  return db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('madar-v3-first-admin-setup'))");
    const existing = await tx.query(`
      SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
      WHERE r.code='admin' LIMIT 1
    `);
    if (existing.rows.length > 0) throw new DomainError('FIRST_ADMIN_ALREADY_CONFIGURED', 409, 'تم إعداد أدمن V3 بالفعل.');
    const role = await tx.query('SELECT id FROM roles WHERE code=$1 FOR UPDATE', ['admin']);
    const permission = await tx.query(`
      SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
      WHERE rp.role_id=$1 AND p.code='directory.manage'
    `, [role.rows[0]?.id ?? null]);
    if (role.rows.length !== 1 || permission.rows.length !== 1) {
      throw new DomainError('AUTHORIZATION_NOT_BOOTSTRAPPED', 503, 'تهيئة الأدوار والصلاحيات المحلية مطلوبة أولًا.');
    }

    await tx.query(`
      INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
    `, [userId, details.login, details.loginKey, passwordHash]);
    await tx.query(`
      INSERT INTO user_roles (user_id, role_id, app_code, valid_from)
      VALUES ($1, $2, 'web', NOW())
    `, [userId, role.rows[0].id]);
    await tx.query(`
      INSERT INTO app_access (user_id, app_code, enabled, changed_by, changed_at)
      VALUES ($1, 'web', TRUE, $1, NOW())
    `, [userId]);
    await tx.query(`
      INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
      VALUES ($1, $2, 'web', 'web', $3, 'approved', NOW(), NOW())
    `, [deviceId, userId, details.installationId]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'auth.first_admin.created', 'user', $2, NOW(), $4::jsonb)
    `, [randomUUID(), userId, deviceId, JSON.stringify({ role: 'admin', appCode: 'web', deviceId })]);
    return Object.freeze({ status: 'created' });
  });
}
