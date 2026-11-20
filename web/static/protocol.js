export const OP = Object.freeze({
  HELLO: 0x01,
  VIEWPORT: 0x02,
  PIXEL_BATCH: 0x03,
  SHAPE: 0x04,
  CHAT_SEND: 0x05,
  CURSOR: 0x06,
  STROKE: 0x07,

  WELCOME: 0x81,
  CHUNK_PNG: 0x82,
  PIXEL_BATCH_BROADCAST: 0x83,
  SHAPE_BROADCAST: 0x84,
  CHAT_MSG: 0x85,
  CHAT_HISTORY: 0x86,
  PRESENCE: 0x87,
  CURSOR_BROADCAST: 0x88,
  CURSOR_LEAVE: 0x89,
  STROKE_BROADCAST: 0x8a,
  CHUNK_SPARSE: 0x8b,
  ERROR: 0x8f,
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function readU16String(view, bytes, offset) {
  const len = view.getUint16(offset, false);
  const start = offset + 2;
  const end = start + len;
  return [decoder.decode(bytes.subarray(start, end)), end];
}

export function encodeHello(username) {
  const nameBytes = encoder.encode(username);
  const buf = new ArrayBuffer(3 + nameBytes.length);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  view.setUint8(0, OP.HELLO);
  view.setUint16(1, nameBytes.length, false);
  u8.set(nameBytes, 3);
  return buf;
}

export function encodeViewport(camX, camY, viewW, viewH) {
  const buf = new ArrayBuffer(21);
  const view = new DataView(buf);
  view.setUint8(0, OP.VIEWPORT);
  view.setBigInt64(1, BigInt(camX), false);
  view.setBigInt64(9, BigInt(camY), false);
  view.setUint16(17, viewW, false);
  view.setUint16(19, viewH, false);
  return buf;
}

export function encodePixelBatch(baseX, baseY, pixels) {
  const buf = new ArrayBuffer(19 + pixels.length * 7);
  const view = new DataView(buf);
  view.setUint8(0, OP.PIXEL_BATCH);
  view.setBigInt64(1, BigInt(baseX), false);
  view.setBigInt64(9, BigInt(baseY), false);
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

export function encodeShape(tool, x0, y0, x1, y1, r, g, b, size = 1) {
  const bx0 = BigInt(x0);
  const by0 = BigInt(y0);
  const dx = Number(BigInt(x1) - bx0);
  const dy = Number(BigInt(y1) - by0);
  const buf = new ArrayBuffer(26);
  const view = new DataView(buf);
  view.setUint8(0, OP.SHAPE);
  view.setUint8(1, tool);
  view.setBigInt64(2, bx0, false);
  view.setBigInt64(10, by0, false);
  view.setInt16(18, dx, false);
  view.setInt16(20, dy, false);
  view.setUint8(22, r);
  view.setUint8(23, g);
  view.setUint8(24, b);
  view.setUint8(25, size);
  return buf;
}

export function encodeStroke(size, r, g, b, baseX, baseY, points) {
  const bx = BigInt(baseX);
  const by = BigInt(baseY);
  const buf = new ArrayBuffer(23 + points.length * 4);
  const view = new DataView(buf);
  view.setUint8(0, OP.STROKE);
  view.setUint8(1, size);
  view.setUint8(2, r);
  view.setUint8(3, g);
  view.setUint8(4, b);
  view.setBigInt64(5, bx, false);
  view.setBigInt64(13, by, false);
  view.setUint16(21, points.length, false);
  let off = 23;
  for (const pt of points) {
    view.setInt16(off, pt.dx, false);
    view.setInt16(off + 2, pt.dy, false);
    off += 4;
  }
  return buf;
}

export function encodeChatSend(msg) {
  const msgBytes = encoder.encode(msg);
  const buf = new ArrayBuffer(3 + msgBytes.length);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  view.setUint8(0, OP.CHAT_SEND);
  view.setUint16(1, msgBytes.length, false);
  u8.set(msgBytes, 3);
  return buf;
}

export function encodeCursor(dx, dy, r, g, b) {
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

export function decodeMessage(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 1) throw new Error('empty binary frame');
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
          b: view.getUint8(off + 6),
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
        size: view.getUint8(25),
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
          dy: view.getInt16(off + 2, false),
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
          b: bytes[off + 4],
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
        totalOnline: view.getUint32(5, false),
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
    case OP.ERROR: {
      const [message] = readU16String(view, bytes, 1);
      return { op, message };
    }
    default:
      return { op };
  }
}
