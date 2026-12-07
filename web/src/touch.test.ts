import test from 'node:test';
import assert from 'node:assert/strict';

import { pinchMetrics, computePinchZoomIdx, computePinchCamera } from './touch.ts';

test('pinchMetrics computes midpoint and Euclidean distance', () => {
  const m = pinchMetrics({ x: 100, y: 200 }, { x: 160, y: 280 });
  assert.equal(m.midX, 130);
  assert.equal(m.midY, 240);
  assert.equal(m.dist, 100);
});

test('computePinchZoomIdx scales logarithmically and clamps to zoom levels', () => {
  // Zoom levels length = 5 ([1, 2, 4, 8, 16]).
  assert.equal(computePinchZoomIdx(2, 100, 100, 5), 2);
  assert.equal(computePinchZoomIdx(2, 100, 200, 5), 3);
  assert.equal(computePinchZoomIdx(2, 100, 400, 5), 4);
  assert.equal(computePinchZoomIdx(2, 100, 800, 5), 4); // Clamped max
  assert.equal(computePinchZoomIdx(2, 100, 50, 5), 1);
  assert.equal(computePinchZoomIdx(2, 100, 10, 5), 0); // Clamped min
  // Tiny initial distance is guarded against division instability.
  assert.equal(computePinchZoomIdx(1, 2, 20, 5), 2);
});

test('computePinchCamera anchors 64-bit world coordinate under pinch midpoint during zoom and pan', () => {
  const anchorWX = 9000000000000000050n;
  const anchorWY = -9000000000000000025n;

  // Midpoint at center of 400x300 canvas with 100x75 world viewport -> cam shifted by (-50, -38).
  const centered = computePinchCamera(anchorWX, anchorWY, 220, 200, 20, 50, 400, 300, 100, 75);
  assert.equal(centered.camX, anchorWX - 50n);
  assert.equal(centered.camY, anchorWY - 38n);

  // Two-finger pan: moving midpoint 40px right (10% of 400px = 10 world px at viewW=100) shifts camX left by 10.
  const panned = computePinchCamera(anchorWX, anchorWY, 260, 200, 20, 50, 400, 300, 100, 75);
  assert.equal(panned.camX, centered.camX - 10n);
  assert.equal(panned.camY, centered.camY);
});
