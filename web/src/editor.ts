import { clampWorld, MIN_WORLD, MAX_WORLD } from './sha256.ts';
import type { PointTuple } from './raster.ts';
import type { ClipboardBuffer } from './clipboard.ts';

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export type DitherMode = 'solid' | 'checker' | 'checker-dual' | 'bayer25' | 'bayer75';
export type SymmetryMode = 'off' | 'h' | 'v' | 'quad';
export type ShadeMode = 'lighten' | 'darken';

export interface WorldBounds {
  minX: bigint;
  maxX: bigint;
  minY: bigint;
  maxY: bigint;
}

export interface WorldPixel {
  x: bigint;
  y: bigint;
  r: number;
  g: number;
  b: number;
}

export interface PalettePreset {
  id: string;
  name: string;
  colors: readonly string[];
}

export const PALETTE_PRESETS: readonly PalettePreset[] = [
  {
    id: 'pixelparty',
    name: 'PixelParty 32',
    colors: [
      '#000000', '#1e293b', '#475569', '#94a3b8', '#cbd5e1', '#ffffff', '#ef4444', '#f97316',
      '#f59e0b', '#eab308', '#84cc16', '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9',
      '#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e', '#881337',
      '#7c2d12', '#78350f', '#365314', '#14532d', '#164e63', '#1e3a8a', '#3b0764', '#500724',
    ],
  },
  {
    id: 'pico8',
    name: 'PICO-8 (16)',
    colors: [
      '#000000', '#1d2b53', '#7e2553', '#008751', '#ab5236', '#5f574f', '#c2c3c7', '#fff1e8',
      '#ff004d', '#ffa300', '#ffec27', '#00e436', '#29adff', '#83769c', '#ff77a8', '#ffccaa',
    ],
  },
  {
    id: 'sweetie16',
    name: 'Sweetie 16',
    colors: [
      '#1a1c2c', '#5d275d', '#b13e53', '#ef7d57', '#ffcd75', '#a7f070', '#38b764', '#257179',
      '#29366f', '#3b5dc9', '#41a6f6', '#73eff7', '#f4f4f4', '#94b0c2', '#566c86', '#333c57',
    ],
  },
  {
    id: 'endesga32',
    name: 'Endesga 32',
    colors: [
      '#be4a2f', '#d77643', '#ead4aa', '#e4a672', '#b86f50', '#733e39', '#3e2731', '#a22633',
      '#e43b44', '#f77622', '#feae34', '#fee761', '#63c74d', '#3e8948', '#265c42', '#193c3e',
      '#124e89', '#0099db', '#2ce8f5', '#ffffff', '#c0cbdc', '#8b9bb4', '#5a6988', '#3a4466',
      '#262b44', '#181425', '#ff0044', '#68386c', '#b55088', '#f6757a', '#e8b796', '#c28569',
    ],
  },
  {
    id: 'apollo',
    name: 'Apollo (24)',
    colors: [
      '#172038', '#253a5e', '#3c5e8b', '#4f8fba', '#73bed3', '#a4dddb', '#19332d', '#25562e',
      '#468232', '#75a743', '#a8ca58', '#d0da91', '#4d2b32', '#7a4841', '#ad7757', '#c09473',
      '#d7b594', '#e7d5b3', '#341c27', '#602c2c', '#884b2b', '#be772b', '#de9e41', '#e8c170',
    ],
  },
  {
    id: 'gameboy',
    name: 'GameBoy (4)',
    colors: ['#0f380f', '#306230', '#8bac0f', '#9bbc0f'],
  },
] as const;

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
] as const;

/** Positive Euclidean modulo for signed 64-bit world coordinates. */
export function modPos(v: bigint, m: bigint): number {
  return Number(((v % m) + m) % m);
}

/** Determine which color to paint at (x, y) under the active dither pattern. Returns null to skip pixel. */
export function ditherColorAt(
  x: bigint,
  y: bigint,
  mode: DitherMode,
  primary: RGB,
  secondary: RGB
): RGB | null {
  if (mode === 'solid') return primary;
  if (mode === 'checker') {
    return ((x + y) & 1n) === 0n ? primary : null;
  }
  if (mode === 'checker-dual') {
    return ((x + y) & 1n) === 0n ? primary : secondary;
  }
  const threshold = mode === 'bayer25' ? 4 : 12;
  const bx = modPos(x, 4n);
  const by = modPos(y, 4n);
  return BAYER_4X4[by][bx] < threshold ? primary : null;
}

/** Check if 3 consecutive 1px stroke points form an L-shaped jaggy corner where prev1 should be dropped. */
export function isPixelPerfectCorner(prev2: PointTuple, prev1: PointTuple, curr: PointTuple): boolean {
  const dx1 = prev1[0] - prev2[0];
  const dy1 = prev1[1] - prev2[1];
  const dx2 = curr[0] - prev1[0];
  const dy2 = curr[1] - prev1[1];
  const prev1Adj4 = (dx1 === 0n && (dy1 === 1n || dy1 === -1n)) || (dy1 === 0n && (dx1 === 1n || dx1 === -1n));
  const currAdj4 = (dx2 === 0n && (dy2 === 1n || dy2 === -1n)) || (dy2 === 0n && (dx2 === 1n || dx2 === -1n));
  if (!prev1Adj4 || !currAdj4) return false;
  const dx = curr[0] - prev2[0];
  const dy = curr[1] - prev2[1];
  return (dx === 1n || dx === -1n) && (dy === 1n || dy === -1n);
}

/** Filter a 1px stroke point sequence to remove L-shaped pixel-art jaggies. */
export function filterPixelPerfect(points: readonly PointTuple[]): PointTuple[] {
  const out: PointTuple[] = [];
  for (const pt of points) {
    if (out.length > 0 && out[out.length - 1][0] === pt[0] && out[out.length - 1][1] === pt[1]) {
      continue;
    }
    if (out.length >= 2 && isPixelPerfectCorner(out[out.length - 2], out[out.length - 1], pt)) {
      out.pop();
    }
    out.push(pt);
  }
  return out;
}

/** Expand a world coordinate into mirrored symmetry points around (axisX, axisY). */
export function expandSymmetryPoints(
  x: bigint,
  y: bigint,
  mode: SymmetryMode,
  axisX: bigint,
  axisY: bigint
): PointTuple[] {
  const cx = clampWorld(x);
  const cy = clampWorld(y);
  if (mode === 'off') return [[cx, cy]];

  const candidates: PointTuple[] = [[cx, cy]];
  const mx = clampWorld(axisX * 2n - cx);
  const my = clampWorld(axisY * 2n - cy);

  if (mode === 'h' || mode === 'quad') {
    candidates.push([mx, cy]);
  }
  if (mode === 'v' || mode === 'quad') {
    candidates.push([cx, my]);
  }
  if (mode === 'quad') {
    candidates.push([mx, my]);
  }

  const out: PointTuple[] = [];
  const seen = new Set<string>();
  for (const [px, py] of candidates) {
    const k = `${px},${py}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([px, py]);
  }
  return out;
}

export interface SymmetryAxisState {
  axisX: bigint;
  axisY: bigint;
  placed: boolean;
}

/** Return the center of selection when in view, otherwise the current viewport center. */
export function defaultSymmetryCenter(
  view: WorldBounds,
  selection: { x: bigint; y: bigint; w: number; h: number } | null
): readonly [bigint, bigint] {
  if (selection && selection.w > 0 && selection.h > 0) {
    const sx = selection.x + BigInt(Math.floor(selection.w / 2));
    const sy = selection.y + BigInt(Math.floor(selection.h / 2));
    if (sx >= view.minX && sx <= view.maxX && sy >= view.minY && sy <= view.maxY) {
      return [sx, sy];
    }
  }
  const vx = view.minX + (view.maxX - view.minX) / 2n;
  const vy = view.minY + (view.maxY - view.minY) / 2n;
  return [vx, vy];
}

/** Keep active symmetry axes inside the current viewport when enabling or switching modes. */
export function ensureSymmetryAxisInView(
  cur: SymmetryAxisState,
  mode: SymmetryMode,
  view: WorldBounds,
  selection: { x: bigint; y: bigint; w: number; h: number } | null
): SymmetryAxisState {
  if (mode === 'off') return cur;
  const [dx, dy] = defaultSymmetryCenter(view, selection);
  if (!cur.placed) {
    return { axisX: dx, axisY: dy, placed: true };
  }
  const visX = cur.axisX >= view.minX && cur.axisX <= view.maxX;
  const visY = cur.axisY >= view.minY && cur.axisY <= view.maxY;
  return {
    axisX: visX ? cur.axisX : dx,
    axisY: visY ? cur.axisY : dy,
    placed: true,
  };
}

export function colorsEqual(a: RGB | null, b: RGB | null): boolean {
  if (a === null || b === null) return a === b;
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/** Alpha-blend an opaque foreground RGB color over an underlying opaque RGB color. */
export function blendRGB(under: RGB, over: RGB, alpha: number): RGB {
  const a = Math.max(0, Math.min(1, alpha));
  if (a >= 1) return { r: over.r, g: over.g, b: over.b };
  if (a <= 0) return { r: under.r, g: under.g, b: under.b };
  return {
    r: clampByte(under.r + (over.r - under.r) * a),
    g: clampByte(under.g + (over.g - under.g) * a),
    b: clampByte(under.b + (over.b - under.b) * a),
  };
}

/** Convert RGB (0..255) to HSL (h in 0..360, s/l in 0..1). */
export function rgbToHsl(rgb: RGB): { h: number; s: number; l: number } {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s, l };
}

/** Convert HSL (h in 0..360, s/l in 0..1) back to RGB (0..255). */
export function hslToRgb(h: number, s: number, l: number): RGB {
  const hue = ((h % 360) + 360) % 360;
  if (s === 0) {
    const v = clampByte(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hueToChan = (t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return {
    r: clampByte(hueToChan(hue / 360 + 1 / 3) * 255),
    g: clampByte(hueToChan(hue / 360) * 255),
    b: clampByte(hueToChan(hue / 360 - 1 / 3) * 255),
  };
}

/** Lighten or darken an RGB pixel with optional pixel-art hue shifting (highlights warmer, shadows cooler). */
export function shadeColor(rgb: RGB, mode: ShadeMode, hueShift: boolean, step = 0.12): RGB {
  const hsl = rgbToHsl(rgb);
  const origChroma =
    (Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b)) / 255;
  const nextL =
    mode === 'lighten'
      ? Math.min(1, hsl.l + step)
      : Math.max(0, hsl.l - step);
  const maxChromaAtNextL = 1 - Math.abs(2 * nextL - 1);
  // Clamp saturation by original chroma so 1-bit near-white/near-black jitter never explodes to neon/pink.
  const nextS =
    origChroma <= 0.015 || maxChromaAtNextL <= 0
      ? 0
      : Math.min(hsl.s, origChroma / maxChromaAtNextL);
  let nextH = hsl.h;
  if (hueShift && origChroma > 0.05) {
    const targetHue = mode === 'lighten' ? 60 : 240;
    const delta = ((targetHue - hsl.h + 540) % 360) - 180;
    const nudge = Math.sign(delta) * Math.min(10, Math.abs(delta) * 0.25);
    nextH = (hsl.h + nudge + 360) % 360;
  }
  return hslToRgb(nextH, nextS, nextL);
}

export const MAX_FLOOD_FILL_PIXELS = 16_384;

export interface FloodFillResult {
  points: PointTuple[];
  exceededLimit: boolean;
  touchedBounds: boolean;
}

/** Contiguous 4-connected BFS flood fill constrained to WorldBounds. */
export function floodFillBounded(
  startX: bigint,
  startY: bigint,
  bounds: WorldBounds,
  readPixel: (x: bigint, y: bigint) => RGB | null,
  targetMatches: (c: RGB | null) => boolean,
  maxPixels = MAX_FLOOD_FILL_PIXELS
): FloodFillResult {
  const minX = bounds.minX < MIN_WORLD ? MIN_WORLD : bounds.minX;
  const maxX = bounds.maxX > MAX_WORLD ? MAX_WORLD : bounds.maxX;
  const minY = bounds.minY < MIN_WORLD ? MIN_WORLD : bounds.minY;
  const maxY = bounds.maxY > MAX_WORLD ? MAX_WORLD : bounds.maxY;

  if (startX < minX || startX > maxX || startY < minY || startY > maxY) {
    return { points: [], exceededLimit: false, touchedBounds: false };
  }
  if (!targetMatches(readPixel(startX, startY))) {
    return { points: [], exceededLimit: false, touchedBounds: false };
  }

  const out: PointTuple[] = [];
  const visited = new Set<string>();
  const queueX: bigint[] = [startX];
  const queueY: bigint[] = [startY];
  visited.add(`${startX},${startY}`);
  let touchedBounds = false;

  let head = 0;
  while (head < queueX.length) {
    if (out.length >= maxPixels) {
      return { points: [], exceededLimit: true, touchedBounds };
    }
    const x = queueX[head];
    const y = queueY[head];
    head++;
    if (x === minX || x === maxX || y === minY || y === maxY) {
      touchedBounds = true;
    }
    out.push([x, y]);

    const neighbors: readonly PointTuple[] = [
      [x - 1n, y],
      [x + 1n, y],
      [x, y - 1n],
      [x, y + 1n],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx < minX || nx > maxX || ny < minY || ny > maxY) continue;
      const k = `${nx},${ny}`;
      if (visited.has(k)) continue;
      visited.add(k);
      if (targetMatches(readPixel(nx, ny))) {
        queueX.push(nx);
        queueY.push(ny);
      }
    }
  }
  return { points: out, exceededLimit: false, touchedBounds };
}

/** Compute deduplicated 1px 4-connected perimeter points around a set of filled world pixels. */
export function computeOutlinePoints(filled: ReadonlyArray<PointTuple>): PointTuple[] {
  const filledSet = new Set<string>();
  for (const [x, y] of filled) {
    filledSet.add(`${x},${y}`);
  }
  const out: PointTuple[] = [];
  const seenOut = new Set<string>();
  for (const [x, y] of filled) {
    const neighbors: readonly PointTuple[] = [
      [x - 1n, y],
      [x + 1n, y],
      [x, y - 1n],
      [x, y + 1n],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx < MIN_WORLD || nx > MAX_WORLD || ny < MIN_WORLD || ny > MAX_WORLD) continue;
      const k = `${nx},${ny}`;
      if (filledSet.has(k) || seenOut.has(k)) continue;
      seenOut.add(k);
      out.push([nx, ny]);
    }
  }
  return out;
}

/** Add a 1px solid outline around non-transparent pixels in a ClipboardBuffer, padding by 1px per edge. */
export function outlineClipboardBuffer(
  buf: ClipboardBuffer,
  color: RGB,
  transparentWhite: boolean
): ClipboardBuffer {
  const newW = buf.w + 2;
  const newH = buf.h + 2;
  const out = new Uint8ClampedArray(newW * newH * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 255;
    out[i + 1] = 255;
    out[i + 2] = 255;
    out[i + 3] = 255;
  }

  const isFilled = (x: number, y: number): boolean => {
    if (x < 0 || x >= buf.w || y < 0 || y >= buf.h) return false;
    const off = (y * buf.w + x) * 4;
    if (buf.rgba[off + 3] === 0) return false;
    if (transparentWhite && buf.rgba[off] === 255 && buf.rgba[off + 1] === 255 && buf.rgba[off + 2] === 255) {
      return false;
    }
    return true;
  };

  for (let y = 0; y < newH; y++) {
    for (let x = 0; x < newW; x++) {
      const sx = x - 1;
      const sy = y - 1;
      const dst = (y * newW + x) * 4;
      if (isFilled(sx, sy)) {
        const src = (sy * buf.w + sx) * 4;
        out[dst] = buf.rgba[src];
        out[dst + 1] = buf.rgba[src + 1];
        out[dst + 2] = buf.rgba[src + 2];
        out[dst + 3] = buf.rgba[src + 3];
        continue;
      }
      if (isFilled(sx - 1, sy) || isFilled(sx + 1, sy) || isFilled(sx, sy - 1) || isFilled(sx, sy + 1)) {
        out[dst] = color.r;
        out[dst + 1] = color.g;
        out[dst + 2] = color.b;
        out[dst + 3] = 255;
      }
    }
  }
  return { w: newW, h: newH, rgba: out };
}

/** Parse hex lines (#rrggbb or rrggbb) or GIMP .gpl RGB triplets into deduplicated #rrggbb strings (max 128). */
export function parsePaletteText(input: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addHex = (hex: string): void => {
    const norm = hex.toLowerCase();
    if (seen.has(norm) || out.length >= 128) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#;') || line.startsWith('GIMP') || line.startsWith('Name:') || line.startsWith('Columns:')) {
      continue;
    }
    const gplMatch = /^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s+.*)?$/.exec(line);
    if (gplMatch) {
      const r = Number(gplMatch[1]);
      const g = Number(gplMatch[2]);
      const b = Number(gplMatch[3]);
      if (r <= 255 && g <= 255 && b <= 255) {
        addHex(
          `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
        );
      }
      continue;
    }
    for (const token of line.split(/[\s,;]+/)) {
      const m = /^#?([0-9a-f]{6})$/i.exec(token);
      if (m) {
        addHex(`#${m[1]}`);
      }
    }
  }
  return out;
}
