import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_WORLD, MAX_WORLD } from './sha256.ts';
import { OP, encodePixelBatch, decodeMessage } from './protocol.ts';
import {
  normalizeSelection,
  selectionContains,
  selectionFromPoints,
  unionSelections,
  computeEditBounds,
  rectWithinBounds,
  stampTopLeft,
  flipHorizontal,
  flipVertical,
  rotateClockwise90,
  buildPreviewRGBA,
  buildStampBatches,
  type ClipboardBuffer,
} from './clipboard.ts';

function makeBuffer(w: number, h: number, pixels: readonly (readonly [number, number, number])[]): ClipboardBuffer {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < pixels.length; i++) {
    const [r, g, b] = pixels[i];
    const off = i * 4;
    rgba[off] = r;
    rgba[off + 1] = g;
    rgba[off + 2] = b;
    rgba[off + 3] = 255;
  }
  return { w, h, rgba };
}

test('selection normalization and stamp centering preserve 64-bit coordinates', () => {
  const baseX = -9000000000000000000n;
  const baseY = 4200000000000000000n;

  const sel = normalizeSelection(baseX + 9n, baseY + 4n, baseX, baseY);
  assert.equal(sel.x, baseX);
  assert.equal(sel.y, baseY);
  assert.equal(sel.w, 10);
  assert.equal(sel.h, 5);

  assert.deepEqual(stampTopLeft(baseX, baseY, 1, 1), [baseX, baseY]);
  assert.deepEqual(stampTopLeft(baseX, baseY, 32, 24), [baseX - 16n, baseY - 12n]);
  assert.deepEqual(stampTopLeft(baseX, baseY, 5, 7), [baseX - 2n, baseY - 3n]);
});

test('clipboard transforms mirror and rotate accurately', () => {
  // 3x2 grid:
  // A B C
  // D E F
  const src = makeBuffer(3, 2, [
    [1, 0, 0], [2, 0, 0], [3, 0, 0],
    [4, 0, 0], [5, 0, 0], [6, 0, 0],
  ]);

  const fh = flipHorizontal(src);
  assert.equal(fh.w, 3);
  assert.equal(fh.h, 2);
  assert.deepEqual(
    Array.from({ length: 6 }, (_, i) => fh.rgba[i * 4]),
    [3, 2, 1, 6, 5, 4]
  );

  const fv = flipVertical(src);
  assert.deepEqual(
    Array.from({ length: 6 }, (_, i) => fv.rgba[i * 4]),
    [4, 5, 6, 1, 2, 3]
  );

  // Rotate 90 CW -> 2x3:
  // D A
  // E B
  // F C
  const r1 = rotateClockwise90(src);
  assert.equal(r1.w, 2);
  assert.equal(r1.h, 3);
  assert.deepEqual(
    Array.from({ length: 6 }, (_, i) => r1.rgba[i * 4]),
    [4, 1, 5, 2, 6, 3]
  );

  const r4 = rotateClockwise90(rotateClockwise90(rotateClockwise90(r1)));
  assert.equal(r4.w, src.w);
  assert.equal(r4.h, src.h);
  assert.deepEqual(r4.rgba, src.rgba);
});

test('preview alpha mask and batch chunking with clipping and wire round-trip', () => {
  // 3x3 sprite with pure white background and 7 painted pixels
  const buf = makeBuffer(3, 3, [
    [255, 255, 255], [10, 20, 30],   [255, 255, 255],
    [40, 50, 60],    [70, 80, 90],   [100, 110, 120],
    [130, 140, 150], [160, 170, 180],[190, 200, 210],
  ]);

  const transparentPreview = buildPreviewRGBA(buf, true);
  assert.equal(transparentPreview[3], 0);
  assert.equal(transparentPreview[4 + 3], 255);
  const opaquePreview = buildPreviewRGBA(buf, false);
  assert.equal(opaquePreview[3], 255);

  // Near MIN_WORLD boundary so left column clips cleanly.
  const bounds = computeEditBounds(MIN_WORLD, 100n, 100, 100);
  assert.equal(bounds.minX, MIN_WORLD);
  assert.equal(bounds.minY, 100n - 256n);
  assert.equal(rectWithinBounds({ x: MIN_WORLD - 1n, y: 100n, w: 3, h: 3 }, bounds), false);
  assert.equal(rectWithinBounds({ x: MIN_WORLD, y: 100n, w: 3, h: 3 }, bounds), true);

  // Verify MAX_WORLD clamping too.
  const maxBounds = computeEditBounds(MAX_WORLD - 50n, MAX_WORLD - 50n, 100, 100);
  assert.equal(maxBounds.maxX, MAX_WORLD);
  assert.equal(maxBounds.maxY, MAX_WORLD);

  // Place originX = MIN_WORLD - 1 so column x=0 clips out (3 pixels: 1 white + 2 colored = 2 clipped colored pixels).
  const res = buildStampBatches(buf, MIN_WORLD - 1n, 100n, bounds, true, 3);
  assert.equal(res.clippedPixels, 2);
  assert.equal(res.totalPixels, 5);
  assert.equal(res.batches.length, 2);
  assert.equal(res.batches[0].pixels.length, 3);
  assert.equal(res.batches[1].pixels.length, 2);

  // Round-trip wire encode -> server broadcast decode and verify exact world coordinates/colors.
  const reconstructed: Array<[bigint, bigint, number, number, number]> = [];
  for (const batch of res.batches) {
    const wire = encodePixelBatch(batch.baseX, batch.baseY, batch.pixels);
    const bcast = wire.slice(0);
    new DataView(bcast).setUint8(0, OP.PIXEL_BATCH_BROADCAST);
    const decoded = decodeMessage(bcast);
    assert.equal(decoded.op, OP.PIXEL_BATCH_BROADCAST);
    if (decoded.op === OP.PIXEL_BATCH_BROADCAST) {
      for (const p of decoded.pixels) {
        reconstructed.push([decoded.baseX + BigInt(p.dx), decoded.baseY + BigInt(p.dy), p.r, p.g, p.b]);
      }
    }
  }
  assert.deepEqual(reconstructed, [
    [MIN_WORLD, 100n, 10, 20, 30],
    [MIN_WORLD, 101n, 70, 80, 90],
    [MIN_WORLD + 1n, 101n, 100, 110, 120],
    [MIN_WORLD, 102n, 160, 170, 180],
    [MIN_WORLD + 1n, 102n, 190, 200, 210],
  ]);

  // Opaque mode includes white pixels in count/clip count.
  const opaqueRes = buildStampBatches(buf, MIN_WORLD, 100n, bounds, false, 4);
  assert.equal(opaqueRes.clippedPixels, 0);
  assert.equal(opaqueRes.totalPixels, 9);
  assert.equal(opaqueRes.batches.length, 3);
});

test('selectionFromPoints, selectionContains, and unionSelections handle arbitrary masks', () => {
  const L = selectionFromPoints([
    [10n, 20n],
    [10n, 21n],
    [11n, 21n],
  ]);
  assert.ok(L);
  assert.equal(L.x, 10n);
  assert.equal(L.y, 20n);
  assert.equal(L.w, 2);
  assert.equal(L.h, 2);
  assert.equal(selectionContains(L, 10n, 20n), true);
  assert.equal(selectionContains(L, 11n, 20n), false);
  assert.equal(selectionContains(L, 11n, 21n), true);

  const box = normalizeSelection(12n, 20n, 13n, 21n);
  const merged = unionSelections(L, box);
  assert.ok(merged);
  assert.equal(merged.x, 10n);
  assert.equal(merged.y, 20n);
  assert.equal(merged.w, 4);
  assert.equal(merged.h, 2);
  assert.equal(selectionContains(merged, 10n, 20n), true);
  assert.equal(selectionContains(merged, 11n, 20n), false);
  assert.equal(selectionContains(merged, 12n, 20n), true);
  assert.equal(selectionContains(merged, 13n, 21n), true);
});
