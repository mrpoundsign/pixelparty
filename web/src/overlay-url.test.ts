import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_WORLD, MAX_WORLD } from './sha256.ts';
import {
  DEFAULT_OVERLAY_W,
  DEFAULT_OVERLAY_H,
  parseViewportToken,
  parseClaimTarget,
  applyClaimBoundsToSpec,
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

test('personal claim overlay URLs parse, build, and resolve bounds cleanly', () => {
  // parseClaimTarget ignores #claim so hashtags remain intact.
  assert.deepEqual(parseClaimTarget('claim'), { owner: '' });
  assert.deepEqual(parseClaimTarget('claim:Alice'), { owner: 'Alice' });
  assert.deepEqual(parseClaimTarget('CLAIM:Alice%20Smith'), { owner: 'Alice Smith' });
  assert.equal(parseClaimTarget('#claim'), null);
  assert.equal(parseClaimTarget('#welcome'), null);

  // Path, hash, and query variants for personal claims
  const pSelf = parseOverlayURL('/overlay/claim', '', '');
  assert.equal(pSelf.claimOwner, '');
  assert.equal(pSelf.hasExplicitDims, false);
  assert.equal(pSelf.anchor, 'tl');

  const pSelfSized = parseOverlayURL('/overlay/claim/400.300', '', '');
  assert.equal(pSelfSized.claimOwner, '');
  assert.equal(pSelfSized.hasExplicitDims, true);
  assert.equal(pSelfSized.viewW, 400);
  assert.equal(pSelfSized.viewH, 300);
  assert.equal(pSelfSized.anchor, 'center');

  const pAlice = parseOverlayURL('/overlay/claim/Alice', '?bg=transparent&cursors=1', '');
  assert.equal(pAlice.claimOwner, 'Alice');
  assert.equal(pAlice.hasExplicitDims, false);
  assert.equal(pAlice.anchor, 'tl');
  assert.equal(pAlice.bg, 'transparent');
  assert.equal(pAlice.cursors, true);

  const pAliceSized = parseOverlayURL('/overlay/claim/Alice/800x600', '', '');
  assert.equal(pAliceSized.claimOwner, 'Alice');
  assert.equal(pAliceSized.hasExplicitDims, true);
  assert.equal(pAliceSized.viewW, 800);
  assert.equal(pAliceSized.viewH, 600);
  assert.equal(pAliceSized.anchor, 'center');

  const pColon = parseOverlayURL('/overlay/claim:Alice', '', '');
  assert.equal(pColon.claimOwner, 'Alice');
  assert.equal(pColon.hasExplicitDims, false);

  const pEncoded = parseOverlayURL('/overlay/claim/Alice%20Smith', '', '');
  assert.equal(pEncoded.claimOwner, 'Alice Smith');

  const qAlice = parseOverlayURL('/overlay', '?claim=Alice', '');
  assert.equal(qAlice.claimOwner, 'Alice');

  const qSelf = parseOverlayURL('/overlay', '?claim', '');
  assert.equal(qSelf.claimOwner, '');

  const hAlice = parseOverlayURL('/overlay', '', '#claim/Alice/640x480');
  assert.equal(hAlice.claimOwner, 'Alice');
  assert.equal(hAlice.hasExplicitDims, true);
  assert.equal(hAlice.viewW, 640);
  assert.equal(hAlice.viewH, 480);

  // Explicit hashtag #claim still resolves as a hashtag bookmark
  const tagQ = parseOverlayURL('/overlay', '?tag=claim&v=400.300', '');
  assert.equal(tagQ.claimOwner, null);
  assert.equal(tagQ.tag, 'claim');
  assert.equal(tagQ.viewW, 400);
  assert.equal(tagQ.viewH, 300);

  const tagPath = parseOverlayURL('/overlay/%23claim/400.300', '', '');
  assert.equal(tagPath.claimOwner, null);
  assert.equal(tagPath.tag, 'claim');
  assert.equal(tagPath.viewW, 400);
  assert.equal(tagPath.viewH, 300);

  // buildOverlayURL round-trips claim:Alice with and without explicit dimensions
  const urlExact = buildOverlayURL('http://localhost:8080', {
    target: 'claim:Alice',
    bg: 'transparent',
    hud: true,
  });
  const uExact = new URL(urlExact);
  assert.equal(uExact.pathname, '/overlay/claim/Alice');
  const parsedExact = parseOverlayURL(uExact.pathname, uExact.search, uExact.hash);
  assert.equal(parsedExact.claimOwner, 'Alice');
  assert.equal(parsedExact.hasExplicitDims, false);
  assert.equal(parsedExact.bg, 'transparent');
  assert.equal(parsedExact.hud, true);

  const urlCustom = buildOverlayURL('http://localhost:8080', {
    target: 'claim:Alice',
    viewW: 800,
    viewH: 600,
    anchor: 'center',
  });
  const uCustom = new URL(urlCustom);
  assert.equal(uCustom.pathname, '/overlay/claim/Alice/800x600');
  const parsedCustom = parseOverlayURL(uCustom.pathname, uCustom.search, uCustom.hash);
  assert.equal(parsedCustom.claimOwner, 'Alice');
  assert.equal(parsedCustom.hasExplicitDims, true);
  assert.equal(parsedCustom.viewW, 800);
  assert.equal(parsedCustom.viewH, 600);
  assert.equal(parsedCustom.anchor, 'center');

  // applyClaimBoundsToSpec covers exact bounds, explicit centered, explicit tl, and 64-bit clamping
  const exactApplied = applyClaimBoundsToSpec(pAlice, {
    owner: 'Alice',
    minX: -256n,
    minY: 100n,
    width: 512,
    height: 300,
  });
  assert.equal(exactApplied.claimOwner, 'Alice');
  assert.equal(exactApplied.camX, -256n);
  assert.equal(exactApplied.camY, 100n);
  assert.equal(exactApplied.viewW, 512);
  assert.equal(exactApplied.viewH, 300);
  assert.equal(exactApplied.anchor, 'tl');

  const centeredApplied = applyClaimBoundsToSpec(pAliceSized, {
    owner: 'Alice',
    minX: 100n,
    minY: 200n,
    width: 400,
    height: 200,
  });
  assert.equal(centeredApplied.targetX, 300n);
  assert.equal(centeredApplied.targetY, 300n);
  assert.equal(centeredApplied.camX, 300n - 400n);
  assert.equal(centeredApplied.camY, 300n - 300n);
  assert.equal(centeredApplied.viewW, 800);
  assert.equal(centeredApplied.viewH, 600);

  const explicitTlSpec = parseOverlayURL('/overlay/claim/Alice/800x600', '?anchor=tl', '');
  const tlApplied = applyClaimBoundsToSpec(explicitTlSpec, {
    owner: 'Alice',
    minX: 100n,
    minY: 200n,
    width: 400,
    height: 200,
  });
  assert.equal(tlApplied.camX, 100n);
  assert.equal(tlApplied.camY, 200n);
  assert.equal(tlApplied.anchor, 'tl');

  const clampMinApplied = applyClaimBoundsToSpec(pAliceSized, {
    owner: 'Alice',
    minX: MIN_WORLD,
    minY: 0n,
    width: 100,
    height: 100,
  });
  assert.equal(clampMinApplied.camX, MIN_WORLD);

  const clampMaxApplied = applyClaimBoundsToSpec(pAliceSized, {
    owner: 'Alice',
    minX: MAX_WORLD - 99n,
    minY: 0n,
    width: 100,
    height: 100,
  });
  assert.equal(clampMaxApplied.camX, MAX_WORLD - 799n);
});
