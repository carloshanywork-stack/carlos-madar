import { DomainError } from '../core/api-errors.mjs';

export const LOCAL_V3_SCHEMA_V1_FINGERPRINT = '5b8fda2823e3bc3aef86bb70c7b9662817db1223562cb4c7bc87d06657da7281';

const CURRENT_REPORT_SELECTION_KIND_CHECK = "CHECK (selection_kind IN ('photo', 'reason', 'action', 'internal_note'))";
const CURRENT_REPORT_SELECTION_SHAPE_CHECK = `CHECK (
  (selection_kind = 'photo' AND file_id IS NOT NULL AND reason_version_id IS NULL AND action_type_id IS NULL)
  OR (selection_kind = 'reason' AND file_id IS NULL AND reason_version_id IS NOT NULL AND action_type_id IS NULL)
  OR (selection_kind = 'action' AND file_id IS NULL AND reason_version_id IS NULL AND action_type_id IS NOT NULL)
  OR (selection_kind = 'internal_note' AND file_id IS NULL AND reason_version_id IS NULL AND action_type_id IS NULL AND source_visit_id IS NOT NULL)
)`;

export async function migrateLocalV3SchemaV2(client, currentFingerprint) {
  if (!client || typeof client.query !== 'function') throw new TypeError('migration client must provide query(sql, params)');
  if (typeof currentFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(currentFingerprint)) throw new TypeError('current schema fingerprint must be lowercase SHA-256');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('madar-v3-local-schema-bootstrap'))");
    const stateResult = await client.query('SELECT version, fingerprint FROM madar_v3_local_schema_state WHERE id=1 FOR UPDATE');
    const state = stateResult.rows[0];
    if (state?.version === 2 && state.fingerprint === currentFingerprint) {
      await client.query('COMMIT');
      return Object.freeze({ status: 'already-current', version: 2, fingerprint: currentFingerprint });
    }
    if (state?.version !== 1 || state.fingerprint !== LOCAL_V3_SCHEMA_V1_FINGERPRINT) {
      throw new DomainError('LOCAL_SCHEMA_MIGRATION_UNSUPPORTED', 409, 'قاعدة V3 مش على البصمة المدعومة للترحيل التلقائي الآمن.');
    }
    const table = await client.query("SELECT to_regclass('public.report_selections') AS name");
    if (!table.rows[0]?.name) throw new DomainError('LOCAL_SCHEMA_MIGRATION_UNSUPPORTED', 409, 'جدول اختيارات التقارير مش موجود في قاعدة V3.');
    const oldChecks = await client.query(`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid='public.report_selections'::regclass AND conname IN ('report_selections_check','report_selections_selection_kind_check')
      ORDER BY conname
    `);
    if (oldChecks.rows.length !== 2 || oldChecks.rows.some((row) => row.definition.includes('internal_note'))) {
      throw new DomainError('LOCAL_SCHEMA_MIGRATION_UNSUPPORTED', 409, 'قيود اختيارات التقرير مختلفة عن النسخة المتوقعة للترحيل.');
    }
    await client.query('ALTER TABLE report_selections DROP CONSTRAINT report_selections_check');
    await client.query('ALTER TABLE report_selections DROP CONSTRAINT report_selections_selection_kind_check');
    await client.query(`ALTER TABLE report_selections ADD CONSTRAINT report_selections_selection_kind_check ${CURRENT_REPORT_SELECTION_KIND_CHECK}`);
    await client.query(`ALTER TABLE report_selections ADD CONSTRAINT report_selections_check ${CURRENT_REPORT_SELECTION_SHAPE_CHECK}`);
    const updated = await client.query(`
      UPDATE madar_v3_local_schema_state SET version=2, fingerprint=$1, applied_at=NOW() WHERE id=1 AND version=1 AND fingerprint=$2
    `, [currentFingerprint, LOCAL_V3_SCHEMA_V1_FINGERPRINT]);
    if (updated.rowCount !== 1) throw new DomainError('LOCAL_SCHEMA_MIGRATION_CONFLICT', 409, 'حالة مخطط قاعدة V3 اتغيرت أثناء الترحيل.');
    await client.query('COMMIT');
    return Object.freeze({ status: 'migrated', version: 2, fingerprint: currentFingerprint });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
