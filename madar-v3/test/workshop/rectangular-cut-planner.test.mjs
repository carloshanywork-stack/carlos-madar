import test from 'node:test';
import assert from 'node:assert/strict';
import { proposeRectangularCutPlan, renderRectangularCutPreviewSvg } from '../../src/workshop/rectangular-cut-planner.mjs';

const material = '123e4567-e89b-42d3-a456-426614174001';
const otherMaterial = '123e4567-e89b-42d3-a456-426614174002';
const offcutId = '123e4567-e89b-42d3-a456-426614174003';

test('rectangular planner uses available offcuts first, fits multiple parts without overlap, and returns review-only SVG', () => {
  const plan = proposeRectangularCutPlan({
    sheets: [{ materialId: material, widthMm: 1000, lengthMm: 1000, thicknessMm: 3, quantity: 1 }],
    offcuts: [{ id: offcutId, materialId: material, widthMm: 400, lengthMm: 600, thicknessMm: 3, status: 'available' }],
    parts: [
      { partId: '<badge&>', materialId: material, widthMm: 350, lengthMm: 550, thicknessMm: 3, quantity: 1 },
      { partId: 'large', materialId: material, widthMm: 600, lengthMm: 600, thicknessMm: 3, quantity: 1 }
    ],
    marginMm: 10, kerfMm: 10, gapMm: 5
  });
  assert.equal(plan.status, 'complete');
  assert.equal(plan.placedCount, 2);
  assert.equal(plan.reservationCreated, false);
  assert.equal(plan.machineExportReady, false);
  const offcut = plan.sheets.find((sheet) => sheet.sourceType === 'offcut');
  assert.equal(offcut.sourceId, offcutId);
  assert.equal(offcut.placements[0].partId, '<badge&>');
  const sheet = plan.sheets.find((entry) => entry.sourceType === 'sheet');
  assert.equal(sheet.placements[0].partId, 'large');
  const svg = renderRectangularCutPreviewSvg(plan, 0);
  assert.match(svg, /<svg /);
  assert.match(svg, /&lt;badge&amp;&gt;/);
  assert.doesNotMatch(svg, /<badge/);
  assert.match(svg, /راجعها مع المشغل/);
});

test('rectangular planner allows 90 degree rotation, respects material and stock counts, and reports every unplaced unit', () => {
  const rotated = proposeRectangularCutPlan({
    sheets: [{ materialId: material, widthMm: 350, lengthMm: 450, quantity: 1 }], offcuts: [],
    parts: [{ partId: 'rotatable', materialId: material, widthMm: 400, lengthMm: 300, quantity: 1, allowRotation: true }]
  });
  assert.equal(rotated.status, 'complete');
  assert.equal(rotated.sheets[0].placements[0].rotationDegrees, 90);

  const limited = proposeRectangularCutPlan({
    sheets: [{ materialId: material, widthMm: 1000, lengthMm: 1000, quantity: 1 }], offcuts: [],
    parts: [{ partId: 'double', materialId: material, widthMm: 700, lengthMm: 700, quantity: 2 }]
  });
  assert.equal(limited.status, 'partial');
  assert.equal(limited.placedCount, 1);
  assert.deepEqual(limited.unplaced.map((part) => part.partId), ['double']);

  const wrongSource = proposeRectangularCutPlan({
    sheets: [{ materialId: otherMaterial, widthMm: 1000, lengthMm: 1000, quantity: 1 }], offcuts: [],
    parts: [{ partId: 'wrong-material', materialId: material, widthMm: 10, lengthMm: 10, quantity: 1 }]
  });
  assert.equal(wrongSource.unplaced[0].reason, 'available_sources_do_not_fit');

  const sharedSheet = proposeRectangularCutPlan({
    sheets: [{ materialId: material, widthMm: 500, lengthMm: 500, quantity: 1 }], offcuts: [],
    parts: [{ partId: 'small', materialId: material, widthMm: 200, lengthMm: 200, quantity: 2 }], kerfMm: 5, gapMm: 5
  }).sheets[0];
  const [first, second] = sharedSheet.placements;
  const firstOccupied = { x: first.xMm, y: first.yMm, width: first.occupiedWidthMm, length: first.occupiedLengthMm };
  const secondOccupied = { x: second.xMm, y: second.yMm, width: second.occupiedWidthMm, length: second.occupiedLengthMm };
  assert.ok(firstOccupied.x + firstOccupied.width <= secondOccupied.x || secondOccupied.x + secondOccupied.width <= firstOccupied.x
    || firstOccupied.y + firstOccupied.length <= secondOccupied.y || secondOccupied.y + secondOccupied.length <= firstOccupied.y);
});

test('rectangular planner fails closed on occupied or invalid offcuts, overlapping constraints, and non-integer dimensions', () => {
  const input = { sheets: [], offcuts: [], parts: [{ partId: 'p', materialId: material, widthMm: 10, lengthMm: 10, quantity: 1 }] };
  assert.throws(() => proposeRectangularCutPlan({ ...input, offcuts: [{ id: offcutId, materialId: material, widthMm: 20, lengthMm: 20, status: 'reserved' }] }), { code: 'CUT_PLAN_INPUT_INVALID' });
  const available = { id: offcutId, materialId: material, widthMm: 20, lengthMm: 20, status: 'available' };
  assert.throws(() => proposeRectangularCutPlan({ ...input, offcuts: [available, available] }), { code: 'CUT_PLAN_INPUT_INVALID' });
  assert.throws(() => proposeRectangularCutPlan({ ...input, parts: [{ ...input.parts[0], widthMm: 10.5 }] }), { code: 'CUT_PLAN_INPUT_INVALID' });
  assert.equal(proposeRectangularCutPlan({ ...input, sheets: [{ materialId: material, widthMm: 500, lengthMm: 500, quantity: 1 }], marginMm: 500 }).unplaced.length, 1);
  assert.throws(() => proposeRectangularCutPlan({ ...input, surprise: true }), { code: 'CUT_PLAN_INPUT_INVALID' });
});
