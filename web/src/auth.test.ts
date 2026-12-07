import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseStarterBounds,
  pointInBounds,
  rectInBounds,
  boundsOverlap,
  clampCameraToBounds,
  buildTwitchLoginURL,
  isSafeAvatarURL,
} from './auth.ts';

test('parseStarterBounds and BigInt bounds helpers', () => {
  assert.equal(parseStarterBounds(null), null);
  assert.equal(parseStarterBounds({ minX: '10', minY: '0', maxX: '5', maxY: '10' }), null);

  const b = parseStarterBounds({
    minX: '2886038437958219701',
    minY: '-3683138212370973551',
    maxX: '2886038437958220724',
    maxY: '-3683138212370972528',
    centerX: '2886038437958220213',
    centerY: '-3683138212370973039',
    tag: 'welcome',
  });
  assert.ok(b);
  assert.equal(b.centerX, 2886038437958220213n);
  assert.equal(b.tag, 'welcome');

  const origin = parseStarterBounds({ minX: '-512', minY: '-512', maxX: '511', maxY: '511' });
  assert.ok(origin);
  assert.equal(origin.minX, -512n);
  assert.equal(origin.maxY, 511n);
  assert.equal(origin.centerX, 0n);
  assert.equal(origin.centerY, 0n);
  assert.equal(origin.tag, '');

  assert.equal(pointInBounds(-512n, 511n, origin), true);
  assert.equal(pointInBounds(512n, 0n, origin), false);
  assert.equal(pointInBounds(0n, -513n, origin), false);

  assert.equal(rectInBounds(-100n, -100n, 100n, 100n, origin), true);
  assert.equal(rectInBounds(511n, 0n, 512n, 10n, origin), false);
  assert.equal(rectInBounds(511n, 511n, -512n, -512n, origin), true);

  assert.equal(boundsOverlap(-600n, -600n, -512n, -512n, origin), true);
  assert.equal(boundsOverlap(-600n, -600n, -513n, -513n, origin), false);

  assert.deepEqual(clampCameraToBounds(-1000n, 1000n, 100, 75, origin), [-512n, 437n]);
  assert.deepEqual(clampCameraToBounds(-100n, -50n, 100, 75, origin), [-100n, -50n]);

  // Starter box smaller than viewport clamps to minX/minY.
  const tiny = { minX: -32n, minY: -32n, maxX: 31n, maxY: 31n, centerX: 0n, centerY: 0n, tag: '' };
  assert.deepEqual(clampCameraToBounds(0n, 0n, 100, 75, tiny), [-32n, -32n]);
});

test('buildTwitchLoginURL and isSafeAvatarURL', () => {
  assert.equal(buildTwitchLoginURL(''), '/auth/twitch/login');
  assert.equal(buildTwitchLoginURL('#'), '/auth/twitch/login');
  assert.equal(buildTwitchLoginURL('#pixelparty'), '/auth/twitch/login?hash=%23pixelparty');

  assert.equal(isSafeAvatarURL('https://static-cdn.jtvnw.net/user.png'), true);
  assert.equal(isSafeAvatarURL('http://static-cdn.jtvnw.net/user.png'), false);
  assert.equal(isSafeAvatarURL('javascript:alert(1)'), false);
  assert.equal(isSafeAvatarURL(''), false);
});
