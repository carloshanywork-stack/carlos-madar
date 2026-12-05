import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveWorkshopBoardEntry } from '../client/src/modules/workshop/workshop-board.js';

const base = {
  status: 'in_production',
  production_gate_version: 1,
  production_started_at: null,
  quotation_id: 8,
  latest_design_id: 3,
  preparation_design_id: 3,
  preparation_materials_mode: 'none',
  preparation_cut_snapshot_id: 12,
  approved_cut_snapshot_id: 12,
  approved_cut_snapshot_stale: 0,
  missing_material_requirements: 0,
  missing_material_reservations: 0,
  missing_offcut_reservations: 0,
};

test('workshop board derives preparation, cutting, finishing, quality, rework, installation, pickup and legacy stages', () => {
  const stages = [
    [{ ...base, preparation_design_id: null }, 'waiting_preparation'],
    [{ ...base, missing_material_requirements: 1, preparation_materials_mode: 'required' }, 'waiting_preparation'],
    [{ ...base }, 'ready_for_cut'],
    [{ ...base, production_gate_version: 0, quotation_id: null }, 'cutting_assembly'],
    [{ ...base, production_started_at: '2026-12-03 10:00:00', latest_stage_name: 'cnc_laser', latest_stage_action: 'start' }, 'cutting_assembly'],
    [{ ...base, production_started_at: '2026-12-03 10:00:00', latest_stage_name: 'cnc_laser', latest_stage_action: 'complete', finishing_required: true }, 'finishing'],
    [{ ...base, production_started_at: '2026-12-03 10:00:00', latest_stage_name: 'finishing', latest_stage_action: 'complete' }, 'quality'],
    [{ ...base, latest_quality_decision: 'rework_required', latest_quality_notes: 'مقاس غير مطابق' }, 'rework'],
    [{ ...base, production_started_at: '2026-12-03 10:00:00', latest_stage_name: 'site_installation', latest_stage_action: 'start' }, 'installation'],
    [{ ...base, production_started_at: '2026-12-03 10:00:00', latest_stage_name: 'site_installation', latest_stage_action: 'complete' }, 'ready_for_pickup'],
    [{ ...base, status: 'ready' }, 'ready_for_pickup'],
    [{ ...base, status: 'delivered_archived' }, 'delivered'],
  ];

  for (const [order, expected] of stages) assert.equal(deriveWorkshopBoardEntry(order).key, expected);
  const missingPlan = deriveWorkshopBoardEntry({ ...base, preparation_cut_snapshot_id: 11 });
  assert.equal(missingPlan.key, 'waiting_preparation');
  assert.match(missingPlan.blocker, /خطة القص/);
});

test('workshop board shows the latest movement or stage owner without adding a parallel workflow state', () => {
  const entry = deriveWorkshopBoardEntry({
    ...base,
    production_started_at: '2026-12-03 10:00:00',
    latest_stage_name: 'bending_assembly',
    latest_stage_action: 'pause',
    latest_stage_owner: 'فني الاختبار',
    latest_stage_at: '2026-12-03 10:20:00',
    technician_names: 'فني الورشة',
    latest_movement_kind: 'issue',
    latest_movement_at: '2026-12-03 10:30:00',
    installation_required: 1,
  });

  assert.equal(entry.key, 'cutting_assembly');
  assert.equal(entry.owner, 'فني الاختبار');
  assert.equal(entry.activity.label, 'حركة مخزن · issue');
  assert.equal(entry.installationRequired, true);
});
