import {
  MIN_WORLD,
  MAX_WORLD,
  MAX_VIEWPORT_W,
  MAX_VIEWPORT_H,
  MAX_EXPORT_W,
  MAX_EXPORT_H,
  clampWorld,
  hashBookmark,
} from './sha256.ts';

export type OverlayFit = 'contain' | 'cover' | 'fill' | 'pixel';
export type OverlayAnchor = 'center' | 'tl';

export const DEFAULT_OVERLAY_W = MAX_VIEWPORT_W;
export const DEFAULT_OVERLAY_H = MAX_VIEWPORT_H;

export interface OverlayTarget {
  x: bigint;
  y: bigint;
  tag: string;
  isOrigin: boolean;
}

export interface OverlaySpec {
  targetX: bigint;
  targetY: bigint;
  camX: bigint;
  camY: bigint;
  viewW: number;
  viewH: number;
  tag: string;
  isOrigin: boolean;
  claimOwner: string | null;
  hasExplicitDims: boolean;
  hasExplicitAnchor: boolean;
  anchor: OverlayAnchor;
  bg: string;
  fit: OverlayFit;
  cursors: boolean;
  hud: boolean;
}

export interface BuildOverlayURLOptions {
  target: string;
  viewW?: number;
  viewH?: number;
  bg?: string;
  fit?: OverlayFit;
  anchor?: OverlayAnchor;
  cursors?: boolean;
  hud?: boolean;
}

export interface ClaimBoundsInput {
  owner: string;
  minX: bigint;
  minY: bigint;
  width: number;
  height: number;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function clampOverlayDim(val: number, max: number): number {
  if (!Number.isFinite(val)) return 1;
  const n = Math.trunc(val);
  if (n < 1) return 1;
  if (n > max) return max;
  return n;
}

/** Parse a viewport size token such as `800.600`, `1280x720`, or `1920×1080`. */
export function parseViewportToken(raw: string): { w: number; h: number } | null {
  const m = /^\s*(\d{1,5})\s*[xX.×]\s*(\d{1,5})\s*$/.exec(raw);
  if (!m) return null;
  const w = clampOverlayDim(Number(m[1]), MAX_EXPORT_W);
  const h = clampOverlayDim(Number(m[2]), MAX_EXPORT_H);
  return { w, h };
}

/** Parse 64-bit integer world coordinates from `x,y` or `@x,y`. */
export function parseCoordsToken(raw: string): { x: bigint; y: bigint } | null {
  const cleaned = raw.trim().replace(/^@/, '');
  const parts = cleaned.split(',');
  if (parts.length !== 2) return null;
  const xs = parts[0].trim();
  const ys = parts[1].trim();
  if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) return null;
  return {
    x: clampWorld(BigInt(xs)),
    y: clampWorld(BigInt(ys)),
  };
}

/** Parse `claim` or `claim:<username>` (without leading `#`, so `#claim` stays a hashtag bookmark). */
export function parseClaimTarget(raw: string): { owner: string } | null {
  const decoded = safeDecode(raw).trim();
  if (!decoded || decoded.startsWith('#')) return null;
  if (decoded.toLowerCase() === 'claim') {
    return { owner: '' };
  }
  const m = /^claim:(.*)$/i.exec(decoded);
  if (!m) return null;
  return { owner: m[1].trim() };
}

/** Resolve a claim-mode OverlaySpec to concrete world camera bounds. */
export function applyClaimBoundsToSpec(spec: OverlaySpec, claim: ClaimBoundsInput): OverlaySpec {
  const claimW = clampOverlayDim(claim.width, MAX_EXPORT_W);
  const claimH = clampOverlayDim(claim.height, MAX_EXPORT_H);
  const viewW = spec.hasExplicitDims ? spec.viewW : claimW;
  const viewH = spec.hasExplicitDims ? spec.viewH : claimH;
  const anchor: OverlayAnchor = spec.hasExplicitAnchor
    ? spec.anchor
    : spec.hasExplicitDims
      ? 'center'
      : 'tl';

  let targetX: bigint;
  let targetY: bigint;
  let rawCamX: bigint;
  let rawCamY: bigint;
  if (anchor === 'tl') {
    targetX = claim.minX;
    targetY = claim.minY;
    rawCamX = claim.minX;
    rawCamY = claim.minY;
  } else {
    targetX = claim.minX + BigInt(Math.floor(claimW / 2));
    targetY = claim.minY + BigInt(Math.floor(claimH / 2));
    rawCamX = targetX - BigInt(Math.floor(viewW / 2));
    rawCamY = targetY - BigInt(Math.floor(viewH / 2));
  }

  return {
    ...spec,
    claimOwner: claim.owner,
    targetX,
    targetY,
    camX: clampCamCoord(rawCamX, viewW),
    camY: clampCamCoord(rawCamY, viewH),
    viewW,
    viewH,
    anchor,
  };
}

/** Parse either `#origin`, `@x,y`/`x,y`, or a `#hashtag` / `hashtag` into 64-bit world coordinates. */
export function parseTargetToken(raw: string): OverlayTarget | null {
  const cleaned = safeDecode(raw).trim().replace(/^#+/, '').trim();
  if (!cleaned || cleaned.toLowerCase() === 'origin') {
    return { x: 0n, y: 0n, tag: 'origin', isOrigin: true };
  }
  const coords = parseCoordsToken(cleaned);
  if (coords) {
    return { x: coords.x, y: coords.y, tag: '', isOrigin: false };
  }
  const bm = hashBookmark(cleaned);
  if (!bm) return null;
  return { x: bm.x, y: bm.y, tag: bm.tag, isOrigin: false };
}

/** Parse a two-corner rectangle range such as `12,-8..148,34` or `@12,-8..148,34`. */
export function parseRangeToken(raw: string): { x: bigint; y: bigint; w: number; h: number } | null {
  const cleaned = safeDecode(raw).trim();
  const parts = cleaned.split('..');
  if (parts.length !== 2) return null;
  const a = parseCoordsToken(parts[0]);
  const b = parseCoordsToken(parts[1]);
  if (!a || !b) return null;

  const minX = a.x < b.x ? a.x : b.x;
  const maxX = a.x < b.x ? b.x : a.x;
  const minY = a.y < b.y ? a.y : b.y;
  const maxY = a.y < b.y ? b.y : a.y;

  const rawW = maxX - minX + 1n;
  const rawH = maxY - minY + 1n;
  const maxW = BigInt(MAX_EXPORT_W);
  const maxH = BigInt(MAX_EXPORT_H);
  const w = Number(rawW > maxW ? maxW : rawW);
  const h = Number(rawH > maxH ? maxH : rawH);
  return { x: minX, y: minY, w, h };
}

export function parseBgParam(raw: string | null): string {
  if (!raw) return '#ffffff';
  const s = raw.trim().toLowerCase();
  if (!s || s === 'white') return '#ffffff';
  if (s === 'transparent' || s === 'none' || s === 'clear') return 'transparent';
  const hex = /^#?([0-9a-f]{6})$/.exec(s);
  if (hex) return `#${hex[1]}`;
  return '#ffffff';
}

function parseFitParam(raw: string | null): OverlayFit {
  switch ((raw || '').trim().toLowerCase()) {
    case 'cover':
      return 'cover';
    case 'fill':
      return 'fill';
    case 'pixel':
      return 'pixel';
    default:
      return 'contain';
  }
}

function clampCamCoord(v: bigint, span: number): bigint {
  let out = clampWorld(v);
  const limit = MAX_WORLD - BigInt(span) + 1n;
  if (out > limit) out = limit;
  if (out < MIN_WORLD) out = MIN_WORLD;
  return out;
}

function isTruthyFlag(val: string | null): boolean {
  if (!val) return false;
  const s = val.trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

/** Parse `/overlay/<target>/<w>.<h>` or `/overlay#<target>/<w>x<h>` plus query options into a camera spec. */
export function parseOverlayURL(pathname: string, search: string, hash: string): OverlaySpec {
  const afterOverlay = pathname.replace(/^\/overlay\/?/i, '');
  const pathSegs = afterOverlay
    .split('/')
    .map((s) => safeDecode(s).trim())
    .filter((s) => s.length > 0);

  const hashBody = hash.trim().replace(/^#+/, '').trim();
  const hashSegs = hashBody
    ? hashBody
        .split('/')
        .map((s) => safeDecode(s).trim())
        .filter((s) => s.length > 0)
    : [];

  const params = new URLSearchParams(search);

  let dims: { w: number; h: number } | null = null;
  let target: OverlayTarget | null = null;
  let claimOwner: string | null = null;
  let defaultAnchor: OverlayAnchor = 'center';

  const qRect = params.get('rect');
  const range =
    (qRect ? parseRangeToken(qRect) : null) ??
    (pathSegs.length >= 1 ? parseRangeToken(pathSegs[0]) : null) ??
    (hashSegs.length >= 1 ? parseRangeToken(hashSegs[0]) : null);
  if (range) {
    target = { x: range.x, y: range.y, tag: '', isOrigin: false };
    dims = { w: range.w, h: range.h };
    defaultAnchor = 'tl';
  }

  const qw = params.get('w');
  const qh = params.get('h');
  if (!dims && qw !== null && qh !== null && /^\d{1,5}$/.test(qw.trim()) && /^\d{1,5}$/.test(qh.trim())) {
    dims = {
      w: clampOverlayDim(Number(qw.trim()), MAX_EXPORT_W),
      h: clampOverlayDim(Number(qh.trim()), MAX_EXPORT_H),
    };
  }
  if (!dims) {
    const qv = params.get('v') ?? params.get('view') ?? params.get('viewport');
    if (qv) dims = parseViewportToken(qv);
  }

  const parseClaimFromSegments = (segs: string[]): void => {
    if (segs.length === 0) return;
    if (segs[0].toLowerCase() === 'claim') {
      if (segs.length === 1) {
        claimOwner = '';
        return;
      }
      const maybeDims = parseViewportToken(segs[1]);
      if (maybeDims !== null) {
        claimOwner = '';
        if (!dims) dims = maybeDims;
      } else {
        claimOwner = segs[1];
        if (segs.length >= 3 && !dims) {
          dims = parseViewportToken(segs[2]);
        }
      }
      return;
    }
    const parsed = parseClaimTarget(segs[0]);
    if (parsed) {
      claimOwner = parsed.owner;
      if (segs.length >= 2 && !dims) {
        dims = parseViewportToken(segs[1]);
      }
    }
  };

  if (!range) {
    if (params.has('claim')) {
      claimOwner = (params.get('claim') ?? '').trim();
    }
    if (claimOwner === null) {
      parseClaimFromSegments(pathSegs);
    }
    if (claimOwner === null) {
      parseClaimFromSegments(hashSegs);
    }
  }

  if (claimOwner === null) {
    if (!dims && pathSegs.length >= 2) {
      dims = parseViewportToken(pathSegs[1]);
    }
    if (!dims && pathSegs.length === 1) {
      dims = parseViewportToken(pathSegs[0]);
    }
    if (!dims && hashSegs.length >= 2) {
      dims = parseViewportToken(hashSegs[1]);
    }
  } else {
    defaultAnchor = dims !== null ? 'center' : 'tl';
  }

  const hasExplicitDims = dims !== null;
  const viewW = dims ? dims.w : DEFAULT_OVERLAY_W;
  const viewH = dims ? dims.h : DEFAULT_OVERLAY_H;

  if (claimOwner !== null) {
    target = { x: 0n, y: 0n, tag: '', isOrigin: false };
  } else {
    const qx = params.get('x');
    const qy = params.get('y');
    if (!target && qx !== null && qy !== null && /^-?\d+$/.test(qx.trim()) && /^-?\d+$/.test(qy.trim())) {
      target = {
        x: clampWorld(BigInt(qx.trim())),
        y: clampWorld(BigInt(qy.trim())),
        tag: '',
        isOrigin: false,
      };
    }
    if (!target) {
      const qTag = params.get('tag');
      if (qTag) target = parseTargetToken(qTag);
    }
    if (!target && pathSegs.length >= 1 && parseViewportToken(pathSegs[0]) === null) {
      target = parseTargetToken(pathSegs[0]);
    }
    if (!target && hashSegs.length >= 1) {
      target = parseTargetToken(hashSegs[0]);
    }
    if (!target) {
      target = { x: 0n, y: 0n, tag: 'origin', isOrigin: true };
    }
  }

  const rawAnchor = params.get('anchor')?.trim().toLowerCase();
  const hasExplicitAnchor = rawAnchor === 'tl' || rawAnchor === 'center';
  const anchor: OverlayAnchor = rawAnchor === 'tl' ? 'tl' : rawAnchor === 'center' ? 'center' : defaultAnchor;
  const rawCamX = anchor === 'tl' ? target.x : target.x - BigInt(Math.floor(viewW / 2));
  const rawCamY = anchor === 'tl' ? target.y : target.y - BigInt(Math.floor(viewH / 2));

  const bg = isTruthyFlag(params.get('transparent')) ? 'transparent' : parseBgParam(params.get('bg'));
  const fit = parseFitParam(params.get('fit'));
  const cursors = isTruthyFlag(params.get('cursors'));
  const hud = isTruthyFlag(params.get('hud'));

  return {
    targetX: target.x,
    targetY: target.y,
    camX: clampCamCoord(rawCamX, viewW),
    camY: clampCamCoord(rawCamY, viewH),
    viewW,
    viewH,
    tag: target.tag,
    isOrigin: target.isOrigin,
    claimOwner,
    hasExplicitDims,
    hasExplicitAnchor,
    anchor,
    bg,
    fit,
    cursors,
    hud,
  };
}

/** Build a clean shareable `/overlay/...` URL from target + viewport dimensions + display options. */
export function buildOverlayURL(origin: string, opts: BuildOverlayURLOptions): string {
  const baseOrigin = origin.replace(/\/+$/, '');
  const q = new URLSearchParams();
  const bg = parseBgParam(opts.bg ?? '#ffffff');
  if (bg !== '#ffffff') q.set('bg', bg);
  if (opts.fit && opts.fit !== 'contain') q.set('fit', opts.fit);
  if (opts.cursors) q.set('cursors', '1');
  if (opts.hud) q.set('hud', '1');

  const claim = parseClaimTarget(opts.target);
  if (claim) {
    const targetPath = claim.owner ? `claim/${encodeURIComponent(claim.owner)}` : 'claim';
    if (opts.viewW !== undefined && opts.viewH !== undefined) {
      const w = clampOverlayDim(opts.viewW, MAX_EXPORT_W);
      const h = clampOverlayDim(opts.viewH, MAX_EXPORT_H);
      if (opts.anchor && opts.anchor !== 'center') q.set('anchor', opts.anchor);
      const query = q.toString();
      return `${baseOrigin}/overlay/${targetPath}/${w}x${h}${query ? `?${query}` : ''}`;
    }
    if (opts.anchor && opts.anchor !== 'tl') q.set('anchor', opts.anchor);
    const query = q.toString();
    return `${baseOrigin}/overlay/${targetPath}${query ? `?${query}` : ''}`;
  }

  const parsedTarget = parseTargetToken(opts.target) ?? { x: 0n, y: 0n, tag: 'origin', isOrigin: true };
  const w = clampOverlayDim(opts.viewW ?? DEFAULT_OVERLAY_W, MAX_EXPORT_W);
  const h = clampOverlayDim(opts.viewH ?? DEFAULT_OVERLAY_H, MAX_EXPORT_H);

  const targetSeg =
    parsedTarget.tag && !parsedTarget.isOrigin
      ? encodeURIComponent(parsedTarget.tag)
      : `${parsedTarget.x},${parsedTarget.y}`;

  if (opts.anchor && opts.anchor !== 'center') q.set('anchor', opts.anchor);

  const query = q.toString();
  return `${baseOrigin}/overlay/${targetSeg}/${w}x${h}${query ? `?${query}` : ''}`;
}
