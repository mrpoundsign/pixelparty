import { MIN_WORLD, MAX_WORLD } from './sha256.ts';
import { MAX_PIXEL_BATCH, type PixelDelta } from './protocol.ts';

export const MAX_CLIPBOARD_DIM = 512;
export const MAX_SELECTION_MASK_PIXELS = 4_194_304;
export const VIEWPORT_EDIT_MARGIN = 256n;
const MAX_DELTA_I16 = 32000n;

export interface SelectionRect {
  x: bigint;
  y: bigint;
  w: number;
  h: number;
  mask?: Uint8Array;
}

export interface ClipboardBuffer {
  w: number;
  h: number;
  rgba: Uint8ClampedArray;
}

export interface StampClipBounds {
  minX: bigint;
  maxX: bigint;
  minY: bigint;
  maxY: bigint;
}

export interface StampBatch {
  baseX: bigint;
  baseY: bigint;
  pixels: PixelDelta[];
}

export interface BuildStampResult {
  batches: StampBatch[];
  totalPixels: number;
  clippedPixels: number;
}

/** Normalize any two corner coordinates into a top-left + dimensions rectangle. */
export function normalizeSelection(x0: bigint, y0: bigint, x1: bigint, y1: bigint): SelectionRect {
  const minX = x0 < x1 ? x0 : x1;
  const maxX = x0 < x1 ? x1 : x0;
  const minY = y0 < y1 ? y0 : y1;
  const maxY = y0 < y1 ? y1 : y0;
  return {
    x: minX,
    y: minY,
    w: Number(maxX - minX + 1n),
    h: Number(maxY - minY + 1n),
  };
}

/** Return true if world coordinate (wx, wy) is inside the selection (respecting optional pixel mask). */
export function selectionContains(sel: SelectionRect, wx: bigint, wy: bigint): boolean {
  if (wx < sel.x || wx >= sel.x + BigInt(sel.w) || wy < sel.y || wy >= sel.y + BigInt(sel.h)) {
    return false;
  }
  if (!sel.mask) return true;
  return sel.mask[Number(wy - sel.y) * sel.w + Number(wx - sel.x)] === 1;
}

/** Build an arbitrary masked selection from a non-empty list of world coordinates. */
export function selectionFromPoints(points: ReadonlyArray<readonly [bigint, bigint]>): SelectionRect | null {
  if (points.length === 0) return null;
  let minX = points[0][0];
  let maxX = minX;
  let minY = points[0][1];
  let maxY = minY;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const w = Number(maxX - minX + 1n);
  const h = Number(maxY - minY + 1n);
  if (w * h > MAX_SELECTION_MASK_PIXELS) return null;
  const mask = new Uint8Array(w * h);
  for (const [x, y] of points) {
    mask[Number(y - minY) * w + Number(x - minX)] = 1;
  }
  return { x: minX, y: minY, w, h, mask };
}

/** Merge two selections into a single masked selection covering their union. */
export function unionSelections(a: SelectionRect, b: SelectionRect): SelectionRect | null {
  const aMaxX = a.x + BigInt(a.w - 1);
  const aMaxY = a.y + BigInt(a.h - 1);
  const bMaxX = b.x + BigInt(b.w - 1);
  const bMaxY = b.y + BigInt(b.h - 1);
  const minX = a.x < b.x ? a.x : b.x;
  const minY = a.y < b.y ? a.y : b.y;
  const maxX = aMaxX > bMaxX ? aMaxX : bMaxX;
  const maxY = aMaxY > bMaxY ? aMaxY : bMaxY;
  const w = Number(maxX - minX + 1n);
  const h = Number(maxY - minY + 1n);
  if (w * h > MAX_SELECTION_MASK_PIXELS) return null;

  const mask = new Uint8Array(w * h);
  const stamp = (sel: SelectionRect): void => {
    const ox = Number(sel.x - minX);
    const oy = Number(sel.y - minY);
    if (!sel.mask) {
      for (let y = 0; y < sel.h; y++) {
        const row = (oy + y) * w + ox;
        mask.fill(1, row, row + sel.w);
      }
      return;
    }
    for (let y = 0; y < sel.h; y++) {
      const dstRow = (oy + y) * w + ox;
      const srcRow = y * sel.w;
      for (let x = 0; x < sel.w; x++) {
        if (sel.mask[srcRow + x] === 1) {
          mask[dstRow + x] = 1;
        }
      }
    }
  };
  stamp(a);
  stamp(b);
  return { x: minX, y: minY, w, h, mask };
}

/** Match Go hub.pointNearViewport bounds so stamped/erased pixels stay within server validation. */
export function computeEditBounds(camX: bigint, camY: bigint, viewW: number, viewH: number): StampClipBounds {
  const minX = camX < MIN_WORLD + VIEWPORT_EDIT_MARGIN ? MIN_WORLD : camX - VIEWPORT_EDIT_MARGIN;
  let maxX = camX + BigInt(viewW) - 1n + VIEWPORT_EDIT_MARGIN;
  if (maxX > MAX_WORLD) maxX = MAX_WORLD;

  const minY = camY < MIN_WORLD + VIEWPORT_EDIT_MARGIN ? MIN_WORLD : camY - VIEWPORT_EDIT_MARGIN;
  let maxY = camY + BigInt(viewH) - 1n + VIEWPORT_EDIT_MARGIN;
  if (maxY > MAX_WORLD) maxY = MAX_WORLD;

  return { minX, maxX, minY, maxY };
}

/** Report whether an entire selection rectangle falls inside the allowed edit bounds. */
export function rectWithinBounds(sel: SelectionRect, bounds: StampClipBounds): boolean {
  if (sel.w <= 0 || sel.h <= 0) return false;
  const maxX = sel.x + BigInt(sel.w - 1);
  const maxY = sel.y + BigInt(sel.h - 1);
  return sel.x >= bounds.minX && sel.y >= bounds.minY && maxX <= bounds.maxX && maxY <= bounds.maxY;
}

/** Center the clipboard stamp on the hovered world pixel. */
export function stampTopLeft(cursorX: bigint, cursorY: bigint, w: number, h: number): readonly [bigint, bigint] {
  return [cursorX - BigInt(Math.floor(w / 2)), cursorY - BigInt(Math.floor(h / 2))];
}

/** Return a horizontally mirrored copy of the clipboard buffer. */
export function flipHorizontal(buf: ClipboardBuffer): ClipboardBuffer {
  const out = new Uint8ClampedArray(buf.rgba.length);
  const { w, h, rgba } = buf;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x++) {
      const src = rowOff + x * 4;
      const dst = rowOff + (w - 1 - x) * 4;
      out[dst] = rgba[src];
      out[dst + 1] = rgba[src + 1];
      out[dst + 2] = rgba[src + 2];
      out[dst + 3] = rgba[src + 3];
    }
  }
  return { w, h, rgba: out };
}

/** Return a vertically mirrored copy of the clipboard buffer. */
export function flipVertical(buf: ClipboardBuffer): ClipboardBuffer {
  const out = new Uint8ClampedArray(buf.rgba.length);
  const { w, h, rgba } = buf;
  const rowBytes = w * 4;
  for (let y = 0; y < h; y++) {
    const srcStart = y * rowBytes;
    const dstStart = (h - 1 - y) * rowBytes;
    out.set(rgba.subarray(srcStart, srcStart + rowBytes), dstStart);
  }
  return { w, h, rgba: out };
}

/** Return a 90-degree clockwise rotated copy of the clipboard buffer. */
export function rotateClockwise90(buf: ClipboardBuffer): ClipboardBuffer {
  const dstW = buf.h;
  const dstH = buf.w;
  const out = new Uint8ClampedArray(buf.rgba.length);
  const { w, h, rgba } = buf;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const src = (y * w + x) * 4;
      const dx = dstW - 1 - y;
      const dy = x;
      const dst = (dy * dstW + dx) * 4;
      out[dst] = rgba[src];
      out[dst + 1] = rgba[src + 1];
      out[dst + 2] = rgba[src + 2];
      out[dst + 3] = rgba[src + 3];
    }
  }
  return { w: dstW, h: dstH, rgba: out };
}

/** Build preview RGBA bytes where pure white (#ffffff) pixels become transparent if enabled. */
export function buildPreviewRGBA(buf: ClipboardBuffer, transparentWhite: boolean): Uint8ClampedArray {
  const out = new Uint8ClampedArray(buf.rgba.length);
  const { rgba } = buf;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = transparentWhite && r === 255 && g === 255 && b === 255 ? 0 : 255;
  }
  return out;
}

/** Convert a clipboard stamp anchored at (originX, originY) into wire-safe OP_PIXEL_BATCH slices. */
export function buildStampBatches(
  buf: ClipboardBuffer,
  originX: bigint,
  originY: bigint,
  bounds: StampClipBounds,
  transparentWhite: boolean,
  maxBatchSize = MAX_PIXEL_BATCH
): BuildStampResult {
  const batches: StampBatch[] = [];
  const cap = Math.max(1, Math.min(MAX_PIXEL_BATCH, maxBatchSize | 0));
  let totalPixels = 0;
  let clippedPixels = 0;

  let curBatch: StampBatch | null = null;
  const { w, h, rgba } = buf;

  for (let y = 0; y < h; y++) {
    const wy = originY + BigInt(y);
    const inY = wy >= bounds.minY && wy <= bounds.maxY;
    for (let x = 0; x < w; x++) {
      const off = (y * w + x) * 4;
      const r = rgba[off];
      const g = rgba[off + 1];
      const b = rgba[off + 2];
      if (transparentWhite && r === 255 && g === 255 && b === 255) {
        continue;
      }

      const wx = originX + BigInt(x);
      if (!inY || wx < bounds.minX || wx > bounds.maxX) {
        clippedPixels++;
        continue;
      }

      if (curBatch === null || curBatch.pixels.length >= cap) {
        curBatch = { baseX: wx, baseY: wy, pixels: [] };
        batches.push(curBatch);
      }

      let dxB = wx - curBatch.baseX;
      let dyB = wy - curBatch.baseY;
      if (dxB < -MAX_DELTA_I16 || dxB > MAX_DELTA_I16 || dyB < -MAX_DELTA_I16 || dyB > MAX_DELTA_I16) {
        curBatch = { baseX: wx, baseY: wy, pixels: [] };
        batches.push(curBatch);
        dxB = 0n;
        dyB = 0n;
      }

      curBatch.pixels.push({
        dx: Number(dxB),
        dy: Number(dyB),
        r,
        g,
        b,
      });
      totalPixels++;
    }
  }

  return { batches, totalPixels, clippedPixels };
}
