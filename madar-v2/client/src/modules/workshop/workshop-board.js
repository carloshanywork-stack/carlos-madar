const stageLabels = Object.freeze({
  waiting_preparation: 'بانتظار تجهيز الإنتاج',
  ready_for_cut: 'جاهز للقص',
  cutting_assembly: 'قص وتجميع',
  finishing: 'التشطيب',
  quality: 'الجودة',
  rework: 'إعادة العمل',
  installation: 'التركيب الميداني',
  ready_for_pickup: 'جاهز للاستلام',
  delivered: 'تم التسليم',
});

const activeStage = Object.freeze({
  design_cam: 'waiting_preparation',
  cnc_laser: 'cutting_assembly',
  bending_assembly: 'cutting_assembly',
  wiring_led: 'cutting_assembly',
  finishing: 'finishing',
  qa_inspection: 'quality',
  site_installation: 'installation',
});

const activityStageNames = Object.freeze({
  design_cam: 'التصميم والبرمجة', cnc_laser: 'القص', bending_assembly: 'الثني والتجميع',
  wiring_led: 'الكهرباء والإضاءة', finishing: 'التشطيب', qa_inspection: 'الجودة', site_installation: 'التركيب',
});
const activityNames = Object.freeze({ start: 'بدء', pause: 'إيقاف مؤقت', complete: 'إتمام' });

function preparationBlocker(order) {
  if (Number(order.production_gate_version) !== 1 || order.production_started_at) return '';
  if (!order.latest_design_id || Number(order.preparation_design_id ?? 0) !== Number(order.latest_design_id)) {
    return 'يلزم اعتماد أحدث رسم وتجهيز الإنتاج.';
  }
  if (!order.preparation_materials_mode || order.preparation_materials_mode === 'unset') {
    return 'يلزم تحديد الخامات المطلوبة.';
  }
  if (order.preparation_materials_mode === 'required' && Number(order.missing_material_requirements) > 0) {
    return 'لم تُسجل بنود الخامات المطلوبة.';
  }
  if (Number(order.missing_material_reservations) > 0) return 'حجوزات الخامات لا تغطي الاحتياج.';
  if (Number(order.missing_offcut_reservations) > 0) return 'حجوزات البواقي لا تطابق خطة القص.';
  if (order.quotation_id && (Number(order.approved_cut_snapshot_id ?? 0) === 0
      || Number(order.preparation_cut_snapshot_id ?? 0) !== Number(order.approved_cut_snapshot_id)
      || Number(order.approved_cut_snapshot_stale) === 1)) {
    return 'يلزم تحديث لقطة خطة القص.';
  }
  return '';
}

export function deriveWorkshopBoardEntry(order) {
  let key;
  let blocker = '';
  const stageName = order.latest_stage_name;
  const action = order.latest_stage_action;

  if (order.status === 'delivered_archived') key = 'delivered';
  else if (order.status === 'ready') key = 'ready_for_pickup';
  else if (order.latest_quality_decision === 'rework_required') {
    key = 'rework';
    blocker = order.latest_quality_notes || 'إعادة ضبط مطلوبة بعد فحص الجودة.';
  } else if (order.status === 'in_production') {
    const prepReason = preparationBlocker(order);
    if (prepReason) {
      key = 'waiting_preparation';
      blocker = prepReason;
    } else if (Number(order.production_gate_version) === 1 && !order.production_started_at) {
      key = 'ready_for_cut';
    } else if (stageName && ['start', 'pause'].includes(action)) {
      key = activeStage[stageName] ?? 'cutting_assembly';
    } else if (stageName === 'design_cam' && action === 'complete') {
      key = 'ready_for_cut';
    } else if (['cnc_laser', 'bending_assembly', 'wiring_led'].includes(stageName) && action === 'complete') {
      key = order.finishing_required ? 'finishing' : 'quality';
    } else if (stageName === 'finishing' && action === 'complete') {
      key = 'quality';
    } else if (stageName === 'site_installation') {
      key = action === 'complete' ? 'ready_for_pickup' : 'installation';
    } else if (stageName === 'qa_inspection') {
      key = 'quality';
    } else {
      key = 'cutting_assembly';
    }
  } else {
    key = 'waiting_preparation';
  }

  const activities = [
    { at: order.latest_stage_at, owner: order.latest_stage_owner, note: order.latest_stage_notes,
      label: stageName ? `${activityStageNames[stageName] ?? stageName} · ${activityNames[action] ?? action ?? ''}` : '' },
    { at: order.latest_quality_at, note: order.latest_quality_notes,
      label: order.latest_quality_decision === 'approved' ? 'اعتماد الجودة' : order.latest_quality_decision ? 'إعادة من الجودة' : '' },
    { at: order.latest_movement_at, note: order.latest_movement_notes,
      label: order.latest_movement_kind ? `حركة مخزن · ${order.latest_movement_kind}` : '' },
  ].filter((activity) => activity.at && activity.label).sort((a, b) => String(b.at).localeCompare(String(a.at)));

  return {
    key,
    label: stageLabels[key],
    blocker,
    owner: order.latest_stage_owner || order.technician_names || 'غير معيّن',
    activity: activities[0] ?? null,
    installationRequired: Boolean(order.installation_required),
  };
}
