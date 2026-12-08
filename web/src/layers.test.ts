import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDraftLayer,
  getLayerPixel,
  setLayerPixel,
  clearLayer,
  layerPixelCount,
  compositeVisibleLayers,
  mergeLayerDown,
  serializeLayers,
  deserializeLayers,
  batchWorldPixels,
  HistoryStack,
} from './layers.ts';
import type { RGB } from './editor.ts';

const RED: RGB = { r: 255, g: 0, b: 0 };
const BLUE: RGB = { r: 0, g: 0, b: 255 };
const GREEN: RGB = { r: 0, g: 255, b: 0 };

test('DraftLayerData stores 64-bit pixels sparsely and prunes erased chunks', () => {
  const layer = createDraftLayer('l1', 'Sketch');
  assert.equal(layerPixelCount(layer), 0);

  const prev = setLayerPixel(layer, -9000000000000000001n, 42n, RED);
  assert.equal(prev, null);
  assert.equal(layerPixelCount(layer), 1);
  assert.deepEqual(getLayerPixel(layer, -9000000000000000001n, 42n), RED);

  const clearedPrev = setLayerPixel(layer, -9000000000000000001n, 42n, null);
  assert.deepEqual(clearedPrev, RED);
  assert.equal(layerPixelCount(layer), 0);
  assert.equal(layer.chunks.size, 0);

  setLayerPixel(layer, 1n, 1n, BLUE);
  const removed = clearLayer(layer);
  assert.equal(removed.length, 1);
  assert.equal(layerPixelCount(layer), 0);
});

test('compositeVisibleLayers respects visibility, opacity blending, and mergeLayerDown', () => {
  const bottom = createDraftLayer('l1', 'Bottom');
  const top = createDraftLayer('l2', 'Top');
  const hidden = createDraftLayer('l3', 'Hidden');
  hidden.visible = false;

  setLayerPixel(bottom, 10n, 10n, { r: 200, g: 100, b: 0 });
  setLayerPixel(top, 10n, 10n, { r: 0, g: 200, b: 100 });
  setLayerPixel(hidden, 20n, 20n, GREEN);
  top.opacity = 0.5;

  const comp = compositeVisibleLayers([bottom, top, hidden]);
  assert.equal(comp.length, 1);
  assert.deepEqual(comp[0], { x: 10n, y: 10n, r: 100, g: 150, b: 50 });

  mergeLayerDown(top, bottom);
  assert.deepEqual(getLayerPixel(bottom, 10n, 10n), { r: 100, g: 150, b: 50 });
});

test('serializeLayers and deserializeLayers round-trip arbitrary 64-bit chunks', () => {
  const layer = createDraftLayer('l1', 'Outline');
  layer.opacity = 0.75;
  layer.locked = true;
  setLayerPixel(layer, -513n, 256n, RED);
  setLayerPixel(layer, 513n, -256n, BLUE);

  const raw = JSON.parse(JSON.stringify(serializeLayers([layer])));
  const restored = deserializeLayers(raw);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].name, 'Outline');
  assert.equal(restored[0].opacity, 0.75);
  assert.equal(restored[0].locked, true);
  assert.deepEqual(getLayerPixel(restored[0], -513n, 256n), RED);
  assert.deepEqual(getLayerPixel(restored[0], 513n, -256n), BLUE);
});

test('batchWorldPixels splits far-apart 64-bit coordinates and clips cleanly', () => {
  const res = batchWorldPixels(
    [
      { x: 0n, y: 0n, r: 1, g: 2, b: 3 },
      { x: 5n, y: 5n, r: 4, g: 5, b: 6 },
      { x: 40000n, y: 40000n, r: 7, g: 8, b: 9 }, // outside i16 delta -> new batch, and clipped
    ],
    { minX: 0n, maxX: 100n, minY: 0n, maxY: 100n }
  );
  assert.equal(res.totalPixels, 2);
  assert.equal(res.clippedPixels, 1);
  assert.equal(res.batches.length, 1);

  const unclipped = batchWorldPixels([
    { x: 0n, y: 0n, r: 1, g: 2, b: 3 },
    { x: 40000n, y: 0n, r: 7, g: 8, b: 9 },
  ]);
  assert.equal(unclipped.batches.length, 2);
});

test('HistoryStack coalesces coordinates per transaction, tracks undo/redo, and purges removed layers', () => {
  const hist = new HistoryStack(10);
  hist.begin('l1', 'Brush');
  hist.record(1n, 2n, null, RED);
  hist.record(1n, 2n, RED, BLUE); // overwrite inside same transaction keeps original before=null
  hist.record(3n, 4n, RED, RED); // no-op should be dropped
  const committed = hist.commit();
  assert.ok(committed);
  assert.equal(committed.diffs.length, 1);
  assert.equal(committed.diffs[0].before, null);
  assert.deepEqual(committed.diffs[0].after, BLUE);

  assert.equal(hist.canUndo(), true);
  assert.equal(hist.canRedo(), false);
  const undone = hist.undo();
  assert.ok(undone);
  assert.equal(hist.canUndo(), false);
  assert.equal(hist.canRedo(), true);
  const redone = hist.redo();
  assert.ok(redone);
  assert.equal(hist.canUndo(), true);

  hist.purgeLayer('l1');
  assert.equal(hist.canUndo(), false);
  assert.equal(hist.canRedo(), false);
});
