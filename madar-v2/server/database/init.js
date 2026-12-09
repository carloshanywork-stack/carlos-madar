import { migrateMachineTimestampMetadata } from './schema-compatibility.js';
import { migrateTransactionalEventOutbox, migrateN8nEventDeliveries } from './event-outbox.js';
import { readFileSync } from 'node:fs';
import { USER_ROLES } from '../modules/auth/roles.js';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { schemaPath } from '../config/paths.js';
import { db } from './connection.js';
import { syncEmployeeForUser } from '../modules/employees/user-sync.js';
import { backfillNotificationsFromEvents } from '../modules/notifications/service.js';
import { materialReferencePriceSeed } from '../modules/warehouse/reference-price-seed.js';

const defaultSettings = [
  ['app_name', 'MADAR V2'],
  ['locale', 'ar'],
  ['currency', 'EGP'],
  ['timezone', 'Africa/Cairo'],
  ['default_warranty_period_months', '3'],
];

const optionalOffcutMaterialMigration = '20261030-secondary-offcut-material-optional';
const authenticationSessionsMigration = '20261030-authentication-sessions';
const clientMachineDeploymentMigration = '20261030-client-machine-deployments';
const warehouseLifecycleMigration = '20261030-warehouse-lifecycle';
const financeLifecycleMigration = '20261030-finance-lifecycle';
const financeSettlementIdempotencyMigration = '20261112-finance-settlement-idempotency';
export const apkReleaseTargetVersionMigration = '20261205-apk-release-target-version';
export const workshopServiceExpenseActualsMigration = '20261205-workshop-service-expense-actuals';
const v2FeatureParityMigration = '20261031-v2-feature-parity-hr-maintenance';
const maintenanceTripFolderMigration = '20261031-maintenance-trip-folder-engine';
const maintenanceOrderDeletionMigration = '20261031-maintenance-order-soft-delete-recovery';
const maintenanceCardDeletionMigration = '20261031-maintenance-card-soft-delete-recovery';
const maintenanceMachineDecommissionMigration = '20261031-maintenance-machine-decommission-recovery';
const maintenanceUnmatchedFolderDeletionMigration = '20261031-maintenance-unmatched-folder-purge-recovery';
const maintenanceCardMultiReasonMigration = '20261031-maintenance-card-multi-reasons';
const maintenanceUnmatchedFolderDuplicateMigration = '20261101-maintenance-unmatched-folder-duplicate-flags';
const maintenancePhotoRotationMigration = '20261109-maintenance-photo-rotation-metadata';
const maintenancePhysicalPhotoRotationMigration = '20261110-maintenance-photo-rotation-derivatives';
const durableOperationsEventsMigration = '20261110-durable-operations-events';
const wholeUnitMainWarehouseMigration = '20261110-main-warehouse-whole-units';
const machineMaintenanceNotesMigration = '20261109-machine-maintenance-notes';
const machineNotesHistoryMigration = '20261110-machine-notes-history';
const structuredMaintenanceLinesMigration = '20261112-structured-maintenance-lines';
const maintenanceInspectionDetailsMigration = '20261207-maintenance-inspection-details-and-photo-undo';
const maintenanceCardFollowUpsMigration = '20261207-maintenance-card-follow-ups';
const repUserProfileMigration = '20261102-rep-user-profile';
const repVisitIngestionMigration = '20261102-rep-offline-visit-ingestion';
const repSupervisorRadarMigration = '20261102-rep-supervisor-radar-qa';
const repVisitConditionMigration = '20261103-rep-visit-machine-condition';
const maintenanceOrderRepsMigration = '20261103-maintenance-order-representatives';
const repVisitPhotosMigration = '20261103-rep-visit-photo-collections';
const nativeAttendanceMigration = '20261103-native-attendance-clock-fields';
const userEmployeeSyncMigration = '20261103-user-employee-links';
const userEmployeeProfileSyncMigration = '20261103-user-employee-profile-reconciliation';
const machineGeofenceBreadcrumbsMigration = '20261103-machine-geofence-route-stops';
const accountLoginProtectionMigration = '20261103-account-login-protection';
const cairoTimezoneMigration = '20261103-africa-cairo-timezone';
const gpsRetentionIndexMigration = '20261103-gps-retention-index';
const staffPayrollRulesMigration = '20261103-staff-payroll-shift-and-settlement';
const adminClockOutNoteMigration = '20261104-attendance-admin-clockout-note';
const attendanceClockLocationMigration = '20261105-attendance-clock-gps';
const attendanceBiometricMigration = '20261105-attendance-biometric-confirmation';
const repAttendanceSyncMigration = '20261110-rep-offline-attendance-sync';
const attendanceOvertimeRequestsMigration = '20261112-attendance-overtime-requests';
const userNotificationsMigration = '20261113-user-notifications';
const attendanceCancellationMigration = '20261111-attendance-cancellation-status';
const attendanceRevocationMigration = '20261116-attendance-revocation-status';
const machineUpdatedAtMigration = '20261111-machine-updated-at';
const machineVerificationCorrectionsMigration = '20261104-machine-verification-corrections';
const machineLocationConfirmationReviewMigration = '20261110-machine-location-confirmation-review';
const machineCorrectionRenameRecoveryMigration = '20261104-machine-correction-rename-recovery';
const repNativeSupportWorkflowsMigration = '20261115-rep-native-support-workflows';
const repDeviceInstallationsMigration = '20261124-rep-device-installations';
const repAutomaticDiagnosticsMigration = '20261124-rep-automatic-diagnostics';
const repLocationExceptionRequestsMigration = '20261124-rep-location-exception-requests';
const clientProfileCrudMigration = '20261105-client-profile-crud';
const financeAccountRolesMigration = '20261105-finance-account-roles';

export const unifiedUserRolesMigration = '20261202-unified-user-roles';

function hasUnifiedUserRolesSchema(database) {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  return Boolean(table?.sql?.includes("'supervisor'"));
}

/**
 * Bring the stored users.role CHECK in line with the role list the server and
 * client actually use (admin, supervisor, sales, operations, purchasing,
 * finance, accountant, rep). Rebuilds the table additively, preserving ids so
 * every dependent foreign key already pointing at users(id) stays valid.
 */
export function migrateUnifiedUserRoles(database) {
  if (!tableExists(database, 'users')) return;
  const applied = tableExists(database, 'schema_migrations')
    && database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(unifiedUserRolesMigration);
  if (hasUnifiedUserRolesSchema(database)) {
    if (!applied && tableExists(database, 'schema_migrations')) {
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(unifiedUserRolesMigration);
    }
    return;
  }
  if (database.inTransaction) {
    throw new Error('Unified role migration must run outside a transaction to preserve existing user foreign keys.');
  }

  const roles = USER_ROLES.map((role) => `'${role}'`).join(', ');
  const foreignKeysWereEnabled = database.pragma('foreign_keys', { simple: true }) === 1;
  database.pragma('foreign_keys = OFF');
  try {
    const rebuild = database.transaction(() => {
      if (tableExists(database, 'users_role_migration_v1')) {
        throw new Error('A prior unified-role migration table exists; refusing to overwrite it.');
      }
      const columns = new Set(database.pragma('table_info(users)').map((column) => column.name));
      const source = (column, fallback) => columns.has(column) ? column : fallback;
      // SQLite refuses to drop a table that other triggers still reference, so
      // capture and temporarily remove those dependent objects, then restore
      // them verbatim after the rename.
      const dependents = database.prepare(`SELECT type, name, sql FROM sqlite_master
        WHERE type IN ('trigger', 'view') AND sql IS NOT NULL AND sql LIKE '%users%'`).all()
        .filter((item) => /\busers\b/.test(item.sql));
      for (const item of dependents) database.exec(`DROP ${item.type.toUpperCase()} IF EXISTS "${item.name}"`);
      database.exec(`
        CREATE TABLE users_role_migration_v1 (
          id INTEGER PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL,
          full_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN (${roles})),
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
          locked_until TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          deleted_at TEXT,
          assigned_regions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(assigned_regions_json)),
          is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
          last_location_json TEXT CHECK (last_location_json IS NULL OR json_valid(last_location_json)),
          can_self_approve_visits INTEGER NOT NULL DEFAULT 0 CHECK (can_self_approve_visits IN (0, 1))
        );
        INSERT INTO users_role_migration_v1 (
          id, username, password_hash, full_name, role, active, failed_login_attempts, locked_until,
          created_at, deleted_at, assigned_regions_json, is_online, last_location_json, can_self_approve_visits
        )
        SELECT id, username, password_hash, full_name, role, active,
          COALESCE(${source('failed_login_attempts', '0')}, 0), ${source('locked_until', 'NULL')},
          created_at, deleted_at, COALESCE(${source('assigned_regions_json', "'[]'")}, '[]'),
          COALESCE(${source('is_online', '0')}, 0), ${source('last_location_json', 'NULL')},
          COALESCE(${source('can_self_approve_visits', '0')}, 0)
        FROM users;
        DROP TABLE users;
        ALTER TABLE users_role_migration_v1 RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_role_presence ON users(role, is_online, active, deleted_at);
      `);
      for (const item of dependents) database.exec(item.sql);
      if (tableExists(database, 'schema_migrations')) {
        database.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(unifiedUserRolesMigration);
      }
      const violations = database.pragma('foreign_key_check').filter((violation) => violation.parent === 'users');
      if (violations.length) {
        throw new Error(`Unified role migration would leave foreign-key violations: ${JSON.stringify(violations.slice(0, 5))}`);
      }
    });
    rebuild.immediate();
  } finally {
    if (foreignKeysWereEnabled) database.pragma('foreign_keys = ON');
  }
}

const repUsersTableSql = `
  CREATE TABLE users_rep_migration_v1 (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    full_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'sales', 'operations', 'purchasing', 'rep')),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT,
    assigned_regions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(assigned_regions_json)),
    is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
    last_location_json TEXT CHECK (last_location_json IS NULL OR json_valid(last_location_json))
  );
`;

function tableExists(database, tableName) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

export function migrateClientProfileCrud(database) {
  if (!tableExists(database, 'clients')) return;
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(clientProfileCrudMigration);
  if (applied) return;

  const columns = new Set(database.pragma('table_info(clients)').map((column) => column.name));
  const additions = [
    ['name_ar', 'TEXT'],
    ['name_en', 'TEXT'],
    ['notes', 'TEXT'],
    ['storage_code', 'TEXT'],
  ];
  for (const [column, declaration] of additions) {
    if (!columns.has(column)) database.exec(`ALTER TABLE clients ADD COLUMN ${column} ${declaration}`);
  }
  database.exec(`
    UPDATE clients SET storage_code = code
    WHERE storage_code IS NULL OR trim(storage_code) = '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_storage_code ON clients(storage_code);
    CREATE TRIGGER IF NOT EXISTS clients_storage_code_default_after_insert
    AFTER INSERT ON clients
    WHEN NEW.storage_code IS NULL OR trim(NEW.storage_code) = ''
    BEGIN
      UPDATE clients SET storage_code = NEW.code WHERE id = NEW.id;
    END;
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(clientProfileCrudMigration);
}

function hasRepUserProfileSchema(database) {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  if (!table) return false;
  const columns = new Set(database.pragma('table_info(users)').map((column) => column.name));
  return table.sql?.includes("'rep'")
    && columns.has('assigned_regions_json')
    && columns.has('is_online')
    && columns.has('last_location_json');
}

function hasFinanceAccountRolesSchema(database) {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  return table?.sql?.includes("'finance'") && table.sql.includes("'accountant'");
}

/** Add Finance/Accountant login roles without changing existing user IDs or dependent foreign keys. */
export function migrateFinanceAccountRoles(database) {
  if (!tableExists(database, 'users')) return;
  const migrationTable = 'users_finance_roles_migration_v1';
  const applied = tableExists(database, 'schema_migrations')
    && database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(financeAccountRolesMigration);
  if (hasFinanceAccountRolesSchema(database)) {
    if (!applied && tableExists(database, 'schema_migrations')) {
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(financeAccountRolesMigration);
    }
    return;
  }
  if (database.inTransaction) {
    throw new Error('Finance role migration must run outside a transaction to preserve existing user foreign keys.');
  }

  const foreignKeysWereEnabled = database.pragma('foreign_keys', { simple: true }) === 1;
  database.pragma('foreign_keys = OFF');
  try {
    const rebuild = database.transaction(() => {
      if (tableExists(database, migrationTable)) {
        throw new Error('A prior finance-role migration table exists; refusing to overwrite it.');
      }
      const columns = new Set(database.pragma('table_info(users)').map((column) => column.name));
      const source = (column, fallback) => columns.has(column) ? column : fallback;
      const failedAttempts = source('failed_login_attempts', '0');
      const lockedUntil = source('locked_until', 'NULL');
      const assignedRegions = source('assigned_regions_json', "'[]'");
      const online = source('is_online', '0');
      const location = source('last_location_json', 'NULL');

      database.exec(`
        CREATE TABLE ${migrationTable} (
          id INTEGER PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL,
          full_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin', 'sales', 'operations', 'purchasing', 'finance', 'accountant', 'rep')),
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
          locked_until TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          deleted_at TEXT,
          assigned_regions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(assigned_regions_json)),
          is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
          last_location_json TEXT CHECK (last_location_json IS NULL OR json_valid(last_location_json))
        );
        INSERT INTO ${migrationTable} (
          id, username, password_hash, full_name, role, active, failed_login_attempts, locked_until,
          created_at, deleted_at, assigned_regions_json, is_online, last_location_json
        )
        SELECT id, username, password_hash, full_name, role, active, COALESCE(${failedAttempts}, 0), ${lockedUntil},
          created_at, deleted_at, COALESCE(${assignedRegions}, '[]'), COALESCE(${online}, 0), ${location}
        FROM users;
        DROP TABLE users;
        ALTER TABLE ${migrationTable} RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_role_presence ON users(role, is_online, active, deleted_at);
      `);

      if (tableExists(database, 'schema_migrations') && !applied) {
        database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(financeAccountRolesMigration);
      }
      const violations = database.pragma('foreign_key_check').filter((violation) => violation.parent === 'users');
      if (violations.length) {
        throw new Error(`Finance role migration would leave foreign-key violations: ${JSON.stringify(violations.slice(0, 5))}`);
      }
    });
    rebuild.immediate();
  } finally {
    if (foreignKeysWereEnabled) database.pragma('foreign_keys = ON');
  }
}

/** Add rep role/profile fields without changing user IDs or dependent foreign keys. */
export function migrateRepUserProfiles(database) {
  if (!tableExists(database, 'users')) return;

  const migrationTableExists = tableExists(database, 'schema_migrations');
  if (!migrationTableExists) {
    database.exec(`CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  }
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(repUserProfileMigration);
  if (hasRepUserProfileSchema(database)) {
    database.exec('CREATE INDEX IF NOT EXISTS idx_users_role_presence ON users(role, is_online, active, deleted_at)');
    if (!applied) database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repUserProfileMigration);
    return;
  }
  if (database.inTransaction) {
    throw new Error('Rep user profile migration must run outside a transaction to preserve existing user foreign keys.');
  }

  const foreignKeysWereEnabled = database.pragma('foreign_keys', { simple: true }) === 1;
  database.pragma('foreign_keys = OFF');
  try {
    const rebuild = database.transaction(() => {
      if (tableExists(database, 'users_rep_migration_v1')) {
        throw new Error('A prior rep-user migration table exists; refusing to overwrite it.');
      }
      const columns = new Set(database.pragma('table_info(users)').map((column) => column.name));
      const preservedRegions = columns.has('assigned_regions_json') ? "COALESCE(assigned_regions_json, '[]')" : "'[]'";
      const preservedOnline = columns.has('is_online') ? 'COALESCE(is_online, 0)' : '0';
      const preservedLocation = columns.has('last_location_json') ? 'last_location_json' : 'NULL';

      database.exec(repUsersTableSql);
      database.exec(`
        INSERT INTO users_rep_migration_v1 (
          id, username, password_hash, full_name, role, active, created_at, deleted_at,
          assigned_regions_json, is_online, last_location_json
        )
        SELECT id, username, password_hash, full_name, role, active, created_at, deleted_at,
          ${preservedRegions}, ${preservedOnline}, ${preservedLocation}
        FROM users;
        DROP TABLE users;
        ALTER TABLE users_rep_migration_v1 RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_role_presence ON users(role, is_online, active, deleted_at);
      `);
      if (!applied) database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repUserProfileMigration);

      const violations = database.pragma('foreign_key_check').filter((violation) => violation.parent === 'users');
      if (violations.length) {
        throw new Error(`Rep user migration would leave foreign-key violations: ${JSON.stringify(violations.slice(0, 5))}`);
      }
    });
    rebuild.immediate();
  } finally {
    if (foreignKeysWereEnabled) database.pragma('foreign_keys = ON');
  }
}

export function migrateRepVisitIngestion(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(repVisitIngestionMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS rep_visits (
      id INTEGER PRIMARY KEY,
      visit_uuid TEXT NOT NULL UNIQUE,
      rep_user_id INTEGER NOT NULL REFERENCES users(id),
      order_id INTEGER REFERENCES maintenance_orders(id) ON DELETE SET NULL,
      card_id INTEGER REFERENCES maintenance_cards(id) ON DELETE SET NULL,
      machine_id INTEGER REFERENCES machines(id) ON DELETE SET NULL,
      order_code TEXT NOT NULL,
      machine_code TEXT NOT NULL,
      region_name TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
      status TEXT NOT NULL CHECK (status IN ('receiving', 'completed', 'failed')),
      reason_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reason_ids_json)),
      notes TEXT,
      captured_at TEXT NOT NULL,
      location_json TEXT CHECK (location_json IS NULL OR json_valid(location_json)),
      staging_path TEXT NOT NULL,
      final_path TEXT NOT NULL,
      before_path TEXT,
      after_path TEXT,
      failure_message TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_rep_visits_rep_status_created
      ON rep_visits(rep_user_id, status, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_rep_visits_card_created
      ON rep_visits(card_id, created_at, id);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repVisitIngestionMigration);
}

export function migrateRepSupervisorRadar(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repSupervisorRadarMigration);
    if (applied) return;

    const visitColumns = new Set(database.pragma('table_info(rep_visits)').map((column) => column.name));
    if (!visitColumns.has('before_captured_at')) database.exec('ALTER TABLE rep_visits ADD COLUMN before_captured_at TEXT');
    if (!visitColumns.has('after_captured_at')) database.exec('ALTER TABLE rep_visits ADD COLUMN after_captured_at TEXT');
    database.exec(`
    CREATE TABLE IF NOT EXISTS rep_visit_reviews (
      visit_id INTEGER PRIMARY KEY REFERENCES rep_visits(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'reshoot')),
      review_note TEXT,
      reviewed_by INTEGER REFERENCES users(id),
      reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_rep_visit_reviews_status_created
      ON rep_visit_reviews(status, created_at, visit_id);

    CREATE TABLE IF NOT EXISTS rep_duty_sessions (
      id INTEGER PRIMARY KEY,
      rep_user_id INTEGER NOT NULL REFERENCES users(id),
      started_at TEXT NOT NULL,
      ended_at TEXT,
      start_location_json TEXT CHECK (start_location_json IS NULL OR json_valid(start_location_json)),
      end_location_json TEXT CHECK (end_location_json IS NULL OR json_valid(end_location_json)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rep_duty_sessions_one_active
      ON rep_duty_sessions(rep_user_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_rep_duty_sessions_rep_started
      ON rep_duty_sessions(rep_user_id, started_at, ended_at);

    CREATE TABLE IF NOT EXISTS rep_location_points (
      id INTEGER PRIMARY KEY,
      rep_user_id INTEGER NOT NULL REFERENCES users(id),
      duty_session_id INTEGER REFERENCES rep_duty_sessions(id),
      latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
      longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
      accuracy REAL NOT NULL CHECK (accuracy >= 0 AND accuracy <= 100000),
      captured_at TEXT NOT NULL,
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (rep_user_id, captured_at)
    );
    CREATE INDEX IF NOT EXISTS idx_rep_location_points_rep_captured
      ON rep_location_points(rep_user_id, captured_at, id);
    `);
    const locationColumns = new Set(database.pragma('table_info(rep_location_points)').map((column) => column.name));
    if (!locationColumns.has('duty_session_id')) {
      database.exec('ALTER TABLE rep_location_points ADD COLUMN duty_session_id INTEGER REFERENCES rep_duty_sessions(id)');
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repSupervisorRadarMigration);
  });
  migrate.immediate();
}

export function migrateRepVisitMachineCondition(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repVisitConditionMigration);
    if (applied) return;
    const columns = new Set(database.pragma('table_info(rep_visits)').map((column) => column.name));
    if (!columns.has('machine_condition')) {
      database.exec(`ALTER TABLE rep_visits ADD COLUMN machine_condition TEXT NOT NULL DEFAULT 'working'
        CHECK (machine_condition IN ('working', 'faulty', 'preventive_maintenance'))`);
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repVisitConditionMigration);
  });
  migrate.immediate();
}

export function migrateMaintenanceOrderRepresentatives(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(maintenanceOrderRepsMigration);
    if (applied) return;
    database.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_order_reps (
        order_id INTEGER NOT NULL REFERENCES maintenance_orders(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id),
        assigned_by INTEGER REFERENCES users(id),
        assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (order_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_order_reps_user_order
        ON maintenance_order_reps(user_id, order_id);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(maintenanceOrderRepsMigration);
  });
  migrate.immediate();
}

export function migrateRepVisitPhotoCollections(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repVisitPhotosMigration);
    if (applied) return;
    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_visit_photos (
        id INTEGER PRIMARY KEY,
        visit_id INTEGER NOT NULL REFERENCES rep_visits(id) ON DELETE CASCADE,
        phase TEXT NOT NULL CHECK (phase IN ('before', 'after')),
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        stored_path TEXT NOT NULL UNIQUE,
        captured_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (visit_id, phase, ordinal)
      );
      CREATE INDEX IF NOT EXISTS idx_rep_visit_photos_visit_phase
        ON rep_visit_photos(visit_id, phase, ordinal, id);
    `);
    const columns = new Set(database.pragma('table_info(rep_visits)').map((column) => column.name));
    if (columns.has('before_path') && columns.has('after_path')) {
      database.exec(`
        INSERT OR IGNORE INTO rep_visit_photos (visit_id, phase, ordinal, stored_path, captured_at)
        SELECT id, 'before', 0, before_path, COALESCE(before_captured_at, captured_at)
        FROM rep_visits WHERE before_path IS NOT NULL;
        INSERT OR IGNORE INTO rep_visit_photos (visit_id, phase, ordinal, stored_path, captured_at)
        SELECT id, 'after', 0, after_path, COALESCE(after_captured_at, captured_at)
        FROM rep_visits WHERE after_path IS NOT NULL;
      `);
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repVisitPhotosMigration);
  });
  migrate.immediate();
}

export function migrateMaintenanceCardMultiReasons(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceCardMultiReasonMigration);
  if (applied) return;

  const columns = new Set(database.pragma('table_info(maintenance_cards)').map((column) => column.name));
  if (!columns.has('reason_ids_json')) {
    database.exec("ALTER TABLE maintenance_cards ADD COLUMN reason_ids_json TEXT NOT NULL DEFAULT '[]'");
  }
  database.prepare(`
    UPDATE maintenance_cards
    SET reason_ids_json = json_array(reason_id)
    WHERE reason_id IS NOT NULL AND (reason_ids_json IS NULL OR reason_ids_json = '[]')
  `).run();

  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceCardMultiReasonMigration);
}

/** Additive, repeatable catalog and occurrence-line migration. Historical quantities
 * are explicitly labeled as defaults; only unambiguous executed-work catalog items
 * are countable in this initial catalog configuration. */
export function migrateStructuredMaintenanceLines(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(structuredMaintenanceLinesMigration);
  if (applied) return;

  const columns = new Set(database.pragma('table_info(maintenance_reasons)').map((column) => column.name));
  if (!columns.has('category')) database.exec("ALTER TABLE maintenance_reasons ADD COLUMN category TEXT NOT NULL DEFAULT 'general_observation'");
  if (!columns.has('action_meaning')) database.exec("ALTER TABLE maintenance_reasons ADD COLUMN action_meaning TEXT NOT NULL DEFAULT 'observation'");
  if (!columns.has('is_countable')) database.exec('ALTER TABLE maintenance_reasons ADD COLUMN is_countable INTEGER NOT NULL DEFAULT 0 CHECK (is_countable IN (0, 1))');
  if (!columns.has('unit')) database.exec('ALTER TABLE maintenance_reasons ADD COLUMN unit TEXT');

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_reason_versions (
      id INTEGER PRIMARY KEY,
      reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id),
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      action_meaning TEXT NOT NULL,
      is_countable INTEGER NOT NULL CHECK (is_countable IN (0, 1)),
      unit TEXT,
      changed_by INTEGER REFERENCES users(id),
      changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_reason_versions_reason
      ON maintenance_reason_versions(reason_id, id);
    CREATE TABLE IF NOT EXISTS maintenance_card_lines (
      id INTEGER PRIMARY KEY,
      card_id INTEGER NOT NULL REFERENCES maintenance_cards(id) ON DELETE CASCADE,
      reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id),
      reason_label_snapshot TEXT NOT NULL,
      category_snapshot TEXT NOT NULL,
      action_meaning_snapshot TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_snapshot TEXT NOT NULL,
      quantity_provenance TEXT NOT NULL CHECK (quantity_provenance IN ('user_entered', 'legacy_default', 'admin_correction')),
      created_by INTEGER REFERENCES users(id),
      updated_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (card_id, reason_id)
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_card_lines_reason ON maintenance_card_lines(reason_id, card_id);
    CREATE TABLE IF NOT EXISTS rep_visit_lines (
      id INTEGER PRIMARY KEY,
      visit_id INTEGER NOT NULL REFERENCES rep_visits(id) ON DELETE CASCADE,
      reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id),
      reason_label_snapshot TEXT NOT NULL,
      category_snapshot TEXT NOT NULL,
      action_meaning_snapshot TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_snapshot TEXT NOT NULL,
      quantity_provenance TEXT NOT NULL CHECK (quantity_provenance IN ('user_entered', 'legacy_default', 'admin_correction')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (visit_id, reason_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rep_visit_lines_reason ON rep_visit_lines(reason_id, visit_id);
  `);

  // Conservative, explicit mappings based on the current Arabic labels. Ambiguous
  // maintenance/condition entries remain non-countable until an administrator configures them.
  const configure = database.prepare(`UPDATE maintenance_reasons SET category = ?, action_meaning = ?, is_countable = ?, unit = ? WHERE id = ?`);
  const mappings = [
    ['electrical_lighting', 'executed_work', 1, 'piece', 1],  // changed transformer
    ['spotlights_transformers', 'executed_work', 1, 'piece', 4], // changed spotlight
    ['decoration_structural', 'executed_work', 1, 'piece', 7], // changed decoration column
    ['electrical_lighting', 'executed_work', 1, 'piece', 9],  // changed LED unit
    ['electrical_lighting', 'executed_work', 1, 'piece', 21], // replaced damaged wire; piece, not meters
    ['kits_accessories', 'executed_work', 1, 'set', 23],
    ['kits_accessories', 'executed_work', 1, 'set', 24],
    ['kits_accessories', 'executed_work', 1, 'piece', 40],  // changed ground globe
    ['electrical_lighting', 'blocker', 0, null, 2],
    ['decoration_structural', 'required_work', 0, null, 3],
    ['decoration_structural', 'assessment', 0, null, 5],
    ['decoration_structural', 'assessment', 0, null, 6],
    ['awnings_supports', 'observation', 0, null, 10],
    ['awnings_supports', 'required_work', 0, null, 11],
    ['awnings_supports', 'required_work', 0, null, 12],
    ['decoration_structural', 'observation', 0, null, 13],
    ['awnings_supports', 'executed_work', 0, null, 14],
    ['awnings_supports', 'executed_work', 0, null, 15],
    ['awnings_supports', 'executed_work', 0, null, 16],
    ['electrical_lighting', 'blocker', 0, null, 17],
    ['electrical_lighting', 'executed_work', 0, null, 18],
    ['decoration_structural', 'executed_work', 0, null, 19],
    ['electrical_lighting', 'executed_work', 0, null, 20],
    ['decoration_structural', 'required_work', 0, null, 22],
    ['permits_access', 'blocker', 0, null, 25],
    ['permits_access', 'blocker', 0, null, 26],
    ['decoration_structural', 'required_work', 0, null, 27],
    ['permits_access', 'blocker', 0, null, 28],
    ['general_observation', 'required_work', 0, null, 29],
    ['decoration_structural', 'required_work', 0, null, 30],
    ['decoration_structural', 'observation', 0, null, 31],
    ['electrical_lighting', 'executed_work', 0, null, 32],
    ['spotlights_transformers', 'observation', 0, null, 33],
    ['general_observation', 'blocker', 0, null, 34],
    ['awnings_supports', 'observation', 0, null, 35],
    ['awnings_supports', 'required_work', 0, null, 36],
    ['spotlights_transformers', 'observation', 0, null, 37],
    ['electrical_lighting', 'assessment', 0, null, 38],
    ['general_observation', 'observation', 0, null, 39],
  ];
  for (const mapping of mappings) configure.run(...mapping);

  database.exec(`
    INSERT INTO maintenance_card_lines (
      card_id, reason_id, reason_label_snapshot, category_snapshot, action_meaning_snapshot,
      quantity, unit_snapshot, quantity_provenance
    )
    SELECT card.id, reason.id, reason.name, reason.category, reason.action_meaning,
      1, reason.unit, 'legacy_default'
    FROM maintenance_cards card
    JOIN maintenance_reasons reason ON reason.is_countable = 1 AND reason.unit IS NOT NULL
    WHERE card.deleted_at IS NULL
      AND (
        EXISTS (SELECT 1 FROM json_each(card.reason_ids_json) selected WHERE CAST(selected.value AS INTEGER) = reason.id)
        OR (COALESCE(card.reason_ids_json, '[]') = '[]' AND card.reason_id = reason.id)
      )
      AND NOT EXISTS (SELECT 1 FROM maintenance_card_lines line WHERE line.card_id = card.id AND line.reason_id = reason.id)
  `);

  database.exec(`
    INSERT INTO rep_visit_lines (
      visit_id, reason_id, reason_label_snapshot, category_snapshot, action_meaning_snapshot,
      quantity, unit_snapshot, quantity_provenance
    )
    SELECT visit.id, reason.id, reason.name, reason.category, reason.action_meaning,
      1, reason.unit, 'legacy_default'
    FROM rep_visits visit
    JOIN maintenance_reasons reason ON reason.is_countable = 1 AND reason.unit IS NOT NULL
    WHERE visit.status = 'completed'
      AND (
        EXISTS (SELECT 1 FROM json_each(visit.reason_ids_json) selected WHERE CAST(selected.value AS INTEGER) = reason.id)
      )
      AND NOT EXISTS (SELECT 1 FROM rep_visit_lines line WHERE line.visit_id = visit.id AND line.reason_id = reason.id)
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(structuredMaintenanceLinesMigration);
}

/** Additive catalog groups, per-card inspection snapshots, and reversible photo deletions. */
export function migrateMaintenanceInspectionDetails(database) {
  const version = maintenanceInspectionDetailsMigration;
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;

  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_reason_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT UNIQUE,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS maintenance_action_types (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const reasonColumns = new Set(database.pragma('table_info(maintenance_reasons)').map((column) => column.name));
    if (!reasonColumns.has('category_group_id')) {
      database.exec('ALTER TABLE maintenance_reasons ADD COLUMN category_group_id INTEGER REFERENCES maintenance_reason_categories(id)');
    }

    const legacyCategories = [
      ['electrical_lighting', 'الإضاءة والكهرباء'],
      ['spotlights_transformers', 'الكشافات والمحولات'],
      ['decoration_structural', 'الزينة والهيكل'],
      ['awnings_supports', 'المظلات والدعامات'],
      ['kits_accessories', 'الأطقم والإكسسوارات'],
      ['permits_access', 'التصاريح والوصول'],
      ['general_observation', 'ملاحظات عامة'],
    ];
    const insertCategory = database.prepare('INSERT OR IGNORE INTO maintenance_reason_categories (code, name) VALUES (?, ?)');
    const categoryByLegacyCode = new Map();
    for (const [code, label] of legacyCategories) {
      insertCategory.run(code, label);
      categoryByLegacyCode.set(code, Number(database.prepare('SELECT id FROM maintenance_reason_categories WHERE code = ?').get(code).id));
    }
    const assignLegacyCategory = database.prepare(`UPDATE maintenance_reasons SET category_group_id = ?
      WHERE category = ? AND category_group_id IS NULL`);
    for (const [code, categoryId] of categoryByLegacyCode) assignLegacyCategory.run(categoryId, code);

    const seedAction = database.prepare('INSERT OR IGNORE INTO maintenance_action_types (code, name) VALUES (?, ?)');
    for (const [code, name] of [
      ['installation', 'تركيب'],
      ['repair', 'إصلاح'],
      ['replacement_full', 'تغيير كامل'],
      ['replacement_partial', 'تغيير جزئي'],
      ['inspection_only', 'فحص فقط'],
    ]) seedAction.run(code, name);

    database.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_card_inspection_details (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL REFERENCES maintenance_cards(id) ON DELETE CASCADE,
        reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id),
        reason_label_snapshot TEXT NOT NULL,
        category_snapshot TEXT NOT NULL,
        category_group_id INTEGER REFERENCES maintenance_reason_categories(id),
        action_type_id INTEGER REFERENCES maintenance_action_types(id),
        action_snapshot TEXT NOT NULL DEFAULT 'غير مسجّل',
        part_snapshot TEXT,
        note TEXT,
        created_by INTEGER REFERENCES users(id),
        updated_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (card_id, reason_id)
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_inspection_details_reason
        ON maintenance_card_inspection_details(reason_id, card_id);
      CREATE TABLE IF NOT EXISTS maintenance_card_photo_deletions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES maintenance_orders(id) ON DELETE CASCADE,
        card_id INTEGER NOT NULL REFERENCES maintenance_cards(id) ON DELETE CASCADE,
        photo_kind TEXT NOT NULL CHECK (photo_kind IN ('office', 'representative')),
        photo_id INTEGER REFERENCES rep_visit_photos(id) ON DELETE SET NULL,
        phase TEXT NOT NULL CHECK (phase IN ('before', 'after')),
        filename TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        list_position INTEGER NOT NULL DEFAULT 0 CHECK (list_position >= 0),
        rotation_angle INTEGER NOT NULL DEFAULT 0 CHECK (rotation_angle IN (0, 90, 180, 270)),
        rotated_path TEXT,
        deleted_by INTEGER REFERENCES users(id),
        deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_photo_deletions_card_expiry
        ON maintenance_card_photo_deletions(card_id, expires_at, id);
    `);

    // Preserve old card selections as immutable display snapshots. They have no
    // known per-item action, so the UI correctly shows "غير مسجّل".
    database.exec(`
      INSERT OR IGNORE INTO maintenance_card_inspection_details
        (card_id, reason_id, reason_label_snapshot, category_snapshot, category_group_id, action_snapshot)
      SELECT card.id, reason.id, COALESCE(line.reason_label_snapshot, reason.name),
        COALESCE(line.category_snapshot, category_group.name, reason.category), reason.category_group_id, 'غير مسجّل'
      FROM maintenance_cards card
      JOIN maintenance_reasons reason
        ON EXISTS (SELECT 1 FROM json_each(COALESCE(card.reason_ids_json, '[]')) selected
          WHERE CAST(selected.value AS INTEGER) = reason.id)
        OR (COALESCE(card.reason_ids_json, '[]') = '[]' AND card.reason_id = reason.id)
      LEFT JOIN maintenance_card_lines line ON line.card_id = card.id AND line.reason_id = reason.id
      LEFT JOIN maintenance_reason_categories category_group ON category_group.id = reason.category_group_id
      WHERE card.deleted_at IS NULL
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  }).immediate();
}

/** Internal, report-excluded follow-up items attached to maintenance cards. */
export function migrateMaintenanceCardFollowUps(database) {
  const version = maintenanceCardFollowUpsMigration;
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_card_follow_ups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES maintenance_orders(id) ON DELETE CASCADE,
        card_id INTEGER NOT NULL REFERENCES maintenance_cards(id) ON DELETE CASCADE,
        assigned_employee_id INTEGER NOT NULL REFERENCES employees(id),
        assigned_user_id INTEGER NOT NULL REFERENCES users(id),
        assigned_employee_name_snapshot TEXT NOT NULL,
        note TEXT NOT NULL,
        due_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
        reminder_sent_at TEXT,
        created_by INTEGER REFERENCES users(id),
        updated_by INTEGER REFERENCES users(id),
        completed_by INTEGER REFERENCES users(id),
        cancelled_by INTEGER REFERENCES users(id),
        completed_at TEXT,
        cancelled_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_follow_ups_due
        ON maintenance_card_follow_ups(status, due_date, reminder_sent_at);
      CREATE INDEX IF NOT EXISTS idx_maintenance_follow_ups_card
        ON maintenance_card_follow_ups(card_id, status, due_date, id);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  }).immediate();
}

export function migrateMaintenancePhotoRotations(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenancePhotoRotationMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_card_photo_rotations (
      card_id INTEGER NOT NULL REFERENCES maintenance_cards(id),
      phase TEXT NOT NULL CHECK (phase IN ('before', 'after')),
      filename TEXT NOT NULL,
      angle INTEGER NOT NULL CHECK (angle IN (0, 90, 180, 270)),
      updated_by INTEGER REFERENCES users(id),
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (card_id, phase, filename)
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_card_photo_rotations_card
      ON maintenance_card_photo_rotations(card_id, phase);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenancePhotoRotationMigration);
}

export function migrateMaintenancePhysicalPhotoRotations(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(maintenancePhysicalPhotoRotationMigration);
    if (applied) return;
    if (!tableExists(database, 'maintenance_card_photo_rotations')) {
      migrateMaintenancePhotoRotations(database);
    }
    const columns = new Set(database.pragma('table_info(maintenance_card_photo_rotations)').map((column) => column.name));
    if (!columns.has('rotated_path')) {
      database.exec('ALTER TABLE maintenance_card_photo_rotations ADD COLUMN rotated_path TEXT');
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(maintenancePhysicalPhotoRotationMigration);
  });
  migrate.immediate();
}

export function migrateDurableOperationsEvents(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(durableOperationsEventsMigration)) return;
    database.exec(`
      CREATE TABLE IF NOT EXISTS operations_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operations_events_occurred_at
        ON operations_events(occurred_at, event_id);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(durableOperationsEventsMigration);
  });
  migrate.immediate();
}

export function migrateUserNotifications(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(userNotificationsMigration)) return;
    database.exec(`
      CREATE TABLE IF NOT EXISTS user_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        event_id INTEGER,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        href TEXT,
        occurred_at TEXT NOT NULL,
        read_at TEXT,
        dismissed_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_notifications_inbox
        ON user_notifications(user_id, dismissed_at, occurred_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_user_notifications_unread
        ON user_notifications(user_id, read_at, dismissed_at);
    `);
    // Preserve the recent notifications the old strip could still show by
    // materializing a bounded backlog once. The backlog opens as read so the
    // first deploy does not show a large badge for already-seen events, and
    // older history stays in the durable event log.
    backfillNotificationsFromEvents(database, { limit: 100, markRead: true });
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(userNotificationsMigration);
  });
  migrate.immediate();
}

export function migrateWholeUnitMainWarehouse(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(wholeUnitMainWarehouseMigration)) return;
    database.exec(`
      CREATE TABLE inventory_movements_rebuild (
        id INTEGER PRIMARY KEY,
        material_id INTEGER REFERENCES materials(id),
        offcut_id INTEGER REFERENCES secondary_warehouse_offcuts(id),
        kind TEXT NOT NULL CHECK (kind IN ('purchase', 'issue', 'offcut_return', 'scrap_sale', 'variance_gain', 'variance_loss', 'return')),
        quantity REAL NOT NULL CHECK (quantity > 0),
        warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
        reference TEXT,
        source_type TEXT CHECK (source_type IN ('workshop_order', 'maintenance_custody', 'manual', 'stock_count')),
        source_id INTEGER,
        notes TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
      );
      INSERT INTO inventory_movements_rebuild (
        id, material_id, offcut_id, kind, quantity, warehouse, reference,
        source_type, source_id, notes, created_by, created_at
      )
      SELECT id, material_id, offcut_id, kind, quantity, warehouse, reference,
        source_type, source_id, notes, created_by, created_at
      FROM inventory_movements;
      DROP TABLE inventory_movements;
      ALTER TABLE inventory_movements_rebuild RENAME TO inventory_movements;
      CREATE INDEX idx_inventory_movements_material_created
        ON inventory_movements(material_id, created_at);
      CREATE INDEX idx_inventory_movements_offcut_created
        ON inventory_movements(offcut_id, created_at);
      CREATE INDEX idx_inventory_movements_source
        ON inventory_movements(source_type, source_id, created_at);
      CREATE TRIGGER IF NOT EXISTS trg_materials_main_stock_whole_insert
      BEFORE INSERT ON materials
      WHEN NEW.stock <> CAST(NEW.stock AS INTEGER)
      BEGIN SELECT RAISE(ABORT, 'Main-warehouse material stock must be whole units.'); END;
      CREATE TRIGGER IF NOT EXISTS trg_materials_main_stock_whole_update
      BEFORE UPDATE OF stock ON materials
      WHEN NEW.stock <> CAST(NEW.stock AS INTEGER)
      BEGIN SELECT RAISE(ABORT, 'Main-warehouse material stock must be whole units.'); END;
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(wholeUnitMainWarehouseMigration);
  });
  migrate.immediate();
}

export function migrateMachineMaintenanceNotes(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(machineMaintenanceNotesMigration);
    if (applied) return;

    const machineColumns = new Set(database.pragma('table_info(machines)').map((column) => column.name));
    if (!machineColumns.has('maintenance_note')) {
      database.exec("ALTER TABLE machines ADD COLUMN maintenance_note TEXT NOT NULL DEFAULT ''");
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(machineMaintenanceNotesMigration);
  });
  migrate.immediate();
}

export function migrateMachineNotesHistory(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(machineNotesHistoryMigration);
    if (applied) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS machine_notes_history (
        id INTEGER PRIMARY KEY,
        machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        card_id INTEGER REFERENCES maintenance_cards(id) ON DELETE SET NULL,
        order_id INTEGER REFERENCES maintenance_orders(id) ON DELETE SET NULL,
        author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL DEFAULT 'admin',
        note TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_machine_notes_machine_created
        ON machine_notes_history(machine_id, created_at DESC);
    `);

    const repVisitNotes = database.prepare(`
      SELECT visit.id, visit.machine_id, visit.card_id, visit.order_id, visit.rep_user_id,
        visit.captured_at, TRIM(visit.notes) AS note, COALESCE(user.full_name, 'مندوب ميداني') AS author_name
      FROM rep_visits visit
      LEFT JOIN users user ON user.id = visit.rep_user_id
      WHERE visit.status = 'completed' AND visit.machine_id IS NOT NULL
        AND TRIM(COALESCE(visit.notes, '')) <> ''
      ORDER BY datetime(visit.captured_at), visit.id
    `).all();
    const notesByCard = new Map();
    const insertRepNote = database.prepare(`
      INSERT INTO machine_notes_history
        (machine_id, card_id, order_id, author_id, author_name, author_role, note, created_at)
      SELECT ?, ?, ?, ?, ?, 'rep', ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM machine_notes_history history
        WHERE history.machine_id = ? AND history.card_id IS ? AND history.author_id = ?
          AND history.author_role = 'rep' AND history.note = ? AND history.created_at = ?
      )
    `);
    for (const visit of repVisitNotes) {
      insertRepNote.run(
        visit.machine_id, visit.card_id, visit.order_id, visit.rep_user_id, visit.author_name, visit.note, visit.captured_at,
        visit.machine_id, visit.card_id, visit.rep_user_id, visit.note, visit.captured_at,
      );
      if (visit.card_id) {
        const notes = notesByCard.get(Number(visit.card_id)) ?? [];
        notes.push(visit);
        notesByCard.set(Number(visit.card_id), notes);
      }
    }

    const insertCardNote = database.prepare(`
      INSERT INTO machine_notes_history
        (machine_id, card_id, order_id, author_id, author_name, author_role, note, created_at)
      SELECT ?, ?, ?, NULL, 'إدارة', 'admin', ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM machine_notes_history history
        WHERE history.card_id = ? AND history.author_role = 'admin'
          AND history.note = ? AND history.created_at = ?
      )
    `);
    const cardsWithNotes = database.prepare(`
      SELECT id, machine_id, order_id, notes, created_at
      FROM maintenance_cards WHERE TRIM(COALESCE(notes, '')) <> ''
    `).all();
    for (const card of cardsWithNotes) {
      let residual = String(card.notes).trim();
      for (const visit of notesByCard.get(Number(card.id)) ?? []) {
        const legacyVisitNote = `[مندوب · ${visit.captured_at}] ${visit.note}`;
        residual = residual.split(legacyVisitNote).join('');
      }
      residual = residual.replace(/\r/g, '').replace(/\n{2,}/g, '\n').trim();
      if (!residual) continue;
      insertCardNote.run(card.machine_id, card.id, card.order_id, residual, card.created_at, card.id, residual, card.created_at);
    }

    // A prior additive migration allowed notes on machines that have no card.
    // Preserve those notes too; their original edit time was not stored.
    database.prepare(`
      INSERT INTO machine_notes_history
        (machine_id, card_id, order_id, author_id, author_name, author_role, note)
      SELECT machine.id, NULL, NULL, NULL, 'إدارة', 'admin', TRIM(machine.maintenance_note)
      FROM machines machine
      WHERE TRIM(COALESCE(machine.maintenance_note, '')) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM machine_notes_history history
          WHERE history.machine_id = machine.id
            AND history.card_id IS NULL
            AND history.note = TRIM(machine.maintenance_note)
        )
    `).run();

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(machineNotesHistoryMigration);
  });
  migrate.immediate();
}

export function migrateMaintenanceUnmatchedFolderDuplicates(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceUnmatchedFolderDuplicateMigration);
  if (applied) return;

  const columns = new Set(database.pragma('table_info(maintenance_unmatched_folders)').map((column) => column.name));
  if (!columns.has('is_duplicate')) {
    database.exec('ALTER TABLE maintenance_unmatched_folders ADD COLUMN is_duplicate INTEGER NOT NULL DEFAULT 0 CHECK (is_duplicate IN (0, 1))');
  }
  if (!columns.has('duplicate_of_folder')) {
    database.exec('ALTER TABLE maintenance_unmatched_folders ADD COLUMN duplicate_of_folder TEXT');
  }
  if (!columns.has('duplicate_machine_id')) {
    database.exec('ALTER TABLE maintenance_unmatched_folders ADD COLUMN duplicate_machine_id INTEGER REFERENCES machines(id)');
  }
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceUnmatchedFolderDuplicateMigration);
}

export function migrateMaintenanceOrderDeletion(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceOrderDeletionMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_order_deletion_operations (
      operation_id TEXT PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES maintenance_orders(id),
      client_code TEXT NOT NULL,
      order_code TEXT NOT NULL,
      original_path TEXT NOT NULL,
      staged_path TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_order_deletion_operations_state
      ON maintenance_order_deletion_operations(state, created_at, operation_id);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceOrderDeletionMigration);
}

export function migrateMaintenanceCardDeletion(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceCardDeletionMigration);
  if (applied) return;

  const columns = new Set(database.pragma('table_info(maintenance_cards)').map((column) => column.name));
  if (!columns.has('deleted_at')) {
    database.exec('ALTER TABLE maintenance_cards ADD COLUMN deleted_at TEXT');
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_maintenance_cards_order_deleted
      ON maintenance_cards(order_id, deleted_at, id);
    CREATE TABLE IF NOT EXISTS maintenance_card_deletion_operations (
      operation_id TEXT PRIMARY KEY,
      card_id INTEGER NOT NULL REFERENCES maintenance_cards(id),
      order_id INTEGER NOT NULL REFERENCES maintenance_orders(id),
      targets_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_card_deletion_operations_state
      ON maintenance_card_deletion_operations(state, created_at, operation_id);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceCardDeletionMigration);
}

export function migrateMaintenanceMachineDecommission(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceMachineDecommissionMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_machine_decommission_operations (
      operation_id TEXT PRIMARY KEY,
      machine_id INTEGER NOT NULL REFERENCES machines(id),
      order_id INTEGER NOT NULL REFERENCES maintenance_orders(id),
      targets_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_machine_decommission_operations_state
      ON maintenance_machine_decommission_operations(state, created_at, operation_id);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceMachineDecommissionMigration);
}

export function migrateMaintenanceUnmatchedFolderDeletion(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceUnmatchedFolderDeletionMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_unmatched_folder_deletion_operations (
      operation_id TEXT PRIMARY KEY,
      folder_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL,
      client_code TEXT NOT NULL,
      order_code TEXT NOT NULL,
      folder_name TEXT NOT NULL,
      source_name TEXT,
      targets_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_unmatched_folder_deletion_operations_state
      ON maintenance_unmatched_folder_deletion_operations(state, created_at, operation_id);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceUnmatchedFolderDeletionMigration);
}

export function migrateMaintenanceTripFolders(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(maintenanceTripFolderMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_unmatched_folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES maintenance_orders(id),
      folder_name TEXT NOT NULL,
      source_name TEXT,
      before_photos_json TEXT NOT NULL DEFAULT '[]',
      after_photos_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'bound')),
      bound_machine_id INTEGER REFERENCES machines(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      bound_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_maintenance_unmatched_order_status
      ON maintenance_unmatched_folders(order_id, status, id);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(maintenanceTripFolderMigration);
}

export function migrateV2FeatureParity(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(v2FeatureParityMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_reasons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS employee_daily_attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      work_date TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('present', 'absent', 'late', 'leave')),
      overtime_hours REAL NOT NULL DEFAULT 0 CHECK (overtime_hours >= 0),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (employee_id, work_date)
    );
    CREATE INDEX IF NOT EXISTS idx_employee_attendance_date
      ON employee_daily_attendance(work_date, employee_id);
    CREATE TABLE IF NOT EXISTS employee_tool_custody (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      tool_name TEXT NOT NULL,
      serial_number TEXT,
      issued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      returned_at TEXT,
      notes TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_employee_tools_employee_returned
      ON employee_tool_custody(employee_id, returned_at, issued_at);
    CREATE TABLE IF NOT EXISTS payroll_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      month_year TEXT NOT NULL UNIQUE,
      total_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_base_cents >= 0),
      total_overtime_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_overtime_cents >= 0),
      total_deductions_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_deductions_cents >= 0),
      net_total_cents INTEGER NOT NULL DEFAULT 0 CHECK (net_total_cents >= 0),
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'finalized')),
      finalized_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS payroll_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      base_salary_cents INTEGER NOT NULL DEFAULT 0 CHECK (base_salary_cents >= 0),
      present_days INTEGER NOT NULL DEFAULT 0 CHECK (present_days >= 0),
      absent_days INTEGER NOT NULL DEFAULT 0 CHECK (absent_days >= 0),
      overtime_hours REAL NOT NULL DEFAULT 0 CHECK (overtime_hours >= 0),
      overtime_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (overtime_amount_cents >= 0),
      deductions_cents INTEGER NOT NULL DEFAULT 0 CHECK (deductions_cents >= 0),
      net_salary_cents INTEGER NOT NULL DEFAULT 0 CHECK (net_salary_cents >= 0),
      notes TEXT,
      UNIQUE (run_id, employee_id)
    );
    CREATE INDEX IF NOT EXISTS idx_payroll_lines_employee_run
      ON payroll_lines(employee_id, run_id);
  `);

  const addColumnIfMissing = (table, column, declaration) => {
    const columns = new Set(database.pragma(`table_info(${table})`).map((item) => item.name));
    if (!columns.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  };
  addColumnIfMissing('maintenance_orders', 'area', 'TEXT');
  addColumnIfMissing('maintenance_cards', 'reason_id', 'INTEGER REFERENCES maintenance_reasons(id)');
  addColumnIfMissing('employees', 'daily_rate_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (daily_rate_cents >= 0)');
  addColumnIfMissing('employees', 'hire_date', 'TEXT');
  addColumnIfMissing('employees', 'department_label', "TEXT CHECK (department_label IS NULL OR department_label IN ('Management', 'Sales'))");

  const hasReasons = database.prepare('SELECT 1 FROM maintenance_reasons LIMIT 1').get();
  if (!hasReasons) {
    const insertReason = database.prepare('INSERT INTO maintenance_reasons (name) VALUES (?)');
    for (const name of [
      'صيانة دورية وقائية',
      'استبدال شاشة أو لوحة أكريليك',
      'إصلاح إضاءة الليد والإنارة',
      'صيانة الكاميرات وأجهزة المراقبة',
      'إصلاح أقفال ومفصلات الصراف',
      'أعمال نظافة وتلميع خارجي',
    ]) insertReason.run(name);
  }
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(v2FeatureParityMigration);
}

export function migrateNativeAttendance(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(nativeAttendanceMigration);
    if (applied) return;

    const columns = new Set(database.pragma('table_info(employee_daily_attendance)').map((column) => column.name));
    const additions = [
      ['clock_in_time', 'TEXT'],
      ['clock_in_source', "TEXT CHECK (clock_in_source IN ('app', 'admin'))"],
      ['clock_in_lat', 'REAL'],
      ['clock_in_lng', 'REAL'],
      ['clock_out_time', 'TEXT'],
      ['clock_out_source', "TEXT CHECK (clock_out_source IN ('app', 'admin'))"],
      ['total_hours', 'REAL DEFAULT 0'],
      ['regular_hours', 'REAL DEFAULT 0'],
      ['overtime_status', "TEXT DEFAULT 'none' CHECK (overtime_status IN ('none', 'pending', 'approved', 'rejected'))"],
      ['overtime_approved_by', 'INTEGER REFERENCES users(id)'],
    ];
    for (const [column, declaration] of additions) {
      if (!columns.has(column)) {
        database.exec(`ALTER TABLE employee_daily_attendance ADD COLUMN ${column} ${declaration}`);
      }
    }
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_employee_attendance_overtime
        ON employee_daily_attendance(overtime_status, work_date, employee_id);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(nativeAttendanceMigration);
  });
  migrate.immediate();
}

export function migrateAttendanceAdminClockOutNote(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(adminClockOutNoteMigration);
    if (applied) return;

    const columns = new Set(database.pragma('table_info(employee_daily_attendance)').map((column) => column.name));
    if (!columns.has('clock_out_admin_note')) {
      database.exec('ALTER TABLE employee_daily_attendance ADD COLUMN clock_out_admin_note TEXT');
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(adminClockOutNoteMigration);
  });
  migrate.immediate();
}

export function migrateAttendanceClockLocations(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(attendanceClockLocationMigration);
    if (applied) return;

    const columns = new Set(database.pragma('table_info(employee_daily_attendance)').map((column) => column.name));
    const additions = [
      ['clock_in_accuracy', 'REAL'],
      ['clock_in_location_at', 'TEXT'],
      ['clock_out_lat', 'REAL'],
      ['clock_out_lng', 'REAL'],
      ['clock_out_accuracy', 'REAL'],
      ['clock_out_location_at', 'TEXT'],
    ];
    for (const [column, declaration] of additions) {
      if (!columns.has(column)) database.exec(`ALTER TABLE employee_daily_attendance ADD COLUMN ${column} ${declaration}`);
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(attendanceClockLocationMigration);
  });
  migrate.immediate();
}

export function migrateAttendanceBiometricConfirmation(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(attendanceBiometricMigration);
    if (applied) return;

    const columns = new Set(database.pragma('table_info(employee_daily_attendance)').map((column) => column.name));
    for (const column of ['clock_in_biometric_verified', 'clock_out_biometric_verified']) {
      if (!columns.has(column)) {
        database.exec(`ALTER TABLE employee_daily_attendance ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0 CHECK (${column} IN (0, 1))`);
      }
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(attendanceBiometricMigration);
  });
  migrate.immediate();
}

export function migrateRepAttendanceSync(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repAttendanceSyncMigration);
    if (applied) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_attendance_sync_actions (
        action_uuid TEXT PRIMARY KEY,
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        attendance_id INTEGER NOT NULL REFERENCES employee_daily_attendance(id) ON DELETE RESTRICT,
        action TEXT NOT NULL CHECK (action IN ('in', 'out')),
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        occurred_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_rep_attendance_sync_rep_created
        ON rep_attendance_sync_actions(rep_user_id, created_at);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repAttendanceSyncMigration);
  });
  migrate.immediate();
}

export function migrateAttendanceOvertimeRequests(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(attendanceOvertimeRequestsMigration);
    if (applied) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS attendance_overtime_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        work_date TEXT NOT NULL,
        requested_by INTEGER NOT NULL REFERENCES users(id),
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'used')),
        supervisor_id INTEGER REFERENCES users(id),
        supervisor_note TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_overtime_requests_open
        ON attendance_overtime_requests(employee_id, work_date)
        WHERE status IN ('pending', 'approved');
      CREATE INDEX IF NOT EXISTS idx_overtime_requests_status_date
        ON attendance_overtime_requests(status, work_date, employee_id);

      CREATE TABLE IF NOT EXISTS attendance_overtime_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id INTEGER NOT NULL UNIQUE REFERENCES attendance_overtime_requests(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        work_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'cancelled')),
        clock_in_time TEXT NOT NULL,
        clock_in_source TEXT NOT NULL CHECK (clock_in_source IN ('app', 'admin')),
        clock_in_lat REAL,
        clock_in_lng REAL,
        clock_in_accuracy REAL,
        clock_in_location_at TEXT,
        clock_in_biometric_verified INTEGER NOT NULL DEFAULT 0
          CHECK (clock_in_biometric_verified IN (0, 1)),
        clock_out_time TEXT,
        clock_out_source TEXT CHECK (clock_out_source IN ('app', 'admin')),
        clock_out_lat REAL,
        clock_out_lng REAL,
        clock_out_accuracy REAL,
        clock_out_location_at TEXT,
        clock_out_biometric_verified INTEGER NOT NULL DEFAULT 0
          CHECK (clock_out_biometric_verified IN (0, 1)),
        clock_out_admin_note TEXT,
        total_hours REAL NOT NULL DEFAULT 0 CHECK (total_hours >= 0),
        overtime_hours REAL NOT NULL DEFAULT 0 CHECK (overtime_hours >= 0),
        normal_overtime_hours REAL NOT NULL DEFAULT 0 CHECK (normal_overtime_hours >= 0),
        holiday_overtime_hours REAL NOT NULL DEFAULT 0 CHECK (holiday_overtime_hours >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (employee_id, work_date)
      );
      CREATE INDEX IF NOT EXISTS idx_overtime_sessions_employee_status
        ON attendance_overtime_sessions(employee_id, status, work_date);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(attendanceOvertimeRequestsMigration);
  });
  migrate.immediate();
}

export function migrateAttendanceCancellation(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(attendanceCancellationMigration)) return;
  const original = database.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'employee_daily_attendance'`).get()?.sql;
  if (!original) return;
  if (original.includes("'cancelled'")) {
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(attendanceCancellationMigration);
    return;
  }
  const widened = original
    .replace(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`\[]?employee_daily_attendance["`\]]?/i, 'CREATE TABLE employee_daily_attendance_cancel_migration')
    .replace("'present', 'absent', 'late', 'leave'", "'present', 'absent', 'late', 'leave', 'cancelled'");
  if (widened === original || !widened.includes("'cancelled'")) {
    throw new Error('Unable to safely add cancelled attendance status to the existing schema.');
  }
  database.pragma('foreign_keys = OFF');
  try {
    database.transaction(() => {
      const columns = database.pragma('table_info(employee_daily_attendance)').map((column) => column.name);
      const columnList = columns.map((column) => `"${column}"`).join(', ');
      database.exec(widened);
      database.exec(`INSERT INTO employee_daily_attendance_cancel_migration (${columnList}) SELECT ${columnList} FROM employee_daily_attendance`);
      database.exec('DROP TABLE employee_daily_attendance');
      database.exec('ALTER TABLE employee_daily_attendance_cancel_migration RENAME TO employee_daily_attendance');
      database.exec(`CREATE INDEX IF NOT EXISTS idx_employee_attendance_date ON employee_daily_attendance(work_date, employee_id);
        CREATE INDEX IF NOT EXISTS idx_employee_attendance_overtime ON employee_daily_attendance(overtime_status, work_date, employee_id);`);
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(attendanceCancellationMigration);
    }).immediate();
  } finally {
    database.pragma('foreign_keys = ON');
  }
  const violations = database.pragma('foreign_key_check');
  if (violations.length) throw new Error('Attendance cancellation migration produced foreign key violations.');
}

export function migrateAttendanceRevocation(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(attendanceRevocationMigration)) return;
  const original = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'employee_daily_attendance'").get()?.sql;
  if (!original) return;
  if (original.includes("'revoked'")) {
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(attendanceRevocationMigration);
    return;
  }
  const widened = original
    .replace(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`\[]?employee_daily_attendance["`\]]?/i, 'CREATE TABLE employee_daily_attendance_revoke_migration')
    .replace("'present', 'absent', 'late', 'leave', 'cancelled'", "'present', 'absent', 'late', 'leave', 'cancelled', 'revoked'");
  if (widened === original || !widened.includes("'revoked'")) {
    throw new Error('Unable to safely add revoked attendance status to the existing schema.');
  }
  database.pragma('foreign_keys = OFF');
  try {
    database.transaction(() => {
      const columns = database.pragma('table_info(employee_daily_attendance)').map((column) => column.name);
      const columnList = columns.map((column) => `"${column}"`).join(', ');
      database.exec(widened);
      database.exec(`INSERT INTO employee_daily_attendance_revoke_migration (${columnList}) SELECT ${columnList} FROM employee_daily_attendance`);
      database.exec('DROP TABLE employee_daily_attendance');
      database.exec('ALTER TABLE employee_daily_attendance_revoke_migration RENAME TO employee_daily_attendance');
      database.exec(`CREATE INDEX IF NOT EXISTS idx_employee_attendance_date ON employee_daily_attendance(work_date, employee_id);
        CREATE INDEX IF NOT EXISTS idx_employee_attendance_overtime ON employee_daily_attendance(overtime_status, work_date, employee_id);`);
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(attendanceRevocationMigration);
    }).immediate();
  } finally {
    database.pragma('foreign_keys = ON');
  }
  const violations = database.pragma('foreign_key_check');
  if (violations.length) throw new Error('Attendance revocation migration produced foreign key violations.');
}

export function cleanupOrphanedForeignKeyRecords(database) {
  try {
    const violations = database.pragma('foreign_key_check');
    if (!violations || violations.length === 0) return;
    for (const v of violations) {
      if (v.table === 'rep_visit_reviews' && v.parent === 'rep_visits') {
        database.prepare('DELETE FROM rep_visit_reviews WHERE rowid = ?').run(v.rowid);
      }
    }
  } catch (err) {
    console.warn('Orphaned FK cleanup check skipped:', err?.message || err);
  }
}

export function migrateMachineUpdatedAt(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(machineUpdatedAtMigration)) return;
    const columns = new Set(database.pragma('table_info(machines)').map((column) => column.name));
    if (!columns.has('updated_at')) {
      database.exec('ALTER TABLE machines ADD COLUMN updated_at TEXT');
      database.exec('UPDATE machines SET updated_at = COALESCE(created_at, CURRENT_TIMESTAMP)');
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(machineUpdatedAtMigration);
  });
  migrate.immediate();
}

export function migrateUserEmployeeLinks(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(userEmployeeSyncMigration);
    if (applied) return;

    const employeeColumns = new Set(database.pragma('table_info(employees)').map((column) => column.name));
    if (!employeeColumns.has('user_id')) {
      database.exec('ALTER TABLE employees ADD COLUMN user_id INTEGER REFERENCES users(id)');
    }
    if (!employeeColumns.has('can_login')) {
      database.exec('ALTER TABLE employees ADD COLUMN can_login INTEGER NOT NULL DEFAULT 0 CHECK (can_login IN (0, 1))');
    }
    if (!employeeColumns.has('department_label')) {
      database.exec("ALTER TABLE employees ADD COLUMN department_label TEXT CHECK (department_label IS NULL OR department_label IN ('Management', 'Sales'))");
    }

    const duplicate = database.prepare(`
      SELECT user_id, GROUP_CONCAT(id) AS employee_ids
      FROM employees WHERE user_id IS NOT NULL
      GROUP BY user_id HAVING COUNT(*) > 1 LIMIT 1
    `).get();
    if (duplicate) {
      throw new Error(`Cannot enforce one employee per user: user ${duplicate.user_id} is linked to employee rows ${duplicate.employee_ids}.`);
    }
    database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_user_id ON employees(user_id) WHERE user_id IS NOT NULL');

    const users = database.prepare(`SELECT user.id, user.full_name, user.role, user.active, user.deleted_at, user.created_at
      FROM users AS user
      WHERE NOT EXISTS (SELECT 1 FROM employees AS employee WHERE employee.user_id = user.id)
      ORDER BY user.id`).all();
    for (const user of users) syncEmployeeForUser(database, user);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(userEmployeeSyncMigration);
  });
  migrate.immediate();
}

/** Reconcile pre-existing user links as well as accounts added by the link migration. */
export function migrateUserEmployeeProfileSync(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(userEmployeeProfileSyncMigration);
    if (applied) return;

    const users = database.prepare(`SELECT id, full_name, role, active, deleted_at, created_at
      FROM users WHERE role IN ('admin', 'sales', 'operations', 'purchasing', 'rep') ORDER BY id`).all();
    for (const user of users) syncEmployeeForUser(database, user);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(userEmployeeProfileSyncMigration);
  });
  migrate.immediate();
}

export function migrateMachineGeofenceAndBreadcrumbs(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(machineGeofenceBreadcrumbsMigration);
    if (applied) return;

    const machineColumns = new Set(database.pragma('table_info(machines)').map((column) => column.name));
    const machineAdditions = [
      ['latitude', 'REAL'],
      ['longitude', 'REAL'],
      ['is_location_locked', 'INTEGER NOT NULL DEFAULT 0 CHECK (is_location_locked IN (0, 1))'],
      ['geofence_radius_meters', 'INTEGER NOT NULL DEFAULT 50 CHECK (geofence_radius_meters BETWEEN 1 AND 10000)'],
      ['area_name', 'TEXT'],
    ];
    for (const [column, declaration] of machineAdditions) {
      if (!machineColumns.has(column)) database.exec(`ALTER TABLE machines ADD COLUMN ${column} ${declaration}`);
    }
    database.exec(`
      UPDATE machines SET area_name = area WHERE area_name IS NULL OR trim(area_name) = '';

      CREATE TABLE IF NOT EXISTS rep_location_breadcrumbs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        duty_session_id INTEGER REFERENCES rep_duty_sessions(id),
        work_date TEXT NOT NULL,
        latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
        longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
        accuracy REAL NOT NULL DEFAULT 0 CHECK (accuracy >= 0 AND accuracy <= 100000),
        speed REAL NOT NULL DEFAULT 0 CHECK (speed >= 0),
        recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_stop INTEGER NOT NULL DEFAULT 0 CHECK (is_stop IN (0, 1)),
        stop_duration_minutes INTEGER NOT NULL DEFAULT 0 CHECK (stop_duration_minutes >= 0),
        stop_name TEXT,
        stop_arrived_at TEXT,
        stop_departed_at TEXT,
        UNIQUE (user_id, recorded_at)
      );
      CREATE INDEX IF NOT EXISTS idx_rep_breadcrumbs_user_date
        ON rep_location_breadcrumbs(user_id, work_date, recorded_at, id);
    `);

    // Retain route history already collected before this migration.
    const historicalPoints = database.prepare(`SELECT point.id, point.rep_user_id, point.duty_session_id,
      point.latitude, point.longitude, point.accuracy, point.captured_at
      FROM rep_location_points point
      WHERE NOT EXISTS (
        SELECT 1 FROM rep_location_breadcrumbs breadcrumb
        WHERE breadcrumb.user_id = point.rep_user_id AND breadcrumb.recorded_at = point.captured_at
      ) ORDER BY point.id`).all();
    const timeZone = database.prepare("SELECT value FROM settings WHERE key = 'timezone'").get()?.value || 'Africa/Cairo';
    const localDateFormatter = (() => {
      try { return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); }
      catch { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }); }
    })();
    const insertBreadcrumb = database.prepare(`INSERT OR IGNORE INTO rep_location_breadcrumbs
      (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)`);
    for (const point of historicalPoints) {
      const parts = Object.fromEntries(localDateFormatter.formatToParts(new Date(point.captured_at))
        .filter((part) => part.type !== 'literal').map(({ type, value }) => [type, value]));
      insertBreadcrumb.run(point.rep_user_id, point.duty_session_id,
        `${parts.year}-${parts.month}-${parts.day}`, point.latitude, point.longitude, point.accuracy, point.captured_at);
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(machineGeofenceBreadcrumbsMigration);
  });
  migrate.immediate();
}

/** Keep first-visit location confirmations and wrong-machine reports as durable evidence. */
export function migrateMachineVerificationAndCorrections(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(machineVerificationCorrectionsMigration);
    if (applied) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_machine_location_verifications (
        id INTEGER PRIMARY KEY,
        action_uuid TEXT NOT NULL UNIQUE,
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        machine_id INTEGER NOT NULL REFERENCES machines(id),
        card_id INTEGER NOT NULL REFERENCES maintenance_cards(id),
        latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
        longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
        accuracy REAL NOT NULL CHECK (accuracy >= 0 AND accuracy <= 100000),
        captured_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_rep_machine_location_verifications_machine
        ON rep_machine_location_verifications(machine_id, created_at, id);

      CREATE TABLE IF NOT EXISTS machine_correction_requests (
        id INTEGER PRIMARY KEY,
        action_uuid TEXT NOT NULL UNIQUE,
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        machine_id INTEGER NOT NULL REFERENCES machines(id),
        card_id INTEGER NOT NULL REFERENCES maintenance_cards(id),
        reported_code TEXT NOT NULL,
        reported_name TEXT NOT NULL,
        note TEXT,
        evidence_data BLOB,
        evidence_content_type TEXT CHECK (evidence_content_type IS NULL OR evidence_content_type IN ('image/jpeg', 'image/png', 'image/webp')),
        location_json TEXT NOT NULL CHECK (json_valid(location_json)),
        captured_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        resolved_machine_id INTEGER REFERENCES machines(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_machine_correction_requests_status_created
        ON machine_correction_requests(status, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_machine_correction_requests_machine_status
        ON machine_correction_requests(machine_id, status, created_at, id);

      CREATE TABLE IF NOT EXISTS machine_correction_reviews (
        id INTEGER PRIMARY KEY,
        correction_id INTEGER NOT NULL REFERENCES machine_correction_requests(id),
        action TEXT NOT NULL CHECK (action IN ('approved', 'rejected')),
        resolved_machine_id INTEGER REFERENCES machines(id),
        review_note TEXT,
        actor_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_machine_correction_reviews_correction
        ON machine_correction_reviews(correction_id, created_at, id);
    `);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(machineVerificationCorrectionsMigration);
  });
  migrate.immediate();
}

/** Distinguish field-submitted identity reports from geofence location approvals. */
export function migrateMachineLocationConfirmationReview(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(machineLocationConfirmationReviewMigration);
    const columns = new Set(database.pragma('table_info(machine_correction_requests)').map((column) => column.name));
    if (!columns.has('request_type')) {
      database.exec(`ALTER TABLE machine_correction_requests ADD COLUMN request_type TEXT NOT NULL
        DEFAULT 'machine_identity' CHECK (request_type IN ('machine_identity', 'location_confirmation'))`);
    }
    database.exec(`CREATE INDEX IF NOT EXISTS idx_machine_correction_requests_type_status
      ON machine_correction_requests(request_type, status, created_at, id)`);
    if (!applied) {
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
        .run(machineLocationConfirmationReviewMigration);
    }
  });
  migrate.immediate();
}

/** Journal unique-code machine renames so SQLite and local folder moves can recover together. */
export function migrateMachineCorrectionRenameRecovery(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(machineCorrectionRenameRecoveryMigration);
    database.exec(`
      CREATE TABLE IF NOT EXISTS machine_correction_rename_operations (
        operation_id TEXT PRIMARY KEY,
        correction_id INTEGER NOT NULL UNIQUE REFERENCES machine_correction_requests(id),
        machine_id INTEGER NOT NULL REFERENCES machines(id),
        old_code TEXT NOT NULL,
        old_name_ar TEXT NOT NULL,
        new_code TEXT NOT NULL,
        new_name_ar TEXT NOT NULL,
        targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
        state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_machine_correction_rename_operations_state
        ON machine_correction_rename_operations(state, created_at, operation_id);
    `);
    const reviewColumns = new Set(database.pragma('table_info(machine_correction_reviews)').map((column) => column.name));
    if (!reviewColumns.has('approved_code')) {
      database.exec('ALTER TABLE machine_correction_reviews ADD COLUMN approved_code TEXT');
    }
    if (!applied) {
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
        .run(machineCorrectionRenameRecoveryMigration);
    }
  });
  migrate.immediate();
}

/** Add representative support, self-approval, location-change, and release metadata tables. */
export function migrateRepNativeSupportWorkflows(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repNativeSupportWorkflowsMigration)) return;

    const userColumns = new Set(database.pragma('table_info(users)').map((column) => column.name));
    if (!userColumns.has('can_self_approve_visits')) {
      database.exec(`ALTER TABLE users ADD COLUMN can_self_approve_visits INTEGER NOT NULL DEFAULT 0
        CHECK (can_self_approve_visits IN (0, 1))`);
    }
    const reviewColumns = new Set(database.pragma('table_info(rep_visit_reviews)').map((column) => column.name));
    if (!reviewColumns.has('review_source')) {
      database.exec(`ALTER TABLE rep_visit_reviews ADD COLUMN review_source TEXT NOT NULL DEFAULT 'supervisor'
        CHECK (review_source IN ('supervisor', 'self_approval'))`);
    }
    if (!reviewColumns.has('reason_codes_json')) {
      database.exec(`ALTER TABLE rep_visit_reviews ADD COLUMN reason_codes_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(reason_codes_json))`);
    }

    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_bug_reports (
        id INTEGER PRIMARY KEY,
        report_uuid TEXT NOT NULL UNIQUE,
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        category TEXT NOT NULL CHECK (category IN ('bug', 'sync', 'location', 'camera', 'account', 'other')),
        severity TEXT NOT NULL CHECK (severity IN ('low', 'normal', 'high', 'critical')),
        description TEXT NOT NULL,
        screen_name TEXT NOT NULL,
        app_version TEXT NOT NULL,
        device_model TEXT NOT NULL,
        android_version TEXT NOT NULL,
        sanitized_logs TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'resolved', 'closed')),
        github_status TEXT NOT NULL DEFAULT 'not_requested'
          CHECK (github_status IN ('not_requested', 'queued', 'created', 'failed')),
        github_issue_url TEXT,
        github_last_error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_rep_bug_reports_owner_created
        ON rep_bug_reports(rep_user_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_rep_bug_reports_status_created
        ON rep_bug_reports(status, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS rep_bug_report_attachments (
        id INTEGER PRIMARY KEY,
        report_id INTEGER NOT NULL REFERENCES rep_bug_reports(id) ON DELETE CASCADE,
        stored_path TEXT NOT NULL UNIQUE,
        original_name TEXT NOT NULL,
        content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
        byte_size INTEGER NOT NULL CHECK (byte_size > 0),
        sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
        purged_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_rep_bug_attachments_report
        ON rep_bug_report_attachments(report_id, id);

      CREATE TABLE IF NOT EXISTS rep_bug_report_events (
        id INTEGER PRIMARY KEY,
        report_id INTEGER NOT NULL REFERENCES rep_bug_reports(id) ON DELETE CASCADE,
        actor_user_id INTEGER REFERENCES users(id),
        event_type TEXT NOT NULL CHECK (event_type IN ('created', 'status_changed', 'note_added', 'github_requested', 'github_created', 'github_failed', 'attachments_purged', 'ai_diagnosed', 'self_healed')),
        old_values_json TEXT CHECK (old_values_json IS NULL OR json_valid(old_values_json)),
        new_values_json TEXT CHECK (new_values_json IS NULL OR json_valid(new_values_json)),
        note TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_rep_bug_report_events_report
        ON rep_bug_report_events(report_id, id);

      CREATE TABLE IF NOT EXISTS rep_machine_location_change_requests (
        id INTEGER PRIMARY KEY,
        action_uuid TEXT NOT NULL UNIQUE,
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        machine_id INTEGER NOT NULL REFERENCES machines(id),
        card_id INTEGER NOT NULL REFERENCES maintenance_cards(id),
        visit_uuid TEXT,
        old_latitude REAL,
        old_longitude REAL,
        actual_confirmed_latitude REAL,
        actual_confirmed_longitude REAL,
        proposed_latitude REAL NOT NULL CHECK (proposed_latitude BETWEEN -90 AND 90),
        proposed_longitude REAL NOT NULL CHECK (proposed_longitude BETWEEN -180 AND 180),
        gps_accuracy REAL NOT NULL CHECK (gps_accuracy >= 0 AND gps_accuracy <= 100000),
        distance_meters REAL NOT NULL CHECK (distance_meters >= 0),
        captured_at TEXT NOT NULL,
        note TEXT,
        evidence_path TEXT,
        evidence_content_type TEXT CHECK (evidence_content_type IS NULL OR evidence_content_type IN ('image/jpeg', 'image/png', 'image/webp')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'exception_only')),
        reviewer_user_id INTEGER REFERENCES users(id),
        review_note TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        reviewed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rep_location_change_status_created
        ON rep_machine_location_change_requests(status, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_rep_location_change_machine_status
        ON rep_machine_location_change_requests(machine_id, status, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_rep_location_change_visit
        ON rep_machine_location_change_requests(visit_uuid);

      CREATE TABLE IF NOT EXISTS apk_releases (
        id INTEGER PRIMARY KEY,
        version_code INTEGER NOT NULL CHECK (version_code > 0),
        version_name TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        source_tree_dirty INTEGER NOT NULL CHECK (source_tree_dirty IN (0, 1)),
        apk_sha256 TEXT NOT NULL CHECK (length(apk_sha256) = 64),
        signer_certificate_sha256 TEXT NOT NULL CHECK (length(signer_certificate_sha256) = 64),
        artifact_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'retained', 'withdrawn')),
        published_by INTEGER REFERENCES users(id),
        published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        notes TEXT,
        UNIQUE (artifact_path, version_code)
      );
      CREATE INDEX IF NOT EXISTS idx_apk_releases_status_version
        ON apk_releases(status, version_code DESC);
    `);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(repNativeSupportWorkflowsMigration);
  });
  migrate.immediate();
}

export function migrateApkReleaseTargetVersion(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(apkReleaseTargetVersionMigration)) return;

    const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'apk_releases'").get();
    if (!table) throw new Error('Cannot migrate APK releases before the release registry exists.');

    if (/version_code\s+INTEGER\s+NOT NULL\s+UNIQUE/i.test(table.sql)) {
      database.exec(`
        CREATE TABLE apk_releases_target_version (
          id INTEGER PRIMARY KEY,
          version_code INTEGER NOT NULL CHECK (version_code > 0),
          version_name TEXT NOT NULL,
          source_revision TEXT NOT NULL,
          source_tree_dirty INTEGER NOT NULL CHECK (source_tree_dirty IN (0, 1)),
          apk_sha256 TEXT NOT NULL CHECK (length(apk_sha256) = 64),
          signer_certificate_sha256 TEXT NOT NULL CHECK (length(signer_certificate_sha256) = 64),
          artifact_path TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'retained', 'withdrawn')),
          published_by INTEGER REFERENCES users(id),
          published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          notes TEXT,
          UNIQUE (artifact_path, version_code)
        );
        INSERT INTO apk_releases_target_version (
          id, version_code, version_name, source_revision, source_tree_dirty, apk_sha256,
          signer_certificate_sha256, artifact_path, status, published_by, published_at, notes
        )
        SELECT id, version_code, version_name, source_revision, source_tree_dirty, apk_sha256,
          signer_certificate_sha256, artifact_path, status, published_by, published_at, notes
        FROM apk_releases;
        DROP TABLE apk_releases;
        ALTER TABLE apk_releases_target_version RENAME TO apk_releases;
        CREATE INDEX idx_apk_releases_status_version ON apk_releases(status, version_code DESC);
      `);
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(apkReleaseTargetVersionMigration);
  });
  migrate.immediate();
}

export function migrateRepAutomaticDiagnostics(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(repAutomaticDiagnosticsMigration)) return;
    database.exec(`
      CREATE TABLE rep_automatic_diagnostics (
        id INTEGER PRIMARY KEY,
        report_uuid TEXT NOT NULL UNIQUE,
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        archived_at TEXT
      );
      CREATE INDEX idx_rep_automatic_diagnostics_archived_id
        ON rep_automatic_diagnostics(id DESC) WHERE archived_at IS NOT NULL;
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repAutomaticDiagnosticsMigration);
  }).immediate();
}

/** Track representative app installations, OS versions, permissions, and device clock synchronization. */
export function migrateRepDeviceInstallations(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repDeviceInstallationsMigration)) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_device_installations (
        id INTEGER PRIMARY KEY,
        installation_id TEXT NOT NULL,
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        app_version_name TEXT NOT NULL,
        app_version_code INTEGER NOT NULL,
        device_manufacturer TEXT NOT NULL,
        device_model TEXT NOT NULL,
        os_version TEXT NOT NULL,
        api_level INTEGER NOT NULL,
        location_provider TEXT,
        has_fine_permission INTEGER NOT NULL DEFAULT 0,
        has_coarse_permission INTEGER NOT NULL DEFAULT 0,
        is_gps_enabled INTEGER NOT NULL DEFAULT 0,
        is_network_enabled INTEGER NOT NULL DEFAULT 0,
        clock_offset_ms INTEGER NOT NULL DEFAULT 0,
        clock_mismatch_detected INTEGER NOT NULL DEFAULT 0,
        last_location_error TEXT,
        last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(installation_id, rep_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_rep_device_installations_user
        ON rep_device_installations(rep_user_id, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rep_device_installations_code
        ON rep_device_installations(app_version_code, last_seen_at DESC);
    `);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(repDeviceInstallationsMigration);
  });
  migrate.immediate();
}

export function migrateRepLocationExceptionRequests(database) {
  const migrate = database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repLocationExceptionRequestsMigration)) return;

    const tableExists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rep_machine_location_change_requests'").get();
    if (tableExists) {
      const columns = new Set(database.pragma('table_info(rep_machine_location_change_requests)').map((col) => col.name));
      const visitUuidCol = columns.has('visit_uuid') ? 'visit_uuid' : 'NULL AS visit_uuid';
      const actualLatCol = columns.has('actual_confirmed_latitude') ? 'actual_confirmed_latitude' : 'NULL AS actual_confirmed_latitude';
      const actualLngCol = columns.has('actual_confirmed_longitude') ? 'actual_confirmed_longitude' : 'NULL AS actual_confirmed_longitude';

      database.exec(`
        CREATE TABLE rep_machine_location_change_requests_rebuild (
          id INTEGER PRIMARY KEY,
          action_uuid TEXT NOT NULL UNIQUE,
          payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
          rep_user_id INTEGER NOT NULL REFERENCES users(id),
          machine_id INTEGER NOT NULL REFERENCES machines(id),
          card_id INTEGER NOT NULL REFERENCES maintenance_cards(id),
          visit_uuid TEXT,
          old_latitude REAL,
          old_longitude REAL,
          actual_confirmed_latitude REAL,
          actual_confirmed_longitude REAL,
          proposed_latitude REAL NOT NULL CHECK (proposed_latitude BETWEEN -90 AND 90),
          proposed_longitude REAL NOT NULL CHECK (proposed_longitude BETWEEN -180 AND 180),
          gps_accuracy REAL NOT NULL CHECK (gps_accuracy >= 0 AND gps_accuracy <= 100000),
          distance_meters REAL NOT NULL CHECK (distance_meters >= 0),
          captured_at TEXT NOT NULL,
          note TEXT,
          evidence_path TEXT,
          evidence_content_type TEXT CHECK (evidence_content_type IS NULL OR evidence_content_type IN ('image/jpeg', 'image/png', 'image/webp')),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'exception_only')),
          reviewer_user_id INTEGER REFERENCES users(id),
          review_note TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          reviewed_at TEXT
        );

        INSERT INTO rep_machine_location_change_requests_rebuild (
          id, action_uuid, payload_sha256, rep_user_id, machine_id, card_id,
          visit_uuid, old_latitude, old_longitude, actual_confirmed_latitude, actual_confirmed_longitude,
          proposed_latitude, proposed_longitude, gps_accuracy, distance_meters,
          captured_at, note, evidence_path, evidence_content_type, status,
          reviewer_user_id, review_note, created_at, reviewed_at
        )
        SELECT
          id, action_uuid, payload_sha256, rep_user_id, machine_id, card_id,
          ${visitUuidCol}, old_latitude, old_longitude, ${actualLatCol}, ${actualLngCol},
          proposed_latitude, proposed_longitude, gps_accuracy, distance_meters,
          captured_at, note, evidence_path, evidence_content_type, status,
          reviewer_user_id, review_note, created_at, reviewed_at
        FROM rep_machine_location_change_requests;

        DROP TABLE rep_machine_location_change_requests;
        ALTER TABLE rep_machine_location_change_requests_rebuild RENAME TO rep_machine_location_change_requests;

        CREATE INDEX IF NOT EXISTS idx_rep_location_change_status_created
          ON rep_machine_location_change_requests(status, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_rep_location_change_machine_status
          ON rep_machine_location_change_requests(machine_id, status, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_rep_location_change_visit
          ON rep_machine_location_change_requests(visit_uuid);
      `);
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(repLocationExceptionRequestsMigration);
  });
  migrate.immediate();
}

/** Add persistent per-account lockout fields without rebuilding users or changing IDs. */
export function migrateAccountLoginProtection(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(accountLoginProtectionMigration);
    const columns = new Set(database.pragma('table_info(users)').map((column) => column.name));
    if (!columns.has('failed_login_attempts')) {
      database.exec('ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0)');
    }
    if (!columns.has('locked_until')) database.exec('ALTER TABLE users ADD COLUMN locked_until TEXT');
    if (!applied) {
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(accountLoginProtectionMigration);
    }
  });
  migrate.immediate();
}

/** Default legacy Riyadh installs to Cairo, while preserving any other explicit timezone choice. */
export function migrateCairoTimezone(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(cairoTimezoneMigration);
    database.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('timezone', 'Africa/Cairo')").run();
    if (!applied) {
      database.prepare(`UPDATE settings SET value = 'Africa/Cairo', updated_at = CURRENT_TIMESTAMP
        WHERE key = 'timezone' AND value = 'Asia/Riyadh'`).run();
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(cairoTimezoneMigration);
    }
  });
  migrate.immediate();
}

/** Index the pruning predicate without rebuilding the breadcrumb table. */
export function migrateGpsRetentionIndex(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(gpsRetentionIndexMigration);
    database.exec(`CREATE INDEX IF NOT EXISTS idx_rep_breadcrumbs_recorded_at
      ON rep_location_breadcrumbs(julianday(recorded_at))`);
    if (!applied) database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(gpsRetentionIndexMigration);
  });
  migrate.immediate();
}

/** Additive HR/payroll fields for Cairo weekday/Friday overtime and employee settlements. */
export function migrateStaffPayrollRules(database) {
  const migrate = database.transaction(() => {
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(staffPayrollRulesMigration);
    const addColumnIfMissing = (table, column, declaration) => {
      const columns = new Set(database.pragma(`table_info(${table})`).map((item) => item.name));
      if (!columns.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    };

    addColumnIfMissing('employees', 'national_id', 'TEXT');
    addColumnIfMissing('employees', 'hire_date', 'TEXT');
    addColumnIfMissing('employee_daily_attendance', 'normal_overtime_hours', 'REAL NOT NULL DEFAULT 0 CHECK (normal_overtime_hours >= 0)');
    addColumnIfMissing('employee_daily_attendance', 'holiday_overtime_hours', 'REAL NOT NULL DEFAULT 0 CHECK (holiday_overtime_hours >= 0)');
    addColumnIfMissing('payroll_runs', 'total_bonus_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (total_bonus_cents >= 0)');
    addColumnIfMissing('payroll_runs', 'total_advances_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (total_advances_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'normal_overtime_hours', 'REAL NOT NULL DEFAULT 0 CHECK (normal_overtime_hours >= 0)');
    addColumnIfMissing('payroll_lines', 'holiday_overtime_hours', 'REAL NOT NULL DEFAULT 0 CHECK (holiday_overtime_hours >= 0)');
    addColumnIfMissing('payroll_lines', 'normal_overtime_amount_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (normal_overtime_amount_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'holiday_overtime_amount_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (holiday_overtime_amount_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'bonus_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'advances_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (advances_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'absence_deduction_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (absence_deduction_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'other_deductions_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (other_deductions_cents >= 0)');
    addColumnIfMissing('payroll_lines', 'employee_name', 'TEXT');
    addColumnIfMissing('payroll_lines', 'department', 'TEXT');

    database.exec(`
      CREATE TABLE IF NOT EXISTS employee_salary_advances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        month_year TEXT NOT NULL CHECK (month_year GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        treasury_entry_id INTEGER NOT NULL UNIQUE REFERENCES treasury_entries(id),
        notes TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_employee_advances_month_employee
        ON employee_salary_advances(month_year, employee_id);
      CREATE TABLE IF NOT EXISTS employee_payroll_adjustments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        month_year TEXT NOT NULL CHECK (month_year GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
        kind TEXT NOT NULL CHECK (kind IN ('bonus', 'deduction')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        description TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        deleted_at TEXT,
        deleted_by INTEGER REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS idx_employee_adjustments_month_employee
        ON employee_payroll_adjustments(month_year, employee_id, deleted_at);
    `);

    if (!applied) {
      // Existing overtime has no stored class. Attribute it to Friday's holiday rate only
      // when the attendance date was Friday; ordinary legacy overtime remains 1.5×.
      database.exec(`UPDATE employee_daily_attendance
        SET holiday_overtime_hours = CASE WHEN strftime('%w', work_date) = '5' THEN overtime_hours ELSE 0 END,
            normal_overtime_hours = CASE WHEN strftime('%w', work_date) = '5' THEN 0 ELSE overtime_hours END`);
      database.exec(`UPDATE payroll_lines SET
        employee_name = (SELECT name FROM employees WHERE employees.id = payroll_lines.employee_id),
        department = (SELECT COALESCE(department_label, department) FROM employees WHERE employees.id = payroll_lines.employee_id)
        WHERE employee_name IS NULL OR department IS NULL`);
      database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(staffPayrollRulesMigration);
    }
  });
  migrate.immediate();
}

export function migrateClientMachineDeployments(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(clientMachineDeploymentMigration);
  if (applied) return;

  database.exec(`
    INSERT OR IGNORE INTO client_machines (client_id, machine_id, site_area, first_seen_at, last_seen_at)
    SELECT order_record.client_id, card.machine_id, machine.area,
      MIN(order_record.created_at), MAX(order_record.updated_at)
    FROM maintenance_cards card
    JOIN maintenance_orders order_record ON order_record.id = card.order_id
    JOIN machines machine ON machine.id = card.machine_id
    WHERE order_record.deleted_at IS NULL
    GROUP BY order_record.client_id, card.machine_id;
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(clientMachineDeploymentMigration);
}

export function migrateAuthenticationSessions(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(authenticationSessionsMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_expiry
      ON sessions(user_id, expires_at);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(authenticationSessionsMigration);
}

export function migrateOptionalOffcutMaterial(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(optionalOffcutMaterialMigration);
  if (applied) return;

  const materialColumn = database.pragma('table_info(secondary_warehouse_offcuts)')
    .find((column) => column.name === 'material_id');
  if (materialColumn?.notnull) {
    database.exec(`
      CREATE TABLE secondary_warehouse_offcuts_rebuild (
        id INTEGER PRIMARY KEY,
        material_id INTEGER REFERENCES materials(id),
        name TEXT NOT NULL,
        dimensions TEXT NOT NULL,
        quantity REAL NOT NULL CHECK (quantity > 0),
        unit TEXT NOT NULL,
        unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_cents >= 0),
        origin_workshop_order_id INTEGER REFERENCES workshop_orders(id),
        status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'consumed', 'scrapped_sold')),
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO secondary_warehouse_offcuts_rebuild (
        id, material_id, name, dimensions, quantity, unit, unit_cost_cents,
        origin_workshop_order_id, status, notes, created_at, updated_at
      )
      SELECT
        id, material_id, name, dimensions, quantity, unit, unit_cost_cents,
        origin_workshop_order_id, status, notes, created_at, updated_at
      FROM secondary_warehouse_offcuts;
      DROP TABLE secondary_warehouse_offcuts;
      ALTER TABLE secondary_warehouse_offcuts_rebuild RENAME TO secondary_warehouse_offcuts;
      CREATE INDEX IF NOT EXISTS idx_secondary_offcuts_material_status
        ON secondary_warehouse_offcuts(material_id, status);
    `);
  }

  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(optionalOffcutMaterialMigration);
}

export function migrateWarehouseLifecycle(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(warehouseLifecycleMigration);
  if (applied) return;

  database.exec(`
    CREATE TABLE secondary_warehouse_offcuts_rebuild (
      id INTEGER PRIMARY KEY,
      material_id INTEGER REFERENCES materials(id),
      name TEXT NOT NULL,
      dimensions TEXT NOT NULL,
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit TEXT NOT NULL,
      unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_cents >= 0),
      origin_workshop_order_id INTEGER REFERENCES workshop_orders(id),
      status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'consumed', 'scrapped_sold', 'variance_lost')),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO secondary_warehouse_offcuts_rebuild (
      id, material_id, name, dimensions, quantity, unit, unit_cost_cents,
      origin_workshop_order_id, status, notes, created_at, updated_at
    )
    SELECT
      id, material_id, name, dimensions, quantity, unit, unit_cost_cents,
      origin_workshop_order_id, status, notes, created_at, updated_at
    FROM secondary_warehouse_offcuts;
    DROP TABLE secondary_warehouse_offcuts;
    ALTER TABLE secondary_warehouse_offcuts_rebuild RENAME TO secondary_warehouse_offcuts;

    CREATE TABLE inventory_movements_rebuild (
      id INTEGER PRIMARY KEY,
      material_id INTEGER REFERENCES materials(id),
      offcut_id INTEGER REFERENCES secondary_warehouse_offcuts(id),
      kind TEXT NOT NULL CHECK (kind IN ('purchase', 'issue', 'scrap_sale', 'variance_gain', 'variance_loss')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
      reference TEXT,
      source_type TEXT CHECK (source_type IN ('workshop_order', 'maintenance_custody', 'manual', 'stock_count')),
      source_id INTEGER,
      notes TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
    );
    INSERT INTO inventory_movements_rebuild (
      id, material_id, offcut_id, kind, quantity, warehouse, reference,
      source_type, source_id, notes, created_by, created_at
    )
    SELECT
      id, material_id, NULL, kind, quantity, warehouse, reference,
      source_type, source_id, notes, created_by, created_at
    FROM inventory_movements;
    DROP TABLE inventory_movements;
    ALTER TABLE inventory_movements_rebuild RENAME TO inventory_movements;

    CREATE INDEX idx_secondary_offcuts_material_status
      ON secondary_warehouse_offcuts(material_id, status);
    CREATE INDEX idx_inventory_movements_material_created
      ON inventory_movements(material_id, created_at);
    CREATE INDEX idx_inventory_movements_offcut_created
      ON inventory_movements(offcut_id, created_at);
    CREATE INDEX idx_inventory_movements_source
      ON inventory_movements(source_type, source_id, created_at);
  `);

  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(warehouseLifecycleMigration);
}

export function migrateFinanceLifecycle(database) {
  const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(financeLifecycleMigration);
  if (applied) return;

  const treasuryColumns = new Set(database.pragma('table_info(treasury_entries)').map((column) => column.name));
  if (!treasuryColumns.has('maintenance_order_id')) {
    database.exec(`
      ALTER TABLE treasury_entries
      ADD COLUMN maintenance_order_id INTEGER REFERENCES maintenance_orders(id)
    `);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_invoices_workshop_order
      ON invoices(workshop_order_id, kind);
    CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice
      ON invoice_items(invoice_id, line_number);
    CREATE INDEX IF NOT EXISTS idx_treasury_entries_invoice
      ON treasury_entries(invoice_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_treasury_entries_maintenance_order
      ON treasury_entries(maintenance_order_id, created_at);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(financeLifecycleMigration);
}

function migrateFinanceSettlementIdempotency(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(financeSettlementIdempotencyMigration)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS finance_settlement_operations (
      operation_id TEXT PRIMARY KEY,
      actor_id INTEGER NOT NULL REFERENCES users(id),
      operation_type TEXT NOT NULL CHECK (operation_type IN ('purchase_payment', 'sales_receipt')),
      invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
      response_json TEXT NOT NULL CHECK (json_valid(response_json)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_finance_settlement_operations_invoice
      ON finance_settlement_operations(invoice_id, created_at);
  `);
  database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
    .run(financeSettlementIdempotencyMigration);
}

export function migrateWorkshopServiceExpenseActuals(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(workshopServiceExpenseActualsMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS workshop_service_expense_links (
        id INTEGER PRIMARY KEY,
        workshop_order_id INTEGER NOT NULL REFERENCES workshop_orders(id),
        treasury_entry_id INTEGER NOT NULL REFERENCES treasury_entries(id),
        category TEXT NOT NULL CHECK (category IN ('finishing', 'transport', 'installation')),
        linked_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        reversed_at TEXT,
        reversed_by INTEGER REFERENCES users(id),
        reversal_reason TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workshop_service_expense_links_active_entry
        ON workshop_service_expense_links(treasury_entry_id) WHERE reversed_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_workshop_service_expense_links_order
        ON workshop_service_expense_links(workshop_order_id, category, created_at);
      CREATE TABLE IF NOT EXISTS workshop_service_no_expense_confirmations (
        id INTEGER PRIMARY KEY,
        workshop_order_id INTEGER NOT NULL REFERENCES workshop_orders(id),
        category TEXT NOT NULL CHECK (category IN ('finishing', 'transport', 'installation')),
        confirmed_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        revoked_at TEXT,
        revoked_by INTEGER REFERENCES users(id),
        revocation_reason TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workshop_service_no_expense_active
        ON workshop_service_no_expense_confirmations(workshop_order_id, category) WHERE revoked_at IS NULL;
      CREATE TABLE IF NOT EXISTS workshop_service_expense_operations (
        operation_id TEXT PRIMARY KEY,
        actor_id INTEGER NOT NULL REFERENCES users(id),
        operation_type TEXT NOT NULL CHECK (operation_type IN (
          'create_expense', 'link_existing', 'confirm_no_expense', 'reverse_link', 'revoke_no_expense'
        )),
        workshop_order_id INTEGER NOT NULL REFERENCES workshop_orders(id),
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        response_json TEXT NOT NULL CHECK (json_valid(response_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO schema_migrations (version) VALUES ('${workshopServiceExpenseActualsMigration}');
    `);
  })();
}

const accountingLedgerMigration = '20261201-accounting-ledger';
const monthlyBusinessTargetsMigration = '20261202-monthly-business-targets';

/**
 * Additive double-entry ledger. Only the tables and the three mappings that the
 * first closed loop needs (sales invoice -> receivable -> revenue, and receipt
 * -> cash -> receivable) are created. No historical entries are generated:
 * existing invoices and receipts stay as V2 records and posting starts with the
 * next document written through the service layer.
 */
export function migrateAccountingLedger(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(accountingLedgerMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
        parent_id INTEGER REFERENCES accounts(id),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        system_key TEXT UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS account_mappings (
        mapping_key TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id),
        approved INTEGER NOT NULL DEFAULT 1 CHECK (approved IN (0, 1)),
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS journal_entries (
        id INTEGER PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_key TEXT NOT NULL UNIQUE,
        entry_date TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
        total_debit_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_debit_cents >= 0),
        total_credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_credit_cents >= 0),
        reverses_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        posted_at TEXT
      );
      CREATE TABLE IF NOT EXISTS journal_lines (
        id INTEGER PRIMARY KEY,
        journal_entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
        line_number INTEGER NOT NULL CHECK (line_number > 0),
        account_id INTEGER NOT NULL REFERENCES accounts(id),
        description TEXT NOT NULL DEFAULT '',
        debit_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
        credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
        CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0)),
        UNIQUE (journal_entry_id, line_number)
      );
      CREATE INDEX IF NOT EXISTS idx_journal_entries_source
        ON journal_entries(source_type, source_id);
      CREATE INDEX IF NOT EXISTS idx_journal_entries_date
        ON journal_entries(entry_date, id);
      CREATE INDEX IF NOT EXISTS idx_journal_lines_account
        ON journal_lines(account_id, journal_entry_id);
    `);

    // Configuration only, never historical postings. INSERT OR IGNORE keeps any
    // account or mapping an operator already changed.
    const insertAccount = database.prepare(`
      INSERT OR IGNORE INTO accounts (code, name, account_type, system_key)
      VALUES (?, ?, ?, ?)
    `);
    insertAccount.run('1100', 'ذمم العملاء', 'asset', 'accounts_receivable');
    insertAccount.run('1110', 'النقدية بالخزينة', 'asset', 'treasury_cash');
    insertAccount.run('4000', 'إيرادات المبيعات', 'revenue', 'sales_revenue');
    const insertMapping = database.prepare(`
      INSERT OR IGNORE INTO account_mappings (mapping_key, account_id)
      SELECT ?, id FROM accounts WHERE code = ?
    `);
    insertMapping.run('accounts_receivable', '1100');
    insertMapping.run('treasury_cash', '1110');
    insertMapping.run('sales_revenue', '4000');

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(accountingLedgerMigration);
  })();
}

export const operationalLedgerConfigurationMigration = '20261202-operational-ledger-config';

export function migrateOperationalLedgerConfiguration(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(operationalLedgerConfigurationMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS ledger_event_account_mappings (
        id INTEGER PRIMARY KEY,
        event_key TEXT NOT NULL,
        line_key TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
        account_id INTEGER REFERENCES accounts(id),
        effective_from TEXT NOT NULL,
        approval_source TEXT,
        approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (approved = 0 OR (account_id IS NOT NULL AND length(trim(approval_source)) > 0)),
        UNIQUE (event_key, line_key, effective_from)
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_event_account_mapping_lookup
        ON ledger_event_account_mappings(event_key, line_key, effective_from DESC, id DESC);
      CREATE TABLE IF NOT EXISTS finance_purchase_invoice_operations (
        operation_id TEXT PRIMARY KEY,
        actor_id INTEGER NOT NULL REFERENCES users(id),
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        invoice_id INTEGER NOT NULL REFERENCES invoices(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_finance_purchase_invoice_operations_invoice
        ON finance_purchase_invoice_operations(invoice_id, created_at);
      INSERT OR IGNORE INTO settings (key, value)
        VALUES ('operational_ledger_enabled', '0');
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(operationalLedgerConfigurationMigration);
  })();
}

export const quotationSalesInvoiceLinesMigration = '20261202-quotation-sales-invoice-lines';

export function migrateQuotationSalesInvoiceLines(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(quotationSalesInvoiceLinesMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS sales_invoice_lines (
        id INTEGER PRIMARY KEY,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        line_number INTEGER NOT NULL CHECK (line_number > 0),
        description TEXT NOT NULL,
        quantity REAL NOT NULL CHECK (quantity > 0),
        unit TEXT NOT NULL,
        unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
        line_total_cents INTEGER NOT NULL CHECK (line_total_cents >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (invoice_id, line_number)
      );
      CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_invoice
        ON sales_invoice_lines(invoice_id, line_number);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(quotationSalesInvoiceLinesMigration);
  })();
}

export function migrateTrackingIdentity(database) {
  const version = '20261112-gps-point-identity';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(version)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE rep_gps_points (
        id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
        duty_session_id INTEGER NOT NULL REFERENCES rep_duty_sessions(id), work_date TEXT NOT NULL,
        latitude REAL NOT NULL CHECK(latitude BETWEEN -90 AND 90), longitude REAL NOT NULL CHECK(longitude BETWEEN -180 AND 180),
        accuracy REAL NOT NULL CHECK(accuracy>=0 AND accuracy<=100000), speed REAL NOT NULL CHECK(speed>=0), recorded_at TEXT NOT NULL,
        UNIQUE(user_id,recorded_at,latitude,longitude,accuracy,speed));
      CREATE INDEX idx_rep_gps_points_date ON rep_gps_points(user_id,work_date,recorded_at);
      CREATE TABLE rep_gps_receipts (
        user_id INTEGER NOT NULL REFERENCES users(id), client_point_id TEXT NOT NULL, payload_sha256 TEXT NOT NULL,
        point_id INTEGER NOT NULL REFERENCES rep_gps_points(id) ON DELETE CASCADE,
        PRIMARY KEY(user_id,client_point_id));
      CREATE VIEW rep_tracking_breadcrumbs AS
        SELECT COALESCE(b.id,-p.id) AS id,p.user_id,p.duty_session_id,p.work_date,p.latitude,p.longitude,p.accuracy,p.speed,p.recorded_at,
          COALESCE(b.is_stop,0) AS is_stop,COALESCE(b.stop_duration_minutes,0) AS stop_duration_minutes,
          b.stop_name,b.stop_arrived_at,b.stop_departed_at
        FROM rep_gps_points p LEFT JOIN rep_location_breadcrumbs b
          ON b.user_id=p.user_id AND b.recorded_at=p.recorded_at AND b.latitude=p.latitude AND b.longitude=p.longitude AND b.accuracy=p.accuracy AND b.speed=p.speed
        UNION ALL SELECT b.* FROM rep_location_breadcrumbs b WHERE NOT EXISTS (
          SELECT 1 FROM rep_gps_points p WHERE p.user_id=b.user_id AND p.recorded_at=b.recorded_at AND p.latitude=b.latitude AND p.longitude=b.longitude AND p.accuracy=b.accuracy AND p.speed=b.speed);
    `);
    database.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(version);
  })();
}

export function migrateOperationsPublicationIdentity(database) {
  const version='20261112-operations-publication-identity';
  if(database.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(version))return;
  database.transaction(()=>{
    database.exec('ALTER TABLE operations_events ADD COLUMN publication_key TEXT');
    database.exec('CREATE UNIQUE INDEX idx_operations_publication_key ON operations_events(publication_key) WHERE publication_key IS NOT NULL');
    database.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(version);
  })();
}

export function migrateRepMachineWorkLeases(database) {
  const version = '20261112-rep-machine-work-leases';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE rep_machine_work_leases (
        card_id INTEGER PRIMARY KEY REFERENCES maintenance_cards(id) ON DELETE CASCADE,
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        visit_uuid TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_rep_machine_work_leases_expiry ON rep_machine_work_leases(expires_at_ms);
    `);
    database.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(version);
  })();
}

export function migrateTestMockPurgeRecovery(database) {
  const version = '20261113-test-mock-purge-recovery';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    database.exec(`CREATE TABLE test_mock_purge_operations (
      operation_id TEXT PRIMARY KEY,
      order_id INTEGER NOT NULL,
      order_code TEXT NOT NULL,
      targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
      state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    database.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(version);
  })();
}

export function migrateOrderArchiveMonths(database) {
  return database.transaction(() => {
    const version = '20261113-explicit-order-archive-months';
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
    for (const table of ['maintenance_orders', 'workshop_orders']) {
      if (!database.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === 'archive_month')) {
        database.exec(`ALTER TABLE ${table} ADD COLUMN archive_month TEXT
          CHECK (archive_month IS NULL OR (length(archive_month) = 7
            AND archive_month GLOB '[1-9][0-9][0-9][0-9]-[0-1][0-9]'
            AND substr(archive_month, 6, 2) BETWEEN '01' AND '12'))`);
      }
      database.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_archive_month ON ${table}(archive_month, status) WHERE deleted_at IS NULL`);
    }
    // Existing records deliberately remain NULL until the owner selects their business month.
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  }).immediate();
}

export function migrateMaintenanceCardPhotoReviews(database) {
  return database.transaction(() => {
    const version = '20261113-manual-card-photo-review';
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
    database.exec(`CREATE TABLE IF NOT EXISTS maintenance_card_photo_reviews (
      card_id INTEGER PRIMARY KEY REFERENCES maintenance_cards(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'reshoot', 'superseded', 'empty')),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0), content_hash TEXT,
      submitted_by INTEGER REFERENCES users(id), submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_by INTEGER REFERENCES users(id), reviewed_at TEXT, review_note TEXT,
      provenance TEXT NOT NULL DEFAULT 'upload'
    ); CREATE INDEX IF NOT EXISTS idx_card_photo_review_status ON maintenance_card_photo_reviews(status, submitted_at);`);
    const cards = database.prepare(`SELECT card.* FROM maintenance_cards card
      JOIN maintenance_orders order_record ON order_record.id = card.order_id
      WHERE card.deleted_at IS NULL AND card.status != 'excluded' AND order_record.deleted_at IS NULL
        AND order_record.status != 'archived'
        AND NOT EXISTS (SELECT 1 FROM rep_visits visit WHERE visit.card_id = card.id AND visit.status = 'completed')`).all();
    const photos = (value) => { try { const p = JSON.parse(value); return Array.isArray(p) ? p : []; } catch { return []; } };
    for (const card of cards) {
      const lists = [photos(card.before_photos_json), photos(card.after_photos_json)];
      if (!lists.some((list) => list.length)) continue;
      const hash = createHash('sha256').update(JSON.stringify(lists)).digest('hex');
      database.prepare(`INSERT OR IGNORE INTO maintenance_card_photo_reviews
        (card_id, status, content_hash, submitted_at, provenance) VALUES (?, ?, ?, ?, 'legacy_card_status')`)
        .run(card.id, card.status === 'completed' ? 'approved' : 'pending', hash, card.updated_at || card.created_at);
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  }).immediate();
}

function migrateMaintenanceRepPhotoEdits(database) {
  database.transaction(() => {
    const version = '20261123-maintenance-rep-photo-edits';
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
    database.exec(`CREATE TABLE IF NOT EXISTS maintenance_rep_photo_edits (
      photo_id INTEGER PRIMARY KEY REFERENCES rep_visit_photos(id) ON DELETE CASCADE,
      display_phase TEXT NOT NULL CHECK (display_phase IN ('before', 'after', 'hidden'))
    )`);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  }).immediate();
}

export function migrateNativeDeviceSessions(database) {
  const version = '20261122-native-device-sessions';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS native_device_sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        device_name TEXT,
        app_version TEXT,
        refresh_token_hash TEXT NOT NULL,
        token_family_id TEXT NOT NULL,
        family_generation INTEGER NOT NULL DEFAULT 1,
        offline_lease_expires_at TEXT NOT NULL,
        refresh_expires_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        revoked_at TEXT,
        revocation_reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_native_device_sessions_user_device ON native_device_sessions(user_id, device_id);
      CREATE INDEX IF NOT EXISTS idx_native_device_sessions_token_hash ON native_device_sessions(refresh_token_hash);
      CREATE INDEX IF NOT EXISTS idx_native_device_sessions_family ON native_device_sessions(token_family_id);

      CREATE TABLE IF NOT EXISTS native_device_session_tokens (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES native_device_sessions(id) ON DELETE CASCADE,
        family_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_native_tokens_session ON native_device_session_tokens(session_id);
      CREATE INDEX IF NOT EXISTS idx_native_tokens_family ON native_device_session_tokens(family_id);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  })();
}

export function migrateWorkshopJobCostingProductionSystem(database) {
  const version = '20261122-workshop-job-costing-production';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    if (!database.prepare('PRAGMA table_info(inventory_movements)').all().some((c) => c.name === 'unit_cost_cents')) {
      database.exec('ALTER TABLE inventory_movements ADD COLUMN unit_cost_cents INTEGER DEFAULT NULL');
    }
    if (!database.prepare('PRAGMA table_info(materials)').all().some((c) => c.name === 'reserved_stock')) {
      database.exec('ALTER TABLE materials ADD COLUMN reserved_stock REAL NOT NULL DEFAULT 0 CHECK (reserved_stock >= 0)');
    }
    if (!database.prepare('PRAGMA table_info(workshop_orders)').all().some((c) => c.name === 'quotation_id')) {
      database.exec('ALTER TABLE workshop_orders ADD COLUMN quotation_id INTEGER REFERENCES product_quotations(id)');
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS product_quotations (
        id INTEGER PRIMARY KEY,
        quotation_code TEXT NOT NULL UNIQUE,
        client_id INTEGER NOT NULL REFERENCES clients(id),
        title TEXT NOT NULL,
        product_type TEXT NOT NULL CHECK (product_type IN ('channel_letters', 'banner_flex', 'cladding_facade', 'custom_signage')),
        specifications_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(specifications_json)),
        target_margin REAL NOT NULL DEFAULT 0.25 CHECK (target_margin >= 0 AND target_margin < 1.0),
        estimated_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cost_cents >= 0),
        net_sale_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (net_sale_price_cents >= 0),
        tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'converted_to_order')),
        approved_by INTEGER REFERENCES users(id),
        approved_at TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_product_quotations_client ON product_quotations(client_id, status);

      CREATE TABLE IF NOT EXISTS quotation_snapshots (
        id INTEGER PRIMARY KEY,
        quotation_id INTEGER NOT NULL REFERENCES product_quotations(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL DEFAULT 1,
        snapshot_payload_json TEXT NOT NULL CHECK (json_valid(snapshot_payload_json)),
        snapshot_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(quotation_id, version_number)
      );

      CREATE TABLE IF NOT EXISTS inventory_reservations (
        id INTEGER PRIMARY KEY,
        workshop_order_id INTEGER NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
        material_id INTEGER REFERENCES materials(id),
        offcut_id INTEGER REFERENCES secondary_warehouse_offcuts(id),
        warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
        reserved_quantity REAL NOT NULL CHECK (reserved_quantity > 0),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fulfilled', 'released')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_inventory_reservations_order ON inventory_reservations(workshop_order_id, status);

      CREATE TABLE IF NOT EXISTS workshop_stage_logs (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        stage_name TEXT NOT NULL CHECK (stage_name IN ('design_cam', 'cnc_laser', 'bending_assembly', 'wiring_led', 'finishing', 'qa_inspection', 'site_installation')),
        action TEXT NOT NULL CHECK (action IN ('start', 'pause', 'complete')),
        duration_minutes INTEGER NOT NULL DEFAULT 0 CHECK (duration_minutes >= 0),
        technician_hourly_rate_cents INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_workshop_stage_logs_order ON workshop_stage_logs(order_id, employee_id);

      CREATE TABLE IF NOT EXISTS workshop_quality_inspections (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
        inspector_user_id INTEGER NOT NULL REFERENCES users(id),
        decision TEXT NOT NULL CHECK (decision IN ('approved', 'rework_required')),
        defect_category TEXT,
        notes TEXT,
        photo_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(photo_paths_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_workshop_quality_inspections_order ON workshop_quality_inspections(order_id);
    `);

    database.exec(`
      UPDATE inventory_movements
      SET unit_cost_cents = (
        SELECT materials.unit_cost_cents FROM materials WHERE materials.id = inventory_movements.material_id
      )
      WHERE unit_cost_cents IS NULL AND material_id IS NOT NULL
    `);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  })();
}

export function migrateWorkshopProductionReadinessMarker(database) {
  const version = '20261201-workshop-production-readiness-marker';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    const columns = database.prepare('PRAGMA table_info(workshop_orders)').all();
    if (!columns.some((column) => column.name === 'production_gate_version')) {
      database.exec('ALTER TABLE workshop_orders ADD COLUMN production_gate_version INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.some((column) => column.name === 'production_started_at')) {
      database.exec('ALTER TABLE workshop_orders ADD COLUMN production_started_at TEXT');
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  })();
}

export function migrateWorkshopProductionPreparations(database) {
  const version = '20261201-workshop-production-preparations';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS workshop_production_preparations (
        order_id INTEGER PRIMARY KEY REFERENCES workshop_orders(id) ON DELETE CASCADE,
        approved_design_file_id INTEGER REFERENCES workshop_design_files(id),
        materials_mode TEXT NOT NULL DEFAULT 'unset'
          CHECK (materials_mode IN ('unset', 'required', 'none')),
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS workshop_production_material_requirements (
        order_id INTEGER NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
        material_id INTEGER NOT NULL REFERENCES materials(id),
        required_quantity REAL NOT NULL CHECK (required_quantity > 0),
        PRIMARY KEY (order_id, material_id)
      );
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  })();
}

export function migrateProcurementAndReceiptMatching(database) {
  const version = '20261122-procurement-receipt-matching';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    if (!database.prepare('PRAGMA table_info(invoices)').all().some((c) => c.name === 'purchase_order_id')) {
      database.exec('ALTER TABLE invoices ADD COLUMN purchase_order_id INTEGER REFERENCES purchase_orders(id)');
    }
    if (!database.prepare('PRAGMA table_info(invoices)').all().some((c) => c.name === 'goods_receipt_id')) {
      database.exec('ALTER TABLE invoices ADD COLUMN goods_receipt_id INTEGER REFERENCES goods_receipts(id)');
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS purchase_requests (
        id INTEGER PRIMARY KEY,
        request_code TEXT NOT NULL UNIQUE,
        workshop_order_id INTEGER REFERENCES workshop_orders(id) ON DELETE CASCADE,
        material_id INTEGER NOT NULL REFERENCES materials(id),
        requested_quantity REAL NOT NULL CHECK (requested_quantity > 0),
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'converted_to_po', 'canceled')),
        notes TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_purchase_requests_order ON purchase_requests(workshop_order_id, status);

      CREATE TABLE IF NOT EXISTS purchase_orders (
        id INTEGER PRIMARY KEY,
        po_code TEXT NOT NULL UNIQUE,
        supplier TEXT NOT NULL,
        workshop_order_id INTEGER REFERENCES workshop_orders(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'partially_received', 'received', 'canceled')),
        approved_by INTEGER REFERENCES users(id),
        approved_at TEXT,
        expected_date TEXT,
        total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
        notes TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_purchase_orders_order ON purchase_orders(workshop_order_id, status);

      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id INTEGER PRIMARY KEY,
        purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        material_id INTEGER NOT NULL REFERENCES materials(id),
        purchase_request_id INTEGER REFERENCES purchase_requests(id),
        quantity REAL NOT NULL CHECK (quantity > 0),
        unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
        line_total_cents INTEGER NOT NULL CHECK (line_total_cents >= 0),
        received_quantity REAL NOT NULL DEFAULT 0 CHECK (received_quantity >= 0)
      );
      CREATE INDEX IF NOT EXISTS idx_po_items_po ON purchase_order_items(purchase_order_id);

      CREATE TABLE IF NOT EXISTS goods_receipts (
        id INTEGER PRIMARY KEY,
        receipt_code TEXT NOT NULL UNIQUE,
        purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('draft', 'confirmed', 'canceled')),
        received_by INTEGER REFERENCES users(id),
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        notes TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_goods_receipts_po ON goods_receipts(purchase_order_id);

      CREATE TABLE IF NOT EXISTS goods_receipt_items (
        id INTEGER PRIMARY KEY,
        goods_receipt_id INTEGER NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
        po_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
        material_id INTEGER NOT NULL REFERENCES materials(id),
        quantity_received REAL NOT NULL CHECK (quantity_received >= 0),
        quantity_accepted REAL NOT NULL CHECK (quantity_accepted >= 0),
        quantity_rejected REAL NOT NULL DEFAULT 0 CHECK (quantity_rejected >= 0),
        warehouse TEXT NOT NULL DEFAULT 'main' CHECK (warehouse IN ('main', 'secondary')),
        inventory_movement_id INTEGER REFERENCES inventory_movements(id)
      );
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  })();
}

export function migrateCostValuationAndOverheadRates(database) {
  const version = '20261122-cost-valuation-variance';
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
  database.transaction(() => {
    const matCols = database.prepare('PRAGMA table_info(materials)').all();
    if (!matCols.some((c) => c.name === 'weighted_average_cost_cents')) {
      database.exec('ALTER TABLE materials ADD COLUMN weighted_average_cost_cents INTEGER NOT NULL DEFAULT 0');
      database.exec('UPDATE materials SET weighted_average_cost_cents = unit_cost_cents WHERE unit_cost_cents > 0');
    }
    if (!matCols.some((c) => c.name === 'replacement_cost_cents')) {
      database.exec('ALTER TABLE materials ADD COLUMN replacement_cost_cents INTEGER NOT NULL DEFAULT 0');
      database.exec('UPDATE materials SET replacement_cost_cents = unit_cost_cents WHERE unit_cost_cents > 0');
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS workshop_overhead_rates (
        id INTEGER PRIMARY KEY,
        year_month TEXT NOT NULL UNIQUE,
        hourly_rate_cents INTEGER NOT NULL CHECK (hourly_rate_cents >= 0),
        rent_allocation_cents INTEGER NOT NULL DEFAULT 0 CHECK (rent_allocation_cents >= 0),
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_workshop_overhead_rates_month ON workshop_overhead_rates(year_month);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
  })();
}

export const materialsCatalogFieldsMigration = '20261202-materials-catalog-fields';

// P1 catalog hardening: additive SKU/size/family/barcode fields on materials.
// Existing rows keep NULL for anything not provable; no size is ever guessed.
export function migrateMaterialsCatalogFields(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(materialsCatalogFieldsMigration)) return;
  database.transaction(() => {
    const cols = new Set(database.prepare('PRAGMA table_info(materials)').all().map((c) => c.name));
    const additions = [
      ['family', 'TEXT'],
      ['sku', 'TEXT'],
      ['type', 'TEXT'],
      ['color', 'TEXT'],
      ['finish', 'TEXT'],
      ['thickness_mm', 'INTEGER CHECK (thickness_mm IS NULL OR thickness_mm >= 0)'],
      ['thickness_microns', 'INTEGER CHECK (thickness_microns IS NULL OR thickness_microns >= 0)'],
      ['width_mm', 'INTEGER CHECK (width_mm IS NULL OR width_mm > 0)'],
      ['height_mm', 'INTEGER CHECK (height_mm IS NULL OR height_mm > 0)'],
      ['barcode', 'TEXT'],
    ];
    for (const [name, declaration] of additions) {
      if (!cols.has(name)) database.exec(`ALTER TABLE materials ADD COLUMN ${name} ${declaration}`);
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(materialsCatalogFieldsMigration);
  })();
}

export const materialReferencePricesMigration = '20261205-material-reference-grade-prices';

export function migrateMaterialReferencePrices(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(materialReferencePricesMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS material_reference_prices (
        id INTEGER PRIMARY KEY,
        material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        list_key TEXT NOT NULL CHECK (list_key IN ('consumer', 'economic', 'glass_alternative')),
        grade_1_price_cents INTEGER CHECK (grade_1_price_cents IS NULL OR grade_1_price_cents >= 0),
        grade_2_price_cents INTEGER CHECK (grade_2_price_cents IS NULL OR grade_2_price_cents >= 0),
        grade_3_price_cents INTEGER CHECK (grade_3_price_cents IS NULL OR grade_3_price_cents >= 0),
        currency TEXT NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
        price_unit TEXT NOT NULL DEFAULT 'لوح كامل',
        effective_date TEXT NOT NULL,
        sheet_weight_grams INTEGER CHECK (sheet_weight_grams IS NULL OR sheet_weight_grams > 0),
        source_document TEXT,
        source_sha256 TEXT,
        source_page INTEGER CHECK (source_page IS NULL OR source_page > 0),
        tax_included INTEGER CHECK (tax_included IS NULL OR tax_included IN (0, 1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (material_id, list_key, effective_date)
      );
      CREATE INDEX IF NOT EXISTS idx_material_reference_prices_material_date
        ON material_reference_prices(material_id, effective_date DESC);
    `);

    const insertMaterial = database.prepare(`
      INSERT OR IGNORE INTO materials (
        code, name, specification, unit, stock, min_stock, unit_cost_cents,
        weighted_average_cost_cents, replacement_cost_cents, family, type, color,
        width_mm, height_mm, thickness_mm, thickness_microns
      ) VALUES (?, ?, ?, 'لوح', 0, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?)
    `);
    const findMaterial = database.prepare(`
      SELECT id, name, specification, width_mm, height_mm, thickness_microns
      FROM materials WHERE code = ?
    `);
    const insertPrice = database.prepare(`
      INSERT OR IGNORE INTO material_reference_prices (
        material_id, list_key, grade_1_price_cents, grade_2_price_cents, grade_3_price_cents,
        effective_date, price_unit, sheet_weight_grams, source_document, source_sha256,
        source_page, tax_included
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const item of materialReferencePriceSeed) {
      const existingMaterial = findMaterial.get(item.code);
      if (existingMaterial && (
        existingMaterial.name !== item.name
        || existingMaterial.specification !== item.specification
        || existingMaterial.width_mm !== item.widthMm
        || existingMaterial.height_mm !== item.heightMm
        || existingMaterial.thickness_microns !== item.thicknessMicrons
      )) {
        throw new Error(`Material seed code ${item.code} is already assigned to a different material.`);
      }
      insertMaterial.run(
        item.code,
        item.name,
        item.specification,
        item.family,
        item.type,
        item.color,
        item.widthMm,
        item.heightMm,
        Math.round(item.thicknessMicrons / 1000),
        item.thicknessMicrons,
      );
      const material = findMaterial.get(item.code);
      if (!material) throw new Error(`Material seed ${item.code} was not created.`);
      insertPrice.run(
        material.id,
        item.listKey,
        ...item.gradesCents,
        item.effectiveDate,
        item.priceUnit,
        item.weightGrams,
        item.sourceDocument,
        item.sourceSha256,
        item.sourcePage,
        item.taxIncluded,
      );
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(materialReferencePricesMigration);
  })();
}

export const flexibleMaterialCatalogMigration = '20261206-flexible-material-catalog';

/**
 * Store catalog configuration separately from stock-keeping material rows.
 * Every grade remains a normal `materials` row so existing purchase, issue,
 * reservation, cost, and audit relations keep their stable material IDs.
 */
export function migrateFlexibleMaterialCatalog(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(flexibleMaterialCatalogMigration)) return;

  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS material_catalogs (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'مواد عامة',
        item_kind TEXT NOT NULL DEFAULT 'other' CHECK (item_kind IN ('panel', 'profile', 'consumable', 'other')),
        stock_unit TEXT NOT NULL,
        has_grades INTEGER NOT NULL DEFAULT 0 CHECK (has_grades IN (0, 1)),
        tracks_length INTEGER NOT NULL DEFAULT 0 CHECK (tracks_length IN (0, 1)),
        tracks_width INTEGER NOT NULL DEFAULT 0 CHECK (tracks_width IN (0, 1)),
        tracks_thickness INTEGER NOT NULL DEFAULT 0 CHECK (tracks_thickness IN (0, 1)),
        tracks_color INTEGER NOT NULL DEFAULT 0 CHECK (tracks_color IN (0, 1)),
        tracks_finish INTEGER NOT NULL DEFAULT 0 CHECK (tracks_finish IN (0, 1)),
        dimension_unit TEXT NOT NULL DEFAULT 'mm' CHECK (dimension_unit IN ('mm', 'cm', 'm')),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const materialColumns = new Set(database.prepare('PRAGMA table_info(materials)').all().map((column) => column.name));
    if (!materialColumns.has('catalog_id')) {
      database.exec('ALTER TABLE materials ADD COLUMN catalog_id INTEGER REFERENCES material_catalogs(id)');
    }
    if (!materialColumns.has('grade_label')) database.exec('ALTER TABLE materials ADD COLUMN grade_label TEXT');

    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_material_catalogs_category
        ON material_catalogs(category COLLATE NOCASE, name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_materials_catalog_grade
        ON materials(catalog_id, grade_label COLLATE NOCASE, active);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_materials_catalog_grade_unique
        ON materials(catalog_id, grade_label COLLATE NOCASE)
        WHERE catalog_id IS NOT NULL AND grade_label IS NOT NULL AND active = 1 AND deleted_at IS NULL;
      CREATE TABLE IF NOT EXISTS material_catalog_reference_prices (
        id INTEGER PRIMARY KEY,
        catalog_id INTEGER NOT NULL REFERENCES material_catalogs(id),
        grade_label TEXT NOT NULL,
        list_key TEXT NOT NULL CHECK (list_key IN ('consumer', 'economic', 'glass_alternative')),
        price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
        currency TEXT NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
        price_unit TEXT NOT NULL DEFAULT 'لوح كامل',
        effective_date TEXT NOT NULL,
        source_document TEXT,
        source_sha256 TEXT,
        source_page INTEGER CHECK (source_page IS NULL OR source_page > 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (catalog_id, grade_label COLLATE NOCASE, list_key, effective_date)
      );
      CREATE INDEX IF NOT EXISTS idx_material_catalog_reference_prices
        ON material_catalog_reference_prices(catalog_id, list_key, effective_date DESC);
    `);

    const materials = database.prepare(`
      SELECT id, name, family, unit, type, color, finish, width_mm, height_mm, thickness_mm
      FROM materials WHERE catalog_id IS NULL ORDER BY id
    `).all();
    const createCatalog = database.prepare(`
      INSERT INTO material_catalogs (
        name, category, item_kind, stock_unit, has_grades, tracks_length, tracks_width,
        tracks_thickness, tracks_color, tracks_finish, dimension_unit
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'mm')
    `);
    const attachMaterial = database.prepare('UPDATE materials SET catalog_id = ? WHERE id = ? AND catalog_id IS NULL');
    for (const material of materials) {
      const hasDimensions = material.width_mm != null || material.height_mm != null;
      const itemKind = hasDimensions ? 'panel'
        : /profile|قطاع|ماسورة|قضيب/i.test(`${material.type ?? ''} ${material.name ?? ''}`) ? 'profile'
          : /screw|nail|glue|adhesive|مسمار|مادة لاصقة|لزق/i.test(`${material.type ?? ''} ${material.name ?? ''}`) ? 'consumable'
            : 'other';
      const result = createCatalog.run(
        material.name,
        material.family || 'مواد عامة',
        itemKind,
        material.unit,
        material.height_mm == null ? 0 : 1,
        material.width_mm == null ? 0 : 1,
        material.thickness_mm == null ? 0 : 1,
        material.color == null || material.color === '' ? 0 : 1,
        material.finish == null || material.finish === '' ? 0 : 1,
      );
      attachMaterial.run(Number(result.lastInsertRowid), material.id);
    }

    // Keep the original three-column price history untouched and copy each
    // non-empty grade into the extensible table for the new catalog UI.
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_reference_prices'").get()) {
      const oldPrices = database.prepare(`
        SELECT material.catalog_id, prices.list_key, prices.grade_1_price_cents,
          prices.grade_2_price_cents, prices.grade_3_price_cents, prices.price_unit,
          prices.effective_date, prices.source_document, prices.source_sha256, prices.source_page
        FROM material_reference_prices prices
        JOIN materials material ON material.id = prices.material_id
        WHERE material.catalog_id IS NOT NULL
      `).all();
      const insertPrice = database.prepare(`
        INSERT OR IGNORE INTO material_catalog_reference_prices (
          catalog_id, grade_label, list_key, price_cents, price_unit, effective_date,
          source_document, source_sha256, source_page
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const gradeColumns = [
        ['الدرجة الأولى', 'grade_1_price_cents'],
        ['الدرجة الثانية', 'grade_2_price_cents'],
        ['الدرجة الثالثة', 'grade_3_price_cents'],
      ];
      for (const row of oldPrices) {
        for (const [gradeLabel, column] of gradeColumns) {
          const price = row[column];
          if (price == null) continue;
          insertPrice.run(row.catalog_id, gradeLabel, row.list_key, price, row.price_unit,
            row.effective_date, row.source_document, row.source_sha256, row.source_page);
        }
      }
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(flexibleMaterialCatalogMigration);
  }).immediate();
}

export const materialCategoryTemplatesMigration = '20261206-material-category-templates';

export function migrateMaterialCategoryTemplates(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(materialCategoryTemplatesMigration)) return;

  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS material_categories (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        item_kind TEXT NOT NULL DEFAULT 'other' CHECK (item_kind IN ('panel', 'profile', 'consumable', 'other')),
        stock_unit TEXT NOT NULL DEFAULT 'قطعة',
        has_grades INTEGER NOT NULL DEFAULT 0 CHECK (has_grades IN (0, 1)),
        tracks_length INTEGER NOT NULL DEFAULT 0 CHECK (tracks_length IN (0, 1)),
        tracks_width INTEGER NOT NULL DEFAULT 0 CHECK (tracks_width IN (0, 1)),
        tracks_thickness INTEGER NOT NULL DEFAULT 0 CHECK (tracks_thickness IN (0, 1)),
        tracks_color INTEGER NOT NULL DEFAULT 0 CHECK (tracks_color IN (0, 1)),
        tracks_finish INTEGER NOT NULL DEFAULT 0 CHECK (tracks_finish IN (0, 1)),
        dimension_unit TEXT NOT NULL DEFAULT 'mm' CHECK (dimension_unit IN ('mm', 'cm', 'm')),
        custom_fields_json TEXT NOT NULL DEFAULT '[]',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const catalogColumns = new Set(database.prepare('PRAGMA table_info(material_catalogs)').all().map((column) => column.name));
    if (!catalogColumns.has('category_id')) {
      database.exec('ALTER TABLE material_catalogs ADD COLUMN category_id INTEGER REFERENCES material_categories(id)');
    }
    if (!catalogColumns.has('custom_fields_json')) {
      database.exec("ALTER TABLE material_catalogs ADD COLUMN custom_fields_json TEXT NOT NULL DEFAULT '[]'");
    }
    const materialColumns = new Set(database.prepare('PRAGMA table_info(materials)').all().map((column) => column.name));
    if (!materialColumns.has('custom_attributes_json')) {
      database.exec("ALTER TABLE materials ADD COLUMN custom_attributes_json TEXT NOT NULL DEFAULT '{}'");
    }

    const categories = database.prepare(`
      SELECT trim(category) AS category,
        MIN(id) AS first_catalog_id
      FROM material_catalogs
      WHERE trim(category) <> ''
      GROUP BY trim(category) COLLATE NOCASE
      ORDER BY MIN(id)
    `).all();
    const insertCategory = database.prepare(`
      INSERT OR IGNORE INTO material_categories (
        name, item_kind, stock_unit, has_grades, tracks_length, tracks_width,
        tracks_thickness, tracks_color, tracks_finish, dimension_unit
      )
      SELECT trim(category), item_kind, stock_unit, has_grades, tracks_length, tracks_width,
        tracks_thickness, tracks_color, tracks_finish, dimension_unit
      FROM material_catalogs WHERE id = ?
    `);
    const linkCatalogs = database.prepare(`
      UPDATE material_catalogs SET category_id = (
        SELECT id FROM material_categories WHERE name = trim(material_catalogs.category) COLLATE NOCASE
      ) WHERE category_id IS NULL
    `);
    for (const category of categories) insertCategory.run(category.first_catalog_id);
    linkCatalogs.run();
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(materialCategoryTemplatesMigration);
  }).immediate();
}

export const warehouseSchemaFreezeMigration = '20261202-warehouse-schema-freeze';

/**
 * Freeze every warehouse column that used to be created lazily on first request
 * into a registered migration, and add the catalog identity indexes. Existing
 * values are preserved; new columns are additive with safe defaults.
 */
export function migrateWarehouseSchemaFreeze(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(warehouseSchemaFreezeMigration)) return;
  database.transaction(() => {
    const addColumn = (table, column, declaration) => {
      const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((item) => item.name));
      if (!columns.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    };

    addColumn('secondary_warehouse_offcuts', 'is_scrap', 'INTEGER NOT NULL DEFAULT 0 CHECK (is_scrap IN (0, 1))');
    addColumn('secondary_warehouse_offcuts', 'client_id', 'INTEGER REFERENCES clients(id)');
    addColumn('secondary_warehouse_offcuts', 'is_customer_owned', 'INTEGER NOT NULL DEFAULT 0 CHECK (is_customer_owned IN (0, 1))');
    addColumn('secondary_warehouse_offcuts', 'location', 'TEXT');
    addColumn('secondary_warehouse_offcuts', 'finish', 'TEXT');

    addColumn('materials', 'is_customer_owned', 'INTEGER NOT NULL DEFAULT 0 CHECK (is_customer_owned IN (0, 1))');
    addColumn('materials', 'client_id', 'INTEGER REFERENCES clients(id)');
    addColumn('materials', 'weighted_average_cost_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (weighted_average_cost_cents >= 0)');
    addColumn('materials', 'replacement_cost_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (replacement_cost_cents >= 0)');

    // Backfill new cost columns from the historical unit cost exactly once.
    database.exec(`
      UPDATE materials SET weighted_average_cost_cents = unit_cost_cents
      WHERE COALESCE(weighted_average_cost_cents, 0) = 0 AND COALESCE(unit_cost_cents, 0) > 0;
      UPDATE materials SET replacement_cost_cents = unit_cost_cents
      WHERE COALESCE(replacement_cost_cents, 0) = 0 AND COALESCE(unit_cost_cents, 0) > 0;
      UPDATE materials SET sku = NULL WHERE sku IS NOT NULL AND trim(sku) = '';
      UPDATE materials SET barcode = NULL WHERE barcode IS NOT NULL AND trim(barcode) = '';
    `);

    // Scope of uniqueness: a filled SKU/barcode identifies one active catalog
    // row. Blank values stay unspecified until reviewed, and a duplicate legacy
    // value does not abort the upgrade: the unique index is added only when the
    // existing data allows it, otherwise a lookup index plus the conflict report
    // keep the ambiguity visible instead of silently guessing.
    const hasColumn = (column) => database.prepare('PRAGMA table_info(materials)').all().some((item) => item.name === column);
    for (const [column, indexName, lookupName] of [
      ['sku', 'idx_materials_sku_unique', 'idx_materials_sku_lookup'],
      ['barcode', 'idx_materials_barcode_unique', 'idx_materials_barcode_lookup'],
    ]) {
      if (!hasColumn(column)) continue;
      const duplicates = database.prepare(`
        SELECT lower(trim(${column})) AS value, COUNT(*) AS count
        FROM materials
        WHERE ${column} IS NOT NULL AND trim(${column}) <> ''
        GROUP BY lower(trim(${column})) HAVING COUNT(*) > 1
      `).all();
      if (duplicates.length === 0) {
        database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName}
          ON materials(${column} COLLATE NOCASE)
          WHERE ${column} IS NOT NULL AND trim(${column}) <> ''`);
      } else {
        console.warn('%s uniqueness skipped: %d duplicate %s value(s) need review.', column, duplicates.length, column);
        database.exec(`CREATE INDEX IF NOT EXISTS ${lookupName}
          ON materials(${column} COLLATE NOCASE)
          WHERE ${column} IS NOT NULL AND trim(${column}) <> ''`);
      }
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(warehouseSchemaFreezeMigration);
  })();
}

export const quotationCutSnapshotsMigration = '20261202-quotation-cut-snapshots';

// Frozen cut-plan estimates per quotation: the full inputs the preview used,
// the plan it produced, the algorithm version, and the price/stock fingerprints
// that approval re-checks against live catalog and availability.
export function migrateQuotationCutSnapshots(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(quotationCutSnapshotsMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS quotation_cut_snapshots (
        id INTEGER PRIMARY KEY,
        quotation_id INTEGER NOT NULL REFERENCES product_quotations(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('estimate', 'approval')),
        algorithm_version TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        price_fingerprint TEXT NOT NULL,
        stock_fingerprint TEXT NOT NULL,
        stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
        stale_details_json TEXT,
        override_reason TEXT,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (quotation_id, version_number)
      );
      CREATE INDEX IF NOT EXISTS idx_quotation_cut_snapshots_quote
        ON quotation_cut_snapshots(quotation_id, version_number DESC);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(quotationCutSnapshotsMigration);
  })();
}

export const workshopCostCloseoutMetricsMigration = '20261203-workshop-cost-closeout-metrics';

export function migrateWorkshopCostCloseoutMetrics(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(workshopCostCloseoutMetricsMigration)) return;
  database.transaction(() => {
    const columns = new Set(database.prepare('PRAGMA table_info(product_quotations)').all().map((column) => column.name));
    if (!columns.has('estimate_started_at')) database.exec('ALTER TABLE product_quotations ADD COLUMN estimate_started_at TEXT');
    database.exec(`CREATE INDEX IF NOT EXISTS idx_product_quotations_estimate_started
      ON product_quotations(estimate_started_at) WHERE estimate_started_at IS NOT NULL`);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(workshopCostCloseoutMetricsMigration);
  })();
}

export const quotationIssueDocumentsMigration = '20261203-quotation-issue-documents';

/**
 * R5: approving a quotation can issue the sales invoice and the workshop order
 * in one transaction. The new journey stays OFF until finance reconciles the
 * tax mapping and turns the setting on; legacy orders keep invoicing on
 * delivery and are marked explicitly so they are never invoiced twice.
 */
export function migrateQuotationIssueDocuments(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(quotationIssueDocumentsMigration)) return;
  database.transaction(() => {
    const addColumn = (table, column, declaration) => {
      const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((item) => item.name));
      if (!columns.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    };

    addColumn('workshop_orders', 'billing_mode',
      "TEXT NOT NULL DEFAULT 'legacy_delivery' CHECK (billing_mode IN ('legacy_delivery', 'approval_issue'))");
    addColumn('invoices', 'quotation_id', 'INTEGER REFERENCES product_quotations(id)');
    addColumn('product_quotations', 'sales_tax_rate_bps',
      'INTEGER NOT NULL DEFAULT 0 CHECK (sales_tax_rate_bps >= 0 AND sales_tax_rate_bps <= 10000)');
    addColumn('product_quotations', 'gross_total_cents', 'INTEGER');
    database.exec(`
      UPDATE product_quotations
      SET gross_total_cents = COALESCE(net_sale_price_cents, 0) + COALESCE(tax_cents, 0)
      WHERE gross_total_cents IS NULL;
    `);

    // One invoice and one order per quotation, but only when the existing data
    // can satisfy uniqueness: a legacy duplicate stays visible instead of
    // aborting the upgrade.
    const uniqueProblems = (query) => database.prepare(query).all();
    const orderDuplicates = uniqueProblems(`
      SELECT quotation_id, COUNT(*) AS count FROM workshop_orders
      WHERE quotation_id IS NOT NULL AND deleted_at IS NULL
      GROUP BY quotation_id HAVING COUNT(*) > 1`);
    if (orderDuplicates.length === 0) {
      database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workshop_orders_quotation_unique
        ON workshop_orders(quotation_id)
        WHERE quotation_id IS NOT NULL AND deleted_at IS NULL`);
    } else {
      console.warn('quotation/order uniqueness skipped: %d quotation(s) already have several orders.', orderDuplicates.length);
    }
    const invoiceDuplicates = uniqueProblems(`
      SELECT workshop_order_id, COUNT(*) AS count FROM invoices
      WHERE workshop_order_id IS NOT NULL AND kind = 'sales' AND deleted_at IS NULL
      GROUP BY workshop_order_id HAVING COUNT(*) > 1`);
    if (invoiceDuplicates.length === 0) {
      database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_order_sales_unique
        ON invoices(workshop_order_id)
        WHERE workshop_order_id IS NOT NULL AND kind = 'sales' AND deleted_at IS NULL`);
    } else {
      console.warn('sales-invoice uniqueness skipped: %d order(s) already have several invoices.', invoiceDuplicates.length);
    }

    database.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('quotation_issue_documents', '0')").run();
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(quotationIssueDocumentsMigration);
  })();
}

export const quotationApprovalIssuesDocumentsDefaultMigration = '20261205-quotation-approval-issues-documents-default';

/** Enable the current quotation journey while preserving legacy delivery billing on existing orders. */
export function migrateQuotationApprovalIssuesDocumentsDefault(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(quotationApprovalIssuesDocumentsDefaultMigration)) return;
  database.transaction(() => {
    database.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('quotation_issue_documents', '1')").run();
    database.prepare(`UPDATE settings SET value = '1', updated_at = CURRENT_TIMESTAMP
      WHERE key = 'quotation_issue_documents' AND value = '0'`).run();
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(quotationApprovalIssuesDocumentsDefaultMigration);
  })();
}

export function initializeDatabase({ database = db, initialAdminPassword = env.initialAdminPassword } = {}) {
  const schema = readFileSync(schemaPath, 'utf8');
  let adminCreated = false;

  // Rebuild an existing users table before the main transaction so SQLite can
  // safely preserve every table that references users(id).
  migrateRepUserProfiles(database);
  migrateFinanceAccountRoles(database);
  migrateUnifiedUserRoles(database);

  const initialize = database.transaction(() => {
    database.exec(schema);
    // On a fresh database the users table only exists after the schema ran, so
    // record the unified-role migration here as well: the CHECK already matches
    // and no rebuild is needed, but the version must be recorded exactly like it
    // is for an upgraded database, otherwise a restored copy of this database
    // would look like it carries an unknown migration.
    migrateUnifiedUserRoles(database);
    migrateRepUserProfiles(database);
    migrateFinanceAccountRoles(database);
    migrateAccountLoginProtection(database);
    migrateAuthenticationSessions(database);
    migrateOptionalOffcutMaterial(database);
    migrateClientMachineDeployments(database);
    migrateWarehouseLifecycle(database);
    migrateWholeUnitMainWarehouse(database);
    migrateFinanceLifecycle(database);
    migrateFinanceSettlementIdempotency(database);
    migrateWorkshopServiceExpenseActuals(database);
    migrateAccountingLedger(database);
    migrateOperationalLedgerConfiguration(database);
    migrateQuotationSalesInvoiceLines(database);
    migrateMonthlyBusinessTargets(database);
    migrateV2FeatureParity(database);
    migrateRepVisitIngestion(database);
    migrateRepSupervisorRadar(database);
    migrateCairoTimezone(database);
    migrateMachineGeofenceAndBreadcrumbs(database);
    migrateTrackingIdentity(database);
    migrateMachineUpdatedAt(database);
    migrateMachineVerificationAndCorrections(database);
    migrateMachineLocationConfirmationReview(database);
    migrateMachineCorrectionRenameRecovery(database);
    migrateRepNativeSupportWorkflows(database);
    migrateApkReleaseTargetVersion(database);
    migrateRepLocationExceptionRequests(database);
    migrateRepAutomaticDiagnostics(database);
    migrateRepDeviceInstallations(database);
    migrateGpsRetentionIndex(database);
    migrateStaffPayrollRules(database);
    migrateRepVisitMachineCondition(database);
    migrateMaintenanceOrderRepresentatives(database);
    migrateRepVisitPhotoCollections(database);
    migrateNativeAttendance(database);
    migrateAttendanceAdminClockOutNote(database);
    migrateAttendanceClockLocations(database);
    migrateAttendanceBiometricConfirmation(database);
    migrateRepAttendanceSync(database);
    migrateAttendanceOvertimeRequests(database);
    migrateClientProfileCrud(database);
    migrateUserEmployeeLinks(database);
    migrateUserEmployeeProfileSync(database);
    migrateMaintenanceTripFolders(database);
    migrateMaintenanceOrderDeletion(database);
    migrateMaintenanceCardDeletion(database);
    migrateMaintenanceMachineDecommission(database);
    migrateMaintenanceUnmatchedFolderDeletion(database);
    migrateMaintenanceCardMultiReasons(database);
    migrateStructuredMaintenanceLines(database);
    migrateMaintenanceInspectionDetails(database);
    migrateMaintenanceCardFollowUps(database);
    migrateMaintenancePhotoRotations(database);
    migrateMaintenancePhysicalPhotoRotations(database);
    migrateDurableOperationsEvents(database);
    migrateOperationsPublicationIdentity(database);
    migrateUserNotifications(database);
    migrateRepMachineWorkLeases(database);
    migrateTestMockPurgeRecovery(database);
    migrateMachineMaintenanceNotes(database);
    migrateMachineNotesHistory(database);
    migrateMaintenanceUnmatchedFolderDuplicates(database);
    migrateOrderArchiveMonths(database);
    migrateMaintenanceCardPhotoReviews(database);
    migrateMaintenanceRepPhotoEdits(database);
    migrateTransactionalEventOutbox(database);
    migrateN8nEventDeliveries(database);
    migrateMachineTimestampMetadata(database);
    migrateNativeDeviceSessions(database);
    migrateWorkshopJobCostingProductionSystem(database);
    migrateWorkshopProductionReadinessMarker(database);
    migrateWorkshopProductionPreparations(database);
    migrateProcurementAndReceiptMatching(database);
    migrateCostValuationAndOverheadRates(database);
    migrateMaterialsCatalogFields(database);
    migrateWarehouseSchemaFreeze(database);
    migrateMaterialReferencePrices(database);
    migrateFlexibleMaterialCatalog(database);
    migrateMaterialCategoryTemplates(database);
    migrateQuotationCutSnapshots(database);
    migrateWorkshopCostCloseoutMetrics(database);
    migrateQuotationIssueDocuments(database);
    migrateQuotationApprovalIssuesDocumentsDefault(database);
    migrateAccountingPeriods(database);
    migrateAccountingPeriodControls(database);
    migrateInventoryReturnKind(database);
    migratePayrollDisbursementColumns(database);
    migrateWorkshopExecutionEvidence(database);
    migrateWorkshopMaterialIssueOperations(database);
    migrateWorkshopOffcutEngineering(database);
    migrateWorkshopJobTemplates(database);
    migrateWorkshopCostingCalculator(database);
    migrateWorkshopInventoryModes(database);
    migratePayrollAdvanceSettlement(database);
    migrateRepCustodyOperations(database);
    migrateMaintenanceCardArchiving(database);
    migrateCibPublicSites(database);
    migrateRepVisitInspectionDetails(database);
    migrateSyncReasonCatalogSnapshots(database);

    const hasUsers = database.prepare('SELECT 1 FROM users LIMIT 1').get();

    // Keep explicit unattended bootstrap available, but leave a fresh install empty by default
    // so the first administrator is created through the one-time setup screen.
    if (!hasUsers && initialAdminPassword) {
      if (typeof initialAdminPassword !== 'string' || initialAdminPassword.length < 4
          || Buffer.byteLength(initialAdminPassword, 'utf8') > 72) {
        throw new Error('MADAR_INITIAL_ADMIN_PASSWORD must contain at least 4 characters and no more than 72 UTF-8 bytes.');
      }
      database.prepare(`
        INSERT INTO users (username, password_hash, full_name, role)
        VALUES (?, ?, ?, ?)
      `).run('admin', bcrypt.hashSync(initialAdminPassword, 12), 'System Administrator', 'admin');
      const admin = database.prepare("SELECT id, full_name, role, active, deleted_at, created_at FROM users WHERE username = 'admin'").get();
      syncEmployeeForUser(database, admin);
      adminCreated = true;
    }

    const insertSetting = database.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO NOTHING
    `);
    for (const setting of defaultSettings) insertSetting.run(...setting);
  });

  initialize();
  // This rebuild must run outside the initialization transaction: SQLite ignores
  // PRAGMA foreign_keys changes while a transaction is active.
  migrateAttendanceCancellation(database);
  migrateAttendanceRevocation(database);
  cleanupOrphanedForeignKeyRecords(database);
  const setupRequired = database
    .prepare('SELECT COUNT(*) AS count FROM users WHERE deleted_at IS NULL')
    .get().count === 0;
  return { adminCreated, setupRequired };
}

export function migrateMonthlyBusinessTargets(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(monthlyBusinessTargetsMigration)) return;
  database.transaction(() => {
    database.exec(`CREATE TABLE IF NOT EXISTS monthly_business_targets (
      id INTEGER PRIMARY KEY,
      effective_month TEXT NOT NULL CHECK (effective_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
      sales_target_cents INTEGER CHECK (sales_target_cents IS NULL OR sales_target_cents >= 0),
      fixed_expense_budget_cents INTEGER CHECK (fixed_expense_budget_cents IS NULL OR fixed_expense_budget_cents >= 0),
      notes TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (sales_target_cents IS NOT NULL OR fixed_expense_budget_cents IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_monthly_business_targets_effective
      ON monthly_business_targets(effective_month DESC, id DESC);`);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(monthlyBusinessTargetsMigration);
  })();
}

export const accountingPeriodsMigration = '20261202-accounting-periods';

// P6 period control: one reference period per YYYY-MM; writes to a closed period are rejected.
export function migrateAccountingPeriods(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(accountingPeriodsMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS accounting_periods (
        id INTEGER PRIMARY KEY,
        year_month TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
        closed_at TEXT,
        closed_by INTEGER REFERENCES users(id),
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(accountingPeriodsMigration);
  })();
}

export const inventoryReturnKindMigration = '20261202-inventory-return-kind';

// Recovery: earlier whole-unit rebuild dropped 'return' from inventory_movements.kind,
// breaking returnMaterial/consumable returns. Rebuild preserving all rows + unit_cost_cents.
export function migrateInventoryReturnKind(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(inventoryReturnKindMigration)) return;
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='inventory_movements'").get();
  if (table && table.sql.includes("'return'")) {
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(inventoryReturnKindMigration);
    return;
  }
  database.transaction(() => {
    const cols = database.prepare('PRAGMA table_info(inventory_movements)').all().map((c) => c.name);
    const hasUnitCost = cols.includes('unit_cost_cents');
    database.exec(`
      CREATE TABLE inventory_movements_rebuild (
        id INTEGER PRIMARY KEY,
        material_id INTEGER REFERENCES materials(id),
        offcut_id INTEGER REFERENCES secondary_warehouse_offcuts(id),
        kind TEXT NOT NULL CHECK (kind IN ('purchase', 'issue', 'offcut_return', 'scrap_sale', 'variance_gain', 'variance_loss', 'return')),
        quantity REAL NOT NULL CHECK (quantity > 0),
        warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
        reference TEXT,
        source_type TEXT CHECK (source_type IN ('workshop_order', 'maintenance_custody', 'manual', 'stock_count')),
        source_id INTEGER,
        notes TEXT,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        unit_cost_cents INTEGER DEFAULT NULL,
        CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
      );
      INSERT INTO inventory_movements_rebuild (
        id, material_id, offcut_id, kind, quantity, warehouse, reference,
        source_type, source_id, notes, created_by, created_at${hasUnitCost ? ', unit_cost_cents' : ''}
      )
      SELECT id, material_id, offcut_id, kind, quantity, warehouse, reference,
        source_type, source_id, notes, created_by, created_at${hasUnitCost ? ', unit_cost_cents' : ''}
      FROM inventory_movements;
      DROP TABLE inventory_movements;
      ALTER TABLE inventory_movements_rebuild RENAME TO inventory_movements;
      CREATE INDEX IF NOT EXISTS idx_inventory_movements_material_created ON inventory_movements(material_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_inventory_movements_offcut_created ON inventory_movements(offcut_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_inventory_movements_source ON inventory_movements(source_type, source_id, created_at);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(inventoryReturnKindMigration);
  })();
}

export const payrollDisbursementColumnsMigration = '20261202-payroll-disbursement-columns';

// Additive: payroll disbursement markers (separate event after accrual) and advance settlement.
// Kept as its own registered migration so databases that already recorded
// 20261202-accounting-periods still receive the columns.
export function migratePayrollDisbursementColumns(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(payrollDisbursementColumnsMigration)) return;
    const payrollCols = new Set(database.prepare('PRAGMA table_info(payroll_runs)').all().map((c) => c.name));
    if (!payrollCols.has('disbursed_at')) database.exec('ALTER TABLE payroll_runs ADD COLUMN disbursed_at TEXT');
    if (!payrollCols.has('disbursed_treasury_entry_id')) {
      database.exec('ALTER TABLE payroll_runs ADD COLUMN disbursed_treasury_entry_id INTEGER');
    }
    const advanceCols = new Set(database.prepare('PRAGMA table_info(employee_salary_advances)').all().map((c) => c.name));
    if (!advanceCols.has('settled_at')) database.exec('ALTER TABLE employee_salary_advances ADD COLUMN settled_at TEXT');
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(payrollDisbursementColumnsMigration);
  })();
}

export const workshopExecutionEvidenceMigration = '20261203-workshop-execution-evidence';

export function migrateWorkshopExecutionEvidence(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(workshopExecutionEvidenceMigration)) return;
    const movementColumns = new Set(database.prepare('PRAGMA table_info(inventory_movements)').all().map((column) => column.name));
    if (!movementColumns.has('design_file_id')) {
      database.exec('ALTER TABLE inventory_movements ADD COLUMN design_file_id INTEGER REFERENCES workshop_design_files(id)');
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS goods_receipt_operations (
        operation_id TEXT PRIMARY KEY,
        actor_id INTEGER REFERENCES users(id),
        payload_sha256 TEXT NOT NULL,
        goods_receipt_id INTEGER NOT NULL UNIQUE REFERENCES goods_receipts(id),
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS inventory_reservation_operations (
        operation_id TEXT PRIMARY KEY,
        actor_id INTEGER REFERENCES users(id),
        payload_sha256 TEXT NOT NULL,
        reservation_id INTEGER NOT NULL UNIQUE REFERENCES inventory_reservations(id),
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(workshopExecutionEvidenceMigration);
  })();
}

export const workshopMaterialIssueOperationsMigration = '20261203-workshop-material-issue-operations';

export function migrateWorkshopMaterialIssueOperations(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(workshopMaterialIssueOperationsMigration)) return;
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS inventory_issue_operations (
        operation_id TEXT PRIMARY KEY,
        actor_id INTEGER REFERENCES users(id),
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        response_json TEXT NOT NULL CHECK (json_valid(response_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_inventory_issue_operations_created
        ON inventory_issue_operations(created_at, operation_id);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)')
      .run(workshopMaterialIssueOperationsMigration);
  }).immediate();
}

export const workshopOffcutEngineeringMigration = '20261203-workshop-offcut-engineering';

/** Add structured identity and reservation links without trusting legacy zero values or dimensions. */
export function migrateWorkshopOffcutEngineering(database) {
  if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
    .get(workshopOffcutEngineeringMigration)) return;
  database.transaction(() => {
    const addColumn = (table, column, declaration) => {
      const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((entry) => entry.name));
      if (!columns.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    };
    addColumn('secondary_warehouse_offcuts', 'tag_code', 'TEXT');
    addColumn('secondary_warehouse_offcuts', 'material_kind', "TEXT NOT NULL DEFAULT 'unknown' CHECK (material_kind IN ('sheet', 'profile', 'unknown'))");
    addColumn('secondary_warehouse_offcuts', 'length_mm', 'INTEGER CHECK (length_mm IS NULL OR length_mm > 0)');
    addColumn('secondary_warehouse_offcuts', 'width_mm', 'INTEGER CHECK (width_mm IS NULL OR width_mm > 0)');
    addColumn('secondary_warehouse_offcuts', 'section_width_mm', 'INTEGER CHECK (section_width_mm IS NULL OR section_width_mm > 0)');
    addColumn('secondary_warehouse_offcuts', 'section_height_mm', 'INTEGER CHECK (section_height_mm IS NULL OR section_height_mm > 0)');
    addColumn('secondary_warehouse_offcuts', 'thickness_microns', 'INTEGER CHECK (thickness_microns IS NULL OR thickness_microns >= 0)');
    addColumn('secondary_warehouse_offcuts', 'color', 'TEXT');
    addColumn('secondary_warehouse_offcuts', 'valuation_status', "TEXT NOT NULL DEFAULT 'review_required' CHECK (valuation_status IN ('documented', 'review_required'))");
    addColumn('secondary_warehouse_offcuts', 'valuation_reason', 'TEXT');
    addColumn('secondary_warehouse_offcuts', 'parent_offcut_id', 'INTEGER REFERENCES secondary_warehouse_offcuts(id)');
    addColumn('secondary_warehouse_offcuts', 'source_design_file_id', 'INTEGER REFERENCES workshop_design_files(id)');
    addColumn('secondary_warehouse_offcuts', 'source_cut_snapshot_id', 'INTEGER REFERENCES quotation_cut_snapshots(id)');
    addColumn('inventory_reservations', 'design_file_id', 'INTEGER REFERENCES workshop_design_files(id)');
    addColumn('inventory_reservations', 'cut_snapshot_id', 'INTEGER REFERENCES quotation_cut_snapshots(id)');
    addColumn('workshop_production_preparations', 'cut_snapshot_id', 'INTEGER REFERENCES quotation_cut_snapshots(id)');
    database.exec(`
      UPDATE secondary_warehouse_offcuts
      SET tag_code = 'OFFCUT-' || id, valuation_status = 'review_required'
      WHERE tag_code IS NULL OR trim(tag_code) = '';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_secondary_offcuts_tag_code
        ON secondary_warehouse_offcuts(tag_code) WHERE tag_code IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_secondary_offcuts_match
        ON secondary_warehouse_offcuts(material_id, material_kind, valuation_status, status, is_scrap);

      CREATE TABLE IF NOT EXISTS workshop_production_offcut_requirements (
        order_id INTEGER NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
        offcut_id INTEGER NOT NULL REFERENCES secondary_warehouse_offcuts(id),
        reservation_id INTEGER NOT NULL UNIQUE REFERENCES inventory_reservations(id),
        design_file_id INTEGER NOT NULL REFERENCES workshop_design_files(id),
        cut_snapshot_id INTEGER NOT NULL REFERENCES quotation_cut_snapshots(id),
        required_quantity REAL NOT NULL CHECK (required_quantity > 0),
        PRIMARY KEY (order_id, offcut_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workshop_prep_offcut_snapshot
        ON workshop_production_offcut_requirements(cut_snapshot_id, order_id);

      CREATE TABLE IF NOT EXISTS workshop_cut_return_operations (
        operation_id TEXT PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES workshop_orders(id) ON DELETE CASCADE,
        cut_snapshot_id INTEGER NOT NULL REFERENCES quotation_cut_snapshots(id),
        source_offcut_id INTEGER NOT NULL REFERENCES secondary_warehouse_offcuts(id),
        payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
        response_json TEXT NOT NULL CHECK (json_valid(response_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (order_id, cut_snapshot_id, source_offcut_id)
      );
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(workshopOffcutEngineeringMigration);
  }).immediate();
}

export const accountingPeriodControlsMigration = '20261202-accounting-period-controls';

// Period lifecycle history + database-level balance guard for journal headers.
export function migrateAccountingPeriodControls(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(accountingPeriodControlsMigration)) return;
    database.exec(`
      CREATE TABLE IF NOT EXISTS accounting_period_events (
        id INTEGER PRIMARY KEY,
        year_month TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('open', 'close', 'reopen')),
        actor_id INTEGER REFERENCES users(id),
        reason TEXT,
        occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_accounting_period_events_month
        ON accounting_period_events(year_month, id);
      CREATE INDEX IF NOT EXISTS idx_accounting_period_events_actor
        ON accounting_period_events(actor_id, occurred_at);

      CREATE TRIGGER IF NOT EXISTS trg_journal_entries_balanced_insert
      BEFORE INSERT ON journal_entries
      WHEN NEW.total_debit_cents <> NEW.total_credit_cents OR NEW.total_debit_cents <= 0
      BEGIN SELECT RAISE(ABORT, 'Journal entry header is not balanced.'); END;

      CREATE TRIGGER IF NOT EXISTS trg_journal_entries_balanced_update
      BEFORE UPDATE OF total_debit_cents, total_credit_cents ON journal_entries
      WHEN NEW.total_debit_cents <> NEW.total_credit_cents OR NEW.total_debit_cents <= 0
      BEGIN SELECT RAISE(ABORT, 'Journal entry header is not balanced.'); END;
    `);
    // Backfill the opening state for periods that predate the event log.
    const known = database.prepare(`
      SELECT period.year_month, period.status, period.closed_at, period.closed_by
      FROM accounting_periods period
      WHERE NOT EXISTS (SELECT 1 FROM accounting_period_events event WHERE event.year_month = period.year_month)
    `).all();
    const insertEvent = database.prepare(`INSERT INTO accounting_period_events
      (year_month, action, actor_id, reason, occurred_at) VALUES (?, 'open', NULL, ?, ?)`);
    for (const period of known) {
      insertEvent.run(period.year_month, 'backfilled open state', period.created_at ?? new Date().toISOString());
      if (period.status === 'closed') {
        database.prepare(`INSERT INTO accounting_period_events (year_month, action, actor_id, reason, occurred_at)
          VALUES (?, 'close', ?, 'backfilled close state', ?)`)
          .run(period.year_month, period.closed_by ?? null, period.closed_at ?? new Date().toISOString());
      }
    }
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(accountingPeriodControlsMigration);
  })();
}

export const payrollAdvanceSettlementMigration = '20261202-payroll-advance-settlement';

// Binds each deducted salary advance to the payroll line that deducted it, so a
// disbursement settles exactly those advances (never an employee outside the run),
// and enforces that a payout points at a real, single treasury entry.
export function migratePayrollAdvanceSettlement(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(payrollAdvanceSettlementMigration)) return;

    const runColumns = new Set(database.prepare('PRAGMA table_info(payroll_runs)').all().map((c) => c.name));
    if (!runColumns.has('reconciled_at')) database.exec('ALTER TABLE payroll_runs ADD COLUMN reconciled_at TEXT');
    if (!runColumns.has('reconciled_by')) database.exec('ALTER TABLE payroll_runs ADD COLUMN reconciled_by INTEGER REFERENCES users(id)');
    if (!runColumns.has('reconcile_reason')) database.exec('ALTER TABLE payroll_runs ADD COLUMN reconcile_reason TEXT');

    database.exec(`
      CREATE TABLE IF NOT EXISTS payroll_line_advances (
        id INTEGER PRIMARY KEY,
        payroll_run_id INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
        payroll_line_id INTEGER NOT NULL REFERENCES payroll_lines(id) ON DELETE CASCADE,
        advance_id INTEGER NOT NULL REFERENCES employee_salary_advances(id),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (advance_id),
        UNIQUE (payroll_line_id, advance_id)
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_line_advances_run
        ON payroll_line_advances(payroll_run_id);
      CREATE INDEX IF NOT EXISTS idx_payroll_line_advances_line
        ON payroll_line_advances(payroll_line_id);
    `);

    // Only an advance that is bound to an approved line may be marked settled.
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_advance_settled_requires_line
      BEFORE UPDATE OF settled_at ON employee_salary_advances
      WHEN NEW.settled_at IS NOT NULL AND OLD.settled_at IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'A salary advance can only be settled through an approved payroll line.')
        WHERE NOT EXISTS (SELECT 1 FROM payroll_line_advances link WHERE link.advance_id = OLD.id);
      END;
    `);

    // A payout must reference an existing treasury entry for this run.
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_payroll_runs_disbursed_link_insert
      BEFORE INSERT ON payroll_runs
      WHEN NEW.disbursed_treasury_entry_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'Payroll disbursement must reference an existing treasury entry.')
        WHERE NOT EXISTS (SELECT 1 FROM treasury_entries WHERE id = NEW.disbursed_treasury_entry_id);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_payroll_runs_disbursed_link_update
      BEFORE UPDATE OF disbursed_treasury_entry_id ON payroll_runs
      WHEN NEW.disbursed_treasury_entry_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'Payroll disbursement must reference an existing treasury entry.')
        WHERE NOT EXISTS (SELECT 1 FROM treasury_entries WHERE id = NEW.disbursed_treasury_entry_id);
        SELECT RAISE(ABORT, 'Payroll disbursement treasury entry does not belong to this run.')
        WHERE EXISTS (
          SELECT 1 FROM treasury_entries
          WHERE id = NEW.disbursed_treasury_entry_id AND reference <> 'Payroll ' || NEW.month_year
        );
      END;
    `);

    // Uniqueness is created only after proving the historical data allows it.
    const duplicates = database.prepare(`SELECT disbursed_treasury_entry_id, COUNT(*) c FROM payroll_runs
      WHERE disbursed_treasury_entry_id IS NOT NULL
      GROUP BY disbursed_treasury_entry_id HAVING COUNT(*) > 1`).all();
    const dangling = database.prepare(`SELECT run.id FROM payroll_runs run
      LEFT JOIN treasury_entries entry ON entry.id = run.disbursed_treasury_entry_id
      WHERE run.disbursed_treasury_entry_id IS NOT NULL AND entry.id IS NULL`).all();
    if (duplicates.length === 0 && dangling.length === 0) {
      database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_disbursed_entry
        ON payroll_runs(disbursed_treasury_entry_id)
        WHERE disbursed_treasury_entry_id IS NOT NULL;`);
    } else {
      console.warn('payroll disbursement link uniqueness skipped: duplicates=%d dangling=%d',
        duplicates.length, dangling.length);
      database.exec('CREATE INDEX IF NOT EXISTS idx_payroll_runs_disbursed_entry_lookup ON payroll_runs(disbursed_treasury_entry_id);');
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(payrollAdvanceSettlementMigration);
  })();
}

export const repCustodyOperationsMigration = '20261203-rep-custody-operations';

export function migrateRepCustodyOperations(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repCustodyOperationsMigration)) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_custody_operations (
        operation_id TEXT PRIMARY KEY,
        rep_user_id INTEGER NOT NULL REFERENCES users(id),
        action TEXT NOT NULL CHECK (action IN ('consume', 'return')),
        payload_sha256 TEXT NOT NULL,
        order_id INTEGER NOT NULL REFERENCES maintenance_orders(id),
        card_id INTEGER REFERENCES maintenance_cards(id),
        material_id INTEGER NOT NULL REFERENCES materials(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        quantity REAL NOT NULL CHECK (quantity > 0),
        movement_id INTEGER REFERENCES inventory_movements(id),
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_rep_custody_operations_balance
        ON rep_custody_operations(rep_user_id, order_id, card_id, material_id, action);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repCustodyOperationsMigration);
  })();
}

export const maintenanceCardArchivingMigration = '20261203-maintenance-card-archiving';

export function migrateMaintenanceCardArchiving(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(maintenanceCardArchivingMigration)) return;

    const columns = database.prepare('PRAGMA table_info(maintenance_cards)').all().map((column) => column.name);
    if (!columns.includes('archived_at')) {
      database.exec('ALTER TABLE maintenance_cards ADD COLUMN archived_at TEXT');
    }
    if (!columns.includes('archived_by')) {
      database.exec('ALTER TABLE maintenance_cards ADD COLUMN archived_by INTEGER REFERENCES users(id)');
    }
    database.exec(`CREATE INDEX IF NOT EXISTS idx_maintenance_cards_archived
      ON maintenance_cards(archived_at, order_id) WHERE deleted_at IS NULL`);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(maintenanceCardArchivingMigration);
  })();
}

export const cibPublicSitesMigration = '20261203-cib-public-sites';

export function migrateCibPublicSites(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(cibPublicSitesMigration)) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS cib_public_sites (
        id INTEGER PRIMARY KEY,
        external_id TEXT,
        source TEXT NOT NULL DEFAULT 'cib_official',
        site_type TEXT NOT NULL DEFAULT 'atm' CHECK (site_type IN ('atm', 'branch')),
        name_ar TEXT NOT NULL,
        name_en TEXT,
        governorate TEXT,
        address TEXT,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        verified_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cib_public_sites_external
        ON cib_public_sites(source, external_id) WHERE external_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cib_public_sites_coords
        ON cib_public_sites(name_ar, latitude, longitude);
      CREATE TABLE IF NOT EXISTS cib_site_machine_links (
        id INTEGER PRIMARY KEY,
        site_id INTEGER NOT NULL REFERENCES cib_public_sites(id) ON DELETE CASCADE,
        machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        match_method TEXT NOT NULL DEFAULT 'manual' CHECK (match_method IN ('external_id', 'suggested_accepted', 'manual')),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(site_id, machine_id)
      );
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(cibPublicSitesMigration);
  })();
}

export const workshopJobTemplatesMigration = '20261205-workshop-job-templates';

export function migrateWorkshopJobTemplates(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(workshopJobTemplatesMigration)) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS workshop_job_templates (
        id INTEGER PRIMARY KEY,
        template_code TEXT NOT NULL,
        version_number INTEGER NOT NULL CHECK (version_number > 0),
        label TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (template_code, version_number)
      );
      CREATE INDEX IF NOT EXISTS idx_workshop_job_templates_active
        ON workshop_job_templates(active, label COLLATE NOCASE, template_code, version_number DESC);
    `);
    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(workshopJobTemplatesMigration);
  })();
}

export const workshopCostingCalculatorMigration = '20261206-workshop-costing-calculator-v1';

export function migrateWorkshopCostingCalculator(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(workshopCostingCalculatorMigration)) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS workshop_costing_rates (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        labor_cents_per_hour INTEGER NOT NULL DEFAULT 10000 CHECK (labor_cents_per_hour >= 0),
        machine_cents_per_hour INTEGER NOT NULL DEFAULT 20000 CHECK (machine_cents_per_hour >= 0),
        power_cents_per_kwh INTEGER NOT NULL DEFAULT 0 CHECK (power_cents_per_kwh >= 0),
        power_included_in_machine_rate INTEGER NOT NULL DEFAULT 1 CHECK (power_included_in_machine_rate IN (0, 1)),
        monthly_overhead_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_overhead_cents >= 0),
        monthly_capacity_hours REAL NOT NULL DEFAULT 160 CHECK (monthly_capacity_hours >= 0),
        default_transport_cents INTEGER CHECK (default_transport_cents IS NULL OR default_transport_cents >= 0),
        default_tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (default_tax_rate_bps BETWEEN 0 AND 10000),
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT OR IGNORE INTO workshop_costing_rates (id) VALUES (1);
    `);

    const templateCols = database.prepare('PRAGMA table_info(workshop_job_templates)').all().map((c) => c.name);
    if (!templateCols.includes('template_kind')) {
      database.exec("ALTER TABLE workshop_job_templates ADD COLUMN template_kind TEXT NOT NULL DEFAULT 'cut_template'");
    }

    const quoteCols = database.prepare('PRAGMA table_info(product_quotations)').all().map((c) => c.name);
    if (quoteCols.length > 0) {
      if (!quoteCols.includes('recipe_code')) {
        database.exec('ALTER TABLE product_quotations ADD COLUMN recipe_code TEXT');
      }
      if (!quoteCols.includes('recipe_version')) {
        database.exec('ALTER TABLE product_quotations ADD COLUMN recipe_version INTEGER');
      }
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(workshopCostingCalculatorMigration);
  })();
}

export const workshopInventoryModesMigration = '20261207-workshop-inventory-modes-v1';

export function migrateWorkshopInventoryModes(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(workshopInventoryModesMigration)) return;

    for (const table of ['product_quotations', 'workshop_orders']) {
      const columns = database.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
      if (columns.length && !columns.includes('inventory_mode')) {
        database.exec(`ALTER TABLE ${table} ADD COLUMN inventory_mode TEXT NOT NULL DEFAULT 'tracked'
          CHECK (inventory_mode IN ('tracked', 'catalog_only'))`);
      }
    }

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(workshopInventoryModesMigration);
  })();
}

export const repVisitInspectionDetailsMigration = '20261208-rep-visit-inspection-details';

/** Persist structured action, part, and item notes submitted by field reps per visit reason. */
export function migrateRepVisitInspectionDetails(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(repVisitInspectionDetailsMigration)) return;

    database.exec(`
      CREATE TABLE IF NOT EXISTS rep_visit_inspection_details (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        visit_id INTEGER NOT NULL REFERENCES rep_visits(id) ON DELETE CASCADE,
        reason_id INTEGER NOT NULL REFERENCES maintenance_reasons(id),
        reason_label_snapshot TEXT NOT NULL,
        category_snapshot TEXT NOT NULL,
        category_group_id INTEGER REFERENCES maintenance_reason_categories(id),
        action_type_id INTEGER REFERENCES maintenance_action_types(id),
        action_snapshot TEXT NOT NULL DEFAULT 'غير مسجّل',
        part_snapshot TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (visit_id, reason_id)
      );
      CREATE INDEX IF NOT EXISTS idx_rep_visit_inspection_details_reason
        ON rep_visit_inspection_details(reason_id, visit_id);
    `);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(repVisitInspectionDetailsMigration);
  })();
}

export const syncReasonCatalogSnapshotsMigration = '20261209-sync-reason-catalog-snapshots';

/** Align recorded card/visit reason, category, and action labels with current catalog definitions. */
export function migrateSyncReasonCatalogSnapshots(database) {
  database.transaction(() => {
    if (database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(syncReasonCatalogSnapshotsMigration)) return;

    database.exec(`
      UPDATE maintenance_card_lines
      SET reason_label_snapshot = (SELECT r.name FROM maintenance_reasons r WHERE r.id = maintenance_card_lines.reason_id),
          category_snapshot = (SELECT r.category FROM maintenance_reasons r WHERE r.id = maintenance_card_lines.reason_id),
          action_meaning_snapshot = (SELECT r.action_meaning FROM maintenance_reasons r WHERE r.id = maintenance_card_lines.reason_id),
          unit_snapshot = COALESCE((SELECT r.unit FROM maintenance_reasons r WHERE r.id = maintenance_card_lines.reason_id), unit_snapshot),
          updated_at = CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM maintenance_reasons r WHERE r.id = maintenance_card_lines.reason_id);

      UPDATE maintenance_card_inspection_details
      SET reason_label_snapshot = (SELECT r.name FROM maintenance_reasons r WHERE r.id = maintenance_card_inspection_details.reason_id),
          category_group_id = (SELECT r.category_group_id FROM maintenance_reasons r WHERE r.id = maintenance_card_inspection_details.reason_id),
          category_snapshot = (
            SELECT COALESCE(c.name, r.category)
            FROM maintenance_reasons r
            LEFT JOIN maintenance_reason_categories c ON c.id = r.category_group_id
            WHERE r.id = maintenance_card_inspection_details.reason_id
          ),
          action_snapshot = COALESCE(
            (SELECT a.name FROM maintenance_action_types a WHERE a.id = maintenance_card_inspection_details.action_type_id),
            action_snapshot
          ),
          updated_at = CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM maintenance_reasons r WHERE r.id = maintenance_card_inspection_details.reason_id);

      UPDATE rep_visit_lines
      SET reason_label_snapshot = (SELECT r.name FROM maintenance_reasons r WHERE r.id = rep_visit_lines.reason_id),
          category_snapshot = (SELECT r.category FROM maintenance_reasons r WHERE r.id = rep_visit_lines.reason_id),
          action_meaning_snapshot = (SELECT r.action_meaning FROM maintenance_reasons r WHERE r.id = rep_visit_lines.reason_id),
          unit_snapshot = COALESCE((SELECT r.unit FROM maintenance_reasons r WHERE r.id = rep_visit_lines.reason_id), unit_snapshot),
          updated_at = CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM maintenance_reasons r WHERE r.id = rep_visit_lines.reason_id);

      UPDATE rep_visit_inspection_details
      SET reason_label_snapshot = (SELECT r.name FROM maintenance_reasons r WHERE r.id = rep_visit_inspection_details.reason_id),
          category_group_id = (SELECT r.category_group_id FROM maintenance_reasons r WHERE r.id = rep_visit_inspection_details.reason_id),
          category_snapshot = (
            SELECT COALESCE(c.name, r.category)
            FROM maintenance_reasons r
            LEFT JOIN maintenance_reason_categories c ON c.id = r.category_group_id
            WHERE r.id = rep_visit_inspection_details.reason_id
          ),
          action_snapshot = COALESCE(
            (SELECT a.name FROM maintenance_action_types a WHERE a.id = rep_visit_inspection_details.action_type_id),
            action_snapshot
          ),
          updated_at = CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM maintenance_reasons r WHERE r.id = rep_visit_inspection_details.reason_id);
    `);

    database.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(syncReasonCatalogSnapshotsMigration);
  })();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = initializeDatabase();
    console.log(`MADAR V2 database initialized at ${db.name}.`);
    if (result.adminCreated) {
      console.log('Initial administrator username: admin');
      console.log('Initial administrator password was read from MADAR_INITIAL_ADMIN_PASSWORD.');
    } else if (result.setupRequired) {
      console.log('No account was created. Create the root administrator in the first-run setup screen.');
    } else {
      console.log('Existing user accounts and credentials were left unchanged.');
    }
  } catch (error) {
    console.error(`Database initialization failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
