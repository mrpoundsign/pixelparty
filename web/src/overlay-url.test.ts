import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_WORLD, MAX_WORLD } from './sha256.ts';
import {
  DEFAULT_OVERLAY_W,
  DEFAULT_OVERLAY_H,
  parseViewportToken,
  parseOverlayURL,
  buildOverlayURL,
} from './overlay-url.ts';

test('overlay viewport token parsing and clamping', () => {
  assert.deepEqual(parseViewportToken('400.300'), { w: 400, h: 300 });
  assert.deepEqual(parseViewportToken('1280x720'), { w: 1280, h: 720 });
  assert.deepEqual(parseViewportToken('1920X1080'), { w: 1920, h: 1080 });
  assert.deepEqual(parseViewportToken('640×360'), { w: 640, h: 360 });
  // Comma separates coordinates, not viewport dimensions.
  assert.equal(parseViewportToken('100,200'), null);
  // Clamping to [1..1920] x [1..1080]
  assert.deepEqual(parseViewportToken('0.0'), { w: 1, h: 1 });
  assert.deepEqual(parseViewportToken('5000x5000'), { w: 1920, h: 1080 });
});

test('overlay URL parsing supports hashtags, 64-bit coords, hashes, and query flags', () => {
  // Hashtag path + dot viewport separator
  const welcome = parseOverlayURL('/overlay/welcome/400.300', '', '');
  assert.equal(welcome.tag, 'welcome');
  assert.equal(welcome.targetX, 2886038437958220213n);
  assert.equal(welcome.targetY, -3683138212370973039n);
  assert.equal(welcome.viewW, 400);
  assert.equal(welcome.viewH, 300);
  assert.equal(welcome.camX, 2886038437958220213n - 200n);
  assert.equal(welcome.camY, -3683138212370973039n - 150n);
  assert.equal(welcome.bg, '#ffffff');
  assert.equal(welcome.fit, 'contain');

  // 64-bit negative coordinate path + 1920.1080
  const coords = parseOverlayURL('/overlay/-9000000000000000000,42/1920.1080', '', '');
  assert.equal(coords.tag, '');
  assert.equal(coords.targetX, -9000000000000000000n);
  assert.equal(coords.targetY, 42n);
  assert.equal(coords.camX, -9000000000000000000n - 960n);
  assert.equal(coords.camY, 42n - 540n);
  assert.equal(coords.viewW, 1920);
  assert.equal(coords.viewH, 1080);

  // Hash-based hashtag + path viewport (/overlay/400.300#welcome) and /overlay#welcome/400.300
  const hashTag = parseOverlayURL('/overlay/400.300', '', '#welcome');
  assert.equal(hashTag.tag, 'welcome');
  assert.equal(hashTag.viewW, 400);
  assert.equal(hashTag.viewH, 300);

  const hashSplit = parseOverlayURL('/overlay', '', '#@100,-200/320x180');
  assert.equal(hashSplit.targetX, 100n);
  assert.equal(hashSplit.targetY, -200n);
  assert.equal(hashSplit.viewW, 320);
  assert.equal(hashSplit.viewH, 180);

  // Explicit query params + OBS options
  const qSpec = parseOverlayURL(
    '/overlay',
    '?x=50&y=-25&w=100&h=75&anchor=tl&bg=transparent&fit=pixel&cursors=1&hud=1',
    ''
  );
  assert.equal(qSpec.camX, 50n);
  assert.equal(qSpec.camY, -25n);
  assert.equal(qSpec.viewW, 100);
  assert.equal(qSpec.viewH, 75);
  assert.equal(qSpec.anchor, 'tl');
  assert.equal(qSpec.bg, 'transparent');
  assert.equal(qSpec.fit, 'pixel');
  assert.equal(qSpec.cursors, true);
  assert.equal(qSpec.hud, true);

  // ?tag + ?v + ?transparent=1
  const qTag = parseOverlayURL('/overlay', '?tag=cats&v=1280.720&transparent=1', '');
  assert.equal(qTag.tag, 'cats');
  assert.equal(qTag.targetX, -2794940365756643657n);
  assert.equal(qTag.viewW, 1280);
  assert.equal(qTag.viewH, 720);
  assert.equal(qTag.bg, 'transparent');

  // Defaults + world boundary clamp
  const def = parseOverlayURL('/overlay', '', '');
  assert.equal(def.isOrigin, true);
  assert.equal(def.viewW, DEFAULT_OVERLAY_W);
  assert.equal(def.viewH, DEFAULT_OVERLAY_H);

  const edgeMin = parseOverlayURL(`/overlay/${MIN_WORLD},0/100.100`, '', '');
  assert.equal(edgeMin.camX, MIN_WORLD);
  const edgeMax = parseOverlayURL(`/overlay/${MAX_WORLD},0/100.100`, '?anchor=tl', '');
  assert.equal(edgeMax.camX, MAX_WORLD - 99n);
});

test('buildOverlayURL round-trips cleanly through parseOverlayURL', () => {
  const urlTag = buildOverlayURL('http://192.168.86.95:8080', {
    target: '#welcome',
    viewW: 1280,
    viewH: 720,
    bg: 'transparent',
    fit: 'pixel',
    cursors: true,
    hud: true,
  });
  const u1 = new URL(urlTag);
  assert.equal(u1.pathname, '/overlay/welcome/1280x720');
  const p1 = parseOverlayURL(u1.pathname, u1.search, u1.hash);
  assert.equal(p1.tag, 'welcome');
  assert.equal(p1.viewW, 1280);
  assert.equal(p1.viewH, 720);
  assert.equal(p1.bg, 'transparent');
  assert.equal(p1.fit, 'pixel');
  assert.equal(p1.cursors, true);
  assert.equal(p1.hud, true);

  const urlCoords = buildOverlayURL('http://localhost:8080', {
    target: '-9000000000000000000,42',
    viewW: 800,
    viewH: 600,
    anchor: 'tl',
  });
  const u2 = new URL(urlCoords);
  assert.equal(u2.pathname, '/overlay/-9000000000000000000,42/800x600');
  const p2 = parseOverlayURL(u2.pathname, u2.search, u2.hash);
  assert.equal(p2.camX, -9000000000000000000n);
  assert.equal(p2.camY, 42n);
  assert.equal(p2.bg, '#ffffff');
});

test('two-corner rectangle ranges parse arbitrary selections with 64-bit clamping', () => {
  const r1 = parseOverlayURL('/overlay/12,-8..148,34', '', '');
  assert.equal(r1.camX, 12n);
  assert.equal(r1.camY, -8n);
  assert.equal(r1.viewW, 137);
  assert.equal(r1.viewH, 43);
  assert.equal(r1.anchor, 'tl');

  // Reversed corners normalize identically.
  const rRev = parseOverlayURL('/overlay/148,34..12,-8', '', '');
  assert.equal(rRev.camX, r1.camX);
  assert.equal(rRev.camY, r1.camY);
  assert.equal(rRev.viewW, r1.viewW);
  assert.equal(rRev.viewH, r1.viewH);

  // Oversized 64-bit span clamps safely to 1920x1080 without Number overflow.
  const huge = parseOverlayURL('/overlay/-9000000000000000000,0..9000000000000000000,5000', '', '');
  assert.equal(huge.camX, -9000000000000000000n);
  assert.equal(huge.camY, 0n);
  assert.equal(huge.viewW, 1920);
  assert.equal(huge.viewH, 1080);

  // Hash & query range variants.
  const hRange = parseOverlayURL('/overlay', '', '#12,-8..148,34');
  assert.equal(hRange.camX, 12n);
  assert.equal(hRange.viewW, 137);

  const qRange = parseOverlayURL('/overlay', '?rect=12,-8..148,34&bg=transparent', '');
  assert.equal(qRange.camX, 12n);
  assert.equal(qRange.camY, -8n);
  assert.equal(qRange.viewW, 137);
  assert.equal(qRange.viewH, 43);
  assert.equal(qRange.bg, 'transparent');
});
