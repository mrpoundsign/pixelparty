import { MAX_VIEWPORT_W, MAX_VIEWPORT_H, MIN_WORLD, MAX_WORLD } from './sha256.ts';

export const MAX_BRUSH_SIZE = 8;
export const MAX_STROKE_POINTS = 512;

export const TOOL = Object.freeze({
  LINE: 1,
  RECT: 2,
  RECT_FILLED: 3,
  CIRCLE: 4,
  CIRCLE_FILLED: 5,
} as const);

export type ToolId = (typeof TOOL)[keyof typeof TOOL];
export type PointTuple = readonly [bigint, bigint];

export function rasterizeLine(x0: bigint, y0: bigint, x1: bigint, y1: bigint): PointTuple[] {
  const dx = Number(x1 - x0);
  const dy = Number(y1 - y0);
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;

  const pts: PointTuple[] = [];
  let x = 0;
  let y = 0;
  let err = ax - ay;
  for (;;) {
    pts.push([x0 + BigInt(x), y0 + BigInt(y)]);
    if (x === dx && y === dy) break;
    const e2 = 2 * err;
    if (e2 > -ay) {
      err -= ay;
      x += sx;
    }
    if (e2 < ax) {
      err += ax;
      y += sy;
    }
  }
  return pts;
}

export function rasterizeRect(x0: bigint, y0: bigint, x1: bigint, y1: bigint, filled = false): PointTuple[] {
  const minX = x0 < x1 ? x0 : x1;
  const maxX = x0 < x1 ? x1 : x0;
  const minY = y0 < y1 ? y0 : y1;
  const maxY = y0 < y1 ? y1 : y0;
  const w = Number(maxX - minX);
  const h = Number(maxY - minY);

  const pts: PointTuple[] = [];
  if (filled || w <= 1 || h <= 1) {
    for (let y = 0; y <= h; y++) {
      const wy = minY + BigInt(y);
      for (let x = 0; x <= w; x++) {
        pts.push([minX + BigInt(x), wy]);
      }
    }
    return pts;
  }

  const botY = minY + BigInt(h);
  for (let x = 0; x <= w; x++) {
    pts.push([minX + BigInt(x), minY]);
  }
  for (let y = 1; y < h; y++) {
    const wy = minY + BigInt(y);
    pts.push([minX, wy]);
    pts.push([minX + BigInt(w), wy]);
  }
  for (let x = 0; x <= w; x++) {
    pts.push([minX + BigInt(x), botY]);
  }
  return pts;
}

export function rasterizeEllipse(x0: bigint, y0: bigint, x1: bigint, y1: bigint, filled = false): PointTuple[] {
  const minX = x0 < x1 ? x0 : x1;
  const maxX = x0 < x1 ? x1 : x0;
  const minY = y0 < y1 ? y0 : y1;
  const maxY = y0 < y1 ? y1 : y0;
  const w = Number(maxX - minX);
  const h = Number(maxY - minY);

  if (w <= 1 || h <= 1) {
    return rasterizeRect(minX, minY, maxX, maxY, true);
  }

  const left = new Int32Array(h + 1);
  const right = new Int32Array(h + 1);
  const seen = new Uint8Array(h + 1);

  const recordSpan = (sx0: number, sx1: number, sy: number): void => {
    if (sy < 0 || sy > h) return;
    if (sx0 < 0) sx0 = 0;
    if (sx1 > w) sx1 = w;
    if (sx0 > sx1) return;
    if (!seen[sy]) {
      left[sy] = sx0;
      right[sy] = sx1;
      seen[sy] = 1;
      return;
    }
    if (sx0 < left[sy]) left[sy] = sx0;
    if (sx1 > right[sy]) right[sy] = sx1;
  };

  const a = w;
  const b = h;
  const b1 = b & 1;

  let lx0 = 0;
  let lx1 = a;
  let ly0 = (b + 1) >> 1;
  let ly1 = ly0 - b1;

  let dx = 4 * (1 - a) * b * b;
  let dy = 4 * (b1 + 1) * a * a;
  let err = dx + dy + b1 * a * a;

  const a8 = 8 * a * a;
  const b8 = 8 * b * b;

  const pts: PointTuple[] = [];
  const outlineSeen = new Set<number>();
  const addOutline = (px: number, py: number): void => {
    if (px < 0 || px > a || py < 0 || py > b) return;
    const key = py * (w + 1) + px;
    if (outlineSeen.has(key)) return;
    outlineSeen.add(key);
    pts.push([minX + BigInt(px), minY + BigInt(py)]);
  };

  for (;;) {
    if (filled) {
      recordSpan(lx0, lx1, ly0);
      recordSpan(lx0, lx1, ly1);
    } else {
      addOutline(lx1, ly0);
      addOutline(lx0, ly0);
      addOutline(lx0, ly1);
      addOutline(lx1, ly1);
    }

    const e2 = 2 * err;
    if (e2 <= dy) {
      ly0++;
      ly1--;
      dy += a8;
      err += dy;
    }
    if (e2 >= dx || 2 * err > dy) {
      lx0++;
      lx1--;
      dx += b8;
      err += dx;
    }
    if (lx0 > lx1) break;
  }

  while (ly0 - ly1 <= b) {
    if (filled) {
      recordSpan(lx0 - 1, lx1 + 1, ly0);
      recordSpan(lx0 - 1, lx1 + 1, ly1);
    } else {
      addOutline(lx0 - 1, ly0);
      addOutline(lx1 + 1, ly0);
      addOutline(lx0 - 1, ly1);
      addOutline(lx1 + 1, ly1);
    }
    ly0++;
    ly1--;
  }

  if (!filled) return pts;

  const filledPts: PointTuple[] = [];
  for (let y = 0; y <= h; y++) {
    if (!seen[y]) continue;
    const wy = minY + BigInt(y);
    for (let x = left[y]; x <= right[y]; x++) {
      filledPts.push([minX + BigInt(x), wy]);
    }
  }
  return filledPts;
}

function brushOffsets(size: number): readonly (readonly [number, number])[] {
  let s = size | 0;
  if (s <= 1) return [[0, 0]];
  if (s > MAX_BRUSH_SIZE) s = MAX_BRUSH_SIZE;
  const rLo = -Math.floor((s - 1) / 2);
  const rHi = Math.floor(s / 2);
  const sum = rLo + rHi;
  const s2 = s * s;
  const offsets: [number, number][] = [];
  for (let dy = rLo; dy <= rHi; dy++) {
    const cy2 = 2 * dy - sum;
    for (let dx = rLo; dx <= rHi; dx++) {
      const cx2 = 2 * dx - sum;
      if (cx2 * cx2 + cy2 * cy2 <= s2) {
        offsets.push([dx, dy]);
      }
    }
  }
  return offsets;
}

function expandWithBrush(base: readonly PointTuple[], size: number): PointTuple[] {
  const s = size | 0;
  if (s <= 1 || base.length === 0) return [...base];
  const offsets = brushOffsets(s);
  const seen = new Set<string>();
  const out: PointTuple[] = [];
  for (const [x, y] of base) {
    for (const [dx, dy] of offsets) {
      const px = x + BigInt(dx);
      const py = y + BigInt(dy);
      if (px < MIN_WORLD || px > MAX_WORLD || py < MIN_WORLD || py > MAX_WORLD) continue;
      const key = `${px},${py}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([px, py]);
    }
  }
  return out;
}

export function rasterizeShape(
  tool: ToolId | number,
  x0: bigint,
  y0: bigint,
  x1: bigint,
  y1: bigint,
  size = 1
): PointTuple[] {
  const spanX = x0 < x1 ? x1 - x0 : x0 - x1;
  const spanY = y0 < y1 ? y1 - y0 : y0 - y1;
  if (spanX > BigInt(MAX_VIEWPORT_W) || spanY > BigInt(MAX_VIEWPORT_H)) {
    throw new Error('shape exceeds maximum viewport bounds');
  }

  switch (tool) {
    case TOOL.LINE:
      return expandWithBrush(rasterizeLine(x0, y0, x1, y1), size);
    case TOOL.RECT:
      return expandWithBrush(rasterizeRect(x0, y0, x1, y1, false), size);
    case TOOL.RECT_FILLED:
      return rasterizeRect(x0, y0, x1, y1, true);
    case TOOL.CIRCLE:
      return expandWithBrush(rasterizeEllipse(x0, y0, x1, y1, false), size);
    case TOOL.CIRCLE_FILLED:
      return rasterizeEllipse(x0, y0, x1, y1, true);
    default:
      throw new Error(`unknown shape tool: ${tool}`);
  }
}

export function brushDisk(cx: bigint, cy: bigint, size: number): PointTuple[] {
  return brushOffsets(size).map(([dx, dy]) => [cx + BigInt(dx), cy + BigInt(dy)]);
}

export function rasterizeStroke(points: readonly PointTuple[], size = 1): PointTuple[] {
  if (points.length === 0 || points.length > MAX_STROKE_POINTS) {
    throw new Error('invalid stroke points');
  }
  for (const [x, y] of points) {
    if (x < MIN_WORLD || x > MAX_WORLD || y < MIN_WORLD || y > MAX_WORLD) {
      throw new Error('coordinates outside world bounds');
    }
  }
  if (points.length === 1) {
    return expandWithBrush(points, size);
  }
  const center: PointTuple[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    const spanX = x1 >= x0 ? x1 - x0 : x0 - x1;
    const spanY = y1 >= y0 ? y1 - y0 : y0 - y1;
    if (spanX > BigInt(MAX_VIEWPORT_W) || spanY > BigInt(MAX_VIEWPORT_H)) {
      throw new Error('stroke segment exceeds maximum viewport bounds');
    }
    for (const [px, py] of rasterizeLine(x0, y0, x1, y1)) {
      const key = `${px},${py}`;
      if (seen.has(key)) continue;
      seen.add(key);
      center.push([px, py]);
    }
  }
  return expandWithBrush(center, size);
}

export function constrainLine45(x0: bigint, y0: bigint, x1: bigint, y1: bigint): PointTuple {
  const dx = Number(x1 - x0);
  const dy = Number(y1 - y0);
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax === 0 && ay === 0) return [x1, y1];
  if (ax > ay * 2) return [x1, y0];
  if (ay > ax * 2) return [x0, y1];
  const len = Math.max(ax, ay);
  return [
    x0 + BigInt(dx < 0 ? -len : len),
    y0 + BigInt(dy < 0 ? -len : len),
  ];
}

export function constrainSquare(x0: bigint, y0: bigint, x1: bigint, y1: bigint): PointTuple {
  const dx = Number(x1 - x0);
  const dy = Number(y1 - y0);
  const len = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), MAX_VIEWPORT_H);
  return [
    x0 + BigInt(dx < 0 ? -len : len),
    y0 + BigInt(dy < 0 ? -len : len),
  ];
}
