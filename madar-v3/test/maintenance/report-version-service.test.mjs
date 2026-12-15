import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  createMaintenanceReportVersion,
  getMaintenanceReportVersion,
  getMaintenanceReportCandidates,
  listMaintenanceReportClients,
  listMaintenanceReportVersions
} from '../../src/maintenance/report-version-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function setup() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const ids = Object.fromEntries([
    'department', 'employee', 'admin', 'client', 'area', 'site', 'machine', 'machine2', 'cycle', 'order', 'card', 'card2', 'visit',
    'reasonCategory', 'reason', 'reasonVersion', 'action', 'followUp', 'file', 'fileLink'
  ].map((name) => [name, randomUUID()]));
  await db.query("INSERT INTO departments (id,code,name,created_at,updated_at) VALUES ($1,'MAINT','صيانة',NOW(),NOW())", [ids.department]);
  await db.query(`INSERT INTO employees (id,department_id,employee_code,full_name,status,created_at,updated_at)
    VALUES ($1,$2,'ADM-TEST','أدمن تجريبي','active',NOW(),NOW())`, [ids.employee, ids.department]);
  await db.query(`INSERT INTO users (id,employee_id,login,login_key,password_hash,status,created_at,updated_at)
    VALUES ($1,$2,'reports.admin','reports.admin','synthetic-only','active',NOW(),NOW())`, [ids.admin, ids.employee]);
  await db.query(`INSERT INTO clients (id,client_code,name,status,created_at,updated_at)
    VALUES ($1,'CIB','عميل تجريبي','active',NOW(),NOW())`, [ids.client]);
  await db.query(`INSERT INTO areas (id,client_id,name,normalized_name,status,created_at,updated_at)
    VALUES ($1,$2,'منطقة وسط البلد','وسط البلد','active',NOW(),NOW())`, [ids.area, ids.client]);
  await db.query(`INSERT INTO sites (id,area_id,name,created_at,updated_at)
    VALUES ($1,$2,'مول تجريبي',NOW(),NOW())`, [ids.site, ids.area]);
  await db.query(`INSERT INTO machines (id,client_id,site_id,code,name_ar,status,created_at,updated_at)
    VALUES ($1,$2,$3,'ATM-TEST','ماكينة تجريبية','active',NOW(),NOW()),
           ($4,$2,$3,'ATM-OTHER','ماكينة أخرى','active',NOW(),NOW())`, [ids.machine, ids.client, ids.site, ids.machine2]);
  await db.query(`INSERT INTO maintenance_cycles (id,client_id,month,status,created_at)
    VALUES ($1,$2,'2026-11','in_progress',NOW())`, [ids.cycle, ids.client]);
  await db.query(`INSERT INTO maintenance_orders (id,cycle_id,status,created_at)
    VALUES ($1,$2,'completed',NOW())`, [ids.order, ids.cycle]);
  await db.query('INSERT INTO order_areas (order_id,area_id) VALUES ($1,$2)', [ids.order, ids.area]);
  await db.query(`INSERT INTO maintenance_cards (id,order_id,machine_id,status,permit_required,created_at,updated_at)
    VALUES ($1,$2,$3,'completed',FALSE,NOW(),NOW()),($4,$2,$5,'completed',FALSE,NOW(),NOW())`, [ids.card, ids.order, ids.machine, ids.card2, ids.machine2]);
  await db.query(`INSERT INTO visits (id,card_id,rep_employee_id,started_at,ended_at,outcome,public_reason,private_note,source_operation_id,created_at)
    VALUES ($1,$2,$3,'2026-11-10T08:00:00Z','2026-11-10T08:30:00Z','completed','تمت المعاينة','ملاحظة_داخلية_سرية_لتجربة_عدم_التسريب',$4,NOW())`,
  [ids.visit, ids.card, ids.employee, randomUUID()]);
  await db.query(`INSERT INTO reason_categories (id,code,label,status) VALUES ($1,'VISIT','زيارة','active')`, [ids.reasonCategory]);
  await db.query(`INSERT INTO reasons (id,category_id,code,status) VALUES ($1,$2,'FILTER','active')`, [ids.reason, ids.reasonCategory]);
  await db.query(`INSERT INTO reason_versions (id,reason_id,version,label,effective_at) VALUES ($1,$2,1,'مراجعة الفلتر',NOW()-INTERVAL '1 day')`, [ids.reasonVersion, ids.reason]);
  await db.query(`INSERT INTO action_types (id,code,label,status) VALUES ($1,'CLEAN','تنظيف','active')`, [ids.action]);
  await db.query('INSERT INTO visit_reasons (visit_id,reason_version_id,action_type_id,display_position) VALUES ($1,$2,$3,0)', [ids.visit, ids.reasonVersion, ids.action]);
  await db.query(`INSERT INTO follow_ups (id,machine_id,source_visit_id,source_month,due_month,follow_up_text,status,created_at)
    VALUES ($1,$2,$3,'2026-11','2026-12','متابعة داخلية للشهر القادم','pending_admin',NOW())`, [ids.followUp, ids.machine, ids.visit]);
  const sha256 = 'a'.repeat(64);
  await db.query(`INSERT INTO files (id,sha256,byte_size,mime_type,display_name,scan_state,created_by,created_at)
    VALUES ($1,$2,1200,'image/jpeg','before.jpg','accepted',$3,NOW())`, [ids.file, sha256, ids.admin]);
  await db.query(`INSERT INTO file_locations (id,file_id,storage_target,relative_key,verified_at,verified_sha256,status)
    VALUES ($1,$2,'synthetic','aa/test.m3f',NOW(),$3,'verified')`, [randomUUID(), ids.file, sha256]);
  await db.query(`INSERT INTO file_links (id,file_id,entity_type,entity_id,role,display_position,created_by,created_at)
    VALUES ($1,$2,'visit',$3,'before',0,$4,NOW())`, [ids.fileLink, ids.file, ids.visit, ids.admin]);
  const principal = { role: 'admin', userId: ids.admin, permissionCodes: ['maintenance.manage'] };
  const input = {
    operationId: randomUUID(), clientId: ids.client, month: '2026-11', reportKind: 'powerpoint',
    selectedPhotos: [{ fileId: ids.file, sourceType: 'visit', sourceId: ids.visit, displayPosition: 0 }],
    selectedReasons: [{ reasonVersionId: ids.reasonVersion, sourceVisitId: ids.visit, displayPosition: 0 }],
    selectedActions: [{ actionTypeId: ids.action, sourceVisitId: ids.visit, displayPosition: 0 }]
  };
  return { db, ids, principal, input };
}

test('monthly report versions snapshot selected photos and public content while keeping internal notes out of PowerPoint', async () => {
  const { db, ids, principal, input } = await setup();
  try {
    const first = await createMaintenanceReportVersion(db, principal, input);
    assert.equal(first.status, 'draft');
    assert.equal(first.artifactState, 'snapshot_only');
    assert.equal(first.version, 1);
    const reportedCard = first.snapshot.pdfSnapshot.areas[0].cards.find((card) => card.machineCode === 'ATM-TEST');
    const unselectedCard = first.snapshot.pdfSnapshot.areas[0].cards.find((card) => card.machineCode === 'ATM-OTHER');
    assert.equal(reportedCard.photos[0].fileId, ids.file);
    assert.equal(reportedCard.publicReasons[0].label, 'مراجعة الفلتر');
    assert.equal(reportedCard.publicActions[0].label, 'تنظيف');
    assert.equal(unselectedCard.publicReasons.length, 0);
    assert.equal(unselectedCard.publicActions.length, 0);
    assert.deepEqual(first.snapshot.pdfSnapshot.internalNotes, []);
    assert.doesNotMatch(JSON.stringify(first.snapshot.powerpointSnapshot), /ملاحظة_داخلية_سرية_لتجربة_عدم_التسريب|متابعة داخلية للشهر القادم/);

    const replay = await createMaintenanceReportVersion(db, principal, input);
    assert.equal(replay.reportVersionId, first.reportVersionId);
    assert.equal(replay.duplicate, true);
    const changedReplay = { ...input, selectedPhotos: [] };
    await assert.rejects(() => createMaintenanceReportVersion(db, principal, changedReplay), (error) => error?.code === 'REPORT_OPERATION_REUSED');

    const stored = await getMaintenanceReportVersion(db, principal, first.reportVersionId);
    assert.deepEqual(stored.snapshot, first.snapshot);
    const versions = await listMaintenanceReportVersions(db, principal, ids.client, '2026-11', 'powerpoint');
    assert.equal(versions.length, 1);
    assert.equal(versions[0].version, 1);
    assert.deepEqual(await listMaintenanceReportClients(db, principal), [{ id: ids.client, code: 'CIB', name: 'عميل تجريبي' }]);
    await assert.rejects(() => listMaintenanceReportClients(db, { ...principal, permissionCodes: [] }), (error) => error?.code === 'REPORT_FORBIDDEN');
    const candidates = await getMaintenanceReportCandidates(db, principal, ids.client, '2026-11');
    const candidatesCard = candidates.cards.find((card) => card.cardId === ids.card);
    assert.equal(candidatesCard.photos[0].fileId, ids.file);
    assert.equal(candidatesCard.reasons[0].reasonVersionId, ids.reasonVersion);
    assert.equal(candidatesCard.actions[0].actionTypeId, ids.action);
    assert.match(JSON.stringify(candidatesCard.internalNotes), /ملاحظة_داخلية_سرية_لتجربة_عدم_التسريب/);
    assert.equal(candidatesCard.internalNotes[0].sourceVisitId, ids.visit);
    await assert.rejects(() => getMaintenanceReportCandidates(db, { ...principal, permissionCodes: [] }, ids.client, '2026-11'), (error) => error?.code === 'REPORT_FORBIDDEN');
    const selections = await db.query('SELECT selection_kind, file_id, reason_version_id, action_type_id FROM report_selections WHERE report_version_id=$1 ORDER BY selection_kind', [first.reportVersionId]);
    assert.equal(selections.rows.length, 3);
  } finally {
    await db.close();
  }
});

test('PDF internal notes require an explicit admin selection after a card photo is selected and remain absent from PowerPoint', async () => {
  const { db, ids, principal, input } = await setup();
  try {
    const pdfInput = {
      ...input,
      operationId: randomUUID(),
      reportKind: 'pdf',
      selectedInternalNotes: [{ sourceVisitId: ids.visit, displayPosition: 0 }]
    };
    const created = await createMaintenanceReportVersion(db, principal, pdfInput);
    assert.match(JSON.stringify(created.snapshot.pdfSnapshot.internalNotes), /ملاحظة_داخلية_سرية_لتجربة_عدم_التسريب/);
    assert.doesNotMatch(JSON.stringify(created.snapshot.powerpointSnapshot), /ملاحظة_داخلية_سرية_لتجربة_عدم_التسريب|متابعة داخلية للشهر القادم/);
    const rows = await db.query("SELECT selection_kind FROM report_selections WHERE report_version_id=$1 ORDER BY selection_kind", [created.reportVersionId]);
    assert.deepEqual(rows.rows.map((row) => row.selection_kind), ['action', 'internal_note', 'photo', 'reason']);

    await assert.rejects(() => createMaintenanceReportVersion(db, principal, {
      ...pdfInput, operationId: randomUUID(), selectedPhotos: []
    }), (error) => error?.code === 'REPORT_NOTE_REQUIRES_PHOTO_REVIEW');
    await assert.rejects(() => createMaintenanceReportVersion(db, principal, {
      ...pdfInput, operationId: randomUUID(), reportKind: 'powerpoint'
    }), (error) => error?.code === 'REPORT_INTERNAL_NOTE_FORBIDDEN');
  } finally {
    await db.close();
  }
});

test('report draft refuses non-admins, non-CIB reports, and photos from outside the selected month', async () => {
  const { db, ids, principal, input } = await setup();
  try {
    await assert.rejects(() => createMaintenanceReportVersion(db, { ...principal, role: 'rep' }, input), (error) => error?.code === 'REPORT_FORBIDDEN');
    await assert.rejects(() => createMaintenanceReportVersion(db, { ...principal, permissionCodes: [] }, input), (error) => error?.code === 'REPORT_FORBIDDEN');
    await assert.rejects(() => createMaintenanceReportVersion(db, principal, { ...input, selectedPhotos: [{ ...input.selectedPhotos[0], sourceId: randomUUID() }] }),
      (error) => error?.code === 'REPORT_PHOTO_OUT_OF_SCOPE');
    const otherClientId = randomUUID();
    await db.query(`INSERT INTO clients (id,client_code,name,status,created_at,updated_at) VALUES ($1,'OTHER','عميل آخر','active',NOW(),NOW())`, [otherClientId]);
    await assert.rejects(() => createMaintenanceReportVersion(db, principal, { ...input, operationId: randomUUID(), clientId: otherClientId }),
      (error) => error?.code === 'REPORT_CLIENT_INVALID');
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM report_versions')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});
