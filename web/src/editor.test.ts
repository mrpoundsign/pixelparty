import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ditherColorAt,
  filterPixelPerfect,
  expandSymmetryPoints,
  defaultSymmetryCenter,
  ensureSymmetryAxisInView,
  shadeColor,
  rgbToHsl,
  blendRGB,
  floodFillBounded,
  colorsEqual,
  computeOutlinePoints,
  outlineClipboardBuffer,
  parsePaletteText,
  type RGB,
} from './editor.ts';

const RED: RGB = { r: 255, g: 0, b: 0 };
const BLUE: RGB = { r: 0, g: 0, b: 255 };

test('ditherColorAt supports solid, checker, checker-dual, and bayer patterns at negative coords', () => {
  assert.deepEqual(ditherColorAt(-5n, 2n, 'solid', RED, BLUE), RED);

  assert.deepEqual(ditherColorAt(0n, 0n, 'checker', RED, BLUE), RED);
  assert.equal(ditherColorAt(1n, 0n, 'checker', RED, BLUE), null);
  assert.deepEqual(ditherColorAt(-1n, -1n, 'checker', RED, BLUE), RED);
  assert.equal(ditherColorAt(-2n, -1n, 'checker', RED, BLUE), null);

  assert.deepEqual(ditherColorAt(0n, 0n, 'checker-dual', RED, BLUE), RED);
  assert.deepEqual(ditherColorAt(-1n, 0n, 'checker-dual', RED, BLUE), BLUE);

  let hits25 = 0;
  let hits75 = 0;
  for (let y = -4n; y < 0n; y++) {
    for (let x = -4n; x < 0n; x++) {
      if (ditherColorAt(x, y, 'bayer25', RED, BLUE)) hits25++;
      if (ditherColorAt(x, y, 'bayer75', RED, BLUE)) hits75++;
    }
  }
  assert.equal(hits25, 4);
  assert.equal(hits75, 12);
});

test('filterPixelPerfect removes L-shaped jaggies while preserving deliberate shapes', () => {
  const raw = [
    [0n, 0n] as const,
    [1n, 0n] as const,
    [1n, 1n] as const,
    [2n, 1n] as const,
    [2n, 2n] as const,
  ];
  assert.deepEqual(filterPixelPerfect(raw), [
    [0n, 0n],
    [1n, 1n],
    [2n, 2n],
  ]);

  const straight = [
    [5n, 5n] as const,
    [6n, 5n] as const,
    [7n, 5n] as const,
  ];
  assert.deepEqual(filterPixelPerfect(straight), [
    [5n, 5n],
    [6n, 5n],
    [7n, 5n],
  ]);
});

test('expandSymmetryPoints mirrors across h, v, and quad axes and deduplicates on axis', () => {
  assert.deepEqual(expandSymmetryPoints(12n, 25n, 'off', 10n, 20n), [[12n, 25n]]);
  assert.deepEqual(expandSymmetryPoints(12n, 25n, 'h', 10n, 20n), [
    [12n, 25n],
    [8n, 25n],
  ]);
  assert.deepEqual(expandSymmetryPoints(12n, 25n, 'v', 10n, 20n), [
    [12n, 25n],
    [12n, 15n],
  ]);
  assert.deepEqual(expandSymmetryPoints(12n, 25n, 'quad', 10n, 20n), [
    [12n, 25n],
    [8n, 25n],
    [12n, 15n],
    [8n, 15n],
  ]);
  // Exactly on axis should deduplicate to single point
  assert.deepEqual(expandSymmetryPoints(10n, 20n, 'quad', 10n, 20n), [[10n, 20n]]);
});

test('defaultSymmetryCenter and ensureSymmetryAxisInView keep mirror axes visible', () => {
  const view = { minX: 100n, maxX: 199n, minY: 200n, maxY: 299n };
  assert.deepEqual(defaultSymmetryCenter(view, null), [149n, 249n]);

  // In-view selection wins; off-screen selection falls back to viewport center
  assert.deepEqual(defaultSymmetryCenter(view, { x: 110n, y: 210n, w: 20, h: 10 }), [120n, 215n]);
  assert.deepEqual(defaultSymmetryCenter(view, { x: 0n, y: 0n, w: 20, h: 20 }), [149n, 249n]);

  // First placement centers in view instead of 0n or a distant claim
  assert.deepEqual(ensureSymmetryAxisInView({ axisX: 0n, axisY: 0n, placed: false }, 'h', view, null), {
    axisX: 149n,
    axisY: 249n,
    placed: true,
  });

  // Stale placed axis far away (e.g. after panning/bookmarking) re-centers into the current viewport
  assert.deepEqual(
    ensureSymmetryAxisInView({ axisX: 2886038437958220213n, axisY: -3683138212370973039n, placed: true }, 'quad', view, null),
    { axisX: 149n, axisY: 249n, placed: true }
  );

  // User-dragged visible X axis stays put while off-screen Y axis snaps into view when switching to quad
  assert.deepEqual(
    ensureSymmetryAxisInView({ axisX: 130n, axisY: 10n, placed: true }, 'quad', view, null),
    { axisX: 130n, axisY: 249n, placed: true }
  );
});

test('shadeColor lightens/darkens and hue-shifts highlights warmer and shadows cooler', () => {
  const base: RGB = { r: 200, g: 80, b: 80 }; // hue ~0°
  const lighter = shadeColor(base, 'lighten', true, 0.12);
  const darker = shadeColor(base, 'darken', true, 0.12);
  assert.ok(rgbToHsl(lighter).l > rgbToHsl(base).l);
  assert.ok(rgbToHsl(darker).l < rgbToHsl(base).l);
  // Warm highlight should shift hue toward yellow (>0°), cool shadow toward blue/indigo (>200° wrapping below 360°)
  assert.ok(rgbToHsl(lighter).h > 0 && rgbToHsl(lighter).h < 60);
  assert.ok(rgbToHsl(darker).h > 300 && rgbToHsl(darker).h < 360);

  // Near-white (255, 254, 254) and pure white must darken into neutral gray without pink saturation spike.
  const whiteDark = shadeColor({ r: 255, g: 255, b: 255 }, 'darken', true, 0.12);
  assert.equal(whiteDark.r, whiteDark.g);
  assert.equal(whiteDark.g, whiteDark.b);
  assert.ok(whiteDark.r < 255);

  const nearWhiteDark = shadeColor({ r: 255, g: 254, b: 254 }, 'darken', true, 0.12);
  assert.equal(nearWhiteDark.r, nearWhiteDark.g);
  assert.equal(nearWhiteDark.g, nearWhiteDark.b);

  // Near-black (1, 0, 0) must lighten into neutral dark gray without red spike.
  const nearBlackLight = shadeColor({ r: 1, g: 0, b: 0 }, 'lighten', true, 0.12);
  assert.equal(nearBlackLight.r, nearBlackLight.g);
  assert.equal(nearBlackLight.g, nearBlackLight.b);
  assert.ok(nearBlackLight.r > 0);

  // Pastel colors must never increase RGB chroma when darkened.
  const pastel: RGB = { r: 255, g: 200, b: 200 };
  const pastelDark = shadeColor(pastel, 'darken', true, 0.12);
  const origSpread = Math.max(pastel.r, pastel.g, pastel.b) - Math.min(pastel.r, pastel.g, pastel.b);
  const darkSpread = Math.max(pastelDark.r, pastelDark.g, pastelDark.b) - Math.min(pastelDark.r, pastelDark.g, pastelDark.b);
  assert.ok(darkSpread <= origSpread + 1);
});

test('floodFillBounded detects bounds contact, closed interiors, and pixel limit overrun', () => {
  const grid = new Map<string, RGB>();
  for (let x = 0n; x <= 4n; x++) {
    grid.set(`${x},2`, RED); // horizontal wall at y=2
  }
  const openRes = floodFillBounded(
    1n,
    0n,
    { minX: 0n, maxX: 4n, minY: 0n, maxY: 4n },
    (x, y) => grid.get(`${x},${y}`) ?? null,
    (c) => colorsEqual(c, null)
  );
  // Rows y=0 and y=1 touch boundary at x=0/4 and y=0
  assert.equal(openRes.points.length, 10);
  assert.equal(openRes.touchedBounds, true);
  assert.equal(openRes.exceededLimit, false);

  // Exceeding maxPixels aborts with empty points and exceededLimit=true
  const overLimit = floodFillBounded(
    1n,
    0n,
    { minX: 0n, maxX: 4n, minY: 0n, maxY: 4n },
    (x, y) => grid.get(`${x},${y}`) ?? null,
    (c) => colorsEqual(c, null),
    5
  );
  assert.equal(overLimit.exceededLimit, true);
  assert.equal(overLimit.points.length, 0);

  // Closed 1x1 box at (2,2) inside (0..4, 0..4) does not touch boundary
  const enclosed = new Map<string, RGB>();
  for (let x = 1n; x <= 3n; x++) {
    enclosed.set(`${x},1`, RED);
    enclosed.set(`${x},3`, RED);
  }
  enclosed.set('1,2', RED);
  enclosed.set('3,2', RED);
  const closedRes = floodFillBounded(
    2n,
    2n,
    { minX: 0n, maxX: 4n, minY: 0n, maxY: 4n },
    (x, y) => enclosed.get(`${x},${y}`) ?? null,
    (c) => colorsEqual(c, null)
  );
  assert.deepEqual(closedRes.points, [[2n, 2n]]);
  assert.equal(closedRes.touchedBounds, false);
  assert.equal(closedRes.exceededLimit, false);
});

test('computeOutlinePoints and outlineClipboardBuffer generate 1px outlines', () => {
  const outline = computeOutlinePoints([[10n, 10n]]);
  assert.deepEqual(outline, [
    [9n, 10n],
    [11n, 10n],
    [10n, 9n],
    [10n, 11n],
  ]);

  // 1x1 red pixel clipboard -> 3x3 with blue cross outline and original corners white
  const outlined = outlineClipboardBuffer(
    { w: 1, h: 1, rgba: new Uint8ClampedArray([255, 0, 0, 255]) },
    BLUE,
    true
  );
  assert.equal(outlined.w, 3);
  assert.equal(outlined.h, 3);
  const pxAt = (x: number, y: number): number[] => {
    const o = (y * 3 + x) * 4;
    return [outlined.rgba[o], outlined.rgba[o + 1], outlined.rgba[o + 2]];
  };
  assert.deepEqual(pxAt(1, 1), [255, 0, 0]);
  assert.deepEqual(pxAt(1, 0), [0, 0, 255]);
  assert.deepEqual(pxAt(0, 1), [0, 0, 255]);
  assert.deepEqual(pxAt(0, 0), [255, 255, 255]);
});

test('parsePaletteText handles Lospec hex lists and GIMP .gpl palettes', () => {
  const hexes = parsePaletteText('#FF00AA\nff00aa\n00ff88, #112233');
  assert.deepEqual(hexes, ['#ff00aa', '#00ff88', '#112233']);

  const gpl = parsePaletteText('GIMP Palette\nName: Test\n# comment\n255   0 128 Rose\n 16 32 48 Slate');
  assert.deepEqual(gpl, ['#ff0080', '#102030']);
});

test('blendRGB alpha-blends foreground over background and clamps out-of-range alpha', () => {
  const WHITE: RGB = { r: 255, g: 255, b: 255 };
  const BLACK: RGB = { r: 0, g: 0, b: 0 };

  assert.deepEqual(blendRGB(WHITE, BLACK, 0), WHITE);
  assert.deepEqual(blendRGB(WHITE, BLACK, -0.5), WHITE);
  assert.deepEqual(blendRGB(WHITE, BLACK, 1), BLACK);
  assert.deepEqual(blendRGB(WHITE, BLACK, 1.5), BLACK);
  assert.deepEqual(blendRGB(WHITE, BLACK, 0.5), { r: 128, g: 128, b: 128 });
  assert.deepEqual(blendRGB({ r: 200, g: 100, b: 50 }, { r: 0, g: 200, b: 250 }, 0.25), {
    r: 150,
    g: 125,
    b: 100,
  });
});
