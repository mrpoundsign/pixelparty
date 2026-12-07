import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseClaimDTO,
  claimRoleForUser,
  canUserDrawInClaim,
  rectsOverlap,
  claimCenter,
  viewportClaimBounds,
  findBlockingClaimForPoint,
  findBlockingClaimForRect,
  findOverlappingOtherClaim,
} from './claims.ts';
import { MIN_WORLD, MAX_WORLD, MAX_CLAIM_W, MAX_CLAIM_H } from './sha256.ts';

test('claim DTO parsing, RBAC roles, 64-bit bounds, and blocking checks', () => {
  const base = -9000000000000000000n;
  const cl = parseClaimDTO({
    id: 7,
    owner: 'Alice',
    ownerKey: 'alice',
    minX: base.toString(),
    minY: '10',
    maxX: (base + 99n).toString(),
    maxY: '59',
    width: 100,
    height: 50,
    createdAt: 1700000000,
    members: [
      { username: 'Bob', role: 'admin' },
      { username: 'Carol', role: 'editor' },
    ],
  });

  assert.equal(cl.minX, base);
  assert.equal(cl.maxX, base + 99n);
  assert.equal(claimRoleForUser(cl, 'ALICE'), 'owner');
  assert.equal(claimRoleForUser(cl, 'bob'), 'admin');
  assert.equal(claimRoleForUser(cl, 'Carol'), 'editor');
  assert.equal(claimRoleForUser(cl, 'Dave'), 'viewer');

  assert.equal(canUserDrawInClaim(cl, 'alice'), true);
  assert.equal(canUserDrawInClaim(cl, 'bob'), true);
  assert.equal(canUserDrawInClaim(cl, 'carol'), true);
  assert.equal(canUserDrawInClaim(cl, 'dave'), false);

  assert.deepEqual(claimCenter(cl), [base + 50n, 35n]);

  // Adjacent rectangle does NOT overlap; touching corner does overlap.
  assert.equal(rectsOverlap(base + 100n, 10n, base + 120n, 59n, cl.minX, cl.minY, cl.maxX, cl.maxY), false);
  assert.equal(rectsOverlap(base + 99n, 10n, base + 120n, 59n, cl.minX, cl.minY, cl.maxX, cl.maxY), true);

  assert.equal(findBlockingClaimForPoint([cl], base + 50n, 30n, 'Carol'), null);
  assert.equal(findBlockingClaimForPoint([cl], base + 50n, 30n, 'Dave')?.id, 7);
  assert.equal(findBlockingClaimForPoint([cl], base + 100n, 30n, 'Dave'), null);

  assert.equal(findBlockingClaimForRect([cl], base - 10n, 0n, base, 10n, 'Dave')?.owner, 'Alice');
  assert.equal(findBlockingClaimForRect([cl], base + 100n, 0n, base + 120n, 10n, 'Dave'), null);
});

test('viewportClaimBounds centers 512x512 on current viewport and clamps to world limits', () => {
  // Centered at origin on a 1:1 800x600 viewport -> [-256, -256]..[255, 255] (512x512).
  const atOrigin = viewportClaimBounds(-400n, -300n, 800, 600);
  assert.equal(atOrigin.width, MAX_CLAIM_W);
  assert.equal(atOrigin.height, MAX_CLAIM_H);
  assert.deepEqual(
    [atOrigin.minX, atOrigin.minY, atOrigin.maxX, atOrigin.maxY],
    [-256n, -256n, 255n, 255n]
  );
  const center = claimCenter({
    id: 1,
    owner: 'Alice',
    ownerKey: 'alice',
    minX: atOrigin.minX,
    minY: atOrigin.minY,
    maxX: atOrigin.maxX,
    maxY: atOrigin.maxY,
    width: atOrigin.width,
    height: atOrigin.height,
    publicEdit: false,
    createdAt: 0,
    members: [],
  });
  assert.deepEqual(center, [0n, 0n]);

  // Zoomed in 8x around origin (100x75) yields the exact same [-256, -256]..[255, 255] 512x512 claim.
  const zoomed = viewportClaimBounds(-50n, -37n, 100, 75);
  assert.deepEqual(
    [zoomed.minX, zoomed.minY, zoomed.maxX, zoomed.maxY],
    [-256n, -256n, 255n, 255n]
  );

  // Arbitrary offset preserves viewport center (120+400=520, -40+300=260 -> [264..775, 4..515]).
  const shifted = viewportClaimBounds(120n, -40n, 800, 600);
  assert.deepEqual(
    [shifted.minX, shifted.minY, shifted.maxX, shifted.maxY],
    [264n, 4n, 775n, 515n]
  );

  // Negative 64-bit coordinates keep full 512x512 precision.
  const neg64 = -9000000000000000000n;
  const far = viewportClaimBounds(neg64, neg64, 100, 75);
  assert.equal(far.minX, neg64 + 50n - 256n);
  assert.equal(far.maxX, far.minX + 511n);
  assert.equal(far.minY, neg64 + 37n - 256n);
  assert.equal(far.maxY, far.minY + 511n);

  // Clamping at MIN_WORLD and MAX_WORLD preserves full 512x512 dimensions inside bounds.
  const atMin = viewportClaimBounds(MIN_WORLD, MIN_WORLD, 100, 75);
  assert.equal(atMin.minX, MIN_WORLD);
  assert.equal(atMin.maxX, MIN_WORLD + 511n);
  assert.equal(atMin.minY, MIN_WORLD);
  assert.equal(atMin.maxY, MIN_WORLD + 511n);

  const atMax = viewportClaimBounds(MAX_WORLD - 10n, MAX_WORLD - 10n, 100, 75);
  assert.equal(atMax.maxX, MAX_WORLD);
  assert.equal(atMax.minX, MAX_WORLD - 511n);
  assert.equal(atMax.maxY, MAX_WORLD);
  assert.equal(atMax.minY, MAX_WORLD - 511n);
});

test('findOverlappingOtherClaim ignores own claim and catches other owners (including shared)', () => {
  const aliceClaim = parseClaimDTO({
    id: 1,
    owner: 'Alice',
    ownerKey: 'alice',
    minX: '0',
    minY: '0',
    maxX: '511',
    maxY: '511',
    width: 512,
    height: 512,
    createdAt: 0,
    members: [],
  });
  const bobClaim = parseClaimDTO({
    id: 2,
    owner: 'Bob',
    ownerKey: 'bob',
    minX: '600',
    minY: '0',
    maxX: '700',
    maxY: '100',
    width: 101,
    height: 101,
    createdAt: 0,
    members: [{ username: 'Alice', role: 'editor' }],
  });

  // Ignores Alice's own claim (case-insensitive) even on total overlap.
  assert.equal(findOverlappingOtherClaim([aliceClaim, bobClaim], -100n, -100n, 411n, 411n, 'ALICE'), null);
  // Still catches Bob's claim even though Alice is an editor on it.
  assert.equal(findOverlappingOtherClaim([aliceClaim, bobClaim], 500n, 0n, 600n, 100n, 'alice')?.id, 2);
  // Adjacent without touching returns null.
  assert.equal(findOverlappingOtherClaim([aliceClaim, bobClaim], 512n, 0n, 599n, 100n, 'charlie'), null);
});

test('publicEdit allows any user to draw while preserving ownership metadata', () => {
  const openClaim = parseClaimDTO({
    id: 9,
    owner: 'Alice',
    ownerKey: 'alice',
    minX: '10',
    minY: '10',
    maxX: '49',
    maxY: '49',
    width: 40,
    height: 40,
    publicEdit: true,
    createdAt: 0,
    members: [],
  });

  assert.equal(openClaim.publicEdit, true);
  assert.equal(claimRoleForUser(openClaim, 'Dave'), 'viewer');
  assert.equal(canUserDrawInClaim(openClaim, 'Dave'), true);
  assert.equal(canUserDrawInClaim(openClaim, ''), false);
  assert.equal(findBlockingClaimForPoint([openClaim], 20n, 20n, 'Dave'), null);
  assert.equal(findBlockingClaimForPoint([openClaim], 20n, 20n, '')?.owner, 'Alice');
  assert.equal(findBlockingClaimForRect([openClaim], 0n, 0n, 30n, 30n, 'Dave'), null);
});
