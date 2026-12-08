import { chunkOf, localOf, chunkOrigin, clampWorld } from './sha256.ts';
import { MAX_PIXEL_BATCH } from './protocol.ts';
import type { StampBatch, StampClipBounds, BuildStampResult } from './clipboard.ts';
import { colorsEqual, type RGB, type WorldPixel } from './editor.ts';

const MAX_DELTA_I16 = 32000n;

export interface DraftLayerChunk {
  cx: bigint;
  cy: bigint;
  pixels: Map<number, RGB>;
}

export interface DraftLayerData {
  id: string;
  name: string;
  visible: boolean;
  opacity: number;
  locked: boolean;
  chunks: Map<string, DraftLayerChunk>;
}

export interface SerializedLayerChunk {
  cx: string;
  cy: string;
  pixels: number[]; // flat [idx, r, g, b, ...]
}

export interface SerializedLayer {
  id: string;
  name: string;
  visible: boolean;
  opacity: number;
  locked: boolean;
  chunks: SerializedLayerChunk[];
}

export interface SerializedLayersV1 {
  version: 1;
  layers: SerializedLayer[];
}

export interface PixelDiff {
  x: bigint;
  y: bigint;
  before: RGB | null;
  after: RGB | null;
}

export interface HistoryEntry {
  target: 'live' | string;
  label: string;
  diffs: PixelDiff[];
}

export function layerChunkKey(cx: bigint, cy: bigint): string {
  return `${cx},${cy}`;
}

export function createDraftLayer(id: string, name: string): DraftLayerData {
  return {
    id,
    name,
    visible: true,
    opacity: 1,
    locked: false,
    chunks: new Map(),
  };
}

export function getLayerPixel(layer: DraftLayerData, x: bigint, y: bigint): RGB | null {
  const cx = chunkOf(x);
  const cy = chunkOf(y);
  const chunk = layer.chunks.get(layerChunkKey(cx, cy));
  if (!chunk) return null;
  const idx = localOf(y) * 256 + localOf(x);
  return chunk.pixels.get(idx) ?? null;
}

/** Set or clear (null) a pixel on a DraftLayerData. Returns the previous RGB | null value. */
export function setLayerPixel(layer: DraftLayerData, x: bigint, y: bigint, rgb: RGB | null): RGB | null {
  const cx = chunkOf(x);
  const cy = chunkOf(y);
  const key = layerChunkKey(cx, cy);
  const idx = localOf(y) * 256 + localOf(x);
  let chunk = layer.chunks.get(key);
  const prev = chunk ? (chunk.pixels.get(idx) ?? null) : null;

  if (rgb === null) {
    if (chunk) {
      chunk.pixels.delete(idx);
      if (chunk.pixels.size === 0) {
        layer.chunks.delete(key);
      }
    }
    return prev;
  }

  if (!chunk) {
    chunk = { cx, cy, pixels: new Map() };
    layer.chunks.set(key, chunk);
  }
  chunk.pixels.set(idx, { r: rgb.r, g: rgb.g, b: rgb.b });
  return prev;
}

/** Remove all pixels from a DraftLayerData and return them for optional undo capture. */
export function clearLayer(layer: DraftLayerData): Array<{ x: bigint; y: bigint; before: RGB }> {
  const removed: Array<{ x: bigint; y: bigint; before: RGB }> = [];
  for (const chunk of layer.chunks.values()) {
    const ox = chunkOrigin(chunk.cx);
    const oy = chunkOrigin(chunk.cy);
    for (const [idx, c] of chunk.pixels.entries()) {
      const lx = idx & 255;
      const ly = idx >> 8;
      removed.push({
        x: ox + BigInt(lx),
        y: oy + BigInt(ly),
        before: c,
      });
    }
  }
  layer.chunks.clear();
  return removed;
}

export function layerPixelCount(layer: DraftLayerData): number {
  let total = 0;
  for (const chunk of layer.chunks.values()) {
    total += chunk.pixels.size;
  }
  return total;
}

export function layerAllPixels(layer: DraftLayerData): WorldPixel[] {
  const out: WorldPixel[] = [];
  for (const chunk of layer.chunks.values()) {
    const ox = chunkOrigin(chunk.cx);
    const oy = chunkOrigin(chunk.cy);
    for (const [idx, c] of chunk.pixels.entries()) {
      const lx = idx & 255;
      const ly = idx >> 8;
      out.push({
        x: ox + BigInt(lx),
        y: oy + BigInt(ly),
        r: c.r,
        g: c.g,
        b: c.b,
      });
    }
  }
  return out;
}

/** Composite visible draft layers in bottom-to-top order (layers[0] is bottom). */
export function compositeVisibleLayers(
  layers: readonly DraftLayerData[],
  readBase: (x: bigint, y: bigint) => RGB = () => ({ r: 255, g: 255, b: 255 })
): WorldPixel[] {
  const merged = new Map<string, WorldPixel>();
  for (const layer of layers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    const alpha = Math.max(0, Math.min(1, layer.opacity));
    for (const chunk of layer.chunks.values()) {
      const ox = chunkOrigin(chunk.cx);
      const oy = chunkOrigin(chunk.cy);
      for (const [idx, c] of chunk.pixels.entries()) {
        const lx = idx & 255;
        const ly = idx >> 8;
        const wx = ox + BigInt(lx);
        const wy = oy + BigInt(ly);
        const key = `${wx},${wy}`;
        if (alpha >= 0.999) {
          merged.set(key, { x: wx, y: wy, r: c.r, g: c.g, b: c.b });
        } else {
          const under = merged.get(key) ?? readBase(wx, wy);
          merged.set(key, {
            x: wx,
            y: wy,
            r: Math.round(under.r * (1 - alpha) + c.r * alpha),
            g: Math.round(under.g * (1 - alpha) + c.g * alpha),
            b: Math.round(under.b * (1 - alpha) + c.b * alpha),
          });
        }
      }
    }
  }
  return Array.from(merged.values());
}

/** Merge upper layer pixels onto lower layer (respecting upper opacity against lower or white). */
export function mergeLayerDown(upper: DraftLayerData, lower: DraftLayerData): void {
  const alpha = Math.max(0, Math.min(1, upper.opacity));
  if (alpha <= 0) return;
  for (const chunk of upper.chunks.values()) {
    const ox = chunkOrigin(chunk.cx);
    const oy = chunkOrigin(chunk.cy);
    for (const [idx, c] of chunk.pixels.entries()) {
      const wx = ox + BigInt(idx & 255);
      const wy = oy + BigInt(idx >> 8);
      if (alpha >= 0.999) {
        setLayerPixel(lower, wx, wy, c);
      } else {
        const under = getLayerPixel(lower, wx, wy) ?? { r: 255, g: 255, b: 255 };
        setLayerPixel(lower, wx, wy, {
          r: Math.round(under.r * (1 - alpha) + c.r * alpha),
          g: Math.round(under.g * (1 - alpha) + c.g * alpha),
          b: Math.round(under.b * (1 - alpha) + c.b * alpha),
        });
      }
    }
  }
}

export function serializeLayers(layers: readonly DraftLayerData[]): SerializedLayersV1 {
  return {
    version: 1,
    layers: layers.map((l) => {
      const chunks: SerializedLayerChunk[] = [];
      for (const ch of l.chunks.values()) {
        if (ch.pixels.size === 0) continue;
        const flat: number[] = [];
        for (const [idx, rgb] of ch.pixels.entries()) {
          flat.push(idx, rgb.r, rgb.g, rgb.b);
        }
        chunks.push({ cx: ch.cx.toString(), cy: ch.cy.toString(), pixels: flat });
      }
      return {
        id: l.id,
        name: l.name,
        visible: l.visible,
        opacity: l.opacity,
        locked: l.locked,
        chunks,
      };
    }),
  };
}

export function deserializeLayers(raw: unknown): DraftLayerData[] {
  if (!raw || typeof raw !== 'object') return [];
  const doc = raw as { version?: unknown; layers?: unknown };
  if (doc.version !== 1 || !Array.isArray(doc.layers)) return [];

  const out: DraftLayerData[] = [];
  for (const item of doc.layers) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<SerializedLayer>;
    if (typeof obj.id !== 'string' || typeof obj.name !== 'string') continue;
    const layer = createDraftLayer(obj.id, obj.name);
    layer.visible = typeof obj.visible === 'boolean' ? obj.visible : true;
    layer.opacity = typeof obj.opacity === 'number' ? Math.max(0, Math.min(1, obj.opacity)) : 1;
    layer.locked = typeof obj.locked === 'boolean' ? obj.locked : false;
    if (Array.isArray(obj.chunks)) {
      for (const ch of obj.chunks) {
        if (!ch || typeof ch.cx !== 'string' || typeof ch.cy !== 'string' || !Array.isArray(ch.pixels)) continue;
        if (!/^-?\d+$/.test(ch.cx) || !/^-?\d+$/.test(ch.cy)) continue;
        const cx = BigInt(ch.cx);
        const cy = BigInt(ch.cy);
        const pixels = new Map<number, RGB>();
        for (let i = 0; i + 3 < ch.pixels.length; i += 4) {
          const idx = ch.pixels[i] | 0;
          if (idx < 0 || idx >= 65536) continue;
          pixels.set(idx, {
            r: ch.pixels[i + 1] & 255,
            g: ch.pixels[i + 2] & 255,
            b: ch.pixels[i + 3] & 255,
          });
        }
        if (pixels.size > 0) {
          layer.chunks.set(layerChunkKey(cx, cy), { cx, cy, pixels });
        }
      }
    }
    out.push(layer);
  }
  return out;
}

/** Partition arbitrary 64-bit WorldPixels into protocol-safe OpPixelBatch frames (optionally clipped to bounds). */
export function batchWorldPixels(
  pixels: readonly WorldPixel[],
  clipBounds?: StampClipBounds,
  maxBatchSize = MAX_PIXEL_BATCH
): BuildStampResult {
  const batches: StampBatch[] = [];
  const cap = Math.max(1, Math.min(MAX_PIXEL_BATCH, maxBatchSize | 0));
  let totalPixels = 0;
  let clippedPixels = 0;
  let curBatch: StampBatch | null = null;

  for (const p of pixels) {
    const wx = clampWorld(p.x);
    const wy = clampWorld(p.y);
    if (clipBounds && (wx < clipBounds.minX || wx > clipBounds.maxX || wy < clipBounds.minY || wy > clipBounds.maxY)) {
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
      r: p.r & 255,
      g: p.g & 255,
      b: p.b & 255,
    });
    totalPixels++;
  }

  return { batches, totalPixels, clippedPixels };
}

/** Bounded undo/redo transaction stack supporting both live canvas diffs and client-side draft layers. */
export class HistoryStack {
  private readonly maxEntries: number;
  private undoList: HistoryEntry[] = [];
  private redoList: HistoryEntry[] = [];
  private active: {
    target: 'live' | string;
    label: string;
    byCoord: Map<string, PixelDiff>;
  } | null = null;

  constructor(maxEntries = 40) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  begin(target: 'live' | string, label: string): void {
    if (this.active) {
      this.commit();
    }
    this.active = { target, label, byCoord: new Map() };
  }

  record(x: bigint, y: bigint, before: RGB | null, after: RGB | null): void {
    if (!this.active) return;
    const k = `${x},${y}`;
    const existing = this.active.byCoord.get(k);
    if (existing) {
      existing.after = after ? { ...after } : null;
      return;
    }
    this.active.byCoord.set(k, {
      x,
      y,
      before: before ? { ...before } : null,
      after: after ? { ...after } : null,
    });
  }

  commit(): HistoryEntry | null {
    if (!this.active) return null;
    const diffs: PixelDiff[] = [];
    for (const d of this.active.byCoord.values()) {
      if (!colorsEqual(d.before, d.after)) {
        diffs.push(d);
      }
    }
    const entry: HistoryEntry = {
      target: this.active.target,
      label: this.active.label,
      diffs,
    };
    this.active = null;
    if (diffs.length === 0) return null;
    this.undoList.push(entry);
    if (this.undoList.length > this.maxEntries) {
      this.undoList.shift();
    }
    this.redoList = [];
    return entry;
  }

  abort(): void {
    this.active = null;
  }

  push(entry: HistoryEntry): void {
    const diffs = entry.diffs.filter((d) => !colorsEqual(d.before, d.after));
    if (diffs.length === 0) return;
    this.undoList.push({ target: entry.target, label: entry.label, diffs });
    if (this.undoList.length > this.maxEntries) {
      this.undoList.shift();
    }
    this.redoList = [];
  }

  canUndo(): boolean {
    return this.undoList.length > 0;
  }

  canRedo(): boolean {
    return this.redoList.length > 0;
  }

  undo(): HistoryEntry | null {
    const entry = this.undoList.pop();
    if (!entry) return null;
    this.redoList.push(entry);
    return entry;
  }

  redo(): HistoryEntry | null {
    const entry = this.redoList.pop();
    if (!entry) return null;
    this.undoList.push(entry);
    return entry;
  }

  purgeLayer(layerId: string): void {
    if (layerId === 'live') return;
    this.undoList = this.undoList.filter((e) => e.target !== layerId);
    this.redoList = this.redoList.filter((e) => e.target !== layerId);
    if (this.active?.target === layerId) {
      this.active = null;
    }
  }
}
