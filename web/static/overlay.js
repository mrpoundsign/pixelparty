// web/src/sha256.ts
var CHUNK_SHIFT = 8n;
var CHUNK_SIZE = 256;
var CHUNK_MASK = 255n;
var MAX_VIEWPORT_W = 800;
var MAX_VIEWPORT_H = 600;
var MAX_EXPORT_W = 1920;
var MAX_EXPORT_H = 1080;
var GUARD_MARGIN = 1n << 20n;
var MIN_WORLD = -(1n << 63n) + GUARD_MARGIN;
var MAX_WORLD = (1n << 63n) - 1n - GUARD_MARGIN;
var K = new Uint32Array([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);
var H_INIT = new Uint32Array([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);
function rotr(x, n) {
  return x >>> n | x << 32 - n;
}
function sha256Bytes(msg) {
  const bitLen = BigInt(msg.length) * 8n;
  const padLen = msg.length + 9 + 63 >> 6 << 6;
  const buf = new Uint8Array(padLen);
  buf.set(msg, 0);
  buf[msg.length] = 128;
  const view = new DataView(buf.buffer);
  view.setBigUint64(padLen - 8, bitLen, false);
  const H = new Uint32Array(H_INIT);
  const W = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ W[i - 15] >>> 3;
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ W[i - 2] >>> 10;
      W[i] = W[i - 16] + s0 + W[i - 7] + s1 >>> 0;
    }
    let a = H[0];
    let b = H[1];
    let c = H[2];
    let d = H[3];
    let e = H[4];
    let f = H[5];
    let g = H[6];
    let h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = e & f ^ ~e & g;
      const temp1 = h + S1 + ch + K[i] + W[i] >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = a & b ^ a & c ^ b & c;
      const temp2 = S0 + maj >>> 0;
      h = g;
      g = f;
      f = e;
      e = d + temp1 >>> 0;
      d = c;
      c = b;
      b = a;
      a = temp1 + temp2 >>> 0;
    }
    H[0] = H[0] + a >>> 0;
    H[1] = H[1] + b >>> 0;
    H[2] = H[2] + c >>> 0;
    H[3] = H[3] + d >>> 0;
    H[4] = H[4] + e >>> 0;
    H[5] = H[5] + f >>> 0;
    H[6] = H[6] + g >>> 0;
    H[7] = H[7] + h >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    outView.setUint32(i * 4, H[i], false);
  }
  return out;
}
function clampWorld(v) {
  const bv = BigInt(v);
  if (bv < MIN_WORLD) return MIN_WORLD;
  if (bv > MAX_WORLD) return MAX_WORLD;
  return bv;
}
function chunkOf(v) {
  return v >> CHUNK_SHIFT;
}
function localOf(v) {
  return Number(v & CHUNK_MASK);
}
function chunkOrigin(c) {
  return c << CHUNK_SHIFT;
}
var CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
function normalizeTag(raw) {
  let s = raw.trim().replace(/^#+/, "").trim();
  if (!s || CONTROL_RE.test(s)) return "";
  s = s.toLowerCase();
  const runes = Array.from(s);
  if (runes.length > 64) {
    s = runes.slice(0, 64).join("");
  }
  return s;
}
var textEncoder = new TextEncoder();
function hashBookmark(raw) {
  const tag = normalizeTag(raw);
  if (!tag) return null;
  const sum = sha256Bytes(textEncoder.encode(tag));
  const view = new DataView(sum.buffer);
  const x = clampWorld(view.getBigInt64(0, false));
  const y = clampWorld(view.getBigInt64(8, false));
  return { tag, x, y };
}

// web/src/raster.ts
var MAX_BRUSH_SIZE = 8;
var MAX_STROKE_POINTS = 512;
var TOOL = Object.freeze({
  LINE: 1,
  RECT: 2,
  RECT_FILLED: 3,
  CIRCLE: 4,
  CIRCLE_FILLED: 5
});
function rasterizeLine(x0, y0, x1, y1) {
  const dx = Number(x1 - x0);
  const dy = Number(y1 - y0);
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;
  const pts = [];
  let x = 0;
  let y = 0;
  let err = ax - ay;
  for (; ; ) {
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
function rasterizeRect(x0, y0, x1, y1, filled = false) {
  const minX = x0 < x1 ? x0 : x1;
  const maxX = x0 < x1 ? x1 : x0;
  const minY = y0 < y1 ? y0 : y1;
  const maxY = y0 < y1 ? y1 : y0;
  const w = Number(maxX - minX);
  const h = Number(maxY - minY);
  const pts = [];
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
function rasterizeEllipse(x0, y0, x1, y1, filled = false) {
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
  const recordSpan = (sx0, sx1, sy) => {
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
  let ly0 = b + 1 >> 1;
  let ly1 = ly0 - b1;
  let dx = 4 * (1 - a) * b * b;
  let dy = 4 * (b1 + 1) * a * a;
  let err = dx + dy + b1 * a * a;
  const a8 = 8 * a * a;
  const b8 = 8 * b * b;
  const pts = [];
  const outlineSeen = /* @__PURE__ */ new Set();
  const addOutline = (px, py) => {
    if (px < 0 || px > a || py < 0 || py > b) return;
    const key = py * (w + 1) + px;
    if (outlineSeen.has(key)) return;
    outlineSeen.add(key);
    pts.push([minX + BigInt(px), minY + BigInt(py)]);
  };
  for (; ; ) {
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
  const filledPts = [];
  for (let y = 0; y <= h; y++) {
    if (!seen[y]) continue;
    const wy = minY + BigInt(y);
    for (let x = left[y]; x <= right[y]; x++) {
      filledPts.push([minX + BigInt(x), wy]);
    }
  }
  return filledPts;
}
function brushOffsets(size) {
  let s = size | 0;
  if (s <= 1) return [[0, 0]];
  if (s > MAX_BRUSH_SIZE) s = MAX_BRUSH_SIZE;
  const rLo = -Math.floor((s - 1) / 2);
  const rHi = Math.floor(s / 2);
  const sum = rLo + rHi;
  const s2 = s * s;
  const offsets = [];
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
function expandWithBrush(base, size) {
  const s = size | 0;
  if (s <= 1 || base.length === 0) return [...base];
  const offsets = brushOffsets(s);
  const seen = /* @__PURE__ */ new Set();
  const out = [];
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
function rasterizeShape(tool, x0, y0, x1, y1, size = 1) {
  const spanX = x0 < x1 ? x1 - x0 : x0 - x1;
  const spanY = y0 < y1 ? y1 - y0 : y0 - y1;
  if (spanX > BigInt(MAX_VIEWPORT_W) || spanY > BigInt(MAX_VIEWPORT_H)) {
    throw new Error("shape exceeds maximum viewport bounds");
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
function rasterizeStroke(points, size = 1) {
  if (points.length === 0 || points.length > MAX_STROKE_POINTS) {
    throw new Error("invalid stroke points");
  }
  for (const [x, y] of points) {
    if (x < MIN_WORLD || x > MAX_WORLD || y < MIN_WORLD || y > MAX_WORLD) {
      throw new Error("coordinates outside world bounds");
    }
  }
  if (points.length === 1) {
    return expandWithBrush(points, size);
  }
  const center = [];
  const seen = /* @__PURE__ */ new Set();
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    const spanX = x1 >= x0 ? x1 - x0 : x0 - x1;
    const spanY = y1 >= y0 ? y1 - y0 : y0 - y1;
    if (spanX > BigInt(MAX_VIEWPORT_W) || spanY > BigInt(MAX_VIEWPORT_H)) {
      throw new Error("stroke segment exceeds maximum viewport bounds");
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

// web/src/protocol.ts
var OP = Object.freeze({
  HELLO: 1,
  VIEWPORT: 2,
  PIXEL_BATCH: 3,
  SHAPE: 4,
  CHAT_SEND: 5,
  CURSOR: 6,
  STROKE: 7,
  WELCOME: 129,
  CHUNK_PNG: 130,
  PIXEL_BATCH_BROADCAST: 131,
  SHAPE_BROADCAST: 132,
  CHAT_MSG: 133,
  CHAT_HISTORY: 134,
  PRESENCE: 135,
  CURSOR_BROADCAST: 136,
  CURSOR_LEAVE: 137,
  STROKE_BROADCAST: 138,
  CHUNK_SPARSE: 139,
  CLAIMS_CHANGED: 140,
  ERROR: 143
});
var encoder = new TextEncoder();
var decoder = new TextDecoder();
function readU16String(view, bytes, offset) {
  const len = view.getUint16(offset, false);
  const start = offset + 2;
  const end = start + len;
  return [decoder.decode(bytes.subarray(start, end)), end];
}
function encodeViewport(camX, camY, viewW, viewH) {
  const buf = new ArrayBuffer(21);
  const view = new DataView(buf);
  view.setUint8(0, OP.VIEWPORT);
  view.setBigInt64(1, camX, false);
  view.setBigInt64(9, camY, false);
  view.setUint16(17, viewW, false);
  view.setUint16(19, viewH, false);
  return buf;
}
function decodeChatEntry(view, bytes, offset) {
  const id = view.getBigInt64(offset, false);
  const createdAt = view.getBigInt64(offset + 8, false);
  const x = view.getBigInt64(offset + 16, false);
  const y = view.getBigInt64(offset + 24, false);
  let [username, off] = readU16String(view, bytes, offset + 32);
  let message;
  [message, off] = readU16String(view, bytes, off);
  return [{ id, createdAt: Number(createdAt), x, y, username, message }, off];
}
function decodeMessage(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 1) throw new Error("empty binary frame");
  const view = new DataView(buffer);
  const op = view.getUint8(0);
  switch (op) {
    case OP.WELCOME: {
      const clientId = view.getUint32(1, false);
      const maxViewW = view.getUint16(5, false);
      const maxViewH = view.getUint16(7, false);
      const chunkSize = view.getUint16(9, false);
      const regionSize = view.getUint16(11, false);
      const [username] = readU16String(view, bytes, 13);
      return { op, clientId, maxViewW, maxViewH, chunkSize, regionSize, username };
    }
    case OP.CHUNK_PNG: {
      const cx = view.getBigInt64(1, false);
      const cy = view.getBigInt64(9, false);
      const version = view.getBigUint64(17, false);
      const png = bytes.subarray(25);
      return { op, cx, cy, version, png };
    }
    case OP.PIXEL_BATCH_BROADCAST: {
      const baseX = view.getBigInt64(1, false);
      const baseY = view.getBigInt64(9, false);
      const count = view.getUint16(17, false);
      const pixels = new Array(count);
      let off = 19;
      for (let i = 0; i < count; i++) {
        pixels[i] = {
          dx: view.getInt16(off, false),
          dy: view.getInt16(off + 2, false),
          r: view.getUint8(off + 4),
          g: view.getUint8(off + 5),
          b: view.getUint8(off + 6)
        };
        off += 7;
      }
      return { op, baseX, baseY, pixels };
    }
    case OP.SHAPE_BROADCAST: {
      const x0 = view.getBigInt64(2, false);
      const y0 = view.getBigInt64(10, false);
      const dx = BigInt(view.getInt16(18, false));
      const dy = BigInt(view.getInt16(20, false));
      return {
        op,
        tool: view.getUint8(1),
        x0,
        y0,
        x1: x0 + dx,
        y1: y0 + dy,
        r: view.getUint8(22),
        g: view.getUint8(23),
        b: view.getUint8(24),
        size: view.getUint8(25)
      };
    }
    case OP.STROKE_BROADCAST: {
      const size = view.getUint8(1);
      const r = view.getUint8(2);
      const g = view.getUint8(3);
      const b = view.getUint8(4);
      const baseX = view.getBigInt64(5, false);
      const baseY = view.getBigInt64(13, false);
      const count = view.getUint16(21, false);
      const points = new Array(count);
      let off = 23;
      for (let i = 0; i < count; i++) {
        points[i] = {
          dx: view.getInt16(off, false),
          dy: view.getInt16(off + 2, false)
        };
        off += 4;
      }
      return { op, size, r, g, b, baseX, baseY, points };
    }
    case OP.CHUNK_SPARSE: {
      const cx = view.getBigInt64(1, false);
      const cy = view.getBigInt64(9, false);
      const version = view.getBigUint64(17, false);
      const count = view.getUint16(25, false);
      const pixels = new Array(count);
      let off = 27;
      for (let i = 0; i < count; i++) {
        pixels[i] = {
          lx: bytes[off],
          ly: bytes[off + 1],
          r: bytes[off + 2],
          g: bytes[off + 3],
          b: bytes[off + 4]
        };
        off += 5;
      }
      return { op, cx, cy, version, pixels };
    }
    case OP.CHAT_MSG: {
      const [entry] = decodeChatEntry(view, bytes, 1);
      return { op, entry };
    }
    case OP.CHAT_HISTORY: {
      const rx = view.getBigInt64(1, false);
      const ry = view.getBigInt64(9, false);
      const count = view.getUint16(17, false);
      const entries = new Array(count);
      let off = 19;
      for (let i = 0; i < count; i++) {
        [entries[i], off] = decodeChatEntry(view, bytes, off);
      }
      return { op, rx, ry, entries };
    }
    case OP.PRESENCE: {
      return {
        op,
        nearbyCount: view.getUint32(1, false),
        totalOnline: view.getUint32(5, false)
      };
    }
    case OP.CURSOR_BROADCAST: {
      const clientId = view.getUint32(1, false);
      const x = view.getBigInt64(5, false);
      const y = view.getBigInt64(13, false);
      const r = view.getUint8(21);
      const g = view.getUint8(22);
      const b = view.getUint8(23);
      const [username] = readU16String(view, bytes, 24);
      return { op, clientId, x, y, r, g, b, username };
    }
    case OP.CURSOR_LEAVE: {
      return { op, clientId: view.getUint32(1, false) };
    }
    case OP.CLAIMS_CHANGED: {
      return { op };
    }
    case OP.ERROR: {
      const [message] = readU16String(view, bytes, 1);
      return { op, message };
    }
    default:
      return { op: 0, rawOp: op };
  }
}

// web/src/overlay-url.ts
var DEFAULT_OVERLAY_W = MAX_VIEWPORT_W;
var DEFAULT_OVERLAY_H = MAX_VIEWPORT_H;
function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
function clampOverlayDim(val, max) {
  if (!Number.isFinite(val)) return 1;
  const n = Math.trunc(val);
  if (n < 1) return 1;
  if (n > max) return max;
  return n;
}
function parseViewportToken(raw) {
  const m = /^\s*(\d{1,5})\s*[xX.×]\s*(\d{1,5})\s*$/.exec(raw);
  if (!m) return null;
  const w = clampOverlayDim(Number(m[1]), MAX_EXPORT_W);
  const h = clampOverlayDim(Number(m[2]), MAX_EXPORT_H);
  return { w, h };
}
function parseCoordsToken(raw) {
  const cleaned = raw.trim().replace(/^@/, "");
  const parts = cleaned.split(",");
  if (parts.length !== 2) return null;
  const xs = parts[0].trim();
  const ys = parts[1].trim();
  if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) return null;
  return {
    x: clampWorld(BigInt(xs)),
    y: clampWorld(BigInt(ys))
  };
}
function parseClaimTarget(raw) {
  const decoded = safeDecode(raw).trim();
  if (!decoded || decoded.startsWith("#")) return null;
  if (decoded.toLowerCase() === "claim") {
    return { owner: "" };
  }
  const m = /^claim:(.*)$/i.exec(decoded);
  if (!m) return null;
  return { owner: m[1].trim() };
}
function applyClaimBoundsToSpec(spec2, claim) {
  const claimW = clampOverlayDim(claim.width, MAX_EXPORT_W);
  const claimH = clampOverlayDim(claim.height, MAX_EXPORT_H);
  const viewW = spec2.hasExplicitDims ? spec2.viewW : claimW;
  const viewH = spec2.hasExplicitDims ? spec2.viewH : claimH;
  const anchor = spec2.hasExplicitAnchor ? spec2.anchor : spec2.hasExplicitDims ? "center" : "tl";
  let targetX;
  let targetY;
  let rawCamX;
  let rawCamY;
  if (anchor === "tl") {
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
    ...spec2,
    claimOwner: claim.owner,
    targetX,
    targetY,
    camX: clampCamCoord(rawCamX, viewW),
    camY: clampCamCoord(rawCamY, viewH),
    viewW,
    viewH,
    anchor
  };
}
function parseTargetToken(raw) {
  const cleaned = safeDecode(raw).trim().replace(/^#+/, "").trim();
  if (!cleaned || cleaned.toLowerCase() === "origin") {
    return { x: 0n, y: 0n, tag: "origin", isOrigin: true };
  }
  const coords = parseCoordsToken(cleaned);
  if (coords) {
    return { x: coords.x, y: coords.y, tag: "", isOrigin: false };
  }
  const bm = hashBookmark(cleaned);
  if (!bm) return null;
  return { x: bm.x, y: bm.y, tag: bm.tag, isOrigin: false };
}
function parseRangeToken(raw) {
  const cleaned = safeDecode(raw).trim();
  const parts = cleaned.split("..");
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
function parseBgParam(raw) {
  if (!raw) return "#ffffff";
  const s = raw.trim().toLowerCase();
  if (!s || s === "white") return "#ffffff";
  if (s === "transparent" || s === "none" || s === "clear") return "transparent";
  const hex = /^#?([0-9a-f]{6})$/.exec(s);
  if (hex) return `#${hex[1]}`;
  return "#ffffff";
}
function parseFitParam(raw) {
  switch ((raw || "").trim().toLowerCase()) {
    case "cover":
      return "cover";
    case "fill":
      return "fill";
    case "pixel":
      return "pixel";
    default:
      return "contain";
  }
}
function clampCamCoord(v, span) {
  let out = clampWorld(v);
  const limit = MAX_WORLD - BigInt(span) + 1n;
  if (out > limit) out = limit;
  if (out < MIN_WORLD) out = MIN_WORLD;
  return out;
}
function isTruthyFlag(val) {
  if (!val) return false;
  const s = val.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}
function parseOverlayURL(pathname, search, hash) {
  const afterOverlay = pathname.replace(/^\/overlay\/?/i, "");
  const pathSegs = afterOverlay.split("/").map((s) => safeDecode(s).trim()).filter((s) => s.length > 0);
  const hashBody = hash.trim().replace(/^#+/, "").trim();
  const hashSegs = hashBody ? hashBody.split("/").map((s) => safeDecode(s).trim()).filter((s) => s.length > 0) : [];
  const params = new URLSearchParams(search);
  let dims = null;
  let target = null;
  let claimOwner = null;
  let defaultAnchor = "center";
  const qRect = params.get("rect");
  const range = (qRect ? parseRangeToken(qRect) : null) ?? (pathSegs.length >= 1 ? parseRangeToken(pathSegs[0]) : null) ?? (hashSegs.length >= 1 ? parseRangeToken(hashSegs[0]) : null);
  if (range) {
    target = { x: range.x, y: range.y, tag: "", isOrigin: false };
    dims = { w: range.w, h: range.h };
    defaultAnchor = "tl";
  }
  const qw = params.get("w");
  const qh = params.get("h");
  if (!dims && qw !== null && qh !== null && /^\d{1,5}$/.test(qw.trim()) && /^\d{1,5}$/.test(qh.trim())) {
    dims = {
      w: clampOverlayDim(Number(qw.trim()), MAX_EXPORT_W),
      h: clampOverlayDim(Number(qh.trim()), MAX_EXPORT_H)
    };
  }
  if (!dims) {
    const qv = params.get("v") ?? params.get("view") ?? params.get("viewport");
    if (qv) dims = parseViewportToken(qv);
  }
  const parseClaimFromSegments = (segs) => {
    if (segs.length === 0) return;
    if (segs[0].toLowerCase() === "claim") {
      if (segs.length === 1) {
        claimOwner = "";
        return;
      }
      const maybeDims = parseViewportToken(segs[1]);
      if (maybeDims !== null) {
        claimOwner = "";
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
    if (params.has("claim")) {
      claimOwner = (params.get("claim") ?? "").trim();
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
    defaultAnchor = dims !== null ? "center" : "tl";
  }
  const hasExplicitDims = dims !== null;
  const viewW = dims ? dims.w : DEFAULT_OVERLAY_W;
  const viewH = dims ? dims.h : DEFAULT_OVERLAY_H;
  if (claimOwner !== null) {
    target = { x: 0n, y: 0n, tag: "", isOrigin: false };
  } else {
    const qx = params.get("x");
    const qy = params.get("y");
    if (!target && qx !== null && qy !== null && /^-?\d+$/.test(qx.trim()) && /^-?\d+$/.test(qy.trim())) {
      target = {
        x: clampWorld(BigInt(qx.trim())),
        y: clampWorld(BigInt(qy.trim())),
        tag: "",
        isOrigin: false
      };
    }
    if (!target) {
      const qTag = params.get("tag");
      if (qTag) target = parseTargetToken(qTag);
    }
    if (!target && pathSegs.length >= 1 && parseViewportToken(pathSegs[0]) === null) {
      target = parseTargetToken(pathSegs[0]);
    }
    if (!target && hashSegs.length >= 1) {
      target = parseTargetToken(hashSegs[0]);
    }
    if (!target) {
      target = { x: 0n, y: 0n, tag: "origin", isOrigin: true };
    }
  }
  const rawAnchor = params.get("anchor")?.trim().toLowerCase();
  const hasExplicitAnchor = rawAnchor === "tl" || rawAnchor === "center";
  const anchor = rawAnchor === "tl" ? "tl" : rawAnchor === "center" ? "center" : defaultAnchor;
  const rawCamX = anchor === "tl" ? target.x : target.x - BigInt(Math.floor(viewW / 2));
  const rawCamY = anchor === "tl" ? target.y : target.y - BigInt(Math.floor(viewH / 2));
  const bg = isTruthyFlag(params.get("transparent")) ? "transparent" : parseBgParam(params.get("bg"));
  const fit = parseFitParam(params.get("fit"));
  const cursors = isTruthyFlag(params.get("cursors"));
  const hud = isTruthyFlag(params.get("hud"));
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
    hud
  };
}

// web/src/claims.ts
function normalizeUserKey(raw) {
  return raw.trim().toLowerCase();
}
function parseClaimDTO(dto) {
  return {
    id: dto.id,
    owner: dto.owner,
    ownerKey: dto.ownerKey || normalizeUserKey(dto.owner),
    minX: BigInt(dto.minX),
    minY: BigInt(dto.minY),
    maxX: BigInt(dto.maxX),
    maxY: BigInt(dto.maxY),
    width: dto.width,
    height: dto.height,
    publicEdit: Boolean(dto.publicEdit),
    createdAt: dto.createdAt,
    members: (dto.members ?? []).map((m) => ({
      username: m.username,
      userKey: normalizeUserKey(m.username),
      role: m.role
    }))
  };
}

// web/src/overlay.ts
var MAX_LOCAL_CHUNKS = 128;
function byId(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing DOM element #${id}`);
  return el;
}
function mustContext2D(canvas, opts) {
  const ctx2 = canvas.getContext("2d", opts);
  if (!ctx2) throw new Error("2D canvas context unavailable");
  return ctx2;
}
var stageEl = byId("overlay-stage");
var overlayCanvas = byId("overlay-canvas");
var cursorCanvas = byId("cursor-canvas");
var overlayHud = byId("overlay-hud");
var hudDot = byId("hud-dot");
var hudLabel = byId("hud-label");
var ctx = mustContext2D(overlayCanvas, { alpha: true });
var cursorCtx = mustContext2D(cursorCanvas, { alpha: true });
var baseSpec = parseOverlayURL(window.location.pathname, window.location.search, window.location.hash);
var spec = baseSpec;
var claimState = baseSpec.claimOwner !== null ? "loading" : "none";
var claimFetchSeq = 0;
var chunkCache = /* @__PURE__ */ new Map();
var remoteCursors = /* @__PURE__ */ new Map();
var ws = null;
var hasConnectedOnce = false;
var reconnectDelayMs = 500;
var renderScheduled = false;
var tmpPixelCanvas = document.createElement("canvas");
tmpPixelCanvas.width = 1;
tmpPixelCanvas.height = 1;
var tmpPixelCtx = mustContext2D(tmpPixelCanvas);
var tmpPixelImg = tmpPixelCtx.createImageData(1, 1);
function keyWhiteEnabled() {
  return spec.bg !== "#ffffff";
}
function chunkKey(cx, cy) {
  return `${cx},${cy}`;
}
function getOrCreateChunk(cx, cy) {
  const key = chunkKey(cx, cy);
  const existing = chunkCache.get(key);
  if (existing) {
    chunkCache.delete(key);
    chunkCache.set(key, existing);
    return existing;
  }
  const canvas = document.createElement("canvas");
  canvas.width = CHUNK_SIZE;
  canvas.height = CHUNK_SIZE;
  const cctx = mustContext2D(canvas, { willReadFrequently: true });
  if (keyWhiteEnabled()) {
    cctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
  } else {
    cctx.fillStyle = "#ffffff";
    cctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
  }
  const entry = { cx, cy, canvas, ctx: cctx, version: 0n };
  chunkCache.set(key, entry);
  while (chunkCache.size > MAX_LOCAL_CHUNKS) {
    const oldestKey = chunkCache.keys().next().value;
    if (oldestKey !== void 0) chunkCache.delete(oldestKey);
    else break;
  }
  return entry;
}
function setPixelInChunk(wx, wy, r, g, b) {
  const entry = getOrCreateChunk(chunkOf(wx), chunkOf(wy));
  const transparent = keyWhiteEnabled() && r === 255 && g === 255 && b === 255;
  tmpPixelImg.data[0] = transparent ? 0 : r;
  tmpPixelImg.data[1] = transparent ? 0 : g;
  tmpPixelImg.data[2] = transparent ? 0 : b;
  tmpPixelImg.data[3] = transparent ? 0 : 255;
  entry.ctx.putImageData(tmpPixelImg, localOf(wx), localOf(wy));
}
function applyPixelBatchLocal(baseX, baseY, pixels) {
  if (pixels.length === 0) return;
  if (pixels.length <= 64) {
    for (const p of pixels) {
      setPixelInChunk(baseX + BigInt(p.dx), baseY + BigInt(p.dy), p.r, p.g, p.b);
    }
    return;
  }
  const keyWhite = keyWhiteEnabled();
  const byChunk = /* @__PURE__ */ new Map();
  for (const p of pixels) {
    const wx = baseX + BigInt(p.dx);
    const wy = baseY + BigInt(p.dy);
    const cx = chunkOf(wx);
    const cy = chunkOf(wy);
    const key = chunkKey(cx, cy);
    let bucket = byChunk.get(key);
    if (!bucket) {
      bucket = { cx, cy, items: [] };
      byChunk.set(key, bucket);
    }
    bucket.items.push({ lx: localOf(wx), ly: localOf(wy), r: p.r, g: p.g, b: p.b });
  }
  for (const bucket of byChunk.values()) {
    const entry = getOrCreateChunk(bucket.cx, bucket.cy);
    const imgData = entry.ctx.getImageData(0, 0, CHUNK_SIZE, CHUNK_SIZE);
    const data = imgData.data;
    for (const it of bucket.items) {
      const off = (it.ly * CHUNK_SIZE + it.lx) * 4;
      const transparent = keyWhite && it.r === 255 && it.g === 255 && it.b === 255;
      data[off] = transparent ? 0 : it.r;
      data[off + 1] = transparent ? 0 : it.g;
      data[off + 2] = transparent ? 0 : it.b;
      data[off + 3] = transparent ? 0 : 255;
    }
    entry.ctx.putImageData(imgData, 0, 0);
  }
}
function updateFitLayout() {
  overlayCanvas.className = `fit-${spec.fit}`;
  if (spec.fit === "pixel") {
    const scale = Math.max(
      1,
      Math.floor(Math.min(window.innerWidth / spec.viewW, window.innerHeight / spec.viewH))
    );
    overlayCanvas.style.width = `${spec.viewW * scale}px`;
    overlayCanvas.style.height = `${spec.viewH * scale}px`;
  } else {
    overlayCanvas.style.width = "";
    overlayCanvas.style.height = "";
  }
  if (spec.cursors) {
    const sw = Math.max(1, stageEl.clientWidth || window.innerWidth);
    const sh = Math.max(1, stageEl.clientHeight || window.innerHeight);
    if (cursorCanvas.width !== sw || cursorCanvas.height !== sh) {
      cursorCanvas.width = sw;
      cursorCanvas.height = sh;
    }
  }
}
function effectiveClaimOwner(s) {
  if (s.claimOwner === null) return "";
  const explicit = s.claimOwner.trim();
  if (explicit) return explicit;
  return (localStorage.getItem("pixelparty_username") || "").trim();
}
function formatSpecLocation(s) {
  if (s.claimOwner !== null) {
    const owner = effectiveClaimOwner(s);
    return owner ? `claim:${owner}` : "claim";
  }
  if (s.isOrigin) return "#origin";
  if (s.tag) return `#${s.tag}`;
  return `@${s.targetX},${s.targetY}`;
}
function updateHUD(online) {
  overlayHud.hidden = !spec.hud;
  if (!spec.hud) return;
  hudDot.classList.toggle("is-online", online);
  hudDot.classList.toggle("is-offline", !online);
  const loc = formatSpecLocation(spec);
  if (baseSpec.claimOwner !== null && claimState !== "resolved") {
    const statusSuffix = claimState === "no-user" ? " \xB7 set username" : claimState === "missing" ? " \xB7 no claim yet" : " \xB7 loading claim...";
    hudLabel.textContent = `${loc}${statusSuffix}${online ? "" : " \xB7 reconnecting"}`;
    return;
  }
  hudLabel.textContent = `${loc} \xB7 ${spec.viewW}\xD7${spec.viewH}${online ? "" : " \xB7 reconnecting"}`;
}
function applySpecVisuals() {
  if (overlayCanvas.width !== spec.viewW || overlayCanvas.height !== spec.viewH) {
    overlayCanvas.width = spec.viewW;
    overlayCanvas.height = spec.viewH;
  }
  const isTransparent = spec.bg === "transparent";
  document.documentElement.classList.toggle("is-transparent", isTransparent);
  document.body.style.backgroundColor = isTransparent ? "" : spec.bg;
  cursorCanvas.hidden = !spec.cursors;
  updateFitLayout();
  updateHUD(ws !== null && ws.readyState === WebSocket.OPEN);
  const locTitle = formatSpecLocation(spec);
  document.title = `PixelParty Overlay \u2014 ${locTitle} (${spec.viewW}\xD7${spec.viewH})`;
}
function computeContentBox() {
  const stageRect = stageEl.getBoundingClientRect();
  const rect = overlayCanvas.getBoundingClientRect();
  const relLeft = rect.left - stageRect.left;
  const relTop = rect.top - stageRect.top;
  const cw = spec.viewW;
  const ch = spec.viewH;
  if (spec.fit === "pixel" || spec.fit === "fill") {
    return { ox: relLeft, oy: relTop, sx: rect.width / cw, sy: rect.height / ch };
  }
  const scale = spec.fit === "cover" ? Math.max(rect.width / cw, rect.height / ch) : Math.min(rect.width / cw, rect.height / ch);
  const dw = cw * scale;
  const dh = ch * scale;
  return {
    ox: relLeft + (rect.width - dw) / 2,
    oy: relTop + (rect.height - dh) / 2,
    sx: scale,
    sy: scale
  };
}
function renderCursors() {
  if (!spec.cursors) return;
  const w = cursorCanvas.width;
  const h = cursorCanvas.height;
  cursorCtx.clearRect(0, 0, w, h);
  const box = computeContentBox();
  const now = Date.now();
  cursorCtx.font = "600 11px system-ui, sans-serif";
  for (const [id, cur] of remoteCursors.entries()) {
    if (now - cur.seenAt > 8e3) {
      remoteCursors.delete(id);
      continue;
    }
    const rx = Number(cur.x - spec.camX);
    const ry = Number(cur.y - spec.camY);
    if (rx < -20 || ry < -20 || rx > spec.viewW + 20 || ry > spec.viewH + 20) continue;
    const px = box.ox + rx * box.sx;
    const py = box.oy + ry * box.sy;
    const dotW = Math.max(4, box.sx);
    const dotH = Math.max(4, box.sy);
    cursorCtx.fillStyle = `rgb(${cur.r}, ${cur.g}, ${cur.b})`;
    cursorCtx.strokeStyle = "#ffffff";
    cursorCtx.lineWidth = 1.5;
    cursorCtx.fillRect(px, py, dotW, dotH);
    cursorCtx.strokeRect(px, py, dotW, dotH);
    const labelW = cursorCtx.measureText(cur.username).width + 10;
    const lx = Math.min(w - labelW - 4, px + dotW + 4);
    const ly = Math.max(16, py - 4);
    cursorCtx.fillStyle = "rgba(15, 23, 42, 0.85)";
    cursorCtx.fillRect(lx, ly - 13, labelW, 16);
    cursorCtx.fillStyle = "#f8fafc";
    cursorCtx.fillText(cur.username, lx + 5, ly - 1);
  }
}
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderAll();
  });
}
function renderAll() {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (spec.bg === "transparent") {
    ctx.clearRect(0, 0, w, h);
  } else {
    ctx.fillStyle = spec.bg;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.imageSmoothingEnabled = false;
  if (baseSpec.claimOwner !== null && claimState !== "resolved") {
    if (spec.cursors) {
      cursorCtx.clearRect(0, 0, cursorCanvas.width, cursorCanvas.height);
    }
    return;
  }
  const minCX = chunkOf(spec.camX);
  const maxCX = chunkOf(spec.camX + BigInt(spec.viewW - 1));
  const minCY = chunkOf(spec.camY);
  const maxCY = chunkOf(spec.camY + BigInt(spec.viewH - 1));
  for (let cy = minCY; cy <= maxCY; cy++) {
    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry) continue;
      const dx = Number(chunkOrigin(cx) - spec.camX);
      const dy = Number(chunkOrigin(cy) - spec.camY);
      ctx.drawImage(entry.canvas, dx, dy);
    }
  }
  renderCursors();
}
function sendViewport() {
  if (baseSpec.claimOwner !== null && claimState !== "resolved") return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(encodeViewport(spec.camX, spec.camY, spec.viewW, spec.viewH));
}
async function resolveClaimTarget() {
  if (baseSpec.claimOwner === null) {
    claimState = "none";
    spec = baseSpec;
    return;
  }
  const owner = effectiveClaimOwner(baseSpec);
  if (!owner) {
    claimFetchSeq++;
    claimState = "no-user";
    spec = baseSpec;
    chunkCache.clear();
    remoteCursors.clear();
    applySpecVisuals();
    scheduleRender();
    return;
  }
  const seq = ++claimFetchSeq;
  if (claimState === "none" || claimState === "no-user") {
    claimState = "loading";
    applySpecVisuals();
  }
  try {
    const res = await fetch(`/api/claims?owner=${encodeURIComponent(owner)}`, { cache: "no-store" });
    if (seq !== claimFetchSeq || !res.ok) return;
    const data = await res.json();
    if (seq !== claimFetchSeq) return;
    if (data.claim) {
      const parsed = parseClaimDTO(data.claim);
      const nextSpec = applyClaimBoundsToSpec(baseSpec, parsed);
      const changed = claimState !== "resolved" || nextSpec.camX !== spec.camX || nextSpec.camY !== spec.camY || nextSpec.viewW !== spec.viewW || nextSpec.viewH !== spec.viewH || nextSpec.claimOwner !== spec.claimOwner;
      spec = nextSpec;
      claimState = "resolved";
      if (changed) {
        remoteCursors.clear();
      }
      applySpecVisuals();
      scheduleRender();
      if (changed) {
        sendViewport();
      }
    } else {
      claimState = "missing";
      spec = baseSpec;
      chunkCache.clear();
      remoteCursors.clear();
      applySpecVisuals();
      scheduleRender();
    }
  } catch {
  }
}
function connectWS() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${window.location.host}/ws?mode=overlay`);
  socket.binaryType = "arraybuffer";
  ws = socket;
  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    reconnectDelayMs = 500;
    const reconnected = hasConnectedOnce;
    if (hasConnectedOnce) {
      chunkCache.clear();
      scheduleRender();
    }
    hasConnectedOnce = true;
    updateHUD(true);
    if (reconnected && baseSpec.claimOwner !== null) {
      void resolveClaimTarget();
    }
    sendViewport();
  });
  socket.addEventListener("message", async (event) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    let msg;
    try {
      msg = decodeMessage(event.data);
    } catch {
      return;
    }
    switch (msg.op) {
      case OP.CHUNK_PNG:
        if ("png" in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          if (msg.version <= entry.version) break;
          entry.version = msg.version;
          try {
            const copy = new Uint8Array(msg.png.byteLength);
            copy.set(msg.png);
            const blob = new Blob([copy.buffer], { type: "image/png" });
            const bmp = await createImageBitmap(blob);
            if (entry.version !== msg.version) {
              bmp.close();
              break;
            }
            entry.ctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            entry.ctx.drawImage(bmp, 0, 0);
            bmp.close();
            if (keyWhiteEnabled()) {
              const imgData = entry.ctx.getImageData(0, 0, CHUNK_SIZE, CHUNK_SIZE);
              const d = imgData.data;
              for (let i = 0; i < d.length; i += 4) {
                if (d[i] === 255 && d[i + 1] === 255 && d[i + 2] === 255) {
                  d[i + 3] = 0;
                }
              }
              entry.ctx.putImageData(imgData, 0, 0);
            }
            scheduleRender();
          } catch {
          }
        }
        break;
      case OP.CHUNK_SPARSE:
        if ("pixels" in msg && "cx" in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          const keyWhite = keyWhiteEnabled();
          if (msg.pixels.length === 0) {
            entry.version = 0n;
            if (keyWhite) {
              entry.ctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            } else {
              entry.ctx.fillStyle = "#ffffff";
              entry.ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            }
            scheduleRender();
            break;
          }
          if (msg.version <= entry.version) break;
          entry.version = msg.version;
          const imgData = entry.ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
          if (!keyWhite) {
            imgData.data.fill(255);
          }
          for (const px of msg.pixels) {
            if (keyWhite && px.r === 255 && px.g === 255 && px.b === 255) continue;
            const off = (px.ly * CHUNK_SIZE + px.lx) * 4;
            imgData.data[off] = px.r;
            imgData.data[off + 1] = px.g;
            imgData.data[off + 2] = px.b;
            imgData.data[off + 3] = 255;
          }
          entry.ctx.putImageData(imgData, 0, 0);
          scheduleRender();
        }
        break;
      case OP.PIXEL_BATCH_BROADCAST:
        if ("pixels" in msg && "baseX" in msg) {
          applyPixelBatchLocal(msg.baseX, msg.baseY, msg.pixels);
          scheduleRender();
        }
        break;
      case OP.STROKE_BROADCAST:
        if ("points" in msg && "size" in msg) {
          try {
            const pts = msg.points.map((d) => [msg.baseX + BigInt(d.dx), msg.baseY + BigInt(d.dy)]);
            const pixels = rasterizeStroke(pts, msg.size);
            for (const [px, py] of pixels) {
              setPixelInChunk(px, py, msg.r, msg.g, msg.b);
            }
            scheduleRender();
          } catch {
          }
        }
        break;
      case OP.SHAPE_BROADCAST:
        if ("tool" in msg) {
          try {
            const pts = rasterizeShape(msg.tool, msg.x0, msg.y0, msg.x1, msg.y1, msg.size);
            for (const [px, py] of pts) {
              setPixelInChunk(px, py, msg.r, msg.g, msg.b);
            }
            scheduleRender();
          } catch {
          }
        }
        break;
      case OP.CURSOR_BROADCAST:
        if (spec.cursors && "x" in msg) {
          remoteCursors.set(msg.clientId, { ...msg, seenAt: Date.now() });
          scheduleRender();
        }
        break;
      case OP.CURSOR_LEAVE:
        if (spec.cursors && "clientId" in msg && !("x" in msg)) {
          if (remoteCursors.delete(msg.clientId)) {
            scheduleRender();
          }
        }
        break;
      case OP.CLAIMS_CHANGED:
        if (baseSpec.claimOwner !== null) {
          void resolveClaimTarget();
        }
        break;
    }
  });
  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    updateHUD(false);
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(5e3, Math.round(reconnectDelayMs * 1.5));
    setTimeout(connectWS, delay);
  });
}
window.addEventListener("resize", () => {
  updateFitLayout();
  renderCursors();
});
window.addEventListener("hashchange", () => {
  baseSpec = parseOverlayURL(window.location.pathname, window.location.search, window.location.hash);
  spec = baseSpec;
  claimState = baseSpec.claimOwner !== null ? "loading" : "none";
  claimFetchSeq++;
  chunkCache.clear();
  remoteCursors.clear();
  applySpecVisuals();
  scheduleRender();
  if (baseSpec.claimOwner !== null) {
    void resolveClaimTarget();
  } else {
    sendViewport();
  }
});
window.addEventListener("storage", (e) => {
  if (e.key === "pixelparty_username" && baseSpec.claimOwner === "") {
    void resolveClaimTarget();
  }
});
applySpecVisuals();
scheduleRender();
connectWS();
if (baseSpec.claimOwner !== null) {
  void resolveClaimTarget();
}
setInterval(() => {
  if (spec.cursors && remoteCursors.size > 0) renderCursors();
}, 2e3);
//# sourceMappingURL=overlay.js.map
