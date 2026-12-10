// web/src/sha256.ts
var CHUNK_SHIFT = 8n;
var CHUNK_SIZE = 256;
var CHUNK_MASK = 255n;
var REGION_SHIFT = 11n;
var MAX_VIEWPORT_W = 800;
var MAX_VIEWPORT_H = 600;
var MAX_EXPORT_W = 1920;
var MAX_EXPORT_H = 1080;
var MAX_CLAIM_W = 512;
var MAX_CLAIM_H = 512;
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
function regionOf(v) {
  return v >> REGION_SHIFT;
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
function parseHashTarget(raw) {
  const s = raw.trim().replace(/^#+/, "").trim();
  if (!s) {
    return { x: 0n, y: 0n, tag: "", isOrigin: true };
  }
  if (s.startsWith("@")) {
    const parts = s.slice(1).split(",");
    if (parts.length !== 2) return null;
    const xs = parts[0].trim();
    const ys = parts[1].trim();
    if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) return null;
    return {
      x: clampWorld(BigInt(xs)),
      y: clampWorld(BigInt(ys)),
      tag: "",
      isOrigin: false
    };
  }
  const bm = hashBookmark(s);
  if (!bm) return null;
  return { x: bm.x, y: bm.y, tag: bm.tag, isOrigin: false };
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
function brushDisk(cx, cy, size) {
  return brushOffsets(size).map(([dx, dy]) => [cx + BigInt(dx), cy + BigInt(dy)]);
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
function constrainLine45(x0, y0, x1, y1) {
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
    y0 + BigInt(dy < 0 ? -len : len)
  ];
}
function constrainSquare(x0, y0, x1, y1) {
  const dx = Number(x1 - x0);
  const dy = Number(y1 - y0);
  const len = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), MAX_VIEWPORT_H);
  return [
    x0 + BigInt(dx < 0 ? -len : len),
    y0 + BigInt(dy < 0 ? -len : len)
  ];
}

// web/src/protocol.ts
var MAX_PIXEL_BATCH = 4096;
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
function encodeHello(username) {
  const nameBytes = encoder.encode(username);
  const buf = new ArrayBuffer(3 + nameBytes.length);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  view.setUint8(0, OP.HELLO);
  view.setUint16(1, nameBytes.length, false);
  u8.set(nameBytes, 3);
  return buf;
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
function encodePixelBatch(baseX, baseY, pixels) {
  const buf = new ArrayBuffer(19 + pixels.length * 7);
  const view = new DataView(buf);
  view.setUint8(0, OP.PIXEL_BATCH);
  view.setBigInt64(1, baseX, false);
  view.setBigInt64(9, baseY, false);
  view.setUint16(17, pixels.length, false);
  let off = 19;
  for (const p of pixels) {
    view.setInt16(off, p.dx, false);
    view.setInt16(off + 2, p.dy, false);
    view.setUint8(off + 4, p.r);
    view.setUint8(off + 5, p.g);
    view.setUint8(off + 6, p.b);
    off += 7;
  }
  return buf;
}
function encodeShape(tool, x0, y0, x1, y1, r, g, b, size = 1) {
  const dx = Number(x1 - x0);
  const dy = Number(y1 - y0);
  const buf = new ArrayBuffer(26);
  const view = new DataView(buf);
  view.setUint8(0, OP.SHAPE);
  view.setUint8(1, tool);
  view.setBigInt64(2, x0, false);
  view.setBigInt64(10, y0, false);
  view.setInt16(18, dx, false);
  view.setInt16(20, dy, false);
  view.setUint8(22, r);
  view.setUint8(23, g);
  view.setUint8(24, b);
  view.setUint8(25, size);
  return buf;
}
function encodeStroke(size, r, g, b, baseX, baseY, points) {
  const buf = new ArrayBuffer(23 + points.length * 4);
  const view = new DataView(buf);
  view.setUint8(0, OP.STROKE);
  view.setUint8(1, size);
  view.setUint8(2, r);
  view.setUint8(3, g);
  view.setUint8(4, b);
  view.setBigInt64(5, baseX, false);
  view.setBigInt64(13, baseY, false);
  view.setUint16(21, points.length, false);
  let off = 23;
  for (const pt of points) {
    view.setInt16(off, pt.dx, false);
    view.setInt16(off + 2, pt.dy, false);
    off += 4;
  }
  return buf;
}
function encodeChatSend(msg) {
  const msgBytes = encoder.encode(msg);
  const buf = new ArrayBuffer(3 + msgBytes.length);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  view.setUint8(0, OP.CHAT_SEND);
  view.setUint16(1, msgBytes.length, false);
  u8.set(msgBytes, 3);
  return buf;
}
function encodeCursor(dx, dy, r, g, b) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint8(0, OP.CURSOR);
  view.setInt16(1, dx, false);
  view.setInt16(3, dy, false);
  view.setUint8(5, r);
  view.setUint8(6, g);
  view.setUint8(7, b);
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

// web/src/clipboard.ts
var MAX_CLIPBOARD_DIM = 512;
var MAX_SELECTION_MASK_PIXELS = 4194304;
var VIEWPORT_EDIT_MARGIN = 256n;
var MAX_DELTA_I16 = 32000n;
function normalizeSelection(x0, y0, x1, y1) {
  const minX = x0 < x1 ? x0 : x1;
  const maxX = x0 < x1 ? x1 : x0;
  const minY = y0 < y1 ? y0 : y1;
  const maxY = y0 < y1 ? y1 : y0;
  return {
    x: minX,
    y: minY,
    w: Number(maxX - minX + 1n),
    h: Number(maxY - minY + 1n)
  };
}
function selectionContains(sel, wx, wy) {
  if (wx < sel.x || wx >= sel.x + BigInt(sel.w) || wy < sel.y || wy >= sel.y + BigInt(sel.h)) {
    return false;
  }
  if (!sel.mask) return true;
  return sel.mask[Number(wy - sel.y) * sel.w + Number(wx - sel.x)] === 1;
}
function selectionFromPoints(points) {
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
function unionSelections(a, b) {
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
  const stamp = (sel) => {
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
function computeEditBounds(camX, camY, viewW, viewH) {
  const minX = camX < MIN_WORLD + VIEWPORT_EDIT_MARGIN ? MIN_WORLD : camX - VIEWPORT_EDIT_MARGIN;
  let maxX = camX + BigInt(viewW) - 1n + VIEWPORT_EDIT_MARGIN;
  if (maxX > MAX_WORLD) maxX = MAX_WORLD;
  const minY = camY < MIN_WORLD + VIEWPORT_EDIT_MARGIN ? MIN_WORLD : camY - VIEWPORT_EDIT_MARGIN;
  let maxY = camY + BigInt(viewH) - 1n + VIEWPORT_EDIT_MARGIN;
  if (maxY > MAX_WORLD) maxY = MAX_WORLD;
  return { minX, maxX, minY, maxY };
}
function rectWithinBounds(sel, bounds) {
  if (sel.w <= 0 || sel.h <= 0) return false;
  const maxX = sel.x + BigInt(sel.w - 1);
  const maxY = sel.y + BigInt(sel.h - 1);
  return sel.x >= bounds.minX && sel.y >= bounds.minY && maxX <= bounds.maxX && maxY <= bounds.maxY;
}
function stampTopLeft(cursorX, cursorY, w, h) {
  return [cursorX - BigInt(Math.floor(w / 2)), cursorY - BigInt(Math.floor(h / 2))];
}
function flipHorizontal(buf) {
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
function flipVertical(buf) {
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
function rotateClockwise90(buf) {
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
function buildPreviewRGBA(buf, transparentWhite) {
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
function buildStampBatches(buf, originX, originY, bounds, transparentWhite, maxBatchSize = MAX_PIXEL_BATCH) {
  const batches = [];
  const cap = Math.max(1, Math.min(MAX_PIXEL_BATCH, maxBatchSize | 0));
  let totalPixels = 0;
  let clippedPixels = 0;
  let curBatch = null;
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
        b
      });
      totalPixels++;
    }
  }
  return { batches, totalPixels, clippedPixels };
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
function applyClaimBoundsToSpec(spec, claim) {
  const claimW = clampOverlayDim(claim.width, MAX_EXPORT_W);
  const claimH = clampOverlayDim(claim.height, MAX_EXPORT_H);
  const viewW = spec.hasExplicitDims ? spec.viewW : claimW;
  const viewH = spec.hasExplicitDims ? spec.viewH : claimH;
  const anchor = spec.hasExplicitAnchor ? spec.anchor : spec.hasExplicitDims ? "center" : "tl";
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
    ...spec,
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
function buildOverlayURL(origin, opts) {
  const baseOrigin = origin.replace(/\/+$/, "");
  const q = new URLSearchParams();
  const bg = parseBgParam(opts.bg ?? "#ffffff");
  if (bg !== "#ffffff") q.set("bg", bg);
  if (opts.fit && opts.fit !== "contain") q.set("fit", opts.fit);
  if (opts.cursors) q.set("cursors", "1");
  if (opts.hud) q.set("hud", "1");
  const claim = parseClaimTarget(opts.target);
  if (claim) {
    const targetPath = claim.owner ? `claim/${encodeURIComponent(claim.owner)}` : "claim";
    if (opts.viewW !== void 0 && opts.viewH !== void 0) {
      const w2 = clampOverlayDim(opts.viewW, MAX_EXPORT_W);
      const h2 = clampOverlayDim(opts.viewH, MAX_EXPORT_H);
      if (opts.anchor && opts.anchor !== "center") q.set("anchor", opts.anchor);
      const query3 = q.toString();
      return `${baseOrigin}/overlay/${targetPath}/${w2}x${h2}${query3 ? `?${query3}` : ""}`;
    }
    if (opts.anchor && opts.anchor !== "tl") q.set("anchor", opts.anchor);
    const query2 = q.toString();
    return `${baseOrigin}/overlay/${targetPath}${query2 ? `?${query2}` : ""}`;
  }
  const parsedTarget = parseTargetToken(opts.target) ?? { x: 0n, y: 0n, tag: "origin", isOrigin: true };
  const w = clampOverlayDim(opts.viewW ?? DEFAULT_OVERLAY_W, MAX_EXPORT_W);
  const h = clampOverlayDim(opts.viewH ?? DEFAULT_OVERLAY_H, MAX_EXPORT_H);
  const targetSeg = parsedTarget.tag && !parsedTarget.isOrigin ? encodeURIComponent(parsedTarget.tag) : `${parsedTarget.x},${parsedTarget.y}`;
  if (opts.anchor && opts.anchor !== "center") q.set("anchor", opts.anchor);
  const query = q.toString();
  return `${baseOrigin}/overlay/${targetSeg}/${w}x${h}${query ? `?${query}` : ""}`;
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
function claimRoleForUser(claim, username) {
  const key = normalizeUserKey(username);
  if (!key) return "viewer";
  if (claim.ownerKey === key) return "owner";
  for (const m of claim.members) {
    if (m.userKey === key) return m.role;
  }
  return "viewer";
}
function canUserDrawInClaim(claim, username) {
  if (normalizeUserKey(username) === "") return false;
  if (claim.publicEdit) return true;
  const role = claimRoleForUser(claim, username);
  return role === "owner" || role === "admin" || role === "editor";
}
function rectsOverlap(aMinX, aMinY, aMaxX, aMaxY, bMinX, bMinY, bMaxX, bMaxY) {
  return aMinX <= bMaxX && aMaxX >= bMinX && aMinY <= bMaxY && aMaxY >= bMinY;
}
function claimCenter(claim) {
  return [
    claim.minX + BigInt(Math.floor(claim.width / 2)),
    claim.minY + BigInt(Math.floor(claim.height / 2))
  ];
}
function viewportClaimBounds(camX, camY, viewW, viewH) {
  const safeW = Math.max(1, Math.trunc(viewW));
  const safeH = Math.max(1, Math.trunc(viewH));
  const centerX = camX + BigInt(Math.floor(safeW / 2));
  const centerY = camY + BigInt(Math.floor(safeH / 2));
  const rawMinX = centerX - BigInt(Math.floor(MAX_CLAIM_W / 2));
  const rawMinY = centerY - BigInt(Math.floor(MAX_CLAIM_H / 2));
  const maxAllowedMinX = MAX_WORLD - BigInt(MAX_CLAIM_W - 1);
  const maxAllowedMinY = MAX_WORLD - BigInt(MAX_CLAIM_H - 1);
  let minX = clampWorld(rawMinX);
  if (minX > maxAllowedMinX) minX = maxAllowedMinX;
  let minY = clampWorld(rawMinY);
  if (minY > maxAllowedMinY) minY = maxAllowedMinY;
  return {
    minX,
    minY,
    maxX: minX + BigInt(MAX_CLAIM_W - 1),
    maxY: minY + BigInt(MAX_CLAIM_H - 1),
    width: MAX_CLAIM_W,
    height: MAX_CLAIM_H
  };
}
function findBlockingClaimForPoint(claims, x, y, username) {
  for (const cl of claims) {
    if (x >= cl.minX && x <= cl.maxX && y >= cl.minY && y <= cl.maxY) {
      if (!canUserDrawInClaim(cl, username)) {
        return cl;
      }
    }
  }
  return null;
}
function normalizeRectBounds(minX, minY, maxX, maxY) {
  return [
    minX < maxX ? minX : maxX,
    minY < maxY ? minY : maxY,
    minX < maxX ? maxX : minX,
    minY < maxY ? maxY : minY
  ];
}
function findBlockingClaimForRect(claims, minX, minY, maxX, maxY, username) {
  const [loX, loY, hiX, hiY] = normalizeRectBounds(minX, minY, maxX, maxY);
  for (const cl of claims) {
    if (rectsOverlap(loX, loY, hiX, hiY, cl.minX, cl.minY, cl.maxX, cl.maxY)) {
      if (!canUserDrawInClaim(cl, username)) {
        return cl;
      }
    }
  }
  return null;
}
function findOverlappingOtherClaim(claims, minX, minY, maxX, maxY, username) {
  const userKey = normalizeUserKey(username);
  const [loX, loY, hiX, hiY] = normalizeRectBounds(minX, minY, maxX, maxY);
  for (const cl of claims) {
    if (cl.ownerKey === userKey) continue;
    if (rectsOverlap(loX, loY, hiX, hiY, cl.minX, cl.minY, cl.maxX, cl.maxY)) {
      return cl;
    }
  }
  return null;
}

// web/src/auth.ts
function parseStarterBounds(dto) {
  if (!dto) return null;
  try {
    const minX = BigInt(dto.minX);
    const minY = BigInt(dto.minY);
    const maxX = BigInt(dto.maxX);
    const maxY = BigInt(dto.maxY);
    if (maxX < minX || maxY < minY) return null;
    const centerX = dto.centerX ? BigInt(dto.centerX) : (minX + maxX + 1n) / 2n;
    const centerY = dto.centerY ? BigInt(dto.centerY) : (minY + maxY + 1n) / 2n;
    const tag = (dto.tag ?? "").trim();
    return { minX, minY, maxX, maxY, centerX, centerY, tag };
  } catch {
    return null;
  }
}
function boundsOverlap(aMinX, aMinY, aMaxX, aMaxY, b) {
  const loX = aMinX < aMaxX ? aMinX : aMaxX;
  const hiX = aMinX < aMaxX ? aMaxX : aMinX;
  const loY = aMinY < aMaxY ? aMinY : aMaxY;
  const hiY = aMinY < aMaxY ? aMaxY : aMinY;
  return loX <= b.maxX && hiX >= b.minX && loY <= b.maxY && hiY >= b.minY;
}
function pointInBounds(x, y, b) {
  return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
}
function rectInBounds(minX, minY, maxX, maxY, b) {
  const loX = minX < maxX ? minX : maxX;
  const hiX = minX < maxX ? maxX : minX;
  const loY = minY < maxY ? minY : maxY;
  const hiY = minY < maxY ? maxY : minY;
  return loX >= b.minX && hiX <= b.maxX && loY >= b.minY && hiY <= b.maxY;
}
function buildTwitchLoginURL(hash) {
  const trimmed = hash.trim();
  if (trimmed.startsWith("#") && trimmed.length > 1) {
    return `/auth/twitch/login?hash=${encodeURIComponent(trimmed)}`;
  }
  return "/auth/twitch/login";
}
function isSafeAvatarURL(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// web/src/touch.ts
function pinchMetrics(a, b) {
  return {
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2,
    dist: Math.hypot(b.x - a.x, b.y - a.y)
  };
}
function computePinchZoomIdx(startZoomIdx, startDist, curDist, zoomCount) {
  if (zoomCount <= 1) return 0;
  const safeStart = Math.max(10, startDist);
  const ratio = Math.max(0.1, curDist / safeStart);
  const steps = Math.round(Math.log2(ratio));
  return Math.max(0, Math.min(zoomCount - 1, startZoomIdx + steps));
}
function computePinchCamera(anchorWX, anchorWY, midX, midY, rectLeft, rectTop, rectWidth, rectHeight, viewW, viewH) {
  const fracX = (midX - rectLeft) / Math.max(1, rectWidth);
  const fracY = (midY - rectTop) / Math.max(1, rectHeight);
  return {
    camX: anchorWX - BigInt(Math.round(fracX * viewW)),
    camY: anchorWY - BigInt(Math.round(fracY * viewH))
  };
}

// web/src/editor.ts
var PALETTE_PRESETS = [
  {
    id: "pixelparty",
    name: "PixelParty 32",
    colors: [
      "#000000",
      "#1e293b",
      "#475569",
      "#94a3b8",
      "#cbd5e1",
      "#ffffff",
      "#ef4444",
      "#f97316",
      "#f59e0b",
      "#eab308",
      "#84cc16",
      "#22c55e",
      "#10b981",
      "#14b8a6",
      "#06b6d4",
      "#0ea5e9",
      "#3b82f6",
      "#6366f1",
      "#8b5cf6",
      "#a855f7",
      "#d946ef",
      "#ec4899",
      "#f43f5e",
      "#881337",
      "#7c2d12",
      "#78350f",
      "#365314",
      "#14532d",
      "#164e63",
      "#1e3a8a",
      "#3b0764",
      "#500724"
    ]
  },
  {
    id: "pico8",
    name: "PICO-8 (16)",
    colors: [
      "#000000",
      "#1d2b53",
      "#7e2553",
      "#008751",
      "#ab5236",
      "#5f574f",
      "#c2c3c7",
      "#fff1e8",
      "#ff004d",
      "#ffa300",
      "#ffec27",
      "#00e436",
      "#29adff",
      "#83769c",
      "#ff77a8",
      "#ffccaa"
    ]
  },
  {
    id: "sweetie16",
    name: "Sweetie 16",
    colors: [
      "#1a1c2c",
      "#5d275d",
      "#b13e53",
      "#ef7d57",
      "#ffcd75",
      "#a7f070",
      "#38b764",
      "#257179",
      "#29366f",
      "#3b5dc9",
      "#41a6f6",
      "#73eff7",
      "#f4f4f4",
      "#94b0c2",
      "#566c86",
      "#333c57"
    ]
  },
  {
    id: "endesga32",
    name: "Endesga 32",
    colors: [
      "#be4a2f",
      "#d77643",
      "#ead4aa",
      "#e4a672",
      "#b86f50",
      "#733e39",
      "#3e2731",
      "#a22633",
      "#e43b44",
      "#f77622",
      "#feae34",
      "#fee761",
      "#63c74d",
      "#3e8948",
      "#265c42",
      "#193c3e",
      "#124e89",
      "#0099db",
      "#2ce8f5",
      "#ffffff",
      "#c0cbdc",
      "#8b9bb4",
      "#5a6988",
      "#3a4466",
      "#262b44",
      "#181425",
      "#ff0044",
      "#68386c",
      "#b55088",
      "#f6757a",
      "#e8b796",
      "#c28569"
    ]
  },
  {
    id: "apollo",
    name: "Apollo (24)",
    colors: [
      "#172038",
      "#253a5e",
      "#3c5e8b",
      "#4f8fba",
      "#73bed3",
      "#a4dddb",
      "#19332d",
      "#25562e",
      "#468232",
      "#75a743",
      "#a8ca58",
      "#d0da91",
      "#4d2b32",
      "#7a4841",
      "#ad7757",
      "#c09473",
      "#d7b594",
      "#e7d5b3",
      "#341c27",
      "#602c2c",
      "#884b2b",
      "#be772b",
      "#de9e41",
      "#e8c170"
    ]
  },
  {
    id: "gameboy",
    name: "GameBoy (4)",
    colors: ["#0f380f", "#306230", "#8bac0f", "#9bbc0f"]
  }
];
var BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5]
];
function modPos(v, m) {
  return Number((v % m + m) % m);
}
function ditherColorAt(x, y, mode, primary, secondary) {
  if (mode === "solid") return primary;
  if (mode === "checker") {
    return (x + y & 1n) === 0n ? primary : null;
  }
  if (mode === "checker-dual") {
    return (x + y & 1n) === 0n ? primary : secondary;
  }
  const threshold = mode === "bayer25" ? 4 : 12;
  const bx = modPos(x, 4n);
  const by = modPos(y, 4n);
  return BAYER_4X4[by][bx] < threshold ? primary : null;
}
function isPixelPerfectCorner(prev2, prev1, curr) {
  const dx1 = prev1[0] - prev2[0];
  const dy1 = prev1[1] - prev2[1];
  const dx2 = curr[0] - prev1[0];
  const dy2 = curr[1] - prev1[1];
  const prev1Adj4 = dx1 === 0n && (dy1 === 1n || dy1 === -1n) || dy1 === 0n && (dx1 === 1n || dx1 === -1n);
  const currAdj4 = dx2 === 0n && (dy2 === 1n || dy2 === -1n) || dy2 === 0n && (dx2 === 1n || dx2 === -1n);
  if (!prev1Adj4 || !currAdj4) return false;
  const dx = curr[0] - prev2[0];
  const dy = curr[1] - prev2[1];
  return (dx === 1n || dx === -1n) && (dy === 1n || dy === -1n);
}
function expandSymmetryPoints(x, y, mode, axisX, axisY) {
  const cx = clampWorld(x);
  const cy = clampWorld(y);
  if (mode === "off") return [[cx, cy]];
  const candidates = [[cx, cy]];
  const mx = clampWorld(axisX * 2n - cx);
  const my = clampWorld(axisY * 2n - cy);
  if (mode === "h" || mode === "quad") {
    candidates.push([mx, cy]);
  }
  if (mode === "v" || mode === "quad") {
    candidates.push([cx, my]);
  }
  if (mode === "quad") {
    candidates.push([mx, my]);
  }
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [px, py] of candidates) {
    const k = `${px},${py}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([px, py]);
  }
  return out;
}
function defaultSymmetryCenter(view, selection) {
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
function ensureSymmetryAxisInView(cur, mode, view, selection) {
  if (mode === "off") return cur;
  const [dx, dy] = defaultSymmetryCenter(view, selection);
  if (!cur.placed) {
    return { axisX: dx, axisY: dy, placed: true };
  }
  const visX = cur.axisX >= view.minX && cur.axisX <= view.maxX;
  const visY = cur.axisY >= view.minY && cur.axisY <= view.maxY;
  return {
    axisX: visX ? cur.axisX : dx,
    axisY: visY ? cur.axisY : dy,
    placed: true
  };
}
function colorsEqual(a, b) {
  if (a === null || b === null) return a === b;
  return a.r === b.r && a.g === b.g && a.b === b.b;
}
function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}
function blendRGB(under, over, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  if (a >= 1) return { r: over.r, g: over.g, b: over.b };
  if (a <= 0) return { r: under.r, g: under.g, b: under.b };
  return {
    r: clampByte(under.r + (over.r - under.r) * a),
    g: clampByte(under.g + (over.g - under.g) * a),
    b: clampByte(under.b + (over.b - under.b) * a)
  };
}
function rgbToHsl(rgb) {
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
function hslToRgb(h, s, l) {
  const hue = (h % 360 + 360) % 360;
  if (s === 0) {
    const v = clampByte(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hueToChan = (t) => {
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
    b: clampByte(hueToChan(hue / 360 - 1 / 3) * 255)
  };
}
function shadeColor(rgb, mode, hueShift, step = 0.12) {
  const hsl = rgbToHsl(rgb);
  const origChroma = (Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b)) / 255;
  const nextL = mode === "lighten" ? Math.min(1, hsl.l + step) : Math.max(0, hsl.l - step);
  const maxChromaAtNextL = 1 - Math.abs(2 * nextL - 1);
  const nextS = origChroma <= 0.015 || maxChromaAtNextL <= 0 ? 0 : Math.min(hsl.s, origChroma / maxChromaAtNextL);
  let nextH = hsl.h;
  if (hueShift && origChroma > 0.05) {
    const targetHue = mode === "lighten" ? 60 : 240;
    const delta = (targetHue - hsl.h + 540) % 360 - 180;
    const nudge = Math.sign(delta) * Math.min(10, Math.abs(delta) * 0.25);
    nextH = (hsl.h + nudge + 360) % 360;
  }
  return hslToRgb(nextH, nextS, nextL);
}
var MAX_FLOOD_FILL_PIXELS = 16384;
function floodFillBounded(startX, startY, bounds, readPixel, targetMatches, maxPixels = MAX_FLOOD_FILL_PIXELS) {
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
  const out = [];
  const visited = /* @__PURE__ */ new Set();
  const queueX = [startX];
  const queueY = [startY];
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
    const neighbors = [
      [x - 1n, y],
      [x + 1n, y],
      [x, y - 1n],
      [x, y + 1n]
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
function computeOutlinePoints(filled) {
  const filledSet = /* @__PURE__ */ new Set();
  for (const [x, y] of filled) {
    filledSet.add(`${x},${y}`);
  }
  const out = [];
  const seenOut = /* @__PURE__ */ new Set();
  for (const [x, y] of filled) {
    const neighbors = [
      [x - 1n, y],
      [x + 1n, y],
      [x, y - 1n],
      [x, y + 1n]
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
function outlineClipboardBuffer(buf, color, transparentWhite) {
  const newW = buf.w + 2;
  const newH = buf.h + 2;
  const out = new Uint8ClampedArray(newW * newH * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 255;
    out[i + 1] = 255;
    out[i + 2] = 255;
    out[i + 3] = 255;
  }
  const isFilled = (x, y) => {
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
function parsePaletteText(input) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const addHex = (hex) => {
    const norm = hex.toLowerCase();
    if (seen.has(norm) || out.length >= 128) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#;") || line.startsWith("GIMP") || line.startsWith("Name:") || line.startsWith("Columns:")) {
      continue;
    }
    const gplMatch = /^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s+.*)?$/.exec(line);
    if (gplMatch) {
      const r = Number(gplMatch[1]);
      const g = Number(gplMatch[2]);
      const b = Number(gplMatch[3]);
      if (r <= 255 && g <= 255 && b <= 255) {
        addHex(
          `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`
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

// web/src/layers.ts
var MAX_DELTA_I162 = 32000n;
function layerChunkKey(cx, cy) {
  return `${cx},${cy}`;
}
function createDraftLayer(id, name) {
  return {
    id,
    name,
    visible: true,
    opacity: 1,
    locked: false,
    chunks: /* @__PURE__ */ new Map()
  };
}
function getLayerPixel(layer, x, y) {
  const cx = chunkOf(x);
  const cy = chunkOf(y);
  const chunk = layer.chunks.get(layerChunkKey(cx, cy));
  if (!chunk) return null;
  const idx = localOf(y) * 256 + localOf(x);
  return chunk.pixels.get(idx) ?? null;
}
function setLayerPixel(layer, x, y, rgb) {
  const cx = chunkOf(x);
  const cy = chunkOf(y);
  const key = layerChunkKey(cx, cy);
  const idx = localOf(y) * 256 + localOf(x);
  let chunk = layer.chunks.get(key);
  const prev = chunk ? chunk.pixels.get(idx) ?? null : null;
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
    chunk = { cx, cy, pixels: /* @__PURE__ */ new Map() };
    layer.chunks.set(key, chunk);
  }
  chunk.pixels.set(idx, { r: rgb.r, g: rgb.g, b: rgb.b });
  return prev;
}
function clearLayer(layer) {
  const removed = [];
  for (const chunk of layer.chunks.values()) {
    const ox = chunkOrigin(chunk.cx);
    const oy = chunkOrigin(chunk.cy);
    for (const [idx, c] of chunk.pixels.entries()) {
      const lx = idx & 255;
      const ly = idx >> 8;
      removed.push({
        x: ox + BigInt(lx),
        y: oy + BigInt(ly),
        before: c
      });
    }
  }
  layer.chunks.clear();
  return removed;
}
function layerPixelCount(layer) {
  let total = 0;
  for (const chunk of layer.chunks.values()) {
    total += chunk.pixels.size;
  }
  return total;
}
function layerAllPixels(layer) {
  const out = [];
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
        b: c.b
      });
    }
  }
  return out;
}
function compositeVisibleLayers(layers, readBase = () => ({ r: 255, g: 255, b: 255 })) {
  const merged = /* @__PURE__ */ new Map();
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
            b: Math.round(under.b * (1 - alpha) + c.b * alpha)
          });
        }
      }
    }
  }
  return Array.from(merged.values());
}
function mergeLayerDown(upper, lower) {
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
          b: Math.round(under.b * (1 - alpha) + c.b * alpha)
        });
      }
    }
  }
}
function serializeLayers(layers) {
  return {
    version: 1,
    layers: layers.map((l) => {
      const chunks = [];
      for (const ch of l.chunks.values()) {
        if (ch.pixels.size === 0) continue;
        const flat = [];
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
        chunks
      };
    })
  };
}
function deserializeLayers(raw) {
  if (!raw || typeof raw !== "object") return [];
  const doc = raw;
  if (doc.version !== 1 || !Array.isArray(doc.layers)) return [];
  const out = [];
  for (const item of doc.layers) {
    if (!item || typeof item !== "object") continue;
    const obj = item;
    if (typeof obj.id !== "string" || typeof obj.name !== "string") continue;
    const layer = createDraftLayer(obj.id, obj.name);
    layer.visible = typeof obj.visible === "boolean" ? obj.visible : true;
    layer.opacity = typeof obj.opacity === "number" ? Math.max(0, Math.min(1, obj.opacity)) : 1;
    layer.locked = typeof obj.locked === "boolean" ? obj.locked : false;
    if (Array.isArray(obj.chunks)) {
      for (const ch of obj.chunks) {
        if (!ch || typeof ch.cx !== "string" || typeof ch.cy !== "string" || !Array.isArray(ch.pixels)) continue;
        if (!/^-?\d+$/.test(ch.cx) || !/^-?\d+$/.test(ch.cy)) continue;
        const cx = BigInt(ch.cx);
        const cy = BigInt(ch.cy);
        const pixels = /* @__PURE__ */ new Map();
        for (let i = 0; i + 3 < ch.pixels.length; i += 4) {
          const idx = ch.pixels[i] | 0;
          if (idx < 0 || idx >= 65536) continue;
          pixels.set(idx, {
            r: ch.pixels[i + 1] & 255,
            g: ch.pixels[i + 2] & 255,
            b: ch.pixels[i + 3] & 255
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
function batchWorldPixels(pixels, clipBounds, maxBatchSize = MAX_PIXEL_BATCH) {
  const batches = [];
  const cap = Math.max(1, Math.min(MAX_PIXEL_BATCH, maxBatchSize | 0));
  let totalPixels = 0;
  let clippedPixels = 0;
  let curBatch = null;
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
    if (dxB < -MAX_DELTA_I162 || dxB > MAX_DELTA_I162 || dyB < -MAX_DELTA_I162 || dyB > MAX_DELTA_I162) {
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
      b: p.b & 255
    });
    totalPixels++;
  }
  return { batches, totalPixels, clippedPixels };
}
var HistoryStack = class {
  maxEntries;
  undoList = [];
  redoList = [];
  active = null;
  constructor(maxEntries = 40) {
    this.maxEntries = Math.max(1, maxEntries);
  }
  begin(target, label) {
    if (this.active) {
      this.commit();
    }
    this.active = { target, label, byCoord: /* @__PURE__ */ new Map() };
  }
  record(x, y, before, after) {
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
      after: after ? { ...after } : null
    });
  }
  commit() {
    if (!this.active) return null;
    const diffs = [];
    for (const d of this.active.byCoord.values()) {
      if (!colorsEqual(d.before, d.after)) {
        diffs.push(d);
      }
    }
    const entry = {
      target: this.active.target,
      label: this.active.label,
      diffs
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
  abort() {
    this.active = null;
  }
  push(entry) {
    const diffs = entry.diffs.filter((d) => !colorsEqual(d.before, d.after));
    if (diffs.length === 0) return;
    this.undoList.push({ target: entry.target, label: entry.label, diffs });
    if (this.undoList.length > this.maxEntries) {
      this.undoList.shift();
    }
    this.redoList = [];
  }
  canUndo() {
    return this.undoList.length > 0;
  }
  canRedo() {
    return this.redoList.length > 0;
  }
  undo() {
    const entry = this.undoList.pop();
    if (!entry) return null;
    this.redoList.push(entry);
    return entry;
  }
  redo() {
    const entry = this.redoList.pop();
    if (!entry) return null;
    this.undoList.push(entry);
    return entry;
  }
  purgeLayer(layerId) {
    if (layerId === "live") return;
    this.undoList = this.undoList.filter((e) => e.target !== layerId);
    this.redoList = this.redoList.filter((e) => e.target !== layerId);
    if (this.active?.target === layerId) {
      this.active = null;
    }
  }
};

// web/src/app.ts
var ZOOM_LEVELS = [1, 2, 4, 8, 16];
var MAX_LOCAL_CHUNKS = 128;
function byId(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing DOM element #${id}`);
  return el;
}
function mustContext2D(canvas, opts) {
  const ctx = canvas.getContext("2d", opts);
  if (!ctx) throw new Error("2D canvas context unavailable");
  return ctx;
}
var stageFrame = byId("stage-frame");
var pixelCanvas = byId("pixel-canvas");
var overlayCanvas = byId("overlay-canvas");
var pixelCtx = mustContext2D(pixelCanvas, { alpha: false });
var overlayCtx = mustContext2D(overlayCanvas);
var guestReadonlyBanner = byId("guest-readonly-banner");
var btnBannerTwitchLogin = byId("btn-banner-twitch-login");
var btnBannerStarter = byId("btn-banner-starter");
var rateLimitBanner = byId("rate-limit-banner");
var rateLimitText = byId("rate-limit-text");
var btnRateLimitDismiss = byId("btn-rate-limit-dismiss");
var toastEl = byId("toast");
var a11yStatus = byId("a11y-status");
var clipboardToolbar = byId("clipboard-toolbar");
var btnUndo = byId("btn-undo");
var btnRedo = byId("btn-redo");
var btnOutline = byId("btn-outline");
var btnSelCopy = byId("btn-sel-copy");
var btnSelCut = byId("btn-sel-cut");
var btnSelExport = byId("btn-sel-export");
var btnSelOverlay = byId("btn-sel-overlay");
var btnSelClaim = byId("btn-sel-claim");
var btnSelClear = byId("btn-sel-clear");
var btnSelPaste = byId("btn-sel-paste");
var btnStampFlipH = byId("btn-stamp-fliph");
var btnStampFlipV = byId("btn-stamp-flipv");
var btnStampRot = byId("btn-stamp-rot");
var btnStampTrans = byId("btn-stamp-trans");
var clipboardStatus = byId("clipboard-status");
var locationLabel = byId("location-label");
var connDot = byId("conn-dot");
var presenceText = byId("presence-text");
var btnUsername = byId("btn-username");
var usernameLabel = byId("username-label");
var authControls = byId("auth-controls");
var btnTwitchLogin = byId("btn-twitch-login");
var twitchUserBar = byId("twitch-user-bar");
var twitchAvatar = byId("twitch-avatar");
var twitchDisplayName = byId("twitch-display-name");
var btnTwitchLogout = byId("btn-twitch-logout");
var zoomLabel = byId("zoom-label");
var telCursor = byId("tel-cursor");
var telView = byId("tel-view");
var telChunk = byId("tel-chunk");
var telRegion = byId("tel-region");
var chatRegionLabel = byId("chat-region-label");
var colorPicker = byId("color-picker");
var colorHex = byId("color-hex");
var brushOpacityInput = byId("brush-opacity");
var brushOpacityVal = byId("brush-opacity-val");
var paletteGrid = byId("palette-swatches");
var optFill = byId("opt-fill");
var optGrid = byId("opt-grid");
var optShowClaims = byId("opt-show-claims");
var optPixelPerfect = byId("opt-pixel-perfect");
var optShadeDarken = byId("opt-shade-darken");
var optShadeHueShift = byId("opt-shade-hueshift");
var optMinimap = byId("opt-minimap");
var optTileGrid = byId("opt-tile-grid");
var btnSymCenter = byId("btn-sym-center");
var btnCanvasTool = byId("btn-canvas-tool");
var canvasToolIcon = byId("canvas-tool-icon");
var canvasToolSize = byId("canvas-tool-size");
var canvasColorSwatch = byId("canvas-color-swatch");
var canvasColorSecSwatch = byId("canvas-color-secondary-swatch");
var btnCanvasLayers = byId("btn-canvas-layers");
var canvasLayerBadge = byId("canvas-layer-badge");
var canvasToolPopover = byId("canvas-tool-popover");
var canvasColorPopover = byId("canvas-color-popover");
var canvasLayersPopover = byId("canvas-layers-popover");
var btnSlotPrimary = byId("btn-slot-primary");
var btnSlotSecondary = byId("btn-slot-secondary");
var slotPrimaryChip = byId("slot-primary-chip");
var slotSecondaryChip = byId("slot-secondary-chip");
var btnSwapColors = byId("btn-swap-colors");
var recentColorsWrap = byId("recent-colors-wrap");
var recentColorsEl = byId("recent-colors");
var palettePresetSelect = byId("palette-preset");
var btnPaletteImport = byId("btn-palette-import");
var paletteImportBox = byId("palette-import-box");
var paletteImportText = byId("palette-import-text");
var btnPaletteImportApply = byId("btn-palette-import-apply");
var btnLayerAdd = byId("btn-layer-add");
var layerModeHint = byId("layer-mode-hint");
var layersListEl = byId("layers-list");
var btnLayerCommit = byId("btn-layer-commit");
var btnLayerCommitAll = byId("btn-layer-commit-all");
var btnLayerOutline = byId("btn-layer-outline");
var layerCommitProgressRow = byId("layer-commit-progress-row");
var layerCommitStatus = byId("layer-commit-status");
var btnLayerCommitCancel = byId("btn-layer-commit-cancel");
var refImageInput = byId("ref-image-input");
var btnRefLoad = byId("btn-ref-load");
var refControlsEl = byId("ref-controls");
var refOpacityInput = byId("ref-opacity");
var refOpacityVal = byId("ref-opacity-val");
var btnRefMove = byId("btn-ref-move");
var btnRefFitView = byId("btn-ref-fit-view");
var btnRefFitClaim = byId("btn-ref-fit-claim");
var btnRefSmaller = byId("btn-ref-smaller");
var btnRefLarger = byId("btn-ref-larger");
var btnRefVis = byId("btn-ref-vis");
var btnRefRemove = byId("btn-ref-remove");
var minimapPanel = byId("minimap-panel");
var minimapDragHandle = byId("minimap-drag-handle");
var btnMinimapDock = byId("btn-minimap-dock");
var btnMinimapClose = byId("btn-minimap-close");
var minimapCanvas = byId("minimap-canvas");
var minimapCtx = mustContext2D(minimapCanvas);
var claimSearchInput = byId("claim-search-input");
var claimSearchResults = byId("claim-search-results");
var claimSearchStatus = byId("claim-search-status");
var chatLog = byId("chat-log");
var chatForm = byId("chat-form");
var chatInput = byId("chat-input");
var recentBookmarksEl = byId("recent-bookmarks");
var userDialog = byId("user-dialog");
var userForm = byId("user-form");
var inputUsername = byId("input-username");
var jumpDialog = byId("jump-dialog");
var jumpForm = byId("jump-form");
var inputHashtag = byId("input-hashtag");
var hashtagPreview = byId("hashtag-preview");
var inputJumpX = byId("input-jump-x");
var inputJumpY = byId("input-jump-y");
var jumpError = byId("jump-error");
var exportDialog = byId("export-dialog");
var exportForm = byId("export-form");
var btnExpClaim = byId("btn-exp-claim");
var inputExpX = byId("input-exp-x");
var inputExpY = byId("input-exp-y");
var inputExpW = byId("input-exp-w");
var inputExpH = byId("input-exp-h");
var exportError = byId("export-error");
var exportPreviewImg = byId("export-preview-img");
var exportPlaceholder = byId("export-preview-placeholder");
var overlayDialog = byId("overlay-dialog");
var inputOvTarget = byId("input-ov-target");
var inputOvW = byId("input-ov-w");
var inputOvH = byId("input-ov-h");
var inputOvFit = byId("input-ov-fit");
var inputOvAnchor = byId("input-ov-anchor");
var optOvTrans = byId("opt-ov-trans");
var optOvCursors = byId("opt-ov-cursors");
var optOvHud = byId("opt-ov-hud");
var inputOvUrl = byId("input-ov-url");
var overlayDimsHint = byId("overlay-dims-hint");
var btnOvOpen = byId("btn-ov-open");
var overlayError = byId("overlay-error");
var overlayForm = byId("overlay-form");
var claimsDialog = byId("claims-dialog");
var claimsAuthNotice = byId("claims-auth-notice");
var btnClaimsTwitchLogin = byId("btn-claims-twitch-login");
var claimCreateCard = byId("claim-create-card");
var claimOverwriteWarning = byId("claim-overwrite-warning");
var claimOverlapWarning = byId("claim-overlap-warning");
var claimOverwriteConfirmRow = byId("claim-overwrite-confirm-row");
var claimOverwriteConfirmText = byId("claim-overwrite-confirm-text");
var btnClaimOverwriteConfirm = byId("btn-claim-overwrite-confirm");
var btnClaimOverwriteCancel = byId("btn-claim-overwrite-cancel");
var myClaimOwned = byId("my-claim-owned");
var claimVpPreview = byId("claim-vp-preview");
var btnClaimViewport = byId("btn-claim-viewport");
var claimSelPreview = byId("claim-sel-preview");
var btnClaimSelect = byId("btn-claim-select");
var btnClaimCreate = byId("btn-claim-create");
var myClaimSize = byId("my-claim-size");
var myClaimBounds = byId("my-claim-bounds");
var btnClaimJump = byId("btn-claim-jump");
var btnClaimExport = byId("btn-claim-export");
var btnClaimOverlay = byId("btn-claim-overlay");
var btnClaimDelete = byId("btn-claim-delete");
var claimDeleteConfirmRow = byId("claim-delete-confirm-row");
var btnClaimDeleteConfirm = byId("btn-claim-delete-confirm");
var btnClaimDeleteCancel = byId("btn-claim-delete-cancel");
var optClaimPublicEdit = byId("opt-claim-public-edit");
var claimPublicEditLabel = byId("claim-public-edit-label");
var claimMemberForm = byId("claim-member-form");
var inputClaimMember = byId("input-claim-member");
var inputClaimRole = byId("input-claim-role");
var claimMembersList = byId("claim-members-list");
var collabClaimsSection = byId("collab-claims-section");
var collabClaimsList = byId("collab-claims-list");
var claimsError = byId("claims-error");
var state = {
  username: (localStorage.getItem("pixelparty_username") || "").trim() || "Artist",
  clientId: 0,
  nearbyCount: 1,
  camX: -50n,
  camY: -37n,
  syncedCamX: -50n,
  syncedCamY: -37n,
  syncedViewW: 100,
  syncedViewH: 75,
  zoomIdx: 3,
  // 8x
  stageW: MAX_VIEWPORT_W,
  stageH: MAX_VIEWPORT_H,
  viewW: 100,
  viewH: 75,
  tool: "pencil",
  previousTool: "pencil",
  brushSize: 1,
  brushOpacity: 1,
  rgb: { r: 30, g: 41, b: 59 },
  secondaryRgb: { r: 255, g: 255, b: 255 },
  activeColorSlot: "primary",
  ditherMode: "solid",
  pixelPerfect: false,
  symmetryMode: "off",
  symmetryAxisX: 0n,
  symmetryAxisY: 0n,
  symAxisPlaced: false,
  tileGridSize: 0,
  shadeDarken: false,
  shadeHueShift: true,
  recentColors: [],
  activePaletteId: "pixelparty",
  customPalette: [],
  minimapVisible: false,
  activeTag: "",
  bookmarkCenter: null,
  hoverWX: 0n,
  hoverWY: 0n,
  spaceHeld: false,
  shiftHeld: false,
  altHeld: false,
  dragging: false,
  dragMode: "",
  dragStartWX: 0n,
  dragStartWY: 0n,
  dragEndWX: 0n,
  dragEndWY: 0n,
  lastDrawWX: 0n,
  lastDrawWY: 0n,
  panOriginClientX: 0,
  panOriginClientY: 0,
  panOriginCamX: 0n,
  panOriginCamY: 0n,
  activePointerId: null,
  selection: null,
  afterSelectAction: "",
  transparentWhite: true,
  hadSelectionBeforeDrag: false
};
var chunkCache = /* @__PURE__ */ new Map();
var pendingStroke = null;
var remoteCursors = /* @__PURE__ */ new Map();
var clipboard = null;
var clipboardPreviewCanvas = null;
var layerCanvasCache = /* @__PURE__ */ new Map();
var draftLayers = [];
var activeLayerId = "live";
var layerSeq = 1;
var editHistory = new HistoryStack(40);
var idbSaveTimer = null;
var refImage = null;
var movingRefImage = false;
var refDragStartWX = 0n;
var refDragStartWY = 0n;
var refOrigX = 0n;
var refOrigY = 0n;
var shadedThisStroke = /* @__PURE__ */ new Set();
var activePixelPerfectTrail = [];
var strokeOriginalPixels = /* @__PURE__ */ new Map();
var strokeBlendBasePixels = /* @__PURE__ */ new Map();
var liveCommitCancelFn = null;
var symDragKind = "";
var hoverSymKind = "";
var rateLimitedUntilRelease = false;
var rateLimitBannerTimer = null;
var visibleClaims = [];
var ownedClaim = null;
var collabClaims = [];
var pendingClaimAction = null;
var visibleClaimsFetchTimer = null;
var lastClaimBlockedAt = 0;
var lastGuestBlockedAt = 0;
var authState = {
  authEnabled: false,
  authenticated: false,
  allowGuestDraw: true,
  user: null,
  starterBounds: null,
  userKey: ""
};
function activeStarterBounds() {
  if (authState.authEnabled && !authState.authenticated && authState.starterBounds) {
    return authState.starterBounds;
  }
  return null;
}
function effectiveClaimUser() {
  if (authState.authEnabled) {
    return authState.authenticated && authState.user ? authState.user.login : "";
  }
  return state.username;
}
function canGuestWrite() {
  return !authState.authEnabled || authState.authenticated || authState.allowGuestDraw;
}
function notifyGuestBlocked(msg) {
  const now = performance.now();
  if (now - lastGuestBlockedAt < 1200) return;
  lastGuestBlockedAt = now;
  showToast(msg);
}
var ws = null;
var hasConnectedOnce = false;
var pendingHelloName = null;
var reconnectDelayMs = 500;
var viewportSendTimer = null;
var flushFrameScheduled = false;
var renderScheduled = false;
var lastCursorSentAt = 0;
var toastTimer = null;
var exportPreviewURL = "";
var tmpPixelCanvas = document.createElement("canvas");
tmpPixelCanvas.width = 1;
tmpPixelCanvas.height = 1;
var tmpPixelCtx = mustContext2D(tmpPixelCanvas);
var tmpPixelImg = tmpPixelCtx.createImageData(1, 1);
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  a11yStatus.textContent = msg;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2400);
}
function initToolbarRovingFallback(bar) {
  if ("focusGroup" in HTMLElement.prototype) return;
  const items = Array.from(bar.querySelectorAll("button"));
  if (items.length === 0) return;
  items.forEach((b, i) => {
    b.tabIndex = i === 0 ? 0 : -1;
  });
  bar.addEventListener("focusin", (e) => {
    if (!(e.target instanceof HTMLButtonElement)) return;
    if (!items.includes(e.target)) return;
    for (const b of items) {
      b.tabIndex = b === e.target ? 0 : -1;
    }
  });
  bar.addEventListener("keydown", (e) => {
    if (!(e.target instanceof HTMLButtonElement)) return;
    const idx = items.indexOf(e.target);
    if (idx < 0) return;
    const vertical = bar.getAttribute("aria-orientation") === "vertical";
    const rtl = getComputedStyle(bar).direction === "rtl";
    let nextIdx = -1;
    if (vertical) {
      if (e.key === "ArrowDown") nextIdx = (idx + 1) % items.length;
      else if (e.key === "ArrowUp") nextIdx = (idx - 1 + items.length) % items.length;
    } else {
      const fwd = rtl ? -1 : 1;
      if (e.key === "ArrowRight") nextIdx = (idx + fwd + items.length) % items.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - fwd + items.length) % items.length;
    }
    if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = items.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      items[nextIdx].focus();
    }
  });
}
function initDialogFallbacks() {
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dlg of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dlg.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e, dlg);
      });
      dlg.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e, dlg)) dlg.close();
        pressedOutside = false;
      });
    }
  }
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    document.addEventListener("click", (e) => {
      if (!(e.target instanceof Element)) return;
      const btn = e.target.closest("button[commandfor][command]");
      if (!btn) return;
      const targetId = btn.getAttribute("commandfor");
      if (!targetId) return;
      const target = document.getElementById(targetId);
      if (!(target instanceof HTMLDialogElement)) return;
      const cmd = btn.getAttribute("command");
      if (cmd === "show-modal") {
        target.showModal();
      } else if (cmd === "close") {
        target.close();
      }
    });
  }
  for (const dlg of document.querySelectorAll("dialog")) {
    dlg.addEventListener("close", () => {
      dlg.returnValue = "";
    });
  }
}
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: n >> 16 & 255, g: n >> 8 & 255, b: n & 255 };
}
function rgbToHex(r, g, b) {
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}
var HAS_NATIVE_POPOVER = Object.hasOwn(HTMLElement.prototype, "popover");
function closePopover(el) {
  if (HAS_NATIVE_POPOVER && typeof el.hidePopover === "function") {
    try {
      el.hidePopover();
    } catch {
    }
  } else {
    el.classList.remove("is-open");
  }
}
function initPopoverFallback() {
  if (HAS_NATIVE_POPOVER) return;
  const popovers = [canvasToolPopover, canvasColorPopover, canvasLayersPopover];
  document.addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const trigger = e.target.closest("button[popovertarget]");
    if (trigger) {
      const targetId = trigger.getAttribute("popovertarget");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      const wasOpen = target.classList.contains("is-open");
      for (const p of popovers) p.classList.remove("is-open");
      if (!wasOpen) target.classList.add("is-open");
      return;
    }
    if (e.target.closest(".canvas-popover")) return;
    for (const p of popovers) p.classList.remove("is-open");
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      for (const p of popovers) p.classList.remove("is-open");
    }
  });
}
function syncRangeSlider(el, suffix = "%") {
  el.style.setProperty("--attr-min", el.min || "0");
  el.style.setProperty("--attr-max", el.max || "100");
  el.style.setProperty("--control-value", el.value);
  el.setAttribute("aria-valuetext", `${el.value}${suffix}`);
}
function syncColorControlsUI() {
  const primHex = rgbToHex(state.rgb.r, state.rgb.g, state.rgb.b);
  const secHex = rgbToHex(state.secondaryRgb.r, state.secondaryRgb.g, state.secondaryRgb.b);
  const activeHex = state.activeColorSlot === "primary" ? primHex : secHex;
  colorPicker.value = activeHex;
  colorHex.value = activeHex;
  canvasColorSwatch.style.backgroundColor = primHex;
  canvasColorSwatch.style.opacity = String(Math.max(0.2, state.brushOpacity));
  canvasColorSecSwatch.style.backgroundColor = secHex;
  slotPrimaryChip.style.backgroundColor = primHex;
  slotPrimaryChip.style.opacity = String(Math.max(0.2, state.brushOpacity));
  slotSecondaryChip.style.backgroundColor = secHex;
  const opacityPct = Math.round(state.brushOpacity * 100);
  brushOpacityInput.value = String(opacityPct);
  brushOpacityVal.textContent = `${opacityPct}%`;
  syncRangeSlider(brushOpacityInput, "%");
  const primActive = state.activeColorSlot === "primary";
  btnSlotPrimary.classList.toggle("is-active", primActive);
  btnSlotPrimary.setAttribute("aria-pressed", primActive ? "true" : "false");
  btnSlotSecondary.classList.toggle("is-active", !primActive);
  btnSlotSecondary.setAttribute("aria-pressed", !primActive ? "true" : "false");
  for (const btn of paletteGrid.querySelectorAll(".swatch")) {
    btn.classList.toggle("is-selected", btn.dataset.hex === activeHex);
  }
  for (const btn of recentColorsEl.querySelectorAll(".swatch")) {
    btn.classList.toggle("is-selected", btn.dataset.hex === activeHex);
  }
}
function recordRecentColor(hex) {
  const norm = hex.toLowerCase();
  state.recentColors = [norm, ...state.recentColors.filter((c) => c !== norm)].slice(0, 8);
  try {
    localStorage.setItem("pixelparty_recent_colors", JSON.stringify(state.recentColors));
  } catch {
  }
  renderRecentColors();
}
function renderRecentColors() {
  recentColorsEl.textContent = "";
  if (state.recentColors.length === 0) {
    recentColorsWrap.hidden = true;
    return;
  }
  recentColorsWrap.hidden = false;
  for (const hex of state.recentColors) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "swatch";
    btn.style.backgroundColor = hex;
    btn.dataset.hex = hex;
    btn.title = `${hex} (Shift+click for Secondary)`;
    btn.setAttribute("aria-label", `Recent color ${hex}`);
    btn.addEventListener("click", (e) => {
      const slot = e.shiftKey ? "secondary" : state.activeColorSlot;
      setColor(hex, slot);
      if (slot === "primary" && (state.tool === "eraser" || state.tool === "eyedropper" || state.tool === "pan" || state.tool === "select" || state.tool === "paste")) {
        selectTool("pencil");
      }
      if (!e.shiftKey) closePopover(canvasColorPopover);
    });
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      setColor(hex, "secondary");
      showToast(`Secondary color: ${hex}`);
    });
    recentColorsEl.appendChild(btn);
  }
  syncColorControlsUI();
}
function setColor(hex, slot = state.activeColorSlot, trackRecent = true) {
  const parsed = hexToRgb(hex);
  if (!parsed) return false;
  const norm = rgbToHex(parsed.r, parsed.g, parsed.b);
  if (slot === "primary") {
    state.rgb = parsed;
  } else {
    state.secondaryRgb = parsed;
  }
  if (trackRecent) {
    recordRecentColor(norm);
  } else {
    syncColorControlsUI();
  }
  return true;
}
function setActiveColorSlot(slot) {
  state.activeColorSlot = slot;
  syncColorControlsUI();
}
function swapPrimarySecondaryColors() {
  const prev = state.rgb;
  state.rgb = state.secondaryRgb;
  state.secondaryRgb = prev;
  syncColorControlsUI();
  showToast(`Swapped colors (${rgbToHex(state.rgb.r, state.rgb.g, state.rgb.b)})`);
}
function renderPaletteSwatches(colors) {
  paletteGrid.textContent = "";
  for (const hex of colors) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "swatch";
    btn.style.backgroundColor = hex;
    btn.dataset.hex = hex.toLowerCase();
    btn.title = `${hex} (Shift+click or right-click = Secondary)`;
    btn.setAttribute("aria-label", `Color ${hex}`);
    btn.addEventListener("click", (e) => {
      const slot = e.shiftKey ? "secondary" : state.activeColorSlot;
      setColor(hex, slot);
      if (slot === "primary" && (state.tool === "eraser" || state.tool === "eyedropper" || state.tool === "pan" || state.tool === "select" || state.tool === "paste")) {
        selectTool("pencil");
      }
      if (!e.shiftKey) closePopover(canvasColorPopover);
    });
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      setColor(hex, "secondary");
      showToast(`Secondary color: ${hex}`);
    });
    paletteGrid.appendChild(btn);
  }
  syncColorControlsUI();
}
function applyPalettePreset(presetId) {
  state.activePaletteId = presetId;
  if (presetId === "custom" && state.customPalette.length > 0) {
    renderPaletteSwatches(state.customPalette);
    return;
  }
  const found = PALETTE_PRESETS.find((p) => p.id === presetId) ?? PALETTE_PRESETS[0];
  state.activePaletteId = found.id;
  palettePresetSelect.value = found.id;
  renderPaletteSwatches(found.colors);
}
function buildPalette() {
  try {
    const rawRecent = localStorage.getItem("pixelparty_recent_colors");
    if (rawRecent) {
      const parsed = JSON.parse(rawRecent);
      if (Array.isArray(parsed)) {
        state.recentColors = parsed.filter((x) => typeof x === "string" && hexToRgb(x) !== null).slice(0, 8);
      }
    }
  } catch {
  }
  applyPalettePreset("pixelparty");
  renderRecentColors();
  setColor("#1e293b", "primary", false);
  setColor("#ffffff", "secondary", false);
}
function currentZoom() {
  return ZOOM_LEVELS[state.zoomIdx];
}
function clampCamX(x) {
  let bx = clampWorld(x);
  const limit = MAX_WORLD - BigInt(state.viewW) + 1n;
  if (bx > limit) bx = limit;
  return bx;
}
function clampCamY(y) {
  let by = clampWorld(y);
  const limit = MAX_WORLD - BigInt(state.viewH) + 1n;
  if (by > limit) by = limit;
  return by;
}
function updateViewportDimensions() {
  const rect = stageFrame.getBoundingClientRect();
  const w = Math.max(240, Math.min(MAX_VIEWPORT_W, Math.round(rect.width) || MAX_VIEWPORT_W));
  const h = Math.max(180, Math.min(MAX_VIEWPORT_H, Math.round(rect.height) || MAX_VIEWPORT_H));
  state.stageW = w;
  state.stageH = h;
  if (pixelCanvas.width !== w || pixelCanvas.height !== h) {
    pixelCanvas.width = w;
    pixelCanvas.height = h;
    overlayCanvas.width = w;
    overlayCanvas.height = h;
  }
  const z = currentZoom();
  state.viewW = Math.min(MAX_VIEWPORT_W, Math.ceil(w / z));
  state.viewH = Math.min(MAX_VIEWPORT_H, Math.ceil(h / z));
  state.camX = clampCamX(state.camX);
  state.camY = clampCamY(state.camY);
  zoomLabel.textContent = `${z}\xD7`;
  telView.textContent = `${state.viewW}\xD7${state.viewH}`;
  updateTelemetry();
  scheduleRender();
  scheduleViewportSync();
}
function currentViewportBounds() {
  return {
    minX: state.camX,
    maxX: state.camX + BigInt(Math.max(0, state.viewW - 1)),
    minY: state.camY,
    maxY: state.camY + BigInt(Math.max(0, state.viewH - 1))
  };
}
function centerCameraOn(wx, wy, syncNow = true) {
  state.camX = clampCamX(wx - BigInt(Math.floor(state.viewW / 2)));
  state.camY = clampCamY(wy - BigInt(Math.floor(state.viewH / 2)));
  if (state.symAxisPlaced) {
    const vb = currentViewportBounds();
    const inView = state.symmetryAxisX >= vb.minX && state.symmetryAxisX <= vb.maxX && state.symmetryAxisY >= vb.minY && state.symmetryAxisY <= vb.maxY;
    if (!inView) {
      if (state.symmetryMode !== "off") {
        state.symmetryAxisX = wx;
        state.symmetryAxisY = wy;
      } else {
        state.symAxisPlaced = false;
      }
    }
  }
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();
  scheduleRender();
  if (syncNow) sendViewportNow();
  else scheduleViewportSync();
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
  const ctx = mustContext2D(canvas, { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
  const entry = { cx, cy, canvas, ctx, version: 0n };
  chunkCache.set(key, entry);
  while (chunkCache.size > MAX_LOCAL_CHUNKS) {
    const oldestKey = chunkCache.keys().next().value;
    if (oldestKey !== void 0) chunkCache.delete(oldestKey);
    else break;
  }
  return entry;
}
function setPixelInChunk(wx, wy, r, g, b) {
  const cx = chunkOf(wx);
  const cy = chunkOf(wy);
  const lx = localOf(wx);
  const ly = localOf(wy);
  const entry = getOrCreateChunk(cx, cy);
  tmpPixelImg.data[0] = r;
  tmpPixelImg.data[1] = g;
  tmpPixelImg.data[2] = b;
  tmpPixelImg.data[3] = 255;
  entry.ctx.putImageData(tmpPixelImg, lx, ly);
}
function readPixelFromChunk(wx, wy) {
  const cx = chunkOf(wx);
  const cy = chunkOf(wy);
  const entry = chunkCache.get(chunkKey(cx, cy));
  if (!entry) return { r: 255, g: 255, b: 255 };
  const data = entry.ctx.getImageData(localOf(wx), localOf(wy), 1, 1).data;
  return { r: data[0], g: data[1], b: data[2] };
}
function applyPixelBatchLocal(baseX, baseY, pixels) {
  if (pixels.length === 0) return;
  if (pixels.length <= 64) {
    for (const p of pixels) {
      setPixelInChunk(baseX + BigInt(p.dx), baseY + BigInt(p.dy), p.r, p.g, p.b);
    }
    return;
  }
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
      data[off] = it.r;
      data[off + 1] = it.g;
      data[off + 2] = it.b;
      data[off + 3] = 255;
    }
    entry.ctx.putImageData(imgData, 0, 0);
  }
}
function fillWorldRectLocal(sel, fillStyle) {
  const endX = sel.x + BigInt(sel.w - 1);
  const endY = sel.y + BigInt(sel.h - 1);
  const minCX = chunkOf(sel.x);
  const maxCX = chunkOf(endX);
  const minCY = chunkOf(sel.y);
  const maxCY = chunkOf(endY);
  for (let cy = minCY; cy <= maxCY; cy++) {
    const cyOrigin = chunkOrigin(cy);
    const cyEnd = cyOrigin + BigInt(CHUNK_SIZE - 1);
    const iy0 = cyOrigin > sel.y ? cyOrigin : sel.y;
    const iy1 = cyEnd < endY ? cyEnd : endY;
    const ih = Number(iy1 - iy0 + 1n);
    if (ih <= 0) continue;
    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry && fillStyle === "#ffffff") continue;
      const target = entry ?? getOrCreateChunk(cx, cy);
      const cxOrigin = chunkOrigin(cx);
      const cxEnd = cxOrigin + BigInt(CHUNK_SIZE - 1);
      const ix0 = cxOrigin > sel.x ? cxOrigin : sel.x;
      const ix1 = cxEnd < endX ? cxEnd : endX;
      const iw = Number(ix1 - ix0 + 1n);
      if (iw <= 0) continue;
      target.ctx.fillStyle = fillStyle;
      target.ctx.fillRect(Number(ix0 - cxOrigin), Number(iy0 - cyOrigin), iw, ih);
    }
  }
}
function getActiveDraftLayer() {
  if (activeLayerId === "live") return null;
  return draftLayers.find((l) => l.id === activeLayerId) ?? null;
}
function effectiveSymAxis() {
  if (state.symAxisPlaced) return [state.symmetryAxisX, state.symmetryAxisY];
  return defaultSymmetryCenter(currentViewportBounds(), state.selection);
}
function centerSymmetryAxis() {
  const [cx, cy] = defaultSymmetryCenter(currentViewportBounds(), state.selection);
  state.symmetryAxisX = cx;
  state.symmetryAxisY = cy;
  state.symAxisPlaced = true;
  showToast(`Symmetry axis centered at (${cx}, ${cy})`);
  scheduleRender();
}
function markLayerChunkDirty(layerId, cx, cy) {
  const byChunk = layerCanvasCache.get(layerId);
  if (!byChunk) return;
  const entry = byChunk.get(chunkKey(cx, cy));
  if (entry) entry.dirty = true;
}
function invalidateLayerCache(layerId) {
  if (layerId) {
    layerCanvasCache.delete(layerId);
  } else {
    layerCanvasCache.clear();
  }
}
function rebuildLayerChunkCanvas(layer, cx, cy) {
  const key = chunkKey(cx, cy);
  const chunk = layer.chunks.get(key);
  let byLayer = layerCanvasCache.get(layer.id);
  if (!byLayer) {
    byLayer = /* @__PURE__ */ new Map();
    layerCanvasCache.set(layer.id, byLayer);
  }
  if (!chunk || chunk.pixels.size === 0) {
    byLayer.delete(key);
    return null;
  }
  let entry = byLayer.get(key);
  if (!entry) {
    const canvas = document.createElement("canvas");
    canvas.width = CHUNK_SIZE;
    canvas.height = CHUNK_SIZE;
    const ctx = mustContext2D(canvas);
    entry = { canvas, ctx, dirty: true };
    byLayer.set(key, entry);
  }
  if (entry.dirty) {
    const imgData = entry.ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
    const data = imgData.data;
    for (const [idx, rgb] of chunk.pixels.entries()) {
      const off = idx * 4;
      data[off] = rgb.r;
      data[off + 1] = rgb.g;
      data[off + 2] = rgb.b;
      data[off + 3] = 255;
    }
    entry.ctx.putImageData(imgData, 0, 0);
    entry.dirty = false;
  }
  return entry;
}
function readCompositeRGB(wx, wy) {
  let color = readPixelFromChunk(wx, wy);
  for (const layer of draftLayers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    const lp = getLayerPixel(layer, wx, wy);
    if (!lp) continue;
    if (layer.opacity >= 0.999) {
      color = lp;
    } else {
      const a = layer.opacity;
      color = {
        r: Math.round(color.r * (1 - a) + lp.r * a),
        g: Math.round(color.g * (1 - a) + lp.g * a),
        b: Math.round(color.b * (1 - a) + lp.b * a)
      };
    }
  }
  return color;
}
function openStudioIDB() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open("pixelparty-studio", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("state")) {
          req.result.createObjectStore("state");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
function saveLayersDebounced() {
  if (idbSaveTimer !== null) clearTimeout(idbSaveTimer);
  idbSaveTimer = setTimeout(async () => {
    idbSaveTimer = null;
    const db = await openStudioIDB();
    if (!db) return;
    try {
      const tx = db.transaction("state", "readwrite");
      tx.objectStore("state").put(serializeLayers(draftLayers), "draftLayers");
    } catch {
    } finally {
      db.close();
    }
  }, 500);
}
async function loadLayersFromIDB() {
  const db = await openStudioIDB();
  if (!db) return;
  try {
    const raw = await new Promise((resolve) => {
      const tx = db.transaction("state", "readonly");
      const req = tx.objectStore("state").get("draftLayers");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    const loaded = deserializeLayers(raw);
    if (loaded.length > 0) {
      draftLayers = loaded;
      layerSeq = loaded.length + 1;
      invalidateLayerCache();
      renderLayersUI();
      scheduleRender();
    }
  } catch {
  } finally {
    db.close();
  }
}
function captureSelectionPixels(sel) {
  const active = getActiveDraftLayer();
  if (active) {
    const rgba2 = new Uint8ClampedArray(sel.w * sel.h * 4);
    rgba2.fill(255);
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const p = getLayerPixel(active, sel.x + BigInt(x), wy);
        if (!p) continue;
        const off = (y * sel.w + x) * 4;
        rgba2[off] = p.r;
        rgba2[off + 1] = p.g;
        rgba2[off + 2] = p.b;
        rgba2[off + 3] = 255;
      }
    }
    if (sel.mask) {
      const total = sel.w * sel.h;
      for (let i = 0; i < total; i++) {
        if (sel.mask[i] !== 1) rgba2[i * 4 + 3] = 0;
      }
    }
    return { w: sel.w, h: sel.h, rgba: rgba2 };
  }
  const rgba = new Uint8ClampedArray(sel.w * sel.h * 4);
  rgba.fill(255);
  const selEndX = sel.x + BigInt(sel.w - 1);
  const selEndY = sel.y + BigInt(sel.h - 1);
  const minCX = chunkOf(sel.x);
  const maxCX = chunkOf(selEndX);
  const minCY = chunkOf(sel.y);
  const maxCY = chunkOf(selEndY);
  for (let cy = minCY; cy <= maxCY; cy++) {
    const cyOrigin = chunkOrigin(cy);
    const cyEnd = cyOrigin + BigInt(CHUNK_SIZE - 1);
    const iy0 = cyOrigin > sel.y ? cyOrigin : sel.y;
    const iy1 = cyEnd < selEndY ? cyEnd : selEndY;
    const ih = Number(iy1 - iy0 + 1n);
    if (ih <= 0) continue;
    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry) continue;
      const cxOrigin = chunkOrigin(cx);
      const cxEnd = cxOrigin + BigInt(CHUNK_SIZE - 1);
      const ix0 = cxOrigin > sel.x ? cxOrigin : sel.x;
      const ix1 = cxEnd < selEndX ? cxEnd : selEndX;
      const iw = Number(ix1 - ix0 + 1n);
      if (iw <= 0) continue;
      const src = entry.ctx.getImageData(Number(ix0 - cxOrigin), Number(iy0 - cyOrigin), iw, ih).data;
      const dstX = Number(ix0 - sel.x);
      const dstY = Number(iy0 - sel.y);
      for (let row = 0; row < ih; row++) {
        const srcStart = row * iw * 4;
        const dstStart = ((dstY + row) * sel.w + dstX) * 4;
        rgba.set(src.subarray(srcStart, srcStart + iw * 4), dstStart);
      }
    }
  }
  if (sel.mask) {
    const total = sel.w * sel.h;
    for (let i = 0; i < total; i++) {
      if (sel.mask[i] !== 1) rgba[i * 4 + 3] = 0;
    }
  }
  return { w: sel.w, h: sel.h, rgba };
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
  const z = currentZoom();
  const w = pixelCanvas.width;
  const h = pixelCanvas.height;
  pixelCtx.fillStyle = "#ffffff";
  pixelCtx.fillRect(0, 0, w, h);
  pixelCtx.imageSmoothingEnabled = false;
  const minCX = chunkOf(state.camX);
  const maxCX = chunkOf(state.camX + BigInt(state.viewW - 1));
  const minCY = chunkOf(state.camY);
  const maxCY = chunkOf(state.camY + BigInt(state.viewH - 1));
  for (let cy = minCY; cy <= maxCY; cy++) {
    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry) continue;
      const dx = Number(chunkOrigin(cx) - state.camX) * z;
      const dy = Number(chunkOrigin(cy) - state.camY) * z;
      pixelCtx.drawImage(entry.canvas, dx, dy, CHUNK_SIZE * z, CHUNK_SIZE * z);
    }
  }
  if (refImage && refImage.visible && refImage.opacity > 0) {
    const rx = Number(refImage.x - state.camX) * z;
    const ry = Number(refImage.y - state.camY) * z;
    const rw = refImage.w * z;
    const rh = refImage.h * z;
    if (rx + rw >= 0 && ry + rh >= 0 && rx < w && ry < h) {
      pixelCtx.save();
      pixelCtx.globalAlpha = refImage.opacity;
      pixelCtx.imageSmoothingEnabled = false;
      pixelCtx.drawImage(refImage.img, rx, ry, rw, rh);
      pixelCtx.restore();
    }
  }
  for (const layer of draftLayers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    pixelCtx.save();
    pixelCtx.globalAlpha = layer.opacity;
    pixelCtx.imageSmoothingEnabled = false;
    for (let cy = minCY; cy <= maxCY; cy++) {
      for (let cx = minCX; cx <= maxCX; cx++) {
        const entry = rebuildLayerChunkCanvas(layer, cx, cy);
        if (!entry) continue;
        const dx = Number(chunkOrigin(cx) - state.camX) * z;
        const dy = Number(chunkOrigin(cy) - state.camY) * z;
        pixelCtx.drawImage(entry.canvas, dx, dy, CHUNK_SIZE * z, CHUNK_SIZE * z);
      }
    }
    pixelCtx.restore();
  }
  if (optGrid.checked && z >= 4) {
    pixelCtx.strokeStyle = "rgba(128, 128, 128, 0.16)";
    pixelCtx.lineWidth = 1;
    pixelCtx.beginPath();
    for (let x = 0; x <= w; x += z) {
      const gx = x + 0.5;
      pixelCtx.moveTo(gx, 0);
      pixelCtx.lineTo(gx, h);
    }
    for (let y = 0; y <= h; y += z) {
      const gy = y + 0.5;
      pixelCtx.moveTo(0, gy);
      pixelCtx.lineTo(w, gy);
    }
    pixelCtx.stroke();
  }
  if (state.tileGridSize > 0 && z >= 2) {
    const tileN = BigInt(state.tileGridSize);
    const anchorX = ownedClaim ? ownedClaim.minX : 0n;
    const anchorY = ownedClaim ? ownedClaim.minY : 0n;
    const offX = modPos(state.camX - anchorX, tileN);
    const offY = modPos(state.camY - anchorY, tileN);
    const firstWX = offX === 0 ? 0 : state.tileGridSize - offX;
    const firstWY = offY === 0 ? 0 : state.tileGridSize - offY;
    pixelCtx.strokeStyle = "rgba(56, 189, 248, 0.42)";
    pixelCtx.lineWidth = 1;
    pixelCtx.beginPath();
    for (let px = firstWX * z; px <= w; px += state.tileGridSize * z) {
      const gx = px + 0.5;
      pixelCtx.moveTo(gx, 0);
      pixelCtx.lineTo(gx, h);
    }
    for (let py = firstWY * z; py <= h; py += state.tileGridSize * z) {
      const gy = py + 0.5;
      pixelCtx.moveTo(0, gy);
      pixelCtx.lineTo(w, gy);
    }
    pixelCtx.stroke();
  }
  if (state.minimapVisible) {
    renderMinimap();
  }
  renderOverlay();
}
function renderMinimap() {
  const mw = Math.max(40, Math.min(180, state.viewW));
  const mh = Math.max(30, Math.min(135, state.viewH));
  if (minimapCanvas.width !== mw || minimapCanvas.height !== mh) {
    minimapCanvas.width = mw;
    minimapCanvas.height = mh;
  }
  minimapCtx.fillStyle = "#ffffff";
  minimapCtx.fillRect(0, 0, mw, mh);
  minimapCtx.imageSmoothingEnabled = false;
  minimapCtx.drawImage(pixelCanvas, 0, 0, pixelCanvas.width, pixelCanvas.height, 0, 0, mw, mh);
}
function worldToScreenRect(wx, wy) {
  const z = currentZoom();
  return {
    x: Number(wx - state.camX) * z,
    y: Number(wy - state.camY) * z,
    size: z
  };
}
function drawMarqueeBox(minX, minY, wPx, hPx, strokeColor, fillColor, label) {
  const z = currentZoom();
  const sx = Number(minX - state.camX) * z;
  const sy = Number(minY - state.camY) * z;
  const sw = wPx * z;
  const sh = hPx * z;
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (sx + sw < -4 || sy + sh < -4 || sx > w + 4 || sy > h + 4) return;
  overlayCtx.save();
  if (fillColor) {
    overlayCtx.fillStyle = fillColor;
    overlayCtx.fillRect(sx, sy, sw, sh);
  }
  overlayCtx.lineWidth = 2;
  overlayCtx.setLineDash([5, 5]);
  overlayCtx.strokeStyle = "#0f172a";
  overlayCtx.lineDashOffset = 0;
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));
  overlayCtx.strokeStyle = strokeColor;
  overlayCtx.lineDashOffset = 5;
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));
  if (label) {
    overlayCtx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    const labelW = overlayCtx.measureText(label).width + 10;
    const lx = Math.max(2, Math.min(w - labelW - 2, sx));
    const ly = sy >= 20 ? sy - 18 : Math.min(h - 18, sy + 2);
    overlayCtx.fillStyle = "rgba(15, 23, 42, 0.88)";
    overlayCtx.fillRect(lx, ly, labelW, 16);
    overlayCtx.fillStyle = "#f8fafc";
    overlayCtx.fillText(label, lx + 5, ly + 12);
  }
  overlayCtx.restore();
}
function drawMaskedSelection(sel, strokeColor, fillColor, label) {
  const mask = sel.mask;
  if (!mask) {
    drawMarqueeBox(sel.x, sel.y, sel.w, sel.h, strokeColor, fillColor, label);
    return;
  }
  const z = currentZoom();
  const sx = Number(sel.x - state.camX) * z;
  const sy = Number(sel.y - state.camY) * z;
  const sw = sel.w * z;
  const sh = sel.h * z;
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (sx + sw < -4 || sy + sh < -4 || sx > w + 4 || sy > h + 4) return;
  const vx0 = Math.max(0, Math.floor(-sx / z) - 1);
  const vy0 = Math.max(0, Math.floor(-sy / z) - 1);
  const vx1 = Math.min(sel.w - 1, Math.ceil((w - sx) / z) + 1);
  const vy1 = Math.min(sel.h - 1, Math.ceil((h - sy) / z) + 1);
  overlayCtx.save();
  if (fillColor) {
    overlayCtx.fillStyle = fillColor;
    for (let y = vy0; y <= vy1; y++) {
      const row = y * sel.w;
      const py = sy + y * z;
      for (let x = vx0; x <= vx1; x++) {
        if (mask[row + x] === 1) {
          overlayCtx.fillRect(sx + x * z, py, z, z);
        }
      }
    }
  }
  overlayCtx.beginPath();
  for (let y = vy0; y <= vy1; y++) {
    const row = y * sel.w;
    const py = sy + y * z;
    for (let x = vx0; x <= vx1; x++) {
      if (mask[row + x] !== 1) continue;
      const px = sx + x * z;
      if (y === 0 || mask[(y - 1) * sel.w + x] !== 1) {
        overlayCtx.moveTo(px, py);
        overlayCtx.lineTo(px + z, py);
      }
      if (y === sel.h - 1 || mask[(y + 1) * sel.w + x] !== 1) {
        overlayCtx.moveTo(px, py + z);
        overlayCtx.lineTo(px + z, py + z);
      }
      if (x === 0 || mask[row + (x - 1)] !== 1) {
        overlayCtx.moveTo(px, py);
        overlayCtx.lineTo(px, py + z);
      }
      if (x === sel.w - 1 || mask[row + (x + 1)] !== 1) {
        overlayCtx.moveTo(px + z, py);
        overlayCtx.lineTo(px + z, py + z);
      }
    }
  }
  overlayCtx.lineWidth = 2;
  overlayCtx.setLineDash([5, 5]);
  overlayCtx.strokeStyle = "#0f172a";
  overlayCtx.lineDashOffset = 0;
  overlayCtx.stroke();
  overlayCtx.strokeStyle = strokeColor;
  overlayCtx.lineDashOffset = 5;
  overlayCtx.stroke();
  if (label) {
    overlayCtx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    const labelW = overlayCtx.measureText(label).width + 10;
    const lx = Math.max(2, Math.min(w - labelW - 2, sx));
    const ly = sy >= 20 ? sy - 18 : Math.min(h - 18, sy + 2);
    overlayCtx.fillStyle = "rgba(15, 23, 42, 0.88)";
    overlayCtx.fillRect(lx, ly, labelW, 16);
    overlayCtx.fillStyle = "#f8fafc";
    overlayCtx.fillText(label, lx + 5, ly + 12);
  }
  overlayCtx.restore();
}
function drawClaimBox(cl) {
  const role = claimRoleForUser(cl, effectiveClaimUser());
  let strokeColor = "#ef4444";
  let fillColor = "rgba(239, 68, 68, 0.06)";
  let label = `\u{1F512} ${cl.owner}`;
  let dashed = true;
  if (role === "owner") {
    strokeColor = "#f59e0b";
    fillColor = "rgba(245, 158, 11, 0.08)";
    label = `\u2605 ${cl.owner} (${cl.publicEdit ? "yours \xB7 open" : "yours"})`;
    dashed = false;
  } else if (role === "admin" || role === "editor") {
    strokeColor = "#10b981";
    fillColor = "rgba(16, 185, 129, 0.08)";
    label = `\u2713 ${cl.owner} (${cl.publicEdit ? `${role} \xB7 open` : role})`;
    dashed = false;
  } else if (cl.publicEdit) {
    strokeColor = "#0ea5e9";
    fillColor = "rgba(14, 165, 233, 0.07)";
    label = authState.authEnabled && !authState.authenticated ? `\u{1F513} ${cl.owner} (open \xB7 sign in)` : `\u{1F513} ${cl.owner} (open)`;
    dashed = false;
  }
  const z = currentZoom();
  const sx = Number(cl.minX - state.camX) * z;
  const sy = Number(cl.minY - state.camY) * z;
  const sw = cl.width * z;
  const sh = cl.height * z;
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (sx + sw < -4 || sy + sh < -4 || sx > w + 4 || sy > h + 4) return;
  const visX0 = Math.max(0, sx);
  const visY0 = Math.max(0, sy);
  const visX1 = Math.min(w, sx + sw);
  const visY1 = Math.min(h, sy + sh);
  overlayCtx.save();
  if (visX1 > visX0 && visY1 > visY0) {
    overlayCtx.fillStyle = fillColor;
    overlayCtx.fillRect(visX0, visY0, visX1 - visX0, visY1 - visY0);
  }
  overlayCtx.lineWidth = 2;
  if (dashed) {
    overlayCtx.setLineDash([6, 4]);
  }
  overlayCtx.strokeStyle = strokeColor;
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));
  overlayCtx.setLineDash([]);
  overlayCtx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
  const labelW = overlayCtx.measureText(label).width + 10;
  const badgeVisX0 = Math.max(2, visX0 + 2);
  const badgeVisX1 = Math.min(w - labelW - 2, visX1 - labelW - 2);
  const lx = badgeVisX0 <= badgeVisX1 ? badgeVisX0 : Math.max(2, Math.min(w - labelW - 2, sx + 2));
  const maxLy = Math.max(2, Math.min(h - 17, visY1 - 17));
  const ly = sy >= 18 ? sy - 17 : Math.max(2, Math.min(maxLy, sy + 2));
  overlayCtx.fillStyle = "rgba(15, 23, 42, 0.88)";
  overlayCtx.fillRect(lx, ly, labelW, 15);
  overlayCtx.fillStyle = "#f8fafc";
  overlayCtx.fillText(label, lx + 5, ly + 11);
  overlayCtx.restore();
}
function drawStarterBoundary(sb) {
  if (!boundsOverlap(state.camX, state.camY, state.camX + BigInt(state.viewW - 1), state.camY + BigInt(state.viewH - 1), sb)) {
    return;
  }
  const z = currentZoom();
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  const sx = Number(sb.minX - state.camX) * z;
  const sy = Number(sb.minY - state.camY) * z;
  const sw = Number(sb.maxX - sb.minX + 1n) * z;
  const sh = Number(sb.maxY - sb.minY + 1n) * z;
  const ix0 = Math.max(0, Math.min(w, sx));
  const iy0 = Math.max(0, Math.min(h, sy));
  overlayCtx.save();
  overlayCtx.lineWidth = 2;
  overlayCtx.setLineDash([8, 6]);
  overlayCtx.strokeStyle = "#9146ff";
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));
  overlayCtx.setLineDash([]);
  const tagPrefix = sb.tag ? `#${sb.tag} ` : "";
  const label = authState.authenticated ? `${tagPrefix}Starter Area \u2014 public, unclaimed` : `${tagPrefix}Starter Area \u2014 guests can draw here`;
  overlayCtx.font = "600 11px system-ui, sans-serif";
  const labelW = overlayCtx.measureText(label).width + 14;
  const lx = Math.max(8, Math.min(w - labelW - 8, ix0 + 8));
  const ly = Math.max(8, Math.min(h - 26, iy0 + 8));
  overlayCtx.fillStyle = "rgba(145, 70, 255, 0.92)";
  overlayCtx.fillRect(lx, ly, labelW, 20);
  overlayCtx.fillStyle = "#ffffff";
  overlayCtx.fillText(label, lx + 7, ly + 14);
  overlayCtx.restore();
}
function renderOverlay() {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  const z = currentZoom();
  overlayCtx.clearRect(0, 0, w, h);
  if (authState.authEnabled && authState.starterBounds) {
    if (!authState.authenticated || optShowClaims.checked) {
      drawStarterBoundary(authState.starterBounds);
    }
  }
  if (optShowClaims.checked && visibleClaims.length > 0) {
    for (const cl of visibleClaims) {
      drawClaimBox(cl);
    }
  }
  if (state.symmetryMode !== "off") {
    const [ax, ay] = effectiveSymAxis();
    const sx = Number(ax - state.camX) * z + z / 2;
    const sy = Number(ay - state.camY) * z + z / 2;
    const activeSym = symDragKind || hoverSymKind;
    overlayCtx.save();
    if ((state.symmetryMode === "h" || state.symmetryMode === "quad") && sx >= -12 && sx <= w + 12) {
      const litX = activeSym === "sym-x" || activeSym === "sym-xy";
      overlayCtx.lineWidth = litX ? 2.5 : 1.5;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.strokeStyle = litX ? "#f472b6" : "rgba(236, 72, 153, 0.85)";
      overlayCtx.beginPath();
      overlayCtx.moveTo(sx, 0);
      overlayCtx.lineTo(sx, h);
      overlayCtx.stroke();
      overlayCtx.setLineDash([]);
      overlayCtx.fillStyle = litX ? "#f472b6" : "#ec4899";
      overlayCtx.strokeStyle = "#ffffff";
      overlayCtx.lineWidth = 1.5;
      const hx = Math.max(8, Math.min(w - 8, sx));
      overlayCtx.beginPath();
      overlayCtx.arc(hx, 18, 5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.stroke();
    }
    if ((state.symmetryMode === "v" || state.symmetryMode === "quad") && sy >= -12 && sy <= h + 12) {
      const litY = activeSym === "sym-y" || activeSym === "sym-xy";
      overlayCtx.lineWidth = litY ? 2.5 : 1.5;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.strokeStyle = litY ? "#f472b6" : "rgba(236, 72, 153, 0.85)";
      overlayCtx.beginPath();
      overlayCtx.moveTo(0, sy);
      overlayCtx.lineTo(w, sy);
      overlayCtx.stroke();
      overlayCtx.setLineDash([]);
      overlayCtx.fillStyle = litY ? "#f472b6" : "#ec4899";
      overlayCtx.strokeStyle = "#ffffff";
      overlayCtx.lineWidth = 1.5;
      const hy = Math.max(8, Math.min(h - 8, sy));
      overlayCtx.beginPath();
      overlayCtx.arc(18, hy, 5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.stroke();
    }
    if (state.symmetryMode === "quad" && sx >= -8 && sx <= w + 8 && sy >= -8 && sy <= h + 8) {
      overlayCtx.setLineDash([]);
      overlayCtx.fillStyle = activeSym === "sym-xy" ? "#f472b6" : "#ec4899";
      overlayCtx.strokeStyle = "#ffffff";
      overlayCtx.lineWidth = 1.5;
      overlayCtx.beginPath();
      overlayCtx.arc(sx, sy, 5.5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.stroke();
    }
    overlayCtx.restore();
  }
  if (state.dragging && state.dragMode === "shape") {
    const toolId = activeShapeToolId();
    if (toolId !== 0) {
      const [ex, ey] = getConstrainedEnd();
      try {
        const basePts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        const [ax, ay] = effectiveSymAxis();
        const expanded = [];
        const seen = /* @__PURE__ */ new Set();
        for (const [bx, by] of basePts) {
          for (const [mx, my] of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
            if (!isInsideSelection(mx, my)) continue;
            const k = `${mx},${my}`;
            if (seen.has(k)) continue;
            seen.add(k);
            expanded.push([mx, my]);
          }
        }
        const checkClaims = activeLayerId === "live";
        let blocked = false;
        if (checkClaims) {
          for (const [px, py] of expanded) {
            if (findBlockingClaimForPoint(visibleClaims, px, py, effectiveClaimUser())) {
              blocked = true;
              break;
            }
          }
        }
        for (const [px, py] of expanded) {
          const sx = Number(px - state.camX) * z;
          const sy = Number(py - state.camY) * z;
          if (sx + z < 0 || sy + z < 0 || sx >= w || sy >= h) continue;
          if (blocked) {
            overlayCtx.fillStyle = "rgba(239, 68, 68, 0.72)";
            overlayCtx.fillRect(sx, sy, z, z);
          } else {
            const col = ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
            if (!col) continue;
            overlayCtx.fillStyle = `rgba(${col.r}, ${col.g}, ${col.b}, ${Math.max(0.15, Math.min(0.9, 0.78 * state.brushOpacity)).toFixed(2)})`;
            overlayCtx.fillRect(sx, sy, z, z);
          }
        }
      } catch {
      }
    }
  } else if (state.dragging && state.dragMode === "select") {
    const [ex, ey] = getConstrainedEnd();
    const sel = normalizeSelection(state.dragStartWX, state.dragStartWY, ex, ey);
    drawMarqueeBox(sel.x, sel.y, sel.w, sel.h, "#38bdf8", "rgba(56, 189, 248, 0.16)", `${sel.w}\xD7${sel.h}`);
  } else if (state.tool === "paste" && clipboard !== null && clipboardPreviewCanvas !== null && state.dragMode !== "pan") {
    const [ox, oy] = stampTopLeft(state.hoverWX, state.hoverWY, clipboard.w, clipboard.h);
    const sx = Number(ox - state.camX) * z;
    const sy = Number(oy - state.camY) * z;
    const sw = clipboard.w * z;
    const sh = clipboard.h * z;
    overlayCtx.save();
    overlayCtx.imageSmoothingEnabled = false;
    overlayCtx.globalAlpha = 0.72;
    overlayCtx.drawImage(clipboardPreviewCanvas, sx, sy, sw, sh);
    overlayCtx.restore();
    const blocker = findBlockingClaimForRect(
      visibleClaims,
      ox,
      oy,
      ox + BigInt(clipboard.w - 1),
      oy + BigInt(clipboard.h - 1),
      effectiveClaimUser()
    );
    const hint = blocker ? `Overlaps ${blocker.owner}'s claim` : state.dragMode === "paste-position" ? `Release to stamp ${clipboard.w}\xD7${clipboard.h}` : `Stamp ${clipboard.w}\xD7${clipboard.h}`;
    drawMarqueeBox(
      ox,
      oy,
      clipboard.w,
      clipboard.h,
      blocker ? "#ef4444" : "#22c55e",
      blocker ? "rgba(239, 68, 68, 0.12)" : "rgba(34, 197, 94, 0.08)",
      hint
    );
  } else {
    if (state.selection !== null) {
      drawMaskedSelection(
        state.selection,
        "#38bdf8",
        "rgba(56, 189, 248, 0.12)",
        `${state.selection.w}\xD7${state.selection.h}`
      );
    }
    if (!state.dragging && (state.tool === "pencil" || state.tool === "eraser" || state.tool === "shade" || state.tool === "fill")) {
      const hoverPts = state.tool === "fill" ? [[state.hoverWX, state.hoverWY]] : brushDisk(state.hoverWX, state.hoverWY, state.brushSize);
      const [ax, ay] = effectiveSymAxis();
      const activeStroke = state.tool === "eraser" ? "rgba(239,68,68,0.85)" : state.tool === "shade" ? "rgba(245,158,11,0.9)" : "rgba(56,189,248,0.85)";
      overlayCtx.lineWidth = 1;
      for (const [bx, by] of hoverPts) {
        for (const [px, py] of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
          overlayCtx.strokeStyle = isInsideSelection(px, py) ? activeStroke : "rgba(148, 163, 184, 0.3)";
          const r = worldToScreenRect(px, py);
          overlayCtx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(1, z - 1), Math.max(1, z - 1));
        }
      }
    }
  }
  const now = Date.now();
  overlayCtx.font = "600 11px system-ui, sans-serif";
  for (const [id, cur] of remoteCursors.entries()) {
    if (now - cur.seenAt > 8e3) {
      remoteCursors.delete(id);
      continue;
    }
    const sx = Number(cur.x - state.camX) * z;
    const sy = Number(cur.y - state.camY) * z;
    if (sx < -40 || sy < -40 || sx > w + 40 || sy > h + 40) continue;
    overlayCtx.fillStyle = `rgb(${cur.r}, ${cur.g}, ${cur.b})`;
    overlayCtx.strokeStyle = "#ffffff";
    overlayCtx.lineWidth = 1.5;
    overlayCtx.fillRect(sx, sy, Math.max(4, z), Math.max(4, z));
    overlayCtx.strokeRect(sx, sy, Math.max(4, z), Math.max(4, z));
    const labelW = overlayCtx.measureText(cur.username).width + 10;
    const lx = Math.min(w - labelW - 4, sx + Math.max(6, z) + 4);
    const ly = Math.max(16, sy - 4);
    overlayCtx.fillStyle = "rgba(15, 23, 42, 0.85)";
    overlayCtx.fillRect(lx, ly - 13, labelW, 16);
    overlayCtx.fillStyle = "#f8fafc";
    overlayCtx.fillText(cur.username, lx + 5, ly - 1);
  }
}
function isNearActiveBookmark(centerX, centerY) {
  if (!state.activeTag || !state.bookmarkCenter) return false;
  const dx = centerX - state.bookmarkCenter.x;
  const dy = centerY - state.bookmarkCenter.y;
  return dx >= -256n && dx <= 256n && dy >= -256n && dy <= 256n;
}
function updateChatRegionBadge(centerX, centerY) {
  const cx = centerX ?? state.camX + BigInt(Math.floor(state.viewW / 2));
  const cy = centerY ?? state.camY + BigInt(Math.floor(state.viewH / 2));
  const rx = regionOf(cx);
  const ry = regionOf(cy);
  const nearbySuffix = `${state.nearbyCount} nearby`;
  if (isNearActiveBookmark(cx, cy)) {
    chatRegionLabel.textContent = `#${state.activeTag} \xB7 ${nearbySuffix}`;
  } else {
    chatRegionLabel.textContent = `R(${rx}, ${ry}) \xB7 ${nearbySuffix}`;
  }
  chatRegionLabel.title = `Chat region (${rx}, ${ry})`;
}
function updateGuestReadonlyBanner() {
  const sb = activeStarterBounds();
  if (!sb) {
    guestReadonlyBanner.hidden = true;
    return;
  }
  const inStarter = boundsOverlap(
    state.camX,
    state.camY,
    state.camX + BigInt(state.viewW - 1),
    state.camY + BigInt(state.viewH - 1),
    sb
  );
  guestReadonlyBanner.hidden = inStarter;
  if (!inStarter) {
    btnBannerStarter.textContent = sb.tag ? `Go to #${sb.tag}` : "Go to Starter Area";
  }
}
function updateTelemetry() {
  telCursor.textContent = `${state.hoverWX}, ${state.hoverWY}`;
  const cx = chunkOf(state.hoverWX);
  const cy = chunkOf(state.hoverWY);
  telChunk.textContent = `${cx}, ${cy}`;
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  const rx = regionOf(centerX);
  const ry = regionOf(centerY);
  telRegion.textContent = `${rx}, ${ry}`;
  updateChatRegionBadge(centerX, centerY);
  updateGuestReadonlyBanner();
  if (isNearActiveBookmark(centerX, centerY)) {
    locationLabel.textContent = `#${state.activeTag}`;
    return;
  }
  locationLabel.textContent = `@${centerX}, ${centerY}`;
}
function connectWS() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${window.location.host}/ws`);
  socket.binaryType = "arraybuffer";
  ws = socket;
  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    reconnectDelayMs = 500;
    connDot.classList.remove("is-offline");
    connDot.classList.add("is-online");
    if (hasConnectedOnce) {
      chunkCache.clear();
      scheduleRender();
    }
    hasConnectedOnce = true;
    if (!authState.authEnabled) {
      pendingHelloName = state.username;
      socket.send(encodeHello(state.username));
    } else {
      pendingHelloName = null;
    }
    sendViewportNow();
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
      case OP.WELCOME:
        if ("clientId" in msg) {
          state.clientId = msg.clientId;
          if (authState.authEnabled) {
            state.username = msg.username;
            usernameLabel.textContent = msg.username;
            scheduleRender();
          } else if (pendingHelloName === null || msg.username === pendingHelloName || msg.username !== `Artist-${msg.clientId}`) {
            state.username = msg.username;
            usernameLabel.textContent = msg.username;
            void fetchMyClaims();
            scheduleRender();
            if (msg.username === pendingHelloName) {
              pendingHelloName = null;
            }
          }
        }
        break;
      case OP.CHUNK_PNG:
        if ("png" in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          if (msg.version < entry.version) break;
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
            scheduleRender();
          } catch {
          }
        }
        break;
      case OP.CHUNK_SPARSE:
        if ("pixels" in msg && "cx" in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          if (msg.pixels.length === 0) {
            entry.version = 0n;
            entry.ctx.fillStyle = "#ffffff";
            entry.ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            scheduleRender();
            break;
          }
          if (msg.version < entry.version) break;
          entry.version = msg.version;
          const imgData = entry.ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
          imgData.data.fill(255);
          for (const px of msg.pixels) {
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
      case OP.CHAT_HISTORY:
        if ("entries" in msg) renderChatHistory(msg.entries);
        break;
      case OP.CHAT_MSG:
        if ("entry" in msg) appendChatEntry(msg.entry, true);
        break;
      case OP.PRESENCE:
        if ("nearbyCount" in msg) {
          state.nearbyCount = msg.nearbyCount;
          presenceText.textContent = `${msg.nearbyCount} nearby \xB7 ${msg.totalOnline} online`;
          updateChatRegionBadge();
        }
        break;
      case OP.CURSOR_BROADCAST:
        if ("x" in msg && msg.clientId !== state.clientId) {
          remoteCursors.set(msg.clientId, { ...msg, seenAt: Date.now() });
          scheduleRender();
        }
        break;
      case OP.CURSOR_LEAVE:
        if ("clientId" in msg && !("x" in msg)) {
          if (remoteCursors.delete(msg.clientId)) {
            scheduleRender();
          }
        }
        break;
      case OP.CLAIMS_CHANGED:
        void fetchVisibleClaims();
        void fetchMyClaims();
        break;
      case OP.ERROR:
        if ("message" in msg) {
          if (/rate limit/i.test(msg.message)) {
            const drawingBlocked = /drawing rate limit/i.test(msg.message);
            showRateLimitNotice(
              drawingBlocked ? "Drawing too fast \u2014 rate limit reached. Release the button and pause a moment before drawing again." : msg.message
            );
            if (drawingBlocked) {
              pendingStroke = null;
              customBatchPixels.clear();
              cancelLiveCommit();
              if (state.dragging && (state.dragMode === "draw" || state.dragMode === "shape")) {
                rateLimitedUntilRelease = true;
                editHistory.commit();
                updateClipboardUI();
                if (state.activePointerId !== null) {
                  try {
                    pixelCanvas.releasePointerCapture(state.activePointerId);
                  } catch {
                  }
                }
                state.dragging = false;
                state.dragMode = "";
                state.activePointerId = null;
                updateCanvasCursor();
                scheduleRender();
              }
            }
          } else {
            showToast(msg.message);
          }
        }
        break;
    }
  });
  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    connDot.classList.remove("is-online");
    connDot.classList.add("is-offline");
    presenceText.textContent = "Reconnecting...";
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(5e3, Math.round(reconnectDelayMs * 1.5));
    setTimeout(connectWS, delay);
  });
}
function sendViewportNow() {
  if (viewportSendTimer !== null) {
    clearTimeout(viewportSendTimer);
    viewportSendTimer = null;
  }
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    scheduleVisibleClaimsFetch();
    return;
  }
  state.syncedCamX = state.camX;
  state.syncedCamY = state.camY;
  state.syncedViewW = state.viewW;
  state.syncedViewH = state.viewH;
  ws.send(encodeViewport(state.camX, state.camY, state.viewW, state.viewH));
  scheduleVisibleClaimsFetch();
}
function scheduleViewportSync() {
  if (viewportSendTimer !== null) return;
  viewportSendTimer = setTimeout(() => {
    sendViewportNow();
  }, 65);
}
var customBatchPixels = /* @__PURE__ */ new Map();
var customBatchScheduled = false;
function scheduleCustomBatchFlush() {
  if (customBatchScheduled) return;
  customBatchScheduled = true;
  requestAnimationFrame(() => {
    customBatchScheduled = false;
    flushCustomBatch();
  });
}
function flushCustomBatch() {
  if (customBatchPixels.size === 0) return;
  const list = Array.from(customBatchPixels.values());
  customBatchPixels.clear();
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  const res = batchWorldPixels(list, bounds);
  for (const b of res.batches) {
    ws.send(encodePixelBatch(b.baseX, b.baseY, b.pixels));
  }
}
function cancelLiveCommit() {
  if (liveCommitCancelFn) {
    liveCommitCancelFn();
    liveCommitCancelFn = null;
  }
}
function showRateLimitNotice(message) {
  rateLimitText.textContent = message;
  rateLimitBanner.hidden = false;
  a11yStatus.textContent = message;
  if (rateLimitBannerTimer !== null) clearTimeout(rateLimitBannerTimer);
  rateLimitBannerTimer = setTimeout(() => {
    rateLimitBanner.hidden = true;
  }, 5500);
}
btnRateLimitDismiss.addEventListener("click", () => {
  rateLimitBanner.hidden = true;
  if (rateLimitBannerTimer !== null) {
    clearTimeout(rateLimitBannerTimer);
    rateLimitBannerTimer = null;
  }
});
function paceBatchesToLive(pixels, label, historyTarget, onComplete) {
  cancelLiveCommit();
  if (!canGuestWrite()) {
    showToast("Sign in with Twitch to draw");
    return;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const sb = activeStarterBounds();
  const claimUser = effectiveClaimUser();
  const allowed = [];
  let skipped = 0;
  for (const p of pixels) {
    if (sb && !pointInBounds(p.x, p.y, sb)) {
      skipped++;
      continue;
    }
    if (findBlockingClaimForPoint(visibleClaims, p.x, p.y, claimUser)) {
      skipped++;
      continue;
    }
    allowed.push(p);
  }
  if (allowed.length === 0) {
    showToast(skipped > 0 ? "All pixels are blocked by claims or starter bounds" : "Nothing to send");
    onComplete?.(0, skipped);
    return;
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  const res = batchWorldPixels(allowed, bounds);
  skipped += res.clippedPixels;
  const MAX_HISTORY_DIFFS = 262144;
  const collectedDiffs = [];
  const applyOneBatch = (bIdx) => {
    const b = res.batches[bIdx];
    for (const d of b.pixels) {
      const px = b.baseX + BigInt(d.dx);
      const py = b.baseY + BigInt(d.dy);
      const after = { r: d.r, g: d.g, b: d.b };
      if (historyTarget === "live" && collectedDiffs.length < MAX_HISTORY_DIFFS) {
        const before = readPixelFromChunk(px, py);
        if (before.r !== after.r || before.g !== after.g || before.b !== after.b) {
          collectedDiffs.push({ x: px, y: py, before, after });
        }
      }
      setPixelInChunk(px, py, after.r, after.g, after.b);
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encodePixelBatch(b.baseX, b.baseY, b.pixels));
    }
  };
  if (res.batches.length <= 6) {
    for (let i = 0; i < res.batches.length; i++) {
      applyOneBatch(i);
    }
    if (historyTarget === "live" && collectedDiffs.length > 0) {
      editHistory.push({ target: "live", label, diffs: collectedDiffs });
      updateClipboardUI();
    }
    scheduleRender();
    onComplete?.(res.totalPixels, skipped);
    return;
  }
  let batchIdx = 0;
  let timerId = null;
  let finished = false;
  layerCommitProgressRow.hidden = false;
  layerCommitStatus.textContent = `${label} 0/${res.batches.length}\u2026`;
  const finish = (cancelled) => {
    if (finished) return;
    finished = true;
    if (timerId !== null) clearTimeout(timerId);
    liveCommitCancelFn = null;
    layerCommitProgressRow.hidden = true;
    layerCommitStatus.textContent = "";
    if (historyTarget === "live" && collectedDiffs.length > 0) {
      editHistory.push({ target: "live", label, diffs: collectedDiffs });
      updateClipboardUI();
    }
    scheduleRender();
    if (cancelled) {
      showToast(`${label} cancelled`);
    } else {
      onComplete?.(res.totalPixels, skipped);
    }
  };
  liveCommitCancelFn = () => finish(true);
  const step = () => {
    if (finished) return;
    if (batchIdx >= res.batches.length) {
      finish(false);
      return;
    }
    applyOneBatch(batchIdx++);
    layerCommitStatus.textContent = `${label} ${batchIdx}/${res.batches.length}\u2026`;
    scheduleRender();
    timerId = setTimeout(step, 75);
  };
  step();
}
function applyHistoryEntry(entry, direction) {
  const applyAfter = direction === "redo";
  if (entry.target === "live") {
    if (!canGuestWrite()) {
      showToast("Sign in with Twitch to undo/redo live pixels");
      return;
    }
    const sb = activeStarterBounds();
    const claimUser = effectiveClaimUser();
    const liveOps = [];
    for (const d of entry.diffs) {
      const col = applyAfter ? d.after : d.before;
      if (!col) continue;
      if (sb && !pointInBounds(d.x, d.y, sb)) continue;
      if (findBlockingClaimForPoint(visibleClaims, d.x, d.y, claimUser)) continue;
      liveOps.push({ x: d.x, y: d.y, r: col.r, g: col.g, b: col.b });
    }
    if (liveOps.length > 0) {
      paceBatchesToLive(liveOps, direction === "undo" ? "Undo" : "Redo", null);
    }
    return;
  }
  const layer = draftLayers.find((l) => l.id === entry.target);
  if (!layer) {
    showToast("Target layer no longer exists");
    return;
  }
  for (const d of entry.diffs) {
    const col = applyAfter ? d.after : d.before;
    setLayerPixel(layer, d.x, d.y, col);
    markLayerChunkDirty(layer.id, chunkOf(d.x), chunkOf(d.y));
  }
  saveLayersDebounced();
  renderLayersUI();
  scheduleRender();
}
function performUndo() {
  cancelLiveCommit();
  const entry = editHistory.undo();
  if (!entry) {
    showToast("Nothing to undo");
    return;
  }
  applyHistoryEntry(entry, "undo");
  updateClipboardUI();
  showToast(`Undid ${entry.label}`);
}
function performRedo() {
  cancelLiveCommit();
  const entry = editHistory.redo();
  if (!entry) {
    showToast("Nothing to redo");
    return;
  }
  applyHistoryEntry(entry, "redo");
  updateClipboardUI();
  showToast(`Redid ${entry.label}`);
}
function scheduleStrokeFlush() {
  if (flushFrameScheduled) return;
  flushFrameScheduled = true;
  requestAnimationFrame(() => {
    flushFrameScheduled = false;
    if (state.dragging && state.dragMode === "draw") {
      flushPendingStroke(true);
    } else {
      flushPendingStroke(false);
    }
  });
}
function flushPendingStroke(keepLastAnchor = false) {
  if (!pendingStroke || pendingStroke.pts.length === 0) {
    pendingStroke = null;
    return;
  }
  const { size, r, g, b, pts } = pendingStroke;
  if (keepLastAnchor && pts.length === 1) {
    return;
  }
  const anchor = keepLastAnchor ? pts[pts.length - 1] : null;
  pendingStroke = anchor ? { size, r, g, b, pts: [anchor] } : null;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  let idx = 0;
  while (idx < pts.length) {
    const base = pts[idx];
    const deltas = [];
    while (idx < pts.length && deltas.length < MAX_STROKE_POINTS) {
      const p = pts[idx];
      const dx = Number(p[0] - base[0]);
      const dy = Number(p[1] - base[1]);
      if (dx < -32e3 || dx > 32e3 || dy < -32e3 || dy > 32e3) break;
      deltas.push({ dx, dy });
      idx++;
    }
    if (deltas.length > 0) {
      ws.send(encodeStroke(size, r, g, b, base[0], base[1], deltas));
      if (idx < pts.length) {
        idx--;
      }
    }
  }
}
function notifyClaimBlocked(owner) {
  const now = performance.now();
  if (now - lastClaimBlockedAt < 1200) return;
  lastClaimBlockedAt = now;
  showToast(`Area is protected by ${owner}'s claim`);
}
function findBlockingForPoints(pts) {
  if (visibleClaims.length === 0) return null;
  const user = effectiveClaimUser();
  for (const [px, py] of pts) {
    const blocker = findBlockingClaimForPoint(visibleClaims, px, py, user);
    if (blocker) return blocker;
  }
  return null;
}
function canEditLivePoints(pts) {
  if (!canGuestWrite()) {
    notifyGuestBlocked("Sign in with Twitch to draw");
    return false;
  }
  const sb = activeStarterBounds();
  if (sb) {
    for (const [px, py] of pts) {
      if (!pointInBounds(px, py, sb)) {
        notifyGuestBlocked("Sign in with Twitch to draw outside the starter area");
        return false;
      }
    }
  }
  const blocker = findBlockingForPoints(pts);
  if (blocker) {
    notifyClaimBlocked(blocker.owner);
    return false;
  }
  return true;
}
function isInsideSelection(wx, wy) {
  const sel = state.selection;
  if (!sel) return true;
  return selectionContains(sel, wx, wy);
}
function shouldUseCustomStrokePath() {
  return activeLayerId !== "live" || state.ditherMode !== "solid" || state.symmetryMode !== "off" || state.selection !== null || state.brushOpacity < 1 && state.tool !== "eraser" || state.pixelPerfect && state.brushSize === 1 && state.tool === "pencil";
}
function colorForToolAt(px, py, isEraser) {
  if (isEraser) {
    return activeLayerId === "live" ? { r: 255, g: 255, b: 255 } : null;
  }
  return ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
}
function applyBrushPointCustom(cx, cy, isEraser, layer) {
  const [ax, ay] = effectiveSymAxis();
  const baseDisk = brushDisk(cx, cy, state.brushSize);
  const targets = [];
  for (const [bx, by] of baseDisk) {
    for (const pt of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
      if (!isInsideSelection(pt[0], pt[1])) continue;
      targets.push(pt);
    }
  }
  if (targets.length === 0) return true;
  if (layer) {
    if (layer.locked) return false;
    for (const [px, py] of targets) {
      const k = `${px},${py}`;
      if (!strokeOriginalPixels.has(k)) {
        const orig = getLayerPixel(layer, px, py);
        strokeOriginalPixels.set(k, orig);
        if (!isEraser && state.brushOpacity < 1) {
          strokeBlendBasePixels.set(k, orig ?? readCompositeRGB(px, py));
        }
      }
      let next = colorForToolAt(px, py, isEraser);
      if (!isEraser && next === null) continue;
      if (!isEraser && next !== null && state.brushOpacity < 1) {
        const base = strokeBlendBasePixels.get(k) ?? readCompositeRGB(px, py);
        next = blendRGB(base, next, state.brushOpacity);
      }
      const before = getLayerPixel(layer, px, py);
      setLayerPixel(layer, px, py, next);
      markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
      editHistory.record(px, py, before, next);
    }
    return true;
  }
  if (!canEditLivePoints(targets)) return false;
  for (const [px, py] of targets) {
    const k = `${px},${py}`;
    if (!strokeOriginalPixels.has(k)) {
      strokeOriginalPixels.set(k, readPixelFromChunk(px, py));
    }
    let next = colorForToolAt(px, py, isEraser);
    if (next === null) continue;
    if (!isEraser && state.brushOpacity < 1) {
      const base = strokeOriginalPixels.get(k) ?? readPixelFromChunk(px, py);
      next = blendRGB(base, next, state.brushOpacity);
    }
    const before = readPixelFromChunk(px, py);
    setPixelInChunk(px, py, next.r, next.g, next.b);
    editHistory.record(px, py, before, next);
    customBatchPixels.set(k, { x: px, y: py, r: next.r, g: next.g, b: next.b });
  }
  return true;
}
function revertPixelPerfectCenter(cx, cy, layer) {
  const [ax, ay] = effectiveSymAxis();
  for (const [px, py] of expandSymmetryPoints(cx, cy, state.symmetryMode, ax, ay)) {
    if (!isInsideSelection(px, py)) continue;
    const k = `${px},${py}`;
    if (!strokeOriginalPixels.has(k)) continue;
    const orig = strokeOriginalPixels.get(k) ?? null;
    if (layer) {
      const cur = getLayerPixel(layer, px, py);
      setLayerPixel(layer, px, py, orig);
      markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
      editHistory.record(px, py, cur, orig);
    } else if (orig) {
      const cur = readPixelFromChunk(px, py);
      setPixelInChunk(px, py, orig.r, orig.g, orig.b);
      editHistory.record(px, py, cur, orig);
      customBatchPixels.set(k, { x: px, y: py, r: orig.r, g: orig.g, b: orig.b });
    }
  }
}
function stampStrokeLocal(pts, size, color) {
  const pixels = rasterizeStroke(pts, size);
  if (!canEditLivePoints(pixels)) return false;
  for (const [px, py] of pixels) {
    const before = readPixelFromChunk(px, py);
    editHistory.record(px, py, before, color);
    setPixelInChunk(px, py, color.r, color.g, color.b);
  }
  scheduleRender();
  return true;
}
function beginBrushStroke(wx, wy, color) {
  flushPendingStroke(false);
  flushCustomBatch();
  strokeOriginalPixels.clear();
  strokeBlendBasePixels.clear();
  activePixelPerfectTrail = [];
  const layer = getActiveDraftLayer();
  if (layer && layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }
  editHistory.begin(layer ? layer.id : "live", state.tool === "eraser" ? "Eraser" : "Brush");
  if (shouldUseCustomStrokePath()) {
    const isEraser = state.tool === "eraser";
    if (!applyBrushPointCustom(wx, wy, isEraser, layer)) {
      editHistory.abort();
      return;
    }
    activePixelPerfectTrail.push([wx, wy]);
    if (layer) saveLayersDebounced();
    else scheduleCustomBatchFlush();
    scheduleRender();
    return;
  }
  if (!stampStrokeLocal([[wx, wy]], state.brushSize, color)) {
    editHistory.abort();
    return;
  }
  pendingStroke = { size: state.brushSize, r: color.r, g: color.g, b: color.b, pts: [[wx, wy]] };
  scheduleStrokeFlush();
}
function extendBrushStroke(x0, y0, x1, y1, color) {
  if (x0 === x1 && y0 === y1) return;
  const layer = getActiveDraftLayer();
  if (layer && layer.locked) return;
  if (shouldUseCustomStrokePath()) {
    const isEraser = state.tool === "eraser";
    const ppEnabled = state.pixelPerfect && state.brushSize === 1 && !isEraser;
    const linePts = rasterizeLine(x0, y0, x1, y1);
    for (let i = 1; i < linePts.length; i++) {
      const pt = linePts[i];
      if (ppEnabled && activePixelPerfectTrail.length >= 2) {
        const prev2 = activePixelPerfectTrail[activePixelPerfectTrail.length - 2];
        const prev1 = activePixelPerfectTrail[activePixelPerfectTrail.length - 1];
        if (isPixelPerfectCorner(prev2, prev1, pt)) {
          revertPixelPerfectCenter(prev1[0], prev1[1], layer);
          activePixelPerfectTrail.pop();
        }
      }
      if (!applyBrushPointCustom(pt[0], pt[1], isEraser, layer)) {
        break;
      }
      activePixelPerfectTrail.push(pt);
    }
    if (layer) {
      saveLayersDebounced();
    } else {
      scheduleCustomBatchFlush();
    }
    scheduleRender();
    return;
  }
  if (!stampStrokeLocal([[x0, y0], [x1, y1]], state.brushSize, color)) {
    flushPendingStroke(false);
    return;
  }
  if (!pendingStroke || pendingStroke.size !== state.brushSize || pendingStroke.r !== color.r || pendingStroke.g !== color.g || pendingStroke.b !== color.b) {
    flushPendingStroke(false);
    pendingStroke = { size: state.brushSize, r: color.r, g: color.g, b: color.b, pts: [[x0, y0], [x1, y1]] };
  } else {
    pendingStroke.pts.push([x1, y1]);
  }
  if (pendingStroke.pts.length >= MAX_STROKE_POINTS) {
    flushPendingStroke(true);
  } else {
    scheduleStrokeFlush();
  }
}
function applyShadeSegment(x0, y0, x1, y1) {
  const layer = getActiveDraftLayer();
  if (layer && layer.locked) return;
  const darken = state.shiftHeld ? !state.shadeDarken : state.shadeDarken;
  const mode = darken ? "darken" : "lighten";
  const [ax, ay] = effectiveSymAxis();
  const pts = rasterizeStroke([[x0, y0], [x1, y1]], state.brushSize);
  const liveCheck = [];
  const expanded = [];
  for (const [bx, by] of pts) {
    for (const pt of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
      if (!isInsideSelection(pt[0], pt[1])) continue;
      const k = `${pt[0]},${pt[1]}`;
      if (shadedThisStroke.has(k)) continue;
      shadedThisStroke.add(k);
      expanded.push(pt);
      if (!layer) liveCheck.push(pt);
    }
  }
  if (expanded.length === 0) return;
  if (!layer && !canEditLivePoints(liveCheck)) return;
  for (const [px, py] of expanded) {
    if (layer) {
      const existing = getLayerPixel(layer, px, py);
      const base = existing ?? readCompositeRGB(px, py);
      const next = shadeColor(base, mode, state.shadeHueShift);
      if (colorsEqual(base, next)) continue;
      setLayerPixel(layer, px, py, next);
      markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
      editHistory.record(px, py, existing, next);
    } else {
      const cur = readPixelFromChunk(px, py);
      const next = shadeColor(cur, mode, state.shadeHueShift);
      if (colorsEqual(cur, next)) continue;
      setPixelInChunk(px, py, next.r, next.g, next.b);
      editHistory.record(px, py, cur, next);
      customBatchPixels.set(`${px},${py}`, { x: px, y: py, r: next.r, g: next.g, b: next.b });
    }
  }
  if (layer) saveLayersDebounced();
  else scheduleCustomBatchFlush();
  scheduleRender();
}
function resolveFillBounds(wx, wy, ignoreSelection = false) {
  if (!ignoreSelection && state.selection) {
    const sx1 = state.selection.x + BigInt(state.selection.w - 1);
    const sy1 = state.selection.y + BigInt(state.selection.h - 1);
    if (wx >= state.selection.x && wx <= sx1 && wy >= state.selection.y && wy <= sy1) {
      return {
        bounds: { minX: state.selection.x, maxX: sx1, minY: state.selection.y, maxY: sy1 },
        source: "selection"
      };
    }
  }
  const user = effectiveClaimUser();
  for (const cl of visibleClaims) {
    if (wx >= cl.minX && wx <= cl.maxX && wy >= cl.minY && wy <= cl.maxY) {
      const role = claimRoleForUser(cl, user);
      if (role === "owner" || role === "admin" || role === "editor" || cl.publicEdit && user) {
        return {
          bounds: { minX: cl.minX, maxX: cl.maxX, minY: cl.minY, maxY: cl.maxY },
          source: "claim"
        };
      }
    }
  }
  return {
    bounds: {
      minX: state.camX,
      maxX: state.camX + BigInt(state.viewW - 1),
      minY: state.camY,
      maxY: state.camY + BigInt(state.viewH - 1)
    },
    source: "viewport"
  };
}
function performBucketFill(wx, wy) {
  const layer = getActiveDraftLayer();
  if (layer && layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }
  if (!layer && !canGuestWrite()) {
    notifyGuestBlocked("Sign in with Twitch to draw");
    return;
  }
  if (state.selection !== null && !isInsideSelection(wx, wy)) {
    showToast("Click inside the selection to fill (Esc clears selection)");
    return;
  }
  const [ax, ay] = effectiveSymAxis();
  const seeds = expandSymmetryPoints(wx, wy, state.symmetryMode, ax, ay);
  const allPoints = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [sx, sy] of seeds) {
    if (state.selection !== null && !isInsideSelection(sx, sy)) continue;
    const { bounds, source } = resolveFillBounds(sx, sy);
    const maxPixels = source === "selection" ? 65536 : MAX_FLOOD_FILL_PIXELS;
    const target = layer ? getLayerPixel(layer, sx, sy) : readPixelFromChunk(sx, sy);
    if (state.ditherMode === "solid" && colorsEqual(target, state.rgb)) {
      continue;
    }
    const res = floodFillBounded(
      sx,
      sy,
      bounds,
      (x, y) => layer ? getLayerPixel(layer, x, y) : readPixelFromChunk(x, y),
      (c) => colorsEqual(c, target),
      maxPixels
    );
    if (res.exceededLimit) {
      showToast(`Fill aborted: area exceeds ${maxPixels.toLocaleString()} px limit \u2014 close the outline or use a Selection`);
      return;
    }
    if (source === "viewport" && res.touchedBounds) {
      showToast("Fill aborted: unbounded open area \u2014 close the outline or draw a Selection first");
      return;
    }
    for (const pt of res.points) {
      const k = `${pt[0]},${pt[1]}`;
      if (seen.has(k)) continue;
      seen.add(k);
      allPoints.push(pt);
    }
  }
  if (allPoints.length === 0) return;
  const ops = [];
  for (const [px, py] of allPoints) {
    let col = ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
    if (!col) continue;
    if (state.brushOpacity < 1) {
      const base = layer ? getLayerPixel(layer, px, py) ?? readCompositeRGB(px, py) : readPixelFromChunk(px, py);
      col = blendRGB(base, col, state.brushOpacity);
    }
    ops.push({ x: px, y: py, r: col.r, g: col.g, b: col.b });
  }
  if (ops.length === 0) return;
  if (layer) {
    editHistory.begin(layer.id, "Bucket Fill");
    for (const op of ops) {
      const before = getLayerPixel(layer, op.x, op.y);
      const after = { r: op.r, g: op.g, b: op.b };
      if (colorsEqual(before, after)) continue;
      setLayerPixel(layer, op.x, op.y, after);
      markLayerChunkDirty(layer.id, chunkOf(op.x), chunkOf(op.y));
      editHistory.record(op.x, op.y, before, after);
    }
    editHistory.commit();
    updateClipboardUI();
    saveLayersDebounced();
    renderLayersUI();
    scheduleRender();
    return;
  }
  paceBatchesToLive(ops, "Bucket Fill", "live", (sent, skipped) => {
    if (skipped > 0) {
      showToast(`Filled ${sent} px (${skipped} blocked/clipped)`);
    }
  });
}
function performMagicWand(wx, wy, additive) {
  const layer = getActiveDraftLayer();
  const { bounds, source } = resolveFillBounds(wx, wy, true);
  const target = layer ? getLayerPixel(layer, wx, wy) : readPixelFromChunk(wx, wy);
  const res = floodFillBounded(
    wx,
    wy,
    bounds,
    (x, y) => layer ? getLayerPixel(layer, x, y) : readPixelFromChunk(x, y),
    (c) => colorsEqual(c, target),
    MAX_FLOOD_FILL_PIXELS
  );
  if (res.exceededLimit) {
    showToast(`Wand aborted: area exceeds ${MAX_FLOOD_FILL_PIXELS.toLocaleString()} px limit`);
    return;
  }
  if (source === "viewport" && res.touchedBounds) {
    showToast("Wand aborted: unbounded open area \u2014 zoom out or select inside a claim");
    return;
  }
  const wandSel = selectionFromPoints(res.points);
  if (!wandSel) {
    showToast("Selection too large");
    return;
  }
  if (additive && state.selection) {
    const merged = unionSelections(state.selection, wandSel);
    if (!merged) {
      showToast("Combined selection too large");
      return;
    }
    state.selection = merged;
  } else {
    state.selection = wandSel;
  }
  updateClipboardUI();
  scheduleRender();
}
function activeShapeToolId() {
  const filled = optFill.checked;
  switch (state.tool) {
    case "line":
      return TOOL.LINE;
    case "rect":
      return filled ? TOOL.RECT_FILLED : TOOL.RECT;
    case "circle":
      return filled ? TOOL.CIRCLE_FILLED : TOOL.CIRCLE;
    default:
      return 0;
  }
}
function getConstrainedEnd() {
  if (!state.shiftHeld) return [state.dragEndWX, state.dragEndWY];
  if (state.tool === "line") {
    return constrainLine45(state.dragStartWX, state.dragStartWY, state.dragEndWX, state.dragEndWY);
  }
  if (state.tool === "rect" || state.tool === "circle" || state.tool === "select") {
    return constrainSquare(state.dragStartWX, state.dragStartWY, state.dragEndWX, state.dragEndWY);
  }
  return [state.dragEndWX, state.dragEndWY];
}
function screenToWorld(clientX, clientY) {
  const rect = pixelCanvas.getBoundingClientRect();
  const scaleX = pixelCanvas.width / Math.max(1, rect.width);
  const scaleY = pixelCanvas.height / Math.max(1, rect.height);
  const cx = (clientX - rect.left) * scaleX;
  const cy = (clientY - rect.top) * scaleY;
  const z = currentZoom();
  const wx = clampWorld(state.camX + BigInt(Math.floor(cx / z)));
  const wy = clampWorld(state.camY + BigInt(Math.floor(cy / z)));
  return [wx, wy];
}
function sendCursorPosition(wx, wy) {
  const now = performance.now();
  if (now - lastCursorSentAt < 75) return;
  lastCursorSentAt = now;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const dx = Number(wx - state.syncedCamX);
  const dy = Number(wy - state.syncedCamY);
  if (dx < -32e3 || dx > 32e3 || dy < -32e3 || dy > 32e3) return;
  ws.send(encodeCursor(dx, dy, state.rgb.r, state.rgb.g, state.rgb.b));
}
var activeTouches = /* @__PURE__ */ new Map();
var pinchState = null;
var ignoreTouchesUntilAllUp = false;
var pendingTouchDraw = null;
function hitTestSymmetryAxis(clientX, clientY, isTouch) {
  if (state.symmetryMode === "off" || state.spaceHeld || movingRefImage) return "";
  const rect = pixelCanvas.getBoundingClientRect();
  const scaleX = pixelCanvas.width / Math.max(1, rect.width);
  const scaleY = pixelCanvas.height / Math.max(1, rect.height);
  const cx = (clientX - rect.left) * scaleX;
  const cy = (clientY - rect.top) * scaleY;
  const z = currentZoom();
  const [ax, ay] = effectiveSymAxis();
  const sx = Number(ax - state.camX) * z + z / 2;
  const sy = Number(ay - state.camY) * z + z / 2;
  const tol = isTouch ? 18 : 10;
  const hitX = (state.symmetryMode === "h" || state.symmetryMode === "quad") && Math.abs(cx - sx) <= tol;
  const hitY = (state.symmetryMode === "v" || state.symmetryMode === "quad") && Math.abs(cy - sy) <= tol;
  if (hitX && hitY) return "sym-xy";
  if (hitX) return "sym-x";
  if (hitY) return "sym-y";
  return "";
}
function captureCanvasPointer(pointerId) {
  try {
    pixelCanvas.setPointerCapture(pointerId);
  } catch {
  }
}
pixelCanvas.addEventListener("contextmenu", (e) => e.preventDefault());
pixelCanvas.addEventListener("pointerdown", (e) => {
  rateLimitedUntilRelease = false;
  if (e.pointerType === "touch") {
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    captureCanvasPointer(e.pointerId);
    if (activeTouches.size >= 2) {
      pendingTouchDraw = null;
      if (state.dragging) {
        if (state.activePointerId !== null) {
          try {
            pixelCanvas.releasePointerCapture(state.activePointerId);
          } catch {
          }
        }
        editHistory.commit();
        updateClipboardUI();
        state.dragging = false;
        state.dragMode = "";
        state.activePointerId = null;
        updateCanvasCursor();
        scheduleRender();
      }
      ignoreTouchesUntilAllUp = true;
      const pts = Array.from(activeTouches.values());
      const { midX, midY, dist } = pinchMetrics(pts[0], pts[1]);
      const [anchorWX, anchorWY] = screenToWorld(midX, midY);
      pinchState = {
        startDist: Math.max(10, dist),
        startZoomIdx: state.zoomIdx,
        anchorWX,
        anchorWY
      };
      return;
    }
    if (ignoreTouchesUntilAllUp) return;
  }
  if (state.activePointerId !== null) return;
  const [wx, wy] = screenToWorld(e.clientX, e.clientY);
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();
  const isPanButton = e.button === 1 || e.button === 2 || state.spaceHeld || state.tool === "pan";
  if (isPanButton) {
    state.activePointerId = e.pointerId;
    captureCanvasPointer(e.pointerId);
    state.dragging = true;
    state.dragMode = "pan";
    state.panOriginClientX = e.clientX;
    state.panOriginClientY = e.clientY;
    state.panOriginCamX = state.camX;
    state.panOriginCamY = state.camY;
    updateCanvasCursor();
    return;
  }
  if (e.button !== 0) return;
  const symHit = hitTestSymmetryAxis(e.clientX, e.clientY, e.pointerType === "touch");
  if (symHit) {
    if (!state.symAxisPlaced) {
      const [ax, ay] = effectiveSymAxis();
      state.symmetryAxisX = ax;
      state.symmetryAxisY = ay;
    }
    state.activePointerId = e.pointerId;
    captureCanvasPointer(e.pointerId);
    state.dragging = true;
    state.dragMode = "move-sym";
    symDragKind = symHit;
    state.symAxisPlaced = true;
    updateCanvasCursor();
    scheduleRender();
    return;
  }
  if (movingRefImage && refImage) {
    state.activePointerId = e.pointerId;
    captureCanvasPointer(e.pointerId);
    state.dragging = true;
    state.dragMode = "move-ref";
    refDragStartWX = wx;
    refDragStartWY = wy;
    refOrigX = refImage.x;
    refOrigY = refImage.y;
    updateCanvasCursor();
    return;
  }
  if (e.altKey || state.tool === "eyedropper") {
    const picked = readCompositeRGB(wx, wy);
    const hex = rgbToHex(picked.r, picked.g, picked.b);
    setColor(hex);
    showToast(`Picked ${hex}`);
    if (state.tool === "eyedropper") selectTool("pencil");
    return;
  }
  if (state.tool === "paste") {
    if (e.pointerType === "touch") {
      state.activePointerId = e.pointerId;
      captureCanvasPointer(e.pointerId);
      state.dragging = true;
      state.dragMode = "paste-position";
      scheduleRender();
    } else {
      stampClipboardAt(wx, wy);
    }
    return;
  }
  if (state.tool === "fill") {
    performBucketFill(wx, wy);
    return;
  }
  if (state.tool === "wand") {
    performMagicWand(wx, wy, e.shiftKey);
    return;
  }
  state.activePointerId = e.pointerId;
  captureCanvasPointer(e.pointerId);
  state.dragging = true;
  state.dragStartWX = wx;
  state.dragStartWY = wy;
  state.dragEndWX = wx;
  state.dragEndWY = wy;
  state.lastDrawWX = wx;
  state.lastDrawWY = wy;
  if (state.tool === "pencil" || state.tool === "eraser") {
    state.dragMode = "draw";
    const col = state.tool === "eraser" ? { r: 255, g: 255, b: 255 } : state.rgb;
    if (e.pointerType === "touch") {
      pendingTouchDraw = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        wx,
        wy,
        col,
        committed: false
      };
    } else {
      beginBrushStroke(wx, wy, col);
    }
  } else if (state.tool === "shade") {
    state.dragMode = "draw";
    shadedThisStroke.clear();
    const layer = getActiveDraftLayer();
    if (layer && layer.locked) {
      showToast(`${layer.name} is locked`);
      return;
    }
    editHistory.begin(layer ? layer.id : "live", "Shade");
    applyShadeSegment(wx, wy, wx, wy);
  } else if (state.tool === "select") {
    state.dragMode = "select";
    state.hadSelectionBeforeDrag = state.selection !== null;
    scheduleRender();
  } else if (activeShapeToolId() !== 0) {
    state.dragMode = "shape";
    scheduleRender();
  }
});
pixelCanvas.addEventListener("pointermove", (e) => {
  if (e.pointerType === "touch" && activeTouches.has(e.pointerId)) {
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchState && activeTouches.size >= 2) {
      const pts = Array.from(activeTouches.values());
      const { midX, midY, dist } = pinchMetrics(pts[0], pts[1]);
      const rect = pixelCanvas.getBoundingClientRect();
      const nextIdx = computePinchZoomIdx(pinchState.startZoomIdx, pinchState.startDist, dist, ZOOM_LEVELS.length);
      state.zoomIdx = nextIdx;
      const newZ = currentZoom();
      state.viewW = Math.min(MAX_VIEWPORT_W, Math.ceil(state.stageW / newZ));
      state.viewH = Math.min(MAX_VIEWPORT_H, Math.ceil(state.stageH / newZ));
      const nextCam = computePinchCamera(
        pinchState.anchorWX,
        pinchState.anchorWY,
        midX,
        midY,
        rect.left,
        rect.top,
        rect.width,
        rect.height,
        state.viewW,
        state.viewH
      );
      state.camX = clampCamX(nextCam.camX);
      state.camY = clampCamY(nextCam.camY);
      zoomLabel.textContent = `${newZ}\xD7`;
      telView.textContent = `${state.viewW}\xD7${state.viewH}`;
      updateTelemetry();
      scheduleRender();
      scheduleViewportSync();
      return;
    }
    if (ignoreTouchesUntilAllUp) return;
  }
  const [wx, wy] = screenToWorld(e.clientX, e.clientY);
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();
  sendCursorPosition(wx, wy);
  if (rateLimitedUntilRelease) {
    return;
  }
  if (!state.dragging || e.pointerId !== state.activePointerId) {
    const nextHoverSym = e.pointerType === "touch" ? "" : hitTestSymmetryAxis(e.clientX, e.clientY, false);
    if (nextHoverSym !== hoverSymKind) {
      hoverSymKind = nextHoverSym;
      updateCanvasCursor();
      scheduleRender();
    }
    if (state.tool === "pencil" || state.tool === "eraser" || state.tool === "shade" || state.tool === "fill" || state.tool === "paste") {
      scheduleRender();
    }
    return;
  }
  if (state.dragMode === "move-sym") {
    if (symDragKind === "sym-x" || symDragKind === "sym-xy") {
      state.symmetryAxisX = wx;
    }
    if (symDragKind === "sym-y" || symDragKind === "sym-xy") {
      state.symmetryAxisY = wy;
    }
    scheduleRender();
    return;
  }
  if (state.dragMode === "move-ref" && refImage) {
    refImage.x = clampWorld(refOrigX + (wx - refDragStartWX));
    refImage.y = clampWorld(refOrigY + (wy - refDragStartWY));
    scheduleRender();
    return;
  }
  if (state.dragMode === "paste-position") {
    scheduleRender();
    return;
  }
  if (state.dragMode === "pan") {
    const z = currentZoom();
    const rect = pixelCanvas.getBoundingClientRect();
    const scaleX = pixelCanvas.width / Math.max(1, rect.width);
    const scaleY = pixelCanvas.height / Math.max(1, rect.height);
    const dxWorld = Math.round((e.clientX - state.panOriginClientX) * scaleX / z);
    const dyWorld = Math.round((e.clientY - state.panOriginClientY) * scaleY / z);
    state.camX = clampCamX(state.panOriginCamX - BigInt(dxWorld));
    state.camY = clampCamY(state.panOriginCamY - BigInt(dyWorld));
    updateTelemetry();
    scheduleRender();
    scheduleViewportSync();
    return;
  }
  if (state.dragMode === "draw") {
    if (state.tool === "shade") {
      applyShadeSegment(state.lastDrawWX, state.lastDrawWY, wx, wy);
      state.lastDrawWX = wx;
      state.lastDrawWY = wy;
      return;
    }
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId && !pendingTouchDraw.committed) {
      if (Math.hypot(e.clientX - pendingTouchDraw.startX, e.clientY - pendingTouchDraw.startY) < 4) {
        return;
      }
      pendingTouchDraw.committed = true;
      beginBrushStroke(pendingTouchDraw.wx, pendingTouchDraw.wy, pendingTouchDraw.col);
    }
    const col = state.tool === "eraser" ? { r: 255, g: 255, b: 255 } : state.rgb;
    extendBrushStroke(state.lastDrawWX, state.lastDrawWY, wx, wy, col);
    state.lastDrawWX = wx;
    state.lastDrawWY = wy;
    return;
  }
  state.dragEndWX = wx;
  state.dragEndWY = wy;
  scheduleRender();
});
function finishPointerDrag(e, cancelled = false) {
  if (e.pointerType === "touch") {
    activeTouches.delete(e.pointerId);
    try {
      pixelCanvas.releasePointerCapture(e.pointerId);
    } catch {
    }
    if (pinchState && activeTouches.size < 2) {
      pinchState = null;
      sendViewportNow();
    }
    if (activeTouches.size === 0) {
      ignoreTouchesUntilAllUp = false;
    }
  }
  if (!state.dragging || e.pointerId !== state.activePointerId) {
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId) {
      pendingTouchDraw = null;
    }
    rateLimitedUntilRelease = false;
    return;
  }
  try {
    pixelCanvas.releasePointerCapture(e.pointerId);
  } catch {
  }
  rateLimitedUntilRelease = false;
  const mode = state.dragMode;
  state.dragging = false;
  state.dragMode = "";
  state.activePointerId = null;
  if (mode === "move-sym") {
    symDragKind = "";
    updateCanvasCursor();
    showToast(`Mirror axis set to (${state.symmetryAxisX}, ${state.symmetryAxisY})`);
    scheduleRender();
    return;
  }
  updateCanvasCursor();
  if (mode === "move-ref") {
    scheduleRender();
    return;
  }
  if (mode === "draw") {
    if (state.tool === "shade") {
      shadedThisStroke.clear();
      flushCustomBatch();
      editHistory.commit();
      renderLayersUI();
      updateClipboardUI();
      return;
    }
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId) {
      const pending = pendingTouchDraw;
      pendingTouchDraw = null;
      if (!cancelled && !pending.committed && !ignoreTouchesUntilAllUp) {
        beginBrushStroke(pending.wx, pending.wy, pending.col);
      }
    }
    flushPendingStroke(false);
    flushCustomBatch();
    editHistory.commit();
    renderLayersUI();
    updateClipboardUI();
    return;
  }
  if (mode === "pan") {
    sendViewportNow();
    return;
  }
  if (mode === "paste-position") {
    if (!cancelled) {
      stampClipboardAt(state.hoverWX, state.hoverWY);
    }
    scheduleRender();
    return;
  }
  if (mode === "shape") {
    const toolId = activeShapeToolId();
    const [ex, ey] = getConstrainedEnd();
    if (toolId !== 0 && !cancelled) {
      const layer = getActiveDraftLayer();
      if (layer && layer.locked) {
        showToast(`${layer.name} is locked`);
        scheduleRender();
        return;
      }
      try {
        const basePts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        const useCustom = layer !== null || state.ditherMode !== "solid" || state.symmetryMode !== "off" || state.selection !== null || state.brushOpacity < 1;
        if (!useCustom) {
          if (!canEditLivePoints(basePts)) {
            scheduleRender();
            return;
          }
          editHistory.begin("live", state.tool);
          for (const [px, py] of basePts) {
            const before = readPixelFromChunk(px, py);
            editHistory.record(px, py, before, state.rgb);
            setPixelInChunk(px, py, state.rgb.r, state.rgb.g, state.rgb.b);
          }
          editHistory.commit();
          updateClipboardUI();
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              encodeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.rgb.r, state.rgb.g, state.rgb.b, state.brushSize)
            );
          }
        } else {
          const [ax, ay] = effectiveSymAxis();
          const seen = /* @__PURE__ */ new Set();
          const ops = [];
          const liveCheck = [];
          for (const [bx, by] of basePts) {
            for (const [px, py] of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
              if (!isInsideSelection(px, py)) continue;
              const k = `${px},${py}`;
              if (seen.has(k)) continue;
              seen.add(k);
              let col = ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
              if (!col) continue;
              if (state.brushOpacity < 1) {
                const base = layer ? getLayerPixel(layer, px, py) ?? readCompositeRGB(px, py) : readPixelFromChunk(px, py);
                col = blendRGB(base, col, state.brushOpacity);
              }
              ops.push({ x: px, y: py, r: col.r, g: col.g, b: col.b });
              if (!layer) liveCheck.push([px, py]);
            }
          }
          if (layer) {
            editHistory.begin(layer.id, state.tool);
            for (const op of ops) {
              const before = getLayerPixel(layer, op.x, op.y);
              const after = { r: op.r, g: op.g, b: op.b };
              setLayerPixel(layer, op.x, op.y, after);
              markLayerChunkDirty(layer.id, chunkOf(op.x), chunkOf(op.y));
              editHistory.record(op.x, op.y, before, after);
            }
            editHistory.commit();
            saveLayersDebounced();
            renderLayersUI();
            updateClipboardUI();
          } else if (canEditLivePoints(liveCheck)) {
            paceBatchesToLive(ops, state.tool, "live");
          }
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Shape too large");
      }
    }
    scheduleRender();
    return;
  }
  if (mode === "select") {
    if (cancelled) {
      scheduleRender();
      return;
    }
    const [ex, ey] = getConstrainedEnd();
    const sel = normalizeSelection(state.dragStartWX, state.dragStartWY, ex, ey);
    if (state.afterSelectAction === "export") {
      state.afterSelectAction = "";
      state.selection = sel;
      updateClipboardUI();
      openExportWithBounds(sel.x, sel.y, Math.min(MAX_EXPORT_W, sel.w), Math.min(MAX_EXPORT_H, sel.h));
      selectTool("pencil");
      scheduleRender();
      return;
    }
    if (state.afterSelectAction === "overlay") {
      state.afterSelectAction = "";
      state.selection = sel;
      updateClipboardUI();
      openOverlayFromSelection();
      selectTool("pencil");
      scheduleRender();
      return;
    }
    if (state.afterSelectAction === "claim") {
      state.afterSelectAction = "";
      state.selection = sel;
      updateClipboardUI();
      openClaimsModal();
      selectTool("pencil");
      scheduleRender();
      return;
    }
    if (sel.w === 1 && sel.h === 1 && state.hadSelectionBeforeDrag && !e.shiftKey) {
      state.selection = null;
      updateClipboardUI();
      showToast("Selection cleared");
    } else if (e.shiftKey && state.selection) {
      const merged = unionSelections(state.selection, sel);
      if (!merged) {
        showToast("Combined selection too large");
      } else {
        state.selection = merged;
        updateClipboardUI();
        showToast(`Selection expanded to ${merged.w}\xD7${merged.h}`);
      }
    } else {
      state.selection = sel;
      updateClipboardUI();
      showToast(`Selected ${sel.w}\xD7${sel.h} \u2014 click Copy, Cut, Export, Overlay, or Claim`);
    }
    scheduleRender();
  }
}
pixelCanvas.addEventListener("pointerup", (e) => finishPointerDrag(e, false));
pixelCanvas.addEventListener("pointercancel", (e) => finishPointerDrag(e, true));
pixelCanvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const [anchorX, anchorY] = screenToWorld(e.clientX, e.clientY);
    const oldZ = currentZoom();
    const nextIdx = e.deltaY < 0 ? Math.min(ZOOM_LEVELS.length - 1, state.zoomIdx + 1) : Math.max(0, state.zoomIdx - 1);
    if (nextIdx === state.zoomIdx) return;
    const fracX = Number(anchorX - state.camX) / Math.max(1, state.viewW);
    const fracY = Number(anchorY - state.camY) / Math.max(1, state.viewH);
    state.zoomIdx = nextIdx;
    const newZ = currentZoom();
    state.viewW = Math.min(MAX_VIEWPORT_W, Math.ceil(state.stageW / newZ));
    state.viewH = Math.min(MAX_VIEWPORT_H, Math.ceil(state.stageH / newZ));
    state.camX = clampCamX(anchorX - BigInt(Math.round(fracX * state.viewW)));
    state.camY = clampCamY(anchorY - BigInt(Math.round(fracY * state.viewH)));
    if (oldZ !== newZ) {
      zoomLabel.textContent = `${newZ}\xD7`;
      telView.textContent = `${state.viewW}\xD7${state.viewH}`;
      updateTelemetry();
      scheduleRender();
      scheduleViewportSync();
    }
  },
  { passive: false }
);
function rebuildClipboardPreview() {
  if (!clipboard) {
    clipboardPreviewCanvas = null;
    return;
  }
  const c = clipboardPreviewCanvas ?? document.createElement("canvas");
  c.width = clipboard.w;
  c.height = clipboard.h;
  const ctx = mustContext2D(c);
  const masked = buildPreviewRGBA(clipboard, state.transparentWhite);
  const imgData = ctx.createImageData(clipboard.w, clipboard.h);
  imgData.data.set(masked);
  ctx.putImageData(imgData, 0, 0);
  clipboardPreviewCanvas = c;
}
function setToolbarDisabled(btn, disabled) {
  btn.setAttribute("aria-disabled", disabled ? "true" : "false");
}
function updateClipboardUI() {
  const hasSel = state.selection !== null;
  const hasClip = clipboard !== null;
  const inPaste = state.tool === "paste" && hasClip;
  const activeDraft = getActiveDraftLayer();
  const canOutlineDraft = activeDraft !== null && layerPixelCount(activeDraft) > 0;
  setToolbarDisabled(btnUndo, !editHistory.canUndo());
  setToolbarDisabled(btnRedo, !editHistory.canRedo());
  setToolbarDisabled(btnOutline, !(inPaste || hasSel || canOutlineDraft));
  setToolbarDisabled(btnSelCopy, !hasSel);
  setToolbarDisabled(btnSelCut, !hasSel);
  setToolbarDisabled(btnSelExport, !hasSel);
  setToolbarDisabled(btnSelOverlay, !hasSel);
  setToolbarDisabled(btnSelClear, !hasSel && !inPaste);
  setToolbarDisabled(btnSelPaste, !hasClip);
  setToolbarDisabled(btnStampFlipH, !hasClip);
  setToolbarDisabled(btnStampFlipV, !hasClip);
  setToolbarDisabled(btnStampRot, !hasClip);
  btnSelPaste.setAttribute("aria-pressed", inPaste ? "true" : "false");
  btnStampTrans.setAttribute("aria-pressed", state.transparentWhite ? "true" : "false");
  if (inPaste && clipboard) {
    clipboardStatus.textContent = `Stamp ${clipboard.w}\xD7${clipboard.h} \xB7 Click to stamp`;
  } else if (state.selection) {
    const clipInfo = clipboard ? ` \xB7 Clip ${clipboard.w}\xD7${clipboard.h}` : "";
    clipboardStatus.textContent = `Sel ${state.selection.w}\xD7${state.selection.h} (masked \xB7 Esc clears)${clipInfo}`;
  } else if (clipboard) {
    clipboardStatus.textContent = `Clip ${clipboard.w}\xD7${clipboard.h}`;
  } else {
    clipboardStatus.textContent = activeDraft ? `Layer: ${activeDraft.name}` : "Live Canvas";
  }
}
function updateCanvasCursor() {
  let mode = state.tool;
  if (state.dragging && state.dragMode === "pan") {
    mode = "grabbing";
  } else if (state.spaceHeld || state.tool === "pan") {
    mode = "pan";
  } else if (symDragKind || hoverSymKind) {
    mode = symDragKind || hoverSymKind;
  } else if (movingRefImage) {
    mode = "move-ref";
  } else if (state.altHeld) {
    mode = "eyedropper";
  }
  pixelCanvas.dataset.cursor = mode;
}
function selectTool(toolName) {
  if (toolName === "paste" && !clipboard) {
    showToast("Copy an area first before pasting");
    return;
  }
  if (toolName !== "paste") {
    state.previousTool = toolName;
  }
  if (toolName !== "select") {
    state.afterSelectAction = "";
  }
  state.tool = toolName;
  for (const btn of document.querySelectorAll(".tool-btn")) {
    const active = btn.dataset.tool === toolName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  const sourceBtn = document.querySelector(`.tool-btn[data-tool="${toolName}"]`);
  const iconSvg = sourceBtn?.querySelector("svg");
  if (iconSvg) {
    canvasToolIcon.replaceChildren(iconSvg.cloneNode(true));
  }
  btnCanvasTool.title = `Tool: ${toolName} (${state.brushSize}px)`;
  updateCanvasCursor();
  updateClipboardUI();
  scheduleRender();
}
function copySelection(silentToast = false) {
  const sel = state.selection;
  if (!sel) return false;
  if (sel.w > MAX_CLIPBOARD_DIM || sel.h > MAX_CLIPBOARD_DIM) {
    showToast(`Selection too large to copy (max ${MAX_CLIPBOARD_DIM}\xD7${MAX_CLIPBOARD_DIM})`);
    return false;
  }
  clipboard = captureSelectionPixels(sel);
  rebuildClipboardPreview();
  updateClipboardUI();
  if (!silentToast) {
    showToast(`Copied ${clipboard.w}\xD7${clipboard.h} \u2014 click Paste or Ctrl+V to stamp`);
  }
  return true;
}
function eraseSelection() {
  const sel = state.selection;
  if (!sel) return false;
  const layer = getActiveDraftLayer();
  if (layer) {
    if (layer.locked) {
      showToast(`${layer.name} is locked`);
      return false;
    }
    editHistory.begin(layer.id, "Erase Selection");
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const wx = sel.x + BigInt(x);
        const before = getLayerPixel(layer, wx, wy);
        if (!before) continue;
        setLayerPixel(layer, wx, wy, null);
        markLayerChunkDirty(layer.id, chunkOf(wx), chunkOf(wy));
        editHistory.record(wx, wy, before, null);
      }
    }
    editHistory.commit();
    state.selection = null;
    saveLayersDebounced();
    renderLayersUI();
    updateClipboardUI();
    scheduleRender();
    return true;
  }
  if (!canGuestWrite()) {
    showToast("Sign in with Twitch to draw");
    return false;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  if (sel.w > MAX_VIEWPORT_W || sel.h > MAX_VIEWPORT_H || !rectWithinBounds(sel, bounds)) {
    showToast("Move selection into view before cutting or erasing");
    return false;
  }
  const x1 = sel.x + BigInt(sel.w - 1);
  const y1 = sel.y + BigInt(sel.h - 1);
  const sb = activeStarterBounds();
  if (sb && !rectInBounds(sel.x, sel.y, x1, y1, sb)) {
    showToast("Sign in with Twitch to draw outside the starter area");
    return false;
  }
  const blocker = findBlockingClaimForRect(visibleClaims, sel.x, sel.y, x1, y1, effectiveClaimUser());
  if (blocker) {
    notifyClaimBlocked(blocker.owner);
    return false;
  }
  if (sel.w * sel.h <= 65536) {
    editHistory.begin("live", "Erase Selection");
    const white = { r: 255, g: 255, b: 255 };
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const wx = sel.x + BigInt(x);
        const before = readPixelFromChunk(wx, wy);
        editHistory.record(wx, wy, before, white);
      }
    }
    editHistory.commit();
  }
  fillWorldRectLocal(sel, "#ffffff");
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(encodeShape(TOOL.RECT_FILLED, sel.x, sel.y, x1, y1, 255, 255, 255, 1));
  }
  state.selection = null;
  updateClipboardUI();
  scheduleRender();
  return true;
}
function cutSelection() {
  const sel = state.selection;
  if (!sel) return;
  const layer = getActiveDraftLayer();
  if (!layer) {
    if (!canGuestWrite()) {
      showToast("Sign in with Twitch to draw");
      return;
    }
    if (sel.w > MAX_CLIPBOARD_DIM || sel.h > MAX_CLIPBOARD_DIM) {
      showToast(`Selection too large to cut (max ${MAX_CLIPBOARD_DIM}\xD7${MAX_CLIPBOARD_DIM})`);
      return;
    }
    if (viewportSendTimer !== null) {
      sendViewportNow();
    }
    const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
    if (!rectWithinBounds(sel, bounds)) {
      showToast("Move selection into view before cutting");
      return;
    }
    const sb = activeStarterBounds();
    if (sb && !rectInBounds(sel.x, sel.y, sel.x + BigInt(sel.w - 1), sel.y + BigInt(sel.h - 1), sb)) {
      showToast("Sign in with Twitch to draw outside the starter area");
      return;
    }
    const blocker = findBlockingClaimForRect(
      visibleClaims,
      sel.x,
      sel.y,
      sel.x + BigInt(sel.w - 1),
      sel.y + BigInt(sel.h - 1),
      effectiveClaimUser()
    );
    if (blocker) {
      notifyClaimBlocked(blocker.owner);
      return;
    }
  } else if (layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }
  if (!copySelection(true)) return;
  if (eraseSelection() && clipboard) {
    showToast(`Cut ${clipboard.w}\xD7${clipboard.h} \u2014 click Paste or Ctrl+V to stamp`);
  }
}
function enterPasteMode() {
  if (!clipboard) {
    showToast("Nothing copied yet \u2014 use Select (S) and Copy first");
    return;
  }
  const minVX = state.camX;
  const maxVX = state.camX + BigInt(state.viewW - 1);
  const minVY = state.camY;
  const maxVY = state.camY + BigInt(state.viewH - 1);
  if (state.hoverWX < minVX || state.hoverWX > maxVX || state.hoverWY < minVY || state.hoverWY > maxVY) {
    state.hoverWX = state.camX + BigInt(Math.floor(state.viewW / 2));
    state.hoverWY = state.camY + BigInt(Math.floor(state.viewH / 2));
  }
  selectTool("paste");
  showToast(`Stamp mode (${clipboard.w}\xD7${clipboard.h}) \u2014 click canvas to stamp, Esc to exit`);
}
function exitPasteMode() {
  if (state.tool !== "paste") return;
  selectTool(state.previousTool || "pencil");
}
function clearSelectionOrPaste() {
  if (state.tool === "paste") {
    exitPasteMode();
    showToast("Exited stamp mode");
    return;
  }
  if (state.selection) {
    state.selection = null;
    updateClipboardUI();
    scheduleRender();
    showToast("Selection cleared");
  }
}
function stampClipboardAt(wx, wy) {
  if (!clipboard) return;
  const [ox, oy] = stampTopLeft(wx, wy, clipboard.w, clipboard.h);
  const layer = getActiveDraftLayer();
  if (layer) {
    if (layer.locked) {
      showToast(`${layer.name} is locked`);
      return;
    }
    editHistory.begin(layer.id, "Stamp");
    let stamped = 0;
    for (let y = 0; y < clipboard.h; y++) {
      const py = oy + BigInt(y);
      for (let x = 0; x < clipboard.w; x++) {
        const off = (y * clipboard.w + x) * 4;
        const r = clipboard.rgba[off];
        const g = clipboard.rgba[off + 1];
        const b = clipboard.rgba[off + 2];
        if (clipboard.rgba[off + 3] === 0) continue;
        if (state.transparentWhite && r === 255 && g === 255 && b === 255) continue;
        const px = ox + BigInt(x);
        const before = getLayerPixel(layer, px, py);
        const after = { r, g, b };
        setLayerPixel(layer, px, py, after);
        markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
        editHistory.record(px, py, before, after);
        stamped++;
      }
    }
    editHistory.commit();
    saveLayersDebounced();
    renderLayersUI();
    updateClipboardUI();
    scheduleRender();
    showToast(stamped > 0 ? `Stamped ${clipboard.w}\xD7${clipboard.h} on ${layer.name}` : "Nothing to stamp");
    return;
  }
  if (!canGuestWrite()) {
    showToast("Sign in with Twitch to draw");
    return;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  const res = buildStampBatches(clipboard, ox, oy, bounds, state.transparentWhite);
  if (res.totalPixels === 0) {
    if (res.clippedPixels > 0) {
      showToast("Stamp is outside editable viewport area");
    } else if (state.transparentWhite) {
      showToast("Nothing to stamp \u2014 toggle Skip White off to paste blank pixels");
    }
    return;
  }
  const sb = activeStarterBounds();
  const claimUser = effectiveClaimUser();
  for (const batch of res.batches) {
    for (const p of batch.pixels) {
      const px = batch.baseX + BigInt(p.dx);
      const py = batch.baseY + BigInt(p.dy);
      if (sb && !pointInBounds(px, py, sb)) {
        showToast("Sign in with Twitch to draw outside the starter area");
        return;
      }
      const blocker = findBlockingClaimForPoint(visibleClaims, px, py, claimUser);
      if (blocker) {
        notifyClaimBlocked(blocker.owner);
        return;
      }
    }
  }
  editHistory.begin("live", "Stamp");
  for (const batch of res.batches) {
    for (const p of batch.pixels) {
      const px = batch.baseX + BigInt(p.dx);
      const py = batch.baseY + BigInt(p.dy);
      editHistory.record(px, py, readPixelFromChunk(px, py), { r: p.r, g: p.g, b: p.b });
    }
    applyPixelBatchLocal(batch.baseX, batch.baseY, batch.pixels);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encodePixelBatch(batch.baseX, batch.baseY, batch.pixels));
    }
  }
  editHistory.commit();
  updateClipboardUI();
  scheduleRender();
  if (res.clippedPixels > 0) {
    showToast(`Stamped ${clipboard.w}\xD7${clipboard.h} (${res.clippedPixels} px clipped)`);
  } else {
    showToast(`Stamped ${clipboard.w}\xD7${clipboard.h}`);
  }
}
function outlineActiveSelection() {
  const sel = state.selection;
  if (!sel) return;
  if (sel.w > MAX_CLIPBOARD_DIM || sel.h > MAX_CLIPBOARD_DIM) {
    showToast(`Selection too large to outline (max ${MAX_CLIPBOARD_DIM}\xD7${MAX_CLIPBOARD_DIM})`);
    return;
  }
  const layer = getActiveDraftLayer();
  const filled = [];
  if (layer) {
    if (layer.locked) {
      showToast(`${layer.name} is locked`);
      return;
    }
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const wx = sel.x + BigInt(x);
        if (getLayerPixel(layer, wx, wy)) {
          filled.push([wx, wy]);
        }
      }
    }
    if (filled.length === 0) {
      showToast("No pixels inside selection to outline");
      return;
    }
    const outlinePts2 = computeOutlinePoints(filled);
    if (outlinePts2.length === 0) return;
    editHistory.begin(layer.id, "Outline 1px");
    for (const [ox, oy] of outlinePts2) {
      const before = getLayerPixel(layer, ox, oy);
      setLayerPixel(layer, ox, oy, state.rgb);
      markLayerChunkDirty(layer.id, chunkOf(ox), chunkOf(oy));
      editHistory.record(ox, oy, before, state.rgb);
    }
    editHistory.commit();
    saveLayersDebounced();
    renderLayersUI();
    updateClipboardUI();
    scheduleRender();
    showToast(`Added ${outlinePts2.length}px outline to ${layer.name}`);
    return;
  }
  for (let y = 0; y < sel.h; y++) {
    const wy = sel.y + BigInt(y);
    for (let x = 0; x < sel.w; x++) {
      const wx = sel.x + BigInt(x);
      const p = readPixelFromChunk(wx, wy);
      if (p.r === 255 && p.g === 255 && p.b === 255) continue;
      filled.push([wx, wy]);
    }
  }
  if (filled.length === 0) {
    showToast("No non-white pixels inside selection to outline");
    return;
  }
  const outlinePts = computeOutlinePoints(filled);
  if (outlinePts.length === 0) return;
  const ops = outlinePts.map(([ox, oy]) => ({
    x: ox,
    y: oy,
    r: state.rgb.r,
    g: state.rgb.g,
    b: state.rgb.b
  }));
  paceBatchesToLive(ops, "Outline 1px", "live", (sent, skipped) => {
    if (sent > 0 || skipped > 0) {
      showToast(
        skipped > 0 ? `Added ${sent}px outline (${skipped} blocked/clipped)` : `Added ${sent}px outline`
      );
    }
  });
}
function outlineActiveDraftLayer() {
  const layer = getActiveDraftLayer();
  if (!layer) {
    showToast("Select a canvas area, draft layer, or Paste stamp first");
    return;
  }
  if (layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }
  const pixels = layerAllPixels(layer);
  if (pixels.length === 0) {
    showToast(`${layer.name} is empty`);
    return;
  }
  const outlinePts = computeOutlinePoints(pixels.map((p) => [p.x, p.y]));
  if (outlinePts.length === 0) return;
  editHistory.begin(layer.id, "Outline 1px");
  for (const [ox, oy] of outlinePts) {
    const before = getLayerPixel(layer, ox, oy);
    setLayerPixel(layer, ox, oy, state.rgb);
    markLayerChunkDirty(layer.id, chunkOf(ox), chunkOf(oy));
    editHistory.record(ox, oy, before, state.rgb);
  }
  editHistory.commit();
  saveLayersDebounced();
  renderLayersUI();
  updateClipboardUI();
  scheduleRender();
  showToast(`Added ${outlinePts.length}px outline to ${layer.name}`);
}
onToolbarAction(btnUndo, () => performUndo());
onToolbarAction(btnRedo, () => performRedo());
onToolbarAction(btnOutline, () => {
  if (state.tool === "paste" && clipboard) {
    clipboard = outlineClipboardBuffer(clipboard, state.rgb, state.transparentWhite);
    rebuildClipboardPreview();
    updateClipboardUI();
    scheduleRender();
    showToast(`Outlined stamp (${clipboard.w}\xD7${clipboard.h})`);
    return;
  }
  if (state.selection) {
    outlineActiveSelection();
    return;
  }
  outlineActiveDraftLayer();
});
function onToolbarAction(btn, fn) {
  btn.addEventListener("click", () => {
    if (btn.getAttribute("aria-disabled") === "true") return;
    fn();
  });
}
onToolbarAction(btnSelCopy, () => copySelection());
onToolbarAction(btnSelCut, () => cutSelection());
onToolbarAction(btnSelExport, () => {
  const sel = state.selection;
  if (!sel) return;
  openExportWithBounds(sel.x, sel.y, Math.min(MAX_EXPORT_W, sel.w), Math.min(MAX_EXPORT_H, sel.h));
});
onToolbarAction(btnSelOverlay, () => {
  openOverlayFromSelection();
});
onToolbarAction(btnSelClaim, () => {
  openClaimsModal();
});
onToolbarAction(btnSelClear, () => clearSelectionOrPaste());
onToolbarAction(btnSelPaste, () => {
  if (state.tool === "paste") {
    exitPasteMode();
    showToast("Exited stamp mode");
  } else {
    enterPasteMode();
  }
});
onToolbarAction(btnStampFlipH, () => {
  if (!clipboard) return;
  clipboard = flipHorizontal(clipboard);
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast("Flipped stamp horizontally");
});
onToolbarAction(btnStampFlipV, () => {
  if (!clipboard) return;
  clipboard = flipVertical(clipboard);
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast("Flipped stamp vertically");
});
onToolbarAction(btnStampRot, () => {
  if (!clipboard) return;
  clipboard = rotateClockwise90(clipboard);
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast(`Rotated stamp to ${clipboard.w}\xD7${clipboard.h}`);
});
btnStampTrans.addEventListener("click", () => {
  state.transparentWhite = !state.transparentWhite;
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast(state.transparentWhite ? "Skip White enabled (white transparent)" : "Skip White disabled (opaque stamp)");
});
for (const btn of document.querySelectorAll(".tool-btn")) {
  btn.addEventListener("click", () => {
    const tool = btn.dataset.tool;
    if (tool) {
      selectTool(tool);
      closePopover(canvasToolPopover);
    }
  });
}
var BRUSH_SIZES = [1, 2, 4, 6];
function selectBrushSize(size, announce = false) {
  state.brushSize = size;
  canvasToolSize.textContent = `${size}px`;
  btnCanvasTool.title = `Tool: ${state.tool} (${size}px)`;
  for (const btn of document.querySelectorAll(".size-btn")) {
    const active = (Number(btn.dataset.size) || 1) === size;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if (announce) {
    showToast(`Brush size: ${size}px`);
  }
  scheduleRender();
}
function stepBrushSize(delta) {
  const idx = BRUSH_SIZES.indexOf(state.brushSize);
  const curIdx = idx >= 0 ? idx : 0;
  const nextIdx = Math.max(0, Math.min(BRUSH_SIZES.length - 1, curIdx + delta));
  if (nextIdx !== curIdx) {
    selectBrushSize(BRUSH_SIZES[nextIdx], true);
  }
}
for (const btn of document.querySelectorAll(".size-btn")) {
  btn.addEventListener("click", () => {
    selectBrushSize(Number(btn.dataset.size) || 1);
  });
}
colorPicker.addEventListener("input", () => setColor(colorPicker.value));
colorHex.addEventListener("change", () => {
  if (!setColor(colorHex.value)) {
    const active = state.activeColorSlot === "primary" ? state.rgb : state.secondaryRgb;
    colorHex.value = rgbToHex(active.r, active.g, active.b);
  }
});
brushOpacityInput.addEventListener("input", () => {
  const pct = Math.max(5, Math.min(100, Number.parseInt(brushOpacityInput.value, 10) || 100));
  state.brushOpacity = pct / 100;
  syncColorControlsUI();
});
btnSlotPrimary.addEventListener("click", () => setActiveColorSlot("primary"));
btnSlotSecondary.addEventListener("click", () => setActiveColorSlot("secondary"));
btnSwapColors.addEventListener("click", () => swapPrimarySecondaryColors());
palettePresetSelect.addEventListener("change", () => {
  applyPalettePreset(palettePresetSelect.value);
});
btnPaletteImport.addEventListener("click", () => {
  paletteImportBox.hidden = !paletteImportBox.hidden;
  if (!paletteImportBox.hidden) {
    paletteImportText.focus();
  }
});
btnPaletteImportApply.addEventListener("click", () => {
  const parsed = parsePaletteText(paletteImportText.value);
  if (parsed.length === 0) {
    showToast("No #rrggbb hex or .gpl RGB colors found");
    return;
  }
  state.customPalette = parsed;
  let customOpt = palettePresetSelect.querySelector('option[value="custom"]');
  if (!customOpt) {
    customOpt = document.createElement("option");
    customOpt.value = "custom";
    palettePresetSelect.appendChild(customOpt);
  }
  customOpt.textContent = `Custom (${parsed.length})`;
  palettePresetSelect.value = "custom";
  applyPalettePreset("custom");
  paletteImportBox.hidden = true;
  showToast(`Loaded ${parsed.length} palette colors`);
});
for (const btn of document.querySelectorAll("[data-dither]")) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.dither;
    if (!mode) return;
    state.ditherMode = mode;
    for (const b of document.querySelectorAll("[data-dither]")) {
      const on = b.dataset.dither === mode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }
    showToast(`Pattern: ${btn.textContent?.trim() || mode}`);
    scheduleRender();
  });
}
for (const btn of document.querySelectorAll("[data-sym]")) {
  btn.addEventListener("click", () => {
    const sym = btn.dataset.sym;
    if (!sym) return;
    if (sym !== "off") {
      const next = ensureSymmetryAxisInView(
        { axisX: state.symmetryAxisX, axisY: state.symmetryAxisY, placed: state.symAxisPlaced },
        sym,
        currentViewportBounds(),
        state.selection
      );
      state.symmetryAxisX = next.axisX;
      state.symmetryAxisY = next.axisY;
      state.symAxisPlaced = next.placed;
    }
    state.symmetryMode = sym;
    for (const b of document.querySelectorAll("[data-sym]")) {
      const on = b.dataset.sym === sym;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }
    showToast(
      sym === "off" ? "Symmetry: Off" : `Symmetry: ${btn.textContent?.trim()} (drag pink line to move)`
    );
    scheduleRender();
  });
}
btnSymCenter.addEventListener("click", () => centerSymmetryAxis());
optPixelPerfect.addEventListener("change", () => {
  state.pixelPerfect = optPixelPerfect.checked;
  showToast(state.pixelPerfect ? "Pixel-perfect 1px strokes: On" : "Pixel-perfect: Off");
});
optShadeDarken.addEventListener("change", () => {
  state.shadeDarken = optShadeDarken.checked;
  if (state.tool !== "shade") {
    selectTool("shade");
  }
  showToast(state.shadeDarken ? "Shade brush: Darken" : "Shade brush: Lighten");
});
optShadeHueShift.addEventListener("change", () => {
  state.shadeHueShift = optShadeHueShift.checked;
});
optTileGrid.addEventListener("change", () => {
  state.tileGridSize = Number(optTileGrid.value) || 0;
  scheduleRender();
});
optMinimap.addEventListener("change", () => {
  state.minimapVisible = optMinimap.checked;
  minimapPanel.hidden = !state.minimapVisible;
  if (state.minimapVisible) {
    clampMinimapToViewport();
    scheduleRender();
  }
});
function setActiveLayer(id) {
  if (id !== "live" && !draftLayers.some((l) => l.id === id)) {
    activeLayerId = "live";
  } else {
    activeLayerId = id;
  }
  const activeDraft = getActiveDraftLayer();
  if (activeDraft) {
    canvasLayerBadge.textContent = activeDraft.name.slice(0, 8);
    btnCanvasLayers.classList.add("is-draft");
    layerModeHint.textContent = `Sketching locally on "${activeDraft.name}" (stored on this device until committed).`;
  } else {
    canvasLayerBadge.textContent = "Live";
    btnCanvasLayers.classList.remove("is-draft");
    layerModeHint.textContent = "Drawing directly on the shared live canvas.";
  }
  renderLayersUI();
  updateClipboardUI();
}
function renderLayersUI() {
  layersListEl.textContent = "";
  const activeDraft = getActiveDraftLayer();
  const hasVisibleDraftPixels = draftLayers.some((l) => l.visible && layerPixelCount(l) > 0);
  btnLayerCommit.disabled = !activeDraft || layerPixelCount(activeDraft) === 0;
  btnLayerCommitAll.disabled = !hasVisibleDraftPixels;
  btnLayerOutline.disabled = !activeDraft || layerPixelCount(activeDraft) === 0;
  for (let i = draftLayers.length - 1; i >= 0; i--) {
    const layer = draftLayers[i];
    const isActive = activeLayerId === layer.id;
    const count = layerPixelCount(layer);
    const li = document.createElement("li");
    li.className = `layer-row${isActive ? " is-active" : ""}`;
    const top = document.createElement("div");
    top.className = "layer-row-top";
    const selBtn = document.createElement("button");
    selBtn.type = "button";
    selBtn.className = "layer-select-btn";
    const nameSpan = document.createElement("span");
    nameSpan.className = "layer-name";
    nameSpan.textContent = layer.name;
    const metaSpan = document.createElement("span");
    metaSpan.className = "layer-meta mono-readout";
    metaSpan.textContent = `${count} px`;
    selBtn.append(nameSpan, metaSpan);
    selBtn.addEventListener("click", () => setActiveLayer(layer.id));
    const visBtn = document.createElement("button");
    visBtn.type = "button";
    visBtn.className = "ghost-btn mini-btn";
    visBtn.textContent = layer.visible ? "Hide" : "Show";
    visBtn.setAttribute("aria-pressed", layer.visible ? "true" : "false");
    visBtn.addEventListener("click", () => {
      layer.visible = !layer.visible;
      saveLayersDebounced();
      renderLayersUI();
      scheduleRender();
    });
    const lockBtn = document.createElement("button");
    lockBtn.type = "button";
    lockBtn.className = "ghost-btn mini-btn";
    lockBtn.textContent = layer.locked ? "Unlock" : "Lock";
    lockBtn.setAttribute("aria-pressed", layer.locked ? "true" : "false");
    lockBtn.addEventListener("click", () => {
      layer.locked = !layer.locked;
      saveLayersDebounced();
      renderLayersUI();
    });
    top.append(selBtn, visBtn, lockBtn);
    const controls = document.createElement("div");
    controls.className = "layer-row-controls";
    const opLabel = document.createElement("label");
    opLabel.className = "popover-sublabel";
    opLabel.textContent = `${Math.round(layer.opacity * 100)}%`;
    const opSlider = document.createElement("input");
    opSlider.type = "range";
    opSlider.className = "studio-slider";
    opSlider.min = "0";
    opSlider.max = "100";
    opSlider.step = "5";
    opSlider.value = String(Math.round(layer.opacity * 100));
    opSlider.setAttribute("aria-label", `${layer.name} opacity`);
    syncRangeSlider(opSlider);
    opSlider.addEventListener("input", () => {
      syncRangeSlider(opSlider);
      layer.opacity = Number(opSlider.value) / 100;
      opLabel.textContent = `${opSlider.value}%`;
      scheduleRender();
    });
    opSlider.addEventListener("change", () => saveLayersDebounced());
    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "ghost-btn mini-btn";
    upBtn.textContent = "\u2191";
    upBtn.title = "Move layer up";
    upBtn.disabled = i === draftLayers.length - 1;
    upBtn.addEventListener("click", () => {
      [draftLayers[i], draftLayers[i + 1]] = [draftLayers[i + 1], draftLayers[i]];
      saveLayersDebounced();
      renderLayersUI();
      scheduleRender();
    });
    const downBtn = document.createElement("button");
    downBtn.type = "button";
    downBtn.className = "ghost-btn mini-btn";
    downBtn.textContent = "\u2193";
    downBtn.title = "Move layer down";
    downBtn.disabled = i === 0;
    downBtn.addEventListener("click", () => {
      [draftLayers[i], draftLayers[i - 1]] = [draftLayers[i - 1], draftLayers[i]];
      saveLayersDebounced();
      renderLayersUI();
      scheduleRender();
    });
    const mergeBtn = document.createElement("button");
    mergeBtn.type = "button";
    mergeBtn.className = "ghost-btn mini-btn";
    mergeBtn.textContent = "Merge \u2193";
    mergeBtn.title = i === 0 ? "Merge down into Live Shared Canvas" : `Merge down into ${draftLayers[i - 1].name}`;
    mergeBtn.disabled = count === 0;
    mergeBtn.addEventListener("click", () => {
      if (i === 0) {
        commitDraftLayerToLive(layer, true);
        return;
      }
      const lower = draftLayers[i - 1];
      if (!lower || lower.locked) {
        showToast("Lower layer is locked");
        return;
      }
      mergeLayerDown(layer, lower);
      invalidateLayerCache(lower.id);
      invalidateLayerCache(layer.id);
      editHistory.purgeLayer(layer.id);
      draftLayers.splice(i, 1);
      setActiveLayer(lower.id);
      saveLayersDebounced();
      scheduleRender();
      showToast(`Merged into ${lower.name}`);
    });
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "ghost-btn mini-btn";
    clearBtn.textContent = "Clear";
    clearBtn.disabled = count === 0 || layer.locked;
    clearBtn.addEventListener("click", () => {
      const removed = clearLayer(layer);
      if (removed.length > 0) {
        editHistory.push({
          target: layer.id,
          label: `Clear ${layer.name}`,
          diffs: removed.map((r) => ({ x: r.x, y: r.y, before: r.before, after: null }))
        });
      }
      invalidateLayerCache(layer.id);
      saveLayersDebounced();
      renderLayersUI();
      updateClipboardUI();
      scheduleRender();
    });
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "danger-btn mini-btn";
    delBtn.textContent = "\xD7";
    delBtn.title = "Delete layer";
    delBtn.addEventListener("click", () => {
      draftLayers.splice(i, 1);
      invalidateLayerCache(layer.id);
      editHistory.purgeLayer(layer.id);
      if (activeLayerId === layer.id) {
        setActiveLayer(draftLayers.length > 0 ? draftLayers[draftLayers.length - 1].id : "live");
      } else {
        renderLayersUI();
      }
      saveLayersDebounced();
      scheduleRender();
    });
    controls.append(opSlider, opLabel, upBtn, downBtn, mergeBtn, clearBtn, delBtn);
    li.append(top, controls);
    layersListEl.appendChild(li);
  }
  const liveLi = document.createElement("li");
  liveLi.className = `layer-row${activeLayerId === "live" ? " is-active" : ""}`;
  const liveTop = document.createElement("div");
  liveTop.className = "layer-row-top";
  const liveBtn = document.createElement("button");
  liveBtn.type = "button";
  liveBtn.className = "layer-select-btn";
  const liveName = document.createElement("span");
  liveName.className = "layer-name";
  liveName.textContent = "Live Shared Canvas";
  const liveMeta = document.createElement("span");
  liveMeta.className = "layer-meta";
  liveMeta.textContent = "Multiplayer";
  liveBtn.append(liveName, liveMeta);
  liveBtn.addEventListener("click", () => setActiveLayer("live"));
  liveTop.appendChild(liveBtn);
  liveLi.appendChild(liveTop);
  layersListEl.appendChild(liveLi);
}
btnLayerAdd.addEventListener("click", () => {
  const id = `layer-${Date.now()}-${layerSeq}`;
  const name = `Layer ${layerSeq++}`;
  draftLayers.push(createDraftLayer(id, name));
  setActiveLayer(id);
  saveLayersDebounced();
  scheduleRender();
});
function commitDraftLayerToLive(layer, removeAfterMerge) {
  const pixels = layer.opacity >= 0.999 ? layerAllPixels(layer) : compositeVisibleLayers([{ ...layer, visible: true }], readPixelFromChunk);
  if (pixels.length === 0) {
    showToast(`${layer.name} is empty`);
    return;
  }
  const label = removeAfterMerge ? `Merge ${layer.name} to Live` : `Commit ${layer.name}`;
  paceBatchesToLive(pixels, label, "live", (sent, skipped) => {
    if (removeAfterMerge) {
      const idx = draftLayers.indexOf(layer);
      if (idx >= 0) draftLayers.splice(idx, 1);
      invalidateLayerCache(layer.id);
      editHistory.purgeLayer(layer.id);
      saveLayersDebounced();
      setActiveLayer(draftLayers.length > 0 ? draftLayers[draftLayers.length - 1].id : "live");
      scheduleRender();
      showToast(
        skipped > 0 ? `Merged ${sent} px to Live Canvas (${skipped} blocked/clipped)` : `Merged ${sent} px into Live Canvas`
      );
      return;
    }
    layer.visible = false;
    saveLayersDebounced();
    setActiveLayer("live");
    scheduleRender();
    showToast(
      skipped > 0 ? `Committed ${sent} px (${skipped} blocked/clipped) \xB7 ${layer.name} hidden` : `Committed ${sent} px to live canvas \xB7 ${layer.name} hidden`
    );
  });
}
btnLayerCommit.addEventListener("click", () => {
  const layer = getActiveDraftLayer();
  if (!layer) return;
  commitDraftLayerToLive(layer, false);
});
btnLayerCommitAll.addEventListener("click", () => {
  const visible = draftLayers.filter((l) => l.visible && layerPixelCount(l) > 0);
  if (visible.length === 0) return;
  const pixels = compositeVisibleLayers(draftLayers, readPixelFromChunk);
  if (pixels.length === 0) return;
  paceBatchesToLive(pixels, "Commit Visible Layers", "live", (sent, skipped) => {
    for (const l of visible) l.visible = false;
    saveLayersDebounced();
    setActiveLayer("live");
    scheduleRender();
    showToast(
      skipped > 0 ? `Committed ${sent} px (${skipped} blocked/clipped) \xB7 layers hidden` : `Committed ${sent} px from visible layers`
    );
  });
});
btnLayerOutline.addEventListener("click", () => outlineActiveDraftLayer());
btnLayerCommitCancel.addEventListener("click", () => cancelLiveCommit());
function syncRefUI() {
  if (!refImage) {
    refControlsEl.hidden = true;
    movingRefImage = false;
    btnRefMove.setAttribute("aria-pressed", "false");
    updateCanvasCursor();
    return;
  }
  refControlsEl.hidden = false;
  refOpacityInput.value = String(Math.round(refImage.opacity * 100));
  refOpacityVal.textContent = `${refOpacityInput.value}%`;
  syncRangeSlider(refOpacityInput);
  btnRefMove.setAttribute("aria-pressed", movingRefImage ? "true" : "false");
  btnRefVis.textContent = refImage.visible ? "Hide" : "Show";
}
btnRefLoad.addEventListener("click", () => refImageInput.click());
refImageInput.addEventListener("change", () => {
  const file = refImageInput.files?.[0];
  refImageInput.value = "";
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    const w = Math.max(1, img.naturalWidth);
    const h = Math.max(1, img.naturalHeight);
    refImage = {
      img,
      x: state.camX + BigInt(Math.max(0, Math.floor((state.viewW - Math.min(state.viewW, w)) / 2))),
      y: state.camY + BigInt(Math.max(0, Math.floor((state.viewH - Math.min(state.viewH, h)) / 2))),
      w,
      h,
      opacity: 0.35,
      visible: true
    };
    syncRefUI();
    scheduleRender();
    showToast(`Loaded reference image (${w}\xD7${h})`);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    showToast("Failed to load image file");
  };
  img.src = url;
});
refOpacityInput.addEventListener("input", () => {
  syncRangeSlider(refOpacityInput);
  refOpacityVal.textContent = `${refOpacityInput.value}%`;
  if (refImage) {
    refImage.opacity = Number(refOpacityInput.value) / 100;
    scheduleRender();
  }
});
btnRefMove.addEventListener("click", () => {
  if (!refImage) return;
  movingRefImage = !movingRefImage;
  syncRefUI();
  updateCanvasCursor();
  if (movingRefImage) closePopover(canvasLayersPopover);
  showToast(movingRefImage ? "Drag canvas to move reference image" : "Stopped moving reference image");
});
btnRefFitView.addEventListener("click", () => {
  if (!refImage) return;
  const scale = Math.min(state.viewW / Math.max(1, refImage.img.naturalWidth), state.viewH / Math.max(1, refImage.img.naturalHeight));
  refImage.w = Math.max(1, Math.round(refImage.img.naturalWidth * scale));
  refImage.h = Math.max(1, Math.round(refImage.img.naturalHeight * scale));
  refImage.x = state.camX + BigInt(Math.floor((state.viewW - refImage.w) / 2));
  refImage.y = state.camY + BigInt(Math.floor((state.viewH - refImage.h) / 2));
  scheduleRender();
});
btnRefFitClaim.addEventListener("click", () => {
  if (!refImage) return;
  if (!ownedClaim) {
    showToast("No personal claim found \u2014 create a claim first");
    return;
  }
  const scale = Math.min(ownedClaim.width / Math.max(1, refImage.img.naturalWidth), ownedClaim.height / Math.max(1, refImage.img.naturalHeight));
  refImage.w = Math.max(1, Math.round(refImage.img.naturalWidth * scale));
  refImage.h = Math.max(1, Math.round(refImage.img.naturalHeight * scale));
  refImage.x = ownedClaim.minX + BigInt(Math.floor((ownedClaim.width - refImage.w) / 2));
  refImage.y = ownedClaim.minY + BigInt(Math.floor((ownedClaim.height - refImage.h) / 2));
  scheduleRender();
});
btnRefSmaller.addEventListener("click", () => {
  if (!refImage) return;
  refImage.w = Math.max(2, Math.round(refImage.w * 0.5));
  refImage.h = Math.max(2, Math.round(refImage.h * 0.5));
  scheduleRender();
});
btnRefLarger.addEventListener("click", () => {
  if (!refImage) return;
  refImage.w = Math.min(4096, refImage.w * 2);
  refImage.h = Math.min(4096, refImage.h * 2);
  scheduleRender();
});
btnRefVis.addEventListener("click", () => {
  if (!refImage) return;
  refImage.visible = !refImage.visible;
  syncRefUI();
  scheduleRender();
});
btnRefRemove.addEventListener("click", () => {
  refImage = null;
  syncRefUI();
  scheduleRender();
});
var minimapDockIdx = 0;
function moveMinimapTo(left, top) {
  const maxLeft = Math.max(0, window.innerWidth - minimapPanel.offsetWidth);
  const maxTop = Math.max(0, window.innerHeight - minimapPanel.offsetHeight);
  minimapPanel.style.right = "auto";
  minimapPanel.style.bottom = "auto";
  minimapPanel.style.left = `${Math.max(0, Math.min(left, maxLeft))}px`;
  minimapPanel.style.top = `${Math.max(0, Math.min(top, maxTop))}px`;
}
function clampMinimapToViewport() {
  if (minimapPanel.hidden || !minimapPanel.style.left) return;
  const r = minimapPanel.getBoundingClientRect();
  moveMinimapTo(r.left, r.top);
}
function initDraggableMinimap() {
  let offsetX = 0;
  let offsetY = 0;
  let startX = 0;
  let startY = 0;
  let moved = false;
  minimapDragHandle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const rect = minimapPanel.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    startX = e.clientX;
    startY = e.clientY;
    moved = false;
    minimapDragHandle.setPointerCapture(e.pointerId);
  });
  minimapDragHandle.addEventListener("pointermove", (e) => {
    if (!minimapDragHandle.hasPointerCapture(e.pointerId)) return;
    if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
    moved = true;
    minimapDragHandle.classList.add("dragging");
    moveMinimapTo(e.clientX - offsetX, e.clientY - offsetY);
  });
  minimapDragHandle.addEventListener("lostpointercapture", () => {
    minimapDragHandle.classList.remove("dragging");
  });
  minimapDragHandle.addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const r = minimapPanel.getBoundingClientRect();
    const step = 16;
    if (e.key === "ArrowLeft") {
      moveMinimapTo(r.left - step, r.top);
      a11yStatus.textContent = "1x preview moved left";
    } else if (e.key === "ArrowRight") {
      moveMinimapTo(r.left + step, r.top);
      a11yStatus.textContent = "1x preview moved right";
    } else if (e.key === "ArrowUp") {
      moveMinimapTo(r.left, r.top - step);
      a11yStatus.textContent = "1x preview moved up";
    } else if (e.key === "ArrowDown") {
      moveMinimapTo(r.left, r.top + step);
      a11yStatus.textContent = "1x preview moved down";
    }
  });
  btnMinimapDock.addEventListener("click", () => {
    const pad = 16;
    const w = minimapPanel.offsetWidth || 180;
    const h = minimapPanel.offsetHeight || 150;
    const corners = [
      { left: window.innerWidth - w - pad, top: window.innerHeight - h - pad, label: "bottom right" },
      { left: pad, top: window.innerHeight - h - pad, label: "bottom left" },
      { left: pad, top: pad + 56, label: "top left" },
      { left: window.innerWidth - w - pad, top: pad + 56, label: "top right" }
    ];
    minimapDockIdx = (minimapDockIdx + 1) % corners.length;
    const target = corners[minimapDockIdx];
    moveMinimapTo(target.left, target.top);
    a11yStatus.textContent = `1x preview moved ${target.label}`;
  });
  btnMinimapClose.addEventListener("click", () => {
    state.minimapVisible = false;
    optMinimap.checked = false;
    minimapPanel.hidden = true;
  });
  window.addEventListener("resize", clampMinimapToViewport);
}
optGrid.addEventListener("change", () => scheduleRender());
optShowClaims.addEventListener("change", () => {
  localStorage.setItem("pixelparty_show_claims", optShowClaims.checked ? "1" : "0");
  scheduleRender();
});
byId("btn-zoom-in").addEventListener("click", () => stepZoom(1));
byId("btn-zoom-out").addEventListener("click", () => stepZoom(-1));
function stepZoom(delta) {
  const nextIdx = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, state.zoomIdx + delta));
  if (nextIdx === state.zoomIdx) return;
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  state.zoomIdx = nextIdx;
  updateViewportDimensions();
  centerCameraOn(centerX, centerY, false);
}
function isTypingTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Shift") {
    state.shiftHeld = true;
    if (state.dragging && (state.dragMode === "shape" || state.dragMode === "select")) scheduleRender();
  }
  if (isTypingTarget(e.target) || document.querySelector("dialog[open]")) return;
  if (e.key === "Alt") {
    state.altHeld = true;
    updateCanvasCursor();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const lower = e.key.toLowerCase();
    const selectedText = window.getSelection()?.toString() ?? "";
    if (lower === "z" && !selectedText) {
      e.preventDefault();
      if (e.shiftKey) performRedo();
      else performUndo();
    } else if (lower === "y" && !selectedText) {
      e.preventDefault();
      performRedo();
    } else if (lower === "c" && state.selection && !selectedText) {
      e.preventDefault();
      copySelection();
    } else if (lower === "x" && state.selection && !selectedText) {
      e.preventDefault();
      cutSelection();
    } else if (lower === "v" && clipboard) {
      e.preventDefault();
      enterPasteMode();
    }
    return;
  }
  if (e.altKey) return;
  if (e.key === "Escape") {
    if (movingRefImage) {
      movingRefImage = false;
      syncRefUI();
      updateCanvasCursor();
      showToast("Stopped moving reference image");
      return;
    }
    if (state.tool === "paste" || state.selection !== null) {
      e.preventDefault();
      clearSelectionOrPaste();
    }
    return;
  }
  if (e.key === "Delete" || e.key === "Backspace") {
    if (state.selection !== null) {
      e.preventDefault();
      if (eraseSelection()) showToast("Selection erased");
    }
    return;
  }
  if (e.code === "Space") {
    e.preventDefault();
    state.spaceHeld = true;
    updateCanvasCursor();
    return;
  }
  switch (e.key.toLowerCase()) {
    case "p":
      selectTool("pencil");
      break;
    case "b":
      selectTool("fill");
      break;
    case "d":
      selectTool("shade");
      break;
    case "e":
      selectTool("eraser");
      break;
    case "l":
      selectTool("line");
      break;
    case "r":
      selectTool("rect");
      break;
    case "c":
      selectTool("circle");
      break;
    case "i":
      selectTool("eyedropper");
      break;
    case "h":
      selectTool("pan");
      break;
    case "s":
    case "m":
      selectTool("select");
      break;
    case "w":
      selectTool("wand");
      break;
    case "x":
      swapPrimarySecondaryColors();
      break;
    case "f":
      optFill.checked = !optFill.checked;
      showToast(optFill.checked ? "Fill shapes: On" : "Fill shapes: Off");
      break;
    case "g":
      optGrid.checked = !optGrid.checked;
      scheduleRender();
      showToast(optGrid.checked ? "Pixel grid: On" : "Pixel grid: Off");
      break;
    case "1":
      selectBrushSize(BRUSH_SIZES[0], true);
      break;
    case "2":
      selectBrushSize(BRUSH_SIZES[1], true);
      break;
    case "3":
      selectBrushSize(BRUSH_SIZES[2], true);
      break;
    case "4":
      selectBrushSize(BRUSH_SIZES[3], true);
      break;
    case "[":
      stepBrushSize(-1);
      break;
    case "]":
      stepBrushSize(1);
      break;
    case "?":
      byId("help-dialog").showModal();
      break;
    case "=":
    case "+":
      stepZoom(1);
      break;
    case "-":
    case "_":
      stepZoom(-1);
      break;
    case "arrowleft":
    case "arrowright":
    case "arrowup":
    case "arrowdown": {
      e.preventDefault();
      const step = BigInt(Math.max(4, Math.floor(32 / currentZoom())));
      if (e.key === "ArrowLeft") state.camX = clampCamX(state.camX - step);
      if (e.key === "ArrowRight") state.camX = clampCamX(state.camX + step);
      if (e.key === "ArrowUp") state.camY = clampCamY(state.camY - step);
      if (e.key === "ArrowDown") state.camY = clampCamY(state.camY + step);
      updateTelemetry();
      scheduleRender();
      scheduleViewportSync();
      break;
    }
  }
});
window.addEventListener("keyup", (e) => {
  if (e.key === "Shift") {
    state.shiftHeld = false;
    if (state.dragging && (state.dragMode === "shape" || state.dragMode === "select")) scheduleRender();
  }
  if (e.key === "Alt") {
    state.altHeld = false;
    updateCanvasCursor();
  }
  if (e.code === "Space") {
    state.spaceHeld = false;
    updateCanvasCursor();
  }
});
window.addEventListener("blur", () => {
  state.shiftHeld = false;
  state.altHeld = false;
  state.spaceHeld = false;
  rateLimitedUntilRelease = false;
  symDragKind = "";
  hoverSymKind = "";
  activeTouches.clear();
  pinchState = null;
  pendingTouchDraw = null;
  ignoreTouchesUntilAllUp = false;
  updateCanvasCursor();
});
function formatTime(unixSec) {
  try {
    return new Date(unixSec * 1e3).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}
function createChatElement(entry) {
  const wrap = document.createElement("div");
  wrap.className = "chat-entry";
  const meta = document.createElement("div");
  meta.className = "chat-meta";
  const userEl = document.createElement("span");
  userEl.className = "chat-user";
  userEl.textContent = `${entry.username} \xB7 ${formatTime(entry.createdAt)}`;
  const coordBtn = document.createElement("button");
  coordBtn.type = "button";
  coordBtn.className = "chat-coord-btn";
  coordBtn.textContent = `(${entry.x}, ${entry.y})`;
  coordBtn.title = "Jump to message coordinates";
  coordBtn.addEventListener("click", () => {
    state.activeTag = "";
    state.bookmarkCenter = null;
    history.replaceState(null, "", `#@${entry.x},${entry.y}`);
    centerCameraOn(entry.x, entry.y, true);
  });
  meta.append(userEl, coordBtn);
  const body = document.createElement("div");
  body.textContent = entry.message;
  wrap.append(meta, body);
  return wrap;
}
function renderChatHistory(entries) {
  chatLog.textContent = "";
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "No messages in this 2048\xD72048 region yet.";
    chatLog.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    chatLog.appendChild(createChatElement(entry));
  }
  chatLog.scrollTop = chatLog.scrollHeight;
}
function appendChatEntry(entry, forceScroll = false) {
  const placeholder = chatLog.querySelector(".hint");
  if (placeholder) placeholder.remove();
  const nearBottom = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 48;
  chatLog.appendChild(createChatElement(entry));
  while (chatLog.children.length > 100) {
    chatLog.firstElementChild?.remove();
  }
  if (forceScroll || nearBottom) {
    chatLog.scrollTop = chatLog.scrollHeight;
  }
}
chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.isComposing) {
    e.preventDefault();
  }
});
chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!canGuestWrite()) {
    showToast("Sign in with Twitch to chat");
    return;
  }
  const sb = activeStarterBounds();
  if (sb) {
    const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
    const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
    if (!pointInBounds(centerX, centerY, sb)) {
      showToast("Sign in with Twitch to chat outside the starter area");
      return;
    }
  }
  const text = chatInput.value.trim();
  if (!text) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showToast("Offline \u2014 message not sent");
    return;
  }
  ws.send(encodeChatSend(text));
  chatInput.value = "";
});
usernameLabel.textContent = state.username;
byId("btn-username").addEventListener("click", () => {
  inputUsername.value = state.username;
});
userForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const clean = Array.from(inputUsername.value.trim()).slice(0, 25).join("").trim();
  if (!clean) return;
  state.username = clean;
  localStorage.setItem("pixelparty_username", clean);
  usernameLabel.textContent = clean;
  if (ws && ws.readyState === WebSocket.OPEN) {
    pendingHelloName = clean;
    ws.send(encodeHello(clean));
  }
  void fetchMyClaims();
  scheduleRender();
  userDialog.close("saved");
});
async function refreshBookmarks() {
  try {
    const res = await fetch("/api/bookmarks");
    if (!res.ok) return;
    const list = await res.json();
    recentBookmarksEl.textContent = "";
    for (const bm of list) {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = `#${bm.tag}`;
      a.textContent = `#${bm.tag}`;
      const visits = document.createElement("span");
      visits.className = "hint";
      visits.textContent = `${bm.visits}\xD7`;
      li.append(a, visits);
      recentBookmarksEl.appendChild(li);
    }
  } catch {
  }
}
async function applyHashLocation(rawHash) {
  const trimmed = rawHash.trim();
  if ((trimmed === "" || trimmed === "#") && authState.starterBounds) {
    const sb = authState.starterBounds;
    if (sb.tag) {
      state.activeTag = sb.tag;
      state.bookmarkCenter = { x: sb.centerX, y: sb.centerY };
      centerCameraOn(sb.centerX, sb.centerY, true);
      return;
    }
    state.activeTag = "origin";
    state.bookmarkCenter = { x: sb.centerX, y: sb.centerY };
    centerCameraOn(sb.centerX, sb.centerY, true);
    return;
  }
  const parsed = parseHashTarget(rawHash);
  if (!parsed) {
    showToast("Invalid URL coordinate or bookmark");
    return;
  }
  if (parsed.tag) {
    state.activeTag = parsed.tag;
    state.bookmarkCenter = { x: parsed.x, y: parsed.y };
    centerCameraOn(parsed.x, parsed.y, true);
    try {
      await fetch(`/api/bookmark?tag=${encodeURIComponent(parsed.tag)}&visit=1`);
      void refreshBookmarks();
    } catch {
    }
  } else {
    state.activeTag = parsed.isOrigin ? "origin" : "";
    state.bookmarkCenter = parsed.isOrigin ? { x: 0n, y: 0n } : null;
    centerCameraOn(parsed.x, parsed.y, true);
  }
}
window.addEventListener("hashchange", () => {
  void applyHashLocation(window.location.hash);
});
var bookmarksPanel = document.querySelector(".bookmarks-panel");
bookmarksPanel?.addEventListener("click", (e) => {
  if (!(e.target instanceof Element)) return;
  const link = e.target.closest('a[href^="#"]');
  if (!link) return;
  const href = link.getAttribute("href") || "";
  if (window.location.hash === href || href === "#" && window.location.hash === "") {
    e.preventDefault();
    void applyHashLocation(href);
  }
});
function currentLocationHash() {
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  if (isNearActiveBookmark(centerX, centerY)) {
    return state.activeTag === "origin" ? "#@0,0" : `#${state.activeTag}`;
  }
  return `#@${centerX},${centerY}`;
}
byId("btn-copy-link").addEventListener("click", async () => {
  const hash = currentLocationHash();
  const url = `${window.location.origin}/${hash}`;
  try {
    await navigator.clipboard.writeText(url);
    showToast(`Copied ${hash}`);
  } catch {
    window.location.hash = hash;
    showToast(`Updated URL to ${hash}`);
  }
});
inputHashtag.addEventListener("input", () => {
  jumpError.hidden = true;
  inputJumpX.removeAttribute("aria-invalid");
  inputJumpY.removeAttribute("aria-invalid");
  const bm = hashBookmark(inputHashtag.value);
  if (!bm) {
    hashtagPreview.textContent = "Type a hashtag to preview its hashed 64-bit (X, Y) coordinates.";
    return;
  }
  hashtagPreview.textContent = `#${bm.tag} \u2192 (${bm.x}, ${bm.y})`;
  inputJumpX.value = bm.x.toString();
  inputJumpY.value = bm.y.toString();
});
for (const el of [inputJumpX, inputJumpY]) {
  el.addEventListener("input", () => {
    jumpError.hidden = true;
    el.removeAttribute("aria-invalid");
  });
}
byId("btn-jump-origin").addEventListener("click", () => {
  navigateToHash("#@0,0");
  jumpDialog.close("origin");
});
function navigateToHash(targetHash) {
  if (window.location.hash === targetHash) {
    void applyHashLocation(targetHash);
    return;
  }
  window.location.hash = targetHash;
}
jumpForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const rawTag = inputHashtag.value.trim();
  const bm = hashBookmark(rawTag);
  if (bm && (!inputJumpX.value.trim() || inputJumpX.value.trim() === bm.x.toString())) {
    navigateToHash(`#${bm.tag}`);
    jumpDialog.close("tag");
    return;
  }
  const xs = inputJumpX.value.trim();
  const ys = inputJumpY.value.trim();
  if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) {
    jumpError.textContent = "Enter valid 64-bit signed integers for X and Y, or enter a hashtag.";
    jumpError.hidden = false;
    if (!/^-?\d+$/.test(xs)) inputJumpX.setAttribute("aria-invalid", "true");
    if (!/^-?\d+$/.test(ys)) inputJumpY.setAttribute("aria-invalid", "true");
    return;
  }
  const x = clampWorld(BigInt(xs));
  const y = clampWorld(BigInt(ys));
  navigateToHash(`#@${x},${y}`);
  jumpDialog.close("coords");
});
function populateExportViewport() {
  inputExpX.value = state.camX.toString();
  inputExpY.value = state.camY.toString();
  inputExpW.value = String(Math.min(MAX_EXPORT_W, state.viewW));
  inputExpH.value = String(Math.min(MAX_EXPORT_H, state.viewH));
  exportError.hidden = true;
}
function populateExportFromClaim() {
  if (!ownedClaim) return false;
  inputExpX.value = ownedClaim.minX.toString();
  inputExpY.value = ownedClaim.minY.toString();
  inputExpW.value = String(Math.min(MAX_EXPORT_W, ownedClaim.width));
  inputExpH.value = String(Math.min(MAX_EXPORT_H, ownedClaim.height));
  exportError.hidden = true;
  return true;
}
function openExportWithBounds(x, y, w, h) {
  inputExpX.value = x.toString();
  inputExpY.value = y.toString();
  inputExpW.value = String(w);
  inputExpH.value = String(h);
  exportError.hidden = true;
  exportDialog.showModal();
  void loadExportPreview();
}
byId("btn-export-open").addEventListener("click", () => {
  if (state.selection) {
    inputExpX.value = state.selection.x.toString();
    inputExpY.value = state.selection.y.toString();
    inputExpW.value = String(Math.min(MAX_EXPORT_W, state.selection.w));
    inputExpH.value = String(Math.min(MAX_EXPORT_H, state.selection.h));
    exportError.hidden = true;
  } else if (!inputExpW.value) {
    populateExportViewport();
  } else {
    inputExpX.value = state.camX.toString();
    inputExpY.value = state.camY.toString();
  }
});
byId("btn-exp-viewport").addEventListener("click", populateExportViewport);
btnExpClaim.addEventListener("click", async () => {
  if (!ownedClaim) {
    await fetchMyClaims();
  }
  if (!populateExportFromClaim()) {
    if (authState.authEnabled && !authState.authenticated) {
      exportError.textContent = "Sign in with Twitch and claim an area to export your claim.";
      exportError.hidden = false;
      showToast("Sign in with Twitch to export your claim");
    } else {
      exportError.textContent = "You do not have a personal claim yet. Open Claims to claim an area first.";
      exportError.hidden = false;
      showToast("No personal claim yet \u2014 claim an area first");
    }
    return;
  }
  void loadExportPreview();
});
byId("btn-exp-720").addEventListener("click", () => {
  const cx = state.camX + BigInt(Math.floor(state.viewW / 2)) - 640n;
  const cy = state.camY + BigInt(Math.floor(state.viewH / 2)) - 360n;
  inputExpX.value = clampWorld(cx).toString();
  inputExpY.value = clampWorld(cy).toString();
  inputExpW.value = "1280";
  inputExpH.value = "720";
});
byId("btn-exp-1080").addEventListener("click", () => {
  const cx = state.camX + BigInt(Math.floor(state.viewW / 2)) - 960n;
  const cy = state.camY + BigInt(Math.floor(state.viewH / 2)) - 540n;
  inputExpX.value = clampWorld(cx).toString();
  inputExpY.value = clampWorld(cy).toString();
  inputExpW.value = "1920";
  inputExpH.value = "1080";
});
byId("btn-exp-select").addEventListener("click", () => {
  state.afterSelectAction = "export";
  exportDialog.close("select");
  selectTool("select");
  showToast("Drag across the canvas to select an export area");
});
function validateExportInputs() {
  const xs = inputExpX.value.trim();
  const ys = inputExpY.value.trim();
  const w = Number(inputExpW.value.trim());
  const h = Number(inputExpH.value.trim());
  for (const el of [inputExpX, inputExpY, inputExpW, inputExpH]) {
    el.removeAttribute("aria-invalid");
  }
  if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) {
    exportError.textContent = "X and Y must be signed 64-bit integers.";
    exportError.hidden = false;
    return null;
  }
  if (!Number.isInteger(w) || w < 1 || w > MAX_EXPORT_W) {
    inputExpW.setAttribute("aria-invalid", "true");
    exportError.textContent = `Width must be between 1 and ${MAX_EXPORT_W}.`;
    exportError.hidden = false;
    return null;
  }
  if (!Number.isInteger(h) || h < 1 || h > MAX_EXPORT_H) {
    inputExpH.setAttribute("aria-invalid", "true");
    exportError.textContent = `Height must be between 1 and ${MAX_EXPORT_H}.`;
    exportError.hidden = false;
    return null;
  }
  exportError.hidden = true;
  return { x: BigInt(xs), y: BigInt(ys), w, h };
}
async function loadExportPreview() {
  const params = validateExportInputs();
  if (!params) return;
  const url = `/api/export?x=${params.x}&y=${params.y}&w=${params.w}&h=${params.h}&inline=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      exportError.textContent = data.error || "Preview failed";
      exportError.hidden = false;
      return;
    }
    const blob = await res.blob();
    if (exportPreviewURL) URL.revokeObjectURL(exportPreviewURL);
    exportPreviewURL = URL.createObjectURL(blob);
    exportPreviewImg.src = exportPreviewURL;
    exportPreviewImg.hidden = false;
    exportPlaceholder.hidden = true;
  } catch {
    exportError.textContent = "Preview request failed";
    exportError.hidden = false;
  }
}
byId("btn-exp-preview").addEventListener("click", () => {
  void loadExportPreview();
});
exportForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const params = validateExportInputs();
  if (!params) return;
  const matchesOwnedClaim = ownedClaim !== null && params.x === ownedClaim.minX && params.y === ownedClaim.minY && params.w === ownedClaim.width && params.h === ownedClaim.height;
  let url = `/api/export?x=${params.x}&y=${params.y}&w=${params.w}&h=${params.h}`;
  let downloadName = `pixelparty_${params.x}_${params.y}_${params.w}x${params.h}.png`;
  if (matchesOwnedClaim && ownedClaim) {
    const safeOwner = ownedClaim.owner.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "claim";
    url = `/api/export?claim=${encodeURIComponent(ownedClaim.owner)}`;
    downloadName = `pixelparty_claim_${safeOwner}.png`;
  }
  const a = document.createElement("a");
  a.href = url;
  a.download = downloadName;
  document.body.appendChild(a);
  a.click();
  a.remove();
});
var copyTimers = /* @__PURE__ */ new WeakMap();
var lastCopyLiveMsg = "";
function reportCopyOutcome(button, ok) {
  const tip = button.nextElementSibling;
  if (!(tip instanceof HTMLElement)) return;
  const prevTimer = copyTimers.get(button);
  if (prevTimer !== void 0) clearTimeout(prevTimer);
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");
  let msg = ok ? "Copied" : "Copy failed";
  if (msg === lastCopyLiveMsg) msg += "\xA0";
  lastCopyLiveMsg = msg;
  tip.textContent = "";
  void button.offsetWidth;
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  requestAnimationFrame(() => {
    tip.textContent = msg;
  });
  copyTimers.set(
    button,
    setTimeout(() => {
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      tip.textContent = "";
    }, 2e3)
  );
}
function legacyCopy(text) {
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
  }
}
async function copyFromCommand(button, target) {
  const text = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target.value : target.innerText.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopyOutcome(button, true);
  } catch {
    if (legacyCopy(text)) {
      reportCopyOutcome(button, true);
    } else {
      reportCopyOutcome(button, false);
    }
  }
}
function initCopyCommandHandler() {
  if ("CommandEvent" in window) {
    document.addEventListener(
      "command",
      (event) => {
        const ce = event;
        if (!ce.command?.startsWith("--copy")) return;
        if (ce.source instanceof HTMLButtonElement && ce.target instanceof HTMLElement) {
          void copyFromCommand(ce.source, ce.target);
        }
      },
      true
    );
    return;
  }
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button[command^="--copy"]');
    if (!button) return;
    const targetId = button.getAttribute("commandfor");
    if (!targetId) return;
    const target = document.getElementById(targetId);
    if (target) {
      void copyFromCommand(button, target);
    }
  });
}
function populateOverlayFromViewport() {
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  if (isNearActiveBookmark(centerX, centerY)) {
    inputOvTarget.value = state.activeTag === "origin" ? "#origin" : `#${state.activeTag}`;
  } else {
    inputOvTarget.value = `${centerX},${centerY}`;
  }
  inputOvW.value = String(Math.min(MAX_EXPORT_W, state.viewW));
  inputOvH.value = String(Math.min(MAX_EXPORT_H, state.viewH));
  inputOvAnchor.value = "center";
  refreshOverlayURL();
}
function populateOverlayFromSelection() {
  const sel = state.selection;
  if (!sel) return false;
  inputOvTarget.value = `${sel.x},${sel.y}`;
  inputOvW.value = String(Math.min(MAX_EXPORT_W, sel.w));
  inputOvH.value = String(Math.min(MAX_EXPORT_H, sel.h));
  inputOvAnchor.value = "tl";
  refreshOverlayURL();
  return true;
}
function findKnownClaimByOwner(owner) {
  const key = normalizeUserKey(owner);
  if (!key) return null;
  if (ownedClaim && ownedClaim.ownerKey === key) return ownedClaim;
  for (const cl of collabClaims) {
    if (cl.ownerKey === key) return cl;
  }
  for (const cl of visibleClaims) {
    if (cl.ownerKey === key) return cl;
  }
  return null;
}
function populateOverlayFromClaim() {
  if (ownedClaim) {
    inputOvTarget.value = `claim:${ownedClaim.owner}`;
    inputOvW.value = String(Math.min(MAX_EXPORT_W, ownedClaim.width));
    inputOvH.value = String(Math.min(MAX_EXPORT_H, ownedClaim.height));
    inputOvAnchor.value = "tl";
    refreshOverlayURL();
    return true;
  }
  const owner = effectiveClaimUser().trim();
  inputOvTarget.value = owner ? `claim:${owner}` : "claim";
  inputOvW.value = String(MAX_CLAIM_W);
  inputOvH.value = String(MAX_CLAIM_H);
  inputOvAnchor.value = "tl";
  refreshOverlayURL();
  return false;
}
function openOverlayFromSelection() {
  if (!populateOverlayFromSelection()) return;
  overlayDialog.showModal();
}
function refreshOverlayURL() {
  const target = inputOvTarget.value.trim();
  const w = Number(inputOvW.value.trim());
  const h = Number(inputOvH.value.trim());
  inputOvTarget.removeAttribute("aria-invalid");
  inputOvW.removeAttribute("aria-invalid");
  inputOvH.removeAttribute("aria-invalid");
  if (!target) {
    inputOvTarget.setAttribute("aria-invalid", "true");
    overlayError.textContent = "Enter a #hashtag, 64-bit x,y coordinate, or claim:username.";
    overlayError.hidden = false;
    overlayDimsHint.textContent = "";
    return;
  }
  if (!Number.isInteger(w) || w < 1 || w > MAX_EXPORT_W) {
    inputOvW.setAttribute("aria-invalid", "true");
    overlayError.textContent = `Width must be between 1 and ${MAX_EXPORT_W}.`;
    overlayError.hidden = false;
    overlayDimsHint.textContent = "";
    return;
  }
  if (!Number.isInteger(h) || h < 1 || h > MAX_EXPORT_H) {
    inputOvH.setAttribute("aria-invalid", "true");
    overlayError.textContent = `Height must be between 1 and ${MAX_EXPORT_H}.`;
    overlayError.hidden = false;
    overlayDimsHint.textContent = "";
    return;
  }
  overlayError.hidden = true;
  const anchor = inputOvAnchor.value === "tl" ? "tl" : "center";
  const bg = optOvTrans.checked ? "transparent" : "#ffffff";
  const fit = inputOvFit.value || "contain";
  const cursors = optOvCursors.checked;
  const hud = optOvHud.checked;
  const claimTarget = parseClaimTarget(target);
  if (claimTarget) {
    const resolvedOwner = claimTarget.owner || effectiveClaimUser().trim();
    const matched = resolvedOwner ? findKnownClaimByOwner(resolvedOwner) : null;
    const useExactClaimBounds = anchor === "tl" && (matched ? w === matched.width && h === matched.height : w === MAX_CLAIM_W && h === MAX_CLAIM_H);
    const built2 = buildOverlayURL(
      window.location.origin,
      useExactClaimBounds ? {
        target: resolvedOwner ? `claim:${resolvedOwner}` : "claim",
        bg,
        fit,
        cursors,
        hud
      } : {
        target: resolvedOwner ? `claim:${resolvedOwner}` : "claim",
        viewW: w,
        viewH: h,
        bg,
        fit,
        anchor,
        cursors,
        hud
      }
    );
    inputOvUrl.value = built2;
    btnOvOpen.href = built2;
    if (matched) {
      try {
        const u = new URL(built2);
        const parsed = parseOverlayURL(u.pathname, u.search, u.hash);
        const resolved = applyClaimBoundsToSpec(parsed, matched);
        const endX = resolved.camX + BigInt(resolved.viewW - 1);
        const endY = resolved.camY + BigInt(resolved.viewH - 1);
        let hintText = `Claim (${matched.owner}): (${resolved.camX}, ${resolved.camY}) \u2192 (${endX}, ${endY}) \xB7 ${resolved.viewW}\xD7${resolved.viewH} \xB7 auto-tracks updates`;
        if (resolved.viewW < 400 && resolved.viewH < 300) {
          const mult = Math.max(1, Math.min(8, Math.floor(Math.min(1280 / resolved.viewW, 720 / resolved.viewH))));
          if (mult > 1) {
            hintText += ` \xB7 OBS ${mult}\xD7: ${resolved.viewW * mult}\xD7${resolved.viewH * mult}`;
          }
        }
        overlayDimsHint.textContent = hintText;
      } catch {
        overlayDimsHint.textContent = "";
      }
    } else {
      overlayDimsHint.textContent = `Personal claim (${resolvedOwner || "current user"}) \xB7 no claim found yet \u2014 will auto-appear once claimed`;
    }
    return;
  }
  const built = buildOverlayURL(window.location.origin, {
    target,
    viewW: w,
    viewH: h,
    bg,
    fit,
    anchor,
    cursors,
    hud
  });
  inputOvUrl.value = built;
  btnOvOpen.href = built;
  try {
    const u = new URL(built);
    const parsed = parseOverlayURL(u.pathname, u.search, u.hash);
    const endX = parsed.camX + BigInt(parsed.viewW - 1);
    const endY = parsed.camY + BigInt(parsed.viewH - 1);
    let hintText = `Live rect: (${parsed.camX}, ${parsed.camY}) \u2192 (${endX}, ${endY}) \xB7 ${parsed.viewW}\xD7${parsed.viewH}`;
    if (parsed.viewW < 400 && parsed.viewH < 300) {
      const mult = Math.max(1, Math.min(8, Math.floor(Math.min(1280 / parsed.viewW, 720 / parsed.viewH))));
      if (mult > 1) {
        hintText += ` \xB7 OBS ${mult}\xD7: ${parsed.viewW * mult}\xD7${parsed.viewH * mult}`;
      }
    }
    overlayDimsHint.textContent = hintText;
  } catch {
    overlayDimsHint.textContent = "";
  }
}
byId("btn-overlay-open").addEventListener("click", () => {
  if (!populateOverlayFromSelection()) {
    populateOverlayFromViewport();
  }
});
byId("btn-ov-viewport").addEventListener("click", populateOverlayFromViewport);
byId("btn-ov-selection").addEventListener("click", () => {
  if (!populateOverlayFromSelection()) {
    showToast("Draw a marquee selection first");
  }
});
byId("btn-ov-claim").addEventListener("click", async () => {
  if (!ownedClaim) {
    await fetchMyClaims();
  }
  if (!populateOverlayFromClaim()) {
    showToast("No personal claim yet \u2014 URL will auto-track once you claim an area");
  }
});
byId("btn-ov-select").addEventListener("click", () => {
  state.afterSelectAction = "overlay";
  overlayDialog.close("select");
  selectTool("select");
  showToast("Drag any rectangle on the canvas to create a live overlay URL");
});
byId("btn-ov-800").addEventListener("click", () => {
  inputOvW.value = "800";
  inputOvH.value = "600";
  refreshOverlayURL();
});
byId("btn-ov-720").addEventListener("click", () => {
  inputOvW.value = "1280";
  inputOvH.value = "720";
  refreshOverlayURL();
});
byId("btn-ov-1080").addEventListener("click", () => {
  inputOvW.value = "1920";
  inputOvH.value = "1080";
  refreshOverlayURL();
});
for (const el of [inputOvTarget, inputOvW, inputOvH, inputOvFit, inputOvAnchor, optOvTrans, optOvCursors, optOvHud]) {
  el.addEventListener("input", refreshOverlayURL);
  el.addEventListener("change", refreshOverlayURL);
}
overlayForm.addEventListener("submit", (e) => {
  e.preventDefault();
  refreshOverlayURL();
});
function claimAuthHeaders() {
  if (authState.authEnabled) {
    return {};
  }
  return { "X-PixelParty-User": state.username };
}
function claimHeaders() {
  return {
    ...claimAuthHeaders(),
    "Content-Type": "application/json"
  };
}
function scheduleVisibleClaimsFetch() {
  if (visibleClaimsFetchTimer !== null) clearTimeout(visibleClaimsFetchTimer);
  visibleClaimsFetchTimer = setTimeout(() => {
    visibleClaimsFetchTimer = null;
    void fetchVisibleClaims();
  }, 150);
}
async function fetchVisibleClaims() {
  try {
    const b = computeEditBounds(state.camX, state.camY, state.viewW, state.viewH);
    const res = await fetch(`/api/claims?minX=${b.minX}&minY=${b.minY}&maxX=${b.maxX}&maxY=${b.maxY}`);
    if (!res.ok) return;
    const list = await res.json();
    visibleClaims = list.map(parseClaimDTO);
    scheduleRender();
  } catch {
  }
}
async function fetchMyClaims() {
  if (authState.authEnabled && !authState.authenticated) {
    ownedClaim = null;
    collabClaims = [];
    renderClaimsModal();
    return;
  }
  try {
    const res = await fetch(`/api/claims?mine=1`, {
      headers: claimAuthHeaders()
    });
    if (!res.ok) return;
    const data = await res.json();
    ownedClaim = data.owned ? parseClaimDTO(data.owned) : null;
    collabClaims = (data.collaborating ?? []).map(parseClaimDTO);
    renderClaimsModal();
  } catch {
  }
}
function jumpToClaim(cl) {
  const [cx, cy] = claimCenter(cl);
  state.activeTag = "";
  state.bookmarkCenter = null;
  if (!optShowClaims.checked) {
    optShowClaims.checked = true;
    localStorage.setItem("pixelparty_show_claims", "1");
  }
  history.replaceState(null, "", `#@${cx},${cy}`);
  centerCameraOn(cx, cy, true);
  void fetchVisibleClaims();
  showToast(`Jumped to ${cl.owner}'s claim (${cl.width}\xD7${cl.height})`);
}
function setClaimsError(msg) {
  if (!msg) {
    claimsError.hidden = true;
    claimsError.textContent = "";
    return;
  }
  claimsError.textContent = msg;
  claimsError.hidden = false;
}
async function setClaimPublicEdit(claimId, publicEdit) {
  setClaimsError("");
  try {
    const res = await fetch(`/api/claims/${claimId}`, {
      method: "PATCH",
      headers: claimHeaders(),
      body: JSON.stringify({ publicEdit })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setClaimsError(data.error || "Failed to update public editing");
      return false;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    return true;
  } catch {
    setClaimsError("Request failed");
    return false;
  }
}
async function mutateClaimMember(claimId, username, role) {
  setClaimsError("");
  try {
    const res = await fetch(`/api/claims/${claimId}/members`, {
      method: "PUT",
      headers: claimHeaders(),
      body: JSON.stringify({ username, role })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setClaimsError(data.error || "Failed to update collaborator");
      return false;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    return true;
  } catch {
    setClaimsError("Request failed");
    return false;
  }
}
async function removeClaimMember(claimId, username) {
  setClaimsError("");
  try {
    const res = await fetch(`/api/claims/${claimId}/members/${encodeURIComponent(username)}`, {
      method: "DELETE",
      headers: claimAuthHeaders()
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setClaimsError(data.error || "Failed to remove collaborator");
      return false;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    return true;
  } catch {
    setClaimsError("Request failed");
    return false;
  }
}
function makeRoleBadge(role) {
  const span = document.createElement("span");
  span.className = `claim-role-badge role-${role}`;
  span.textContent = role;
  return span;
}
function renderClaimsModal() {
  claimDeleteConfirmRow.hidden = true;
  if (authState.authEnabled && !authState.authenticated) {
    claimsAuthNotice.hidden = false;
    claimCreateCard.hidden = true;
    myClaimOwned.hidden = true;
    collabClaimsSection.hidden = true;
    return;
  }
  claimsAuthNotice.hidden = true;
  claimCreateCard.hidden = false;
  const claimUser = effectiveClaimUser();
  const vp = viewportClaimBounds(state.camX, state.camY, state.viewW, state.viewH);
  claimVpPreview.textContent = `(${vp.minX}, ${vp.minY}) \u2192 (${vp.maxX}, ${vp.maxY}) \xB7 ${vp.width}\xD7${vp.height} centered on viewport`;
  const overlap = findOverlappingOtherClaim(
    visibleClaims,
    vp.minX,
    vp.minY,
    vp.maxX,
    vp.maxY,
    claimUser
  );
  const starter = authState.starterBounds;
  const starterLabel = starter?.tag ? `#${starter.tag}` : "the";
  const starterVpOverlap = starter ? boundsOverlap(vp.minX, vp.minY, vp.maxX, vp.maxY, starter) : false;
  if (starterVpOverlap) {
    claimOverlapWarning.textContent = `Overlaps the public ${starterLabel} starter area \u2014 pan outside to claim.`;
    claimOverlapWarning.hidden = false;
    btnClaimViewport.disabled = true;
  } else if (overlap) {
    claimOverlapWarning.textContent = `Overlaps ${overlap.owner}'s claim \u2014 pan to an unclaimed spot to claim here.`;
    claimOverlapWarning.hidden = false;
    btnClaimViewport.disabled = false;
  } else {
    claimOverlapWarning.hidden = true;
    claimOverlapWarning.textContent = "";
    btnClaimViewport.disabled = false;
  }
  if (ownedClaim) {
    const collabWarn = ownedClaim.members.length > 0 ? ` and remove ${ownedClaim.members.length} collaborator${ownedClaim.members.length === 1 ? "" : "s"}` : "";
    claimOverwriteWarning.textContent = `Warning: You already own a claim at (${ownedClaim.minX}, ${ownedClaim.minY}) \u2192 (${ownedClaim.maxX}, ${ownedClaim.maxY}). Claiming a new area will overwrite your existing claim and release its protection${collabWarn}.`;
    claimOverwriteWarning.hidden = false;
    btnClaimViewport.textContent = `Overwrite Claim Here (${MAX_CLAIM_W}\xD7${MAX_CLAIM_H})`;
    btnClaimCreate.textContent = "Overwrite with Selection";
    if (pendingClaimAction) {
      claimOverwriteConfirmText.textContent = `Overwrite your claim at (${ownedClaim.minX}, ${ownedClaim.minY}) \u2192 (${ownedClaim.maxX}, ${ownedClaim.maxY}) with (${pendingClaimAction.minX}, ${pendingClaimAction.minY}) \u2192 (${pendingClaimAction.maxX}, ${pendingClaimAction.maxY})?`;
      claimOverwriteConfirmRow.hidden = false;
    } else {
      claimOverwriteConfirmRow.hidden = true;
      claimOverwriteConfirmText.textContent = "";
    }
  } else {
    pendingClaimAction = null;
    claimOverwriteWarning.hidden = true;
    claimOverwriteWarning.textContent = "";
    claimOverwriteConfirmRow.hidden = true;
    claimOverwriteConfirmText.textContent = "";
    btnClaimViewport.textContent = `Claim Here (${MAX_CLAIM_W}\xD7${MAX_CLAIM_H})`;
    btnClaimCreate.textContent = "Claim Selection";
  }
  const sel = state.selection;
  if (!sel) {
    claimSelPreview.textContent = "Drag a rectangle on the canvas with Select (S) first.";
    btnClaimCreate.disabled = true;
  } else {
    const maxX = sel.x + BigInt(sel.w - 1);
    const maxY = sel.y + BigInt(sel.h - 1);
    const tooBig = sel.w > MAX_CLAIM_W || sel.h > MAX_CLAIM_H;
    const starterSelOverlap = starter ? boundsOverlap(sel.x, sel.y, maxX, maxY, starter) : false;
    if (tooBig) {
      claimSelPreview.textContent = `Selected ${sel.w}\xD7${sel.h} exceeds ${MAX_CLAIM_W}\xD7${MAX_CLAIM_H} maximum.`;
      btnClaimCreate.disabled = true;
    } else if (starterSelOverlap) {
      claimSelPreview.textContent = `Selection overlaps the public ${starterLabel} starter area and cannot be claimed.`;
      btnClaimCreate.disabled = true;
    } else {
      claimSelPreview.textContent = `Ready to claim ${sel.w}\xD7${sel.h} at (${sel.x}, ${sel.y}) \u2192 (${maxX}, ${maxY})`;
      btnClaimCreate.disabled = false;
    }
  }
  if (ownedClaim) {
    myClaimOwned.hidden = false;
    myClaimSize.textContent = `${ownedClaim.width}\xD7${ownedClaim.height} px`;
    myClaimBounds.textContent = `(${ownedClaim.minX}, ${ownedClaim.minY}) \u2192 (${ownedClaim.maxX}, ${ownedClaim.maxY})`;
    optClaimPublicEdit.checked = ownedClaim.publicEdit;
    claimMembersList.textContent = "";
    if (ownedClaim.members.length === 0) {
      const li = document.createElement("li");
      li.className = "hint";
      li.textContent = "No collaborators added yet.";
      claimMembersList.appendChild(li);
    } else {
      for (const m of ownedClaim.members) {
        const li = document.createElement("li");
        li.className = "claim-member-row";
        const row = document.createElement("div");
        row.className = "claim-member-row-inline";
        const info = document.createElement("span");
        info.className = "claim-member-info";
        const nameEl = document.createElement("strong");
        nameEl.textContent = m.username;
        info.append(nameEl, makeRoleBadge(m.role));
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "ghost-btn";
        rmBtn.textContent = "Remove";
        rmBtn.setAttribute("aria-label", `Remove ${m.username} from claim`);
        const cid = ownedClaim.id;
        rmBtn.addEventListener("click", () => {
          void removeClaimMember(cid, m.username);
        });
        row.append(info, rmBtn);
        li.appendChild(row);
        claimMembersList.appendChild(li);
      }
    }
  } else {
    myClaimOwned.hidden = true;
  }
  collabClaimsList.textContent = "";
  if (collabClaims.length === 0) {
    collabClaimsSection.hidden = true;
  } else {
    collabClaimsSection.hidden = false;
    for (const cl of collabClaims) {
      const myRole = claimRoleForUser(cl, claimUser);
      const li = document.createElement("li");
      li.className = "collab-claim-item";
      const top = document.createElement("div");
      top.className = "claim-member-row-inline";
      const titleSpan = document.createElement("span");
      titleSpan.className = "claim-member-info";
      const ownerStrong = document.createElement("strong");
      ownerStrong.textContent = cl.owner;
      const sizeHint = document.createElement("span");
      sizeHint.className = "hint mono-readout";
      sizeHint.textContent = `${cl.width}\xD7${cl.height}`;
      titleSpan.append(ownerStrong, makeRoleBadge(myRole));
      if (cl.publicEdit) {
        titleSpan.appendChild(makeRoleBadge("open"));
      }
      titleSpan.appendChild(sizeHint);
      const btns = document.createElement("div");
      btns.className = "claim-actions-row";
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "ghost-btn";
      jumpBtn.textContent = "Jump";
      jumpBtn.setAttribute("aria-label", `Jump to ${cl.owner}'s claim`);
      jumpBtn.addEventListener("click", () => {
        claimsDialog.close();
        jumpToClaim(cl);
      });
      const leaveBtn = document.createElement("button");
      leaveBtn.type = "button";
      leaveBtn.className = "danger-btn";
      leaveBtn.textContent = "Leave";
      leaveBtn.setAttribute("aria-label", `Leave ${cl.owner}'s claim`);
      leaveBtn.addEventListener("click", () => {
        void removeClaimMember(cl.id, claimUser);
      });
      btns.append(jumpBtn, leaveBtn);
      top.append(titleSpan, btns);
      li.appendChild(top);
      if (myRole === "admin") {
        const pubLabel = document.createElement("label");
        pubLabel.className = "claim-public-toggle";
        const pubCheck = document.createElement("input");
        pubCheck.type = "checkbox";
        pubCheck.checked = cl.publicEdit;
        pubCheck.addEventListener("change", async () => {
          const desired = pubCheck.checked;
          pubCheck.disabled = true;
          const ok = await setClaimPublicEdit(cl.id, desired);
          pubCheck.disabled = false;
          if (!ok) {
            pubCheck.checked = !desired;
            return;
          }
          showToast(
            desired ? authState.authEnabled ? `Any signed-in Twitch user can now edit ${cl.owner}'s claim` : `Anyone can now edit ${cl.owner}'s claim` : `${cl.owner}'s claim restricted to collaborators`
          );
        });
        const pubText = document.createElement("span");
        pubText.textContent = authState.authEnabled ? "Allow any signed-in Twitch user to edit this area" : "Allow anyone to edit this area";
        pubLabel.append(pubCheck, pubText);
        li.appendChild(pubLabel);
        const subForm = document.createElement("form");
        subForm.className = "chat-form";
        const subInput = document.createElement("input");
        subInput.type = "text";
        subInput.maxLength = 25;
        subInput.required = true;
        subInput.placeholder = "Add editor username...";
        subInput.setAttribute("aria-label", `Add editor to ${cl.owner}'s claim`);
        const subBtn = document.createElement("button");
        subBtn.type = "submit";
        subBtn.className = "ghost-btn";
        subBtn.textContent = "Add Editor";
        subForm.append(subInput, subBtn);
        subForm.addEventListener("submit", (e) => {
          e.preventDefault();
          const u = subInput.value.trim();
          if (!u) return;
          void mutateClaimMember(cl.id, u, "editor").then((ok) => {
            if (ok) {
              subInput.value = "";
              showToast(`Granted editor on ${cl.owner}'s claim`);
            }
          });
        });
        li.appendChild(subForm);
        const editors = cl.members.filter((m) => m.role === "editor");
        for (const ed of editors) {
          const erow = document.createElement("div");
          erow.className = "claim-member-row-inline";
          const einfo = document.createElement("span");
          einfo.className = "claim-member-info";
          einfo.textContent = ed.username;
          einfo.appendChild(makeRoleBadge(ed.role));
          const erm = document.createElement("button");
          erm.type = "button";
          erm.className = "ghost-btn";
          erm.textContent = "Remove";
          erm.setAttribute("aria-label", `Remove editor ${ed.username} from ${cl.owner}'s claim`);
          erm.addEventListener("click", () => {
            void removeClaimMember(cl.id, ed.username);
          });
          erow.append(einfo, erm);
          li.appendChild(erow);
        }
      }
      collabClaimsList.appendChild(li);
    }
  }
}
function prepareClaimsModal() {
  pendingClaimAction = null;
  setClaimsError("");
  renderClaimsModal();
  void fetchMyClaims();
}
function openClaimsModal() {
  prepareClaimsModal();
  claimsDialog.showModal();
}
byId("btn-claims-open").addEventListener("click", prepareClaimsModal);
byId("btn-claims-manage").addEventListener("click", prepareClaimsModal);
claimsDialog.addEventListener("close", () => {
  pendingClaimAction = null;
});
btnClaimSelect.addEventListener("click", () => {
  state.afterSelectAction = "claim";
  claimsDialog.close("select");
  selectTool("select");
  showToast(`Drag up to ${MAX_CLAIM_W}\xD7${MAX_CLAIM_H} to claim`);
});
function requestCreateClaim(minX, minY, maxX, maxY, clearSel) {
  setClaimsError("");
  if (ownedClaim !== null) {
    pendingClaimAction = { minX, minY, maxX, maxY, clearSel };
    renderClaimsModal();
    btnClaimOverwriteConfirm.focus();
    return;
  }
  void submitCreateClaim(minX, minY, maxX, maxY, clearSel, false);
}
async function submitCreateClaim(minX, minY, maxX, maxY, clearSel, replace) {
  setClaimsError("");
  btnClaimViewport.disabled = true;
  btnClaimCreate.disabled = true;
  btnClaimOverwriteConfirm.disabled = true;
  try {
    const res = await fetch("/api/claims", {
      method: "POST",
      headers: claimHeaders(),
      body: JSON.stringify({
        minX: minX.toString(),
        minY: minY.toString(),
        maxX: maxX.toString(),
        maxY: maxY.toString(),
        replace
      })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const msg = data.error || "Failed to create claim";
      if (!replace && res.status === 409) {
        await fetchMyClaims();
        if (ownedClaim !== null && /already owns?/i.test(msg)) {
          pendingClaimAction = { minX, minY, maxX, maxY, clearSel };
          btnClaimOverwriteConfirm.focus();
          return;
        }
      }
      setClaimsError(msg);
      return;
    }
    pendingClaimAction = null;
    if (clearSel) {
      state.selection = null;
      updateClipboardUI();
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    showToast(replace ? "Claim overwritten" : "Claim created");
  } catch {
    setClaimsError("Create claim request failed");
  } finally {
    btnClaimViewport.disabled = false;
    btnClaimOverwriteConfirm.disabled = false;
    renderClaimsModal();
  }
}
btnClaimViewport.addEventListener("click", () => {
  const vp = viewportClaimBounds(state.camX, state.camY, state.viewW, state.viewH);
  requestCreateClaim(vp.minX, vp.minY, vp.maxX, vp.maxY, false);
});
btnClaimCreate.addEventListener("click", () => {
  const sel = state.selection;
  if (!sel) return;
  requestCreateClaim(
    sel.x,
    sel.y,
    sel.x + BigInt(sel.w - 1),
    sel.y + BigInt(sel.h - 1),
    true
  );
});
btnClaimOverwriteConfirm.addEventListener("click", () => {
  if (!pendingClaimAction) return;
  const p = pendingClaimAction;
  void submitCreateClaim(p.minX, p.minY, p.maxX, p.maxY, p.clearSel, true);
});
btnClaimOverwriteCancel.addEventListener("click", () => {
  pendingClaimAction = null;
  renderClaimsModal();
});
btnClaimJump.addEventListener("click", () => {
  if (!ownedClaim) return;
  claimsDialog.close();
  jumpToClaim(ownedClaim);
});
btnClaimExport.addEventListener("click", () => {
  if (!ownedClaim) return;
  claimsDialog.close();
  openExportWithBounds(
    ownedClaim.minX,
    ownedClaim.minY,
    Math.min(MAX_EXPORT_W, ownedClaim.width),
    Math.min(MAX_EXPORT_H, ownedClaim.height)
  );
});
btnClaimOverlay.addEventListener("click", () => {
  if (!ownedClaim) return;
  claimsDialog.close();
  populateOverlayFromClaim();
  overlayDialog.showModal();
});
btnClaimDelete.addEventListener("click", () => {
  claimDeleteConfirmRow.hidden = false;
});
btnClaimDeleteCancel.addEventListener("click", () => {
  claimDeleteConfirmRow.hidden = true;
});
btnClaimDeleteConfirm.addEventListener("click", async () => {
  if (!ownedClaim) return;
  setClaimsError("");
  try {
    const res = await fetch(`/api/claims/${ownedClaim.id}`, {
      method: "DELETE",
      headers: claimAuthHeaders()
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setClaimsError(data.error || "Failed to remove claim");
      return;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    showToast("Claim removed");
  } catch {
    setClaimsError("Remove claim request failed");
  }
});
optClaimPublicEdit.addEventListener("change", async () => {
  if (!ownedClaim) return;
  const desired = optClaimPublicEdit.checked;
  optClaimPublicEdit.disabled = true;
  const ok = await setClaimPublicEdit(ownedClaim.id, desired);
  optClaimPublicEdit.disabled = false;
  if (!ok) {
    optClaimPublicEdit.checked = !desired;
    return;
  }
  showToast(
    desired ? authState.authEnabled ? "Any signed-in Twitch user can now edit your claim" : "Anyone can now edit your claim" : "Claim restricted to collaborators"
  );
});
claimMemberForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!ownedClaim) return;
  const target = inputClaimMember.value.trim();
  if (!target) return;
  const ok = await mutateClaimMember(ownedClaim.id, target, inputClaimRole.value);
  if (ok) {
    inputClaimMember.value = "";
    showToast(`Granted ${inputClaimRole.value} to ${target}`);
  }
});
var searchDebounceTimer = null;
var searchStatusTimer = null;
var searchSeq = 0;
var searchResults = [];
var activeSearchIdx = -1;
function closeClaimSearch() {
  claimSearchResults.hidden = true;
  claimSearchInput.setAttribute("aria-expanded", "false");
  claimSearchInput.removeAttribute("aria-activedescendant");
  activeSearchIdx = -1;
}
function setActiveSearchOption(idx) {
  const options = claimSearchResults.querySelectorAll('li[role="option"]');
  if (options.length === 0) {
    activeSearchIdx = -1;
    claimSearchInput.removeAttribute("aria-activedescendant");
    return;
  }
  activeSearchIdx = Math.max(0, Math.min(options.length - 1, idx));
  options.forEach((opt, i) => {
    const selected = i === activeSearchIdx;
    opt.setAttribute("aria-selected", selected ? "true" : "false");
    if (selected) {
      claimSearchInput.setAttribute("aria-activedescendant", opt.id);
      opt.scrollIntoView({ block: "nearest" });
    }
  });
}
function renderClaimSearchList() {
  claimSearchResults.textContent = "";
  if (searchResults.length === 0) {
    const empty = document.createElement("li");
    empty.className = "hint";
    empty.textContent = "No matching claims";
    claimSearchResults.appendChild(empty);
    claimSearchResults.hidden = false;
    claimSearchInput.setAttribute("aria-expanded", "true");
    claimSearchInput.removeAttribute("aria-activedescendant");
    activeSearchIdx = -1;
    return;
  }
  searchResults.forEach((cl, i) => {
    const li = document.createElement("li");
    li.id = `claim-opt-${i}`;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", i === 0 ? "true" : "false");
    const nameEl = document.createElement("strong");
    nameEl.textContent = cl.owner;
    const meta = document.createElement("span");
    meta.className = "typeahead-opt-meta";
    const [cx, cy] = claimCenter(cl);
    meta.textContent = `${cl.width}\xD7${cl.height} (${cx}, ${cy})`;
    li.append(nameEl, meta);
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      jumpToClaim(cl);
      closeClaimSearch();
    });
    claimSearchResults.appendChild(li);
  });
  claimSearchResults.hidden = false;
  claimSearchInput.setAttribute("aria-expanded", "true");
  setActiveSearchOption(0);
}
async function runClaimSearch(query) {
  const seq = ++searchSeq;
  try {
    const res = await fetch(`/api/claims/search?q=${encodeURIComponent(query)}&limit=8`);
    if (!res.ok || seq !== searchSeq) return;
    const list = await res.json();
    searchResults = list.map(parseClaimDTO);
    renderClaimSearchList();
    if (searchStatusTimer !== null) clearTimeout(searchStatusTimer);
    searchStatusTimer = setTimeout(() => {
      claimSearchStatus.textContent = searchResults.length === 0 ? "No matching claims" : `${searchResults.length} matching claims`;
    }, 300);
  } catch {
  }
}
claimSearchInput.addEventListener("input", () => {
  if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
  const q = claimSearchInput.value.trim();
  searchDebounceTimer = setTimeout(() => {
    void runClaimSearch(q);
  }, 120);
});
claimSearchInput.addEventListener("focus", () => {
  if (claimSearchResults.hidden) {
    void runClaimSearch(claimSearchInput.value.trim());
  }
});
claimSearchInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    if (searchResults.length > 0) {
      e.preventDefault();
      setActiveSearchOption((activeSearchIdx + 1) % searchResults.length);
    }
    return;
  }
  if (e.key === "ArrowUp") {
    if (searchResults.length > 0) {
      e.preventDefault();
      setActiveSearchOption((activeSearchIdx - 1 + searchResults.length) % searchResults.length);
    }
    return;
  }
  if (e.key === "Escape") {
    if (!claimSearchResults.hidden) {
      e.preventDefault();
      closeClaimSearch();
    }
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    if (e.isComposing || e.keyCode === 229) {
      return;
    }
    const picked = searchResults[activeSearchIdx >= 0 ? activeSearchIdx : 0];
    if (picked) {
      jumpToClaim(picked);
      closeClaimSearch();
    }
  }
});
document.addEventListener("click", (e) => {
  if (!(e.target instanceof Element)) return;
  if (!e.target.closest(".claims-panel")) {
    closeClaimSearch();
  }
});
async function fetchMe() {
  try {
    const res = await fetch("/api/me");
    if (!res.ok) return;
    const data = await res.json();
    authState.authEnabled = Boolean(data.authEnabled);
    authState.authenticated = Boolean(data.authenticated);
    authState.allowGuestDraw = data.allowGuestDraw !== false;
    authState.user = data.user ?? null;
    authState.starterBounds = parseStarterBounds(data.starterBounds);
    authState.userKey = authState.user ? normalizeUserKey(authState.user.login) : "";
  } catch {
  }
}
function applyAuthUI() {
  const publicEditLabel = authState.authEnabled ? "Allow any signed-in Twitch user to edit this area" : "Allow anyone to edit this area";
  claimPublicEditLabel.textContent = publicEditLabel;
  if (!authState.authEnabled) {
    authControls.hidden = true;
    btnUsername.hidden = false;
    claimsAuthNotice.hidden = true;
    claimCreateCard.hidden = false;
    return;
  }
  authControls.hidden = false;
  btnUsername.hidden = true;
  if (authState.authenticated && authState.user) {
    btnTwitchLogin.hidden = true;
    twitchUserBar.hidden = false;
    const label = authState.user.displayName || authState.user.login;
    twitchDisplayName.textContent = label;
    state.username = label;
    if (isSafeAvatarURL(authState.user.avatarUrl)) {
      twitchAvatar.src = authState.user.avatarUrl;
      twitchAvatar.hidden = false;
    } else {
      twitchAvatar.hidden = true;
      twitchAvatar.removeAttribute("src");
    }
  } else {
    btnTwitchLogin.hidden = false;
    twitchUserBar.hidden = true;
    twitchAvatar.hidden = true;
    twitchAvatar.removeAttribute("src");
  }
  renderClaimsModal();
  updateGuestReadonlyBanner();
}
for (const loginLink of [btnTwitchLogin, btnClaimsTwitchLogin, btnBannerTwitchLogin]) {
  const updateHref = () => {
    loginLink.href = buildTwitchLoginURL(currentLocationHash());
  };
  loginLink.addEventListener("click", updateHref);
  loginLink.addEventListener("pointerdown", updateHref);
  loginLink.addEventListener("focus", updateHref);
}
btnBannerStarter.addEventListener("click", () => {
  const sb = authState.starterBounds;
  if (!sb) return;
  navigateToHash(sb.tag ? `#${sb.tag}` : `#@${sb.centerX},${sb.centerY}`);
});
btnTwitchLogout.addEventListener("click", async () => {
  btnTwitchLogout.disabled = true;
  try {
    await fetch("/auth/logout", { method: "POST" });
  } catch {
  }
  window.location.reload();
});
async function initApp() {
  optShowClaims.checked = localStorage.getItem("pixelparty_show_claims") !== "0";
  initDialogFallbacks();
  initPopoverFallback();
  initDraggableMinimap();
  initCopyCommandHandler();
  initToolbarRovingFallback(clipboardToolbar);
  buildPalette();
  renderLayersUI();
  void loadLayersFromIDB();
  selectTool("pencil");
  selectBrushSize(state.brushSize);
  updateClipboardUI();
  await fetchMe();
  const url = new URL(window.location.href);
  if (url.searchParams.has("auth_error")) {
    showToast("Twitch sign-in was cancelled or failed");
    url.searchParams.delete("auth_error");
    const clean = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : "") + url.hash;
    history.replaceState(null, "", clean);
  }
  applyAuthUI();
  populateExportViewport();
  populateOverlayFromViewport();
  const ro = new ResizeObserver(() => updateViewportDimensions());
  ro.observe(stageFrame);
  updateViewportDimensions();
  await applyHashLocation(window.location.hash);
  void refreshBookmarks();
  void fetchMyClaims();
  connectWS();
  if (!authState.authEnabled && !localStorage.getItem("pixelparty_username")) {
    inputUsername.value = state.username;
    userDialog.showModal();
  }
}
void initApp();
setInterval(() => {
  if (remoteCursors.size > 0) scheduleRender();
}, 2e3);
//# sourceMappingURL=app.js.map
