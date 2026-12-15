import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collapseStationaryGpsJitter,
  distanceMetersBetweenPoints,
  splitGpsTrackSegments
} from '../../apps/web/assets/gps-track-presentation.mjs';

function point(latitude, longitude, observedAt) {
  return { latitude, longitude, observedAt: new Date(observedAt).toISOString() };
}

test('GPS track presentation collapses stationary jitter without modifying source points', () => {
  const source = [
    point(30, 31, '2026-12-15T08:00:00Z'),
    point(30.00002, 31.00001, '2026-12-15T08:00:05Z'),
    point(29.99998, 30.99999, '2026-12-15T08:00:10Z'),
    point(30.00020, 31, '2026-12-15T08:00:15Z')
  ];
  const originalSnapshot = structuredClone(source);

  const displayed = collapseStationaryGpsJitter(source);

  assert.equal(displayed.length, 2);
  assert.equal(displayed[0], source[0]);
  assert.equal(displayed[1], source[3]);
  assert.deepEqual(source, originalSnapshot);
  assert.ok(distanceMetersBetweenPoints(source[0], source[3]) >= 12);
});

test('GPS track presentation breaks gaps before jitter filtering', () => {
  const source = [
    point(30, 31, '2026-12-15T08:00:00Z'),
    point(30.00002, 31, '2026-12-15T08:00:20Z'),
    point(30.00003, 31, '2026-12-15T08:07:00Z'),
    point(30.00020, 31, '2026-12-15T08:07:10Z')
  ];

  const segments = splitGpsTrackSegments(source);
  const displayed = segments.map((segment) => collapseStationaryGpsJitter(segment));

  assert.equal(segments.length, 2);
  assert.equal(displayed[0].length, 1);
  assert.equal(displayed[1].length, 2);
  assert.equal(displayed[0][0], source[0]);
  assert.equal(displayed[1][0], source[2]);
});

test('GPS presentation rejects invalid coordinates and invalid jitter thresholds', () => {
  const valid = point(30, 31, '2026-12-15T08:00:00Z');
  const invalid = { ...valid, latitude: 91 };
  assert.deepEqual(collapseStationaryGpsJitter([invalid, valid]), [valid]);
  assert.throws(() => collapseStationaryGpsJitter([valid], 0), RangeError);
});
