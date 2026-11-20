import test from 'node:test';
import assert from 'node:assert/strict';
import { hashBookmark, chunkOf, localOf, parseHashTarget } from './sha256.ts';
import { TOOL, rasterizeShape, rasterizeStroke } from './raster.ts';
import {
  OP,
  encodeHello,
  encodeViewport,
  encodeShape,
  encodeStroke,
  encodeCursor,
  encodeChatSend,
  decodeMessage,
} from './protocol.ts';

test('bookmark hash parity with Go vectors', () => {
  const vectors: readonly [string, bigint, bigint][] = [
    ['cats', -2794940365756643657n, 7116051402029278971n],
    ['welcome', 2886038437958220213n, -3683138212370973039n],
    ['pixelparty', -9105810286440732181n, -7922411044872954341n],
  ];
  for (const [tag, wx, wy] of vectors) {
    const got = hashBookmark(`#${tag.toUpperCase()}`);
    if (!got) {
      assert.fail(`expected bookmark for ${tag}`);
    }
    assert.equal(got.tag, tag);
    assert.equal(got.x, wx);
    assert.equal(got.y, wy);
  }
  assert.equal(chunkOf(-1n), -1n);
  assert.equal(localOf(-1n), 255);
  assert.equal(parseHashTarget('#@-9000000000000000000,42')?.x, -9000000000000000000n);
});

test('rasterizer shape brush size & stroke polyline parity', () => {
  const wantLineCounts: Record<number, number> = { 1: 11, 2: 29, 4: 57, 6: 107 };
  for (const [sz, want] of Object.entries(wantLineCounts)) {
    const pts = rasterizeShape(TOOL.LINE, 0n, 0n, 10n, 5n, Number(sz));
    assert.equal(pts.length, want);
  }

  const base = -9000000000000000000n;
  assert.equal(rasterizeStroke([[10n, 20n]], 1).length, 1);
  const poly = rasterizeStroke([[base, base], [base + 10n, base], [base + 10n, base + 5n]], 4);
  assert.ok(poly.length > 0);
  assert.equal(new Set(poly.map(([x, y]) => `${x},${y}`)).size, poly.length);
});

test('compact binary protocol encoders & decoders', () => {
  const base = -9000000000000000000n;

  assert.ok(encodeHello('alice').byteLength > 3);
  assert.equal(encodeViewport(base, base, 800, 600).byteLength, 21);
  assert.ok(encodeChatSend('hi').byteLength === 5);

  const sh = encodeShape(TOOL.CIRCLE, base, base, base + 50n, base - 50n, 9, 8, 7, 4);
  assert.equal(sh.byteLength, 26);
  const shB = sh.slice(0);
  new DataView(shB).setUint8(0, OP.SHAPE_BROADCAST);
  const shDec = decodeMessage(shB);
  assert.equal(shDec.op, OP.SHAPE_BROADCAST);
  if (shDec.op === OP.SHAPE_BROADCAST) {
    assert.equal(shDec.x1, base + 50n);
    assert.equal(shDec.y1, base - 50n);
    assert.equal(shDec.size, 4);
  }

  const st = encodeStroke(6, 200, 100, 50, base, base, [
    { dx: 0, dy: 0 },
    { dx: 120, dy: -340 },
  ]);
  assert.equal(st.byteLength, 31);
  const stB = st.slice(0);
  new DataView(stB).setUint8(0, OP.STROKE_BROADCAST);
  const stDec = decodeMessage(stB);
  assert.equal(stDec.op, OP.STROKE_BROADCAST);
  if (stDec.op === OP.STROKE_BROADCAST) {
    assert.equal(stDec.size, 6);
    assert.equal(stDec.baseX, base);
    assert.equal(stDec.points[1].dy, -340);
  }

  assert.equal(encodeCursor(-120, 450, 1, 2, 3).byteLength, 8);

  // OP_CHUNK_SPARSE decode
  const sp = new ArrayBuffer(27 + 5);
  const spV = new DataView(sp);
  spV.setUint8(0, OP.CHUNK_SPARSE);
  spV.setBigInt64(1, -36028797018963968n, false);
  spV.setBigInt64(9, 36028797018963967n, false);
  spV.setBigUint64(17, 42n, false);
  spV.setUint16(25, 1, false);
  spV.setUint8(27, 10);
  spV.setUint8(28, 255);
  spV.setUint8(29, 9);
  spV.setUint8(30, 8);
  spV.setUint8(31, 7);
  const spDec = decodeMessage(sp);
  assert.equal(spDec.op, OP.CHUNK_SPARSE);
  if (spDec.op === OP.CHUNK_SPARSE) {
    assert.equal(spDec.cx, -36028797018963968n);
    assert.equal(spDec.version, 42n);
    assert.equal(spDec.pixels[0].ly, 255);
  }

  // OP_CHAT_MSG & OP_CHAT_HISTORY decode
  const enc = new TextEncoder();
  const userB = enc.encode('mrpoundsign');
  const msgB = enc.encode('hello world');
  const chatBuf = new ArrayBuffer(1 + 32 + 2 + userB.length + 2 + msgB.length);
  const cv = new DataView(chatBuf);
  const cu8 = new Uint8Array(chatBuf);
  cv.setUint8(0, OP.CHAT_MSG);
  cv.setBigInt64(1, 7n, false);
  cv.setBigInt64(9, 1795165269n, false);
  cv.setBigInt64(17, 2886038437958220213n, false);
  cv.setBigInt64(25, -3683138212370973039n, false);
  cv.setUint16(33, userB.length, false);
  cu8.set(userB, 35);
  cv.setUint16(35 + userB.length, msgB.length, false);
  cu8.set(msgB, 37 + userB.length);
  const chatDec = decodeMessage(chatBuf);
  assert.equal(chatDec.op, OP.CHAT_MSG);
  if (chatDec.op === OP.CHAT_MSG) {
    assert.equal(chatDec.entry.id, 7n);
    assert.equal(chatDec.entry.username, 'mrpoundsign');
    assert.equal(chatDec.entry.message, 'hello world');
  }

  const histBuf = new ArrayBuffer(19 + (chatBuf.byteLength - 1));
  const hv = new DataView(histBuf);
  const hu8 = new Uint8Array(histBuf);
  hv.setUint8(0, OP.CHAT_HISTORY);
  hv.setBigInt64(1, 1409198456034287n, false);
  hv.setBigInt64(9, -1798407330259265n, false);
  hv.setUint16(17, 1, false);
  hu8.set(cu8.subarray(1), 19);
  const histDec = decodeMessage(histBuf);
  assert.equal(histDec.op, OP.CHAT_HISTORY);
  if (histDec.op === OP.CHAT_HISTORY) {
    assert.equal(histDec.entries.length, 1);
    assert.equal(histDec.entries[0].message, 'hello world');
  }

  const ccDec = decodeMessage(new Uint8Array([OP.CLAIMS_CHANGED]).buffer);
  assert.equal(ccDec.op, OP.CLAIMS_CHANGED);
});
