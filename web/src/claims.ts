import { clampWorld, MAX_CLAIM_H, MAX_CLAIM_W, MAX_WORLD } from './sha256.ts';

export type ClaimRole = 'owner' | 'admin' | 'editor' | 'viewer';

export interface ClaimMemberDTO {
  username: string;
  role: 'admin' | 'editor';
}

export interface ClaimDTO {
  id: number;
  owner: string;
  ownerKey: string;
  minX: string;
  minY: string;
  maxX: string;
  maxY: string;
  width: number;
  height: number;
  publicEdit?: boolean;
  createdAt: number;
  members: ClaimMemberDTO[];
}

export interface ClaimMember {
  username: string;
  userKey: string;
  role: 'admin' | 'editor';
}

export interface Claim {
  id: number;
  owner: string;
  ownerKey: string;
  minX: bigint;
  minY: bigint;
  maxX: bigint;
  maxY: bigint;
  width: number;
  height: number;
  publicEdit: boolean;
  createdAt: number;
  members: ClaimMember[];
}

export function normalizeUserKey(raw: string): string {
  return raw.trim().toLowerCase();
}

export function parseClaimDTO(dto: ClaimDTO): Claim {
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
      role: m.role,
    })),
  };
}

export function claimRoleForUser(claim: Claim, username: string): ClaimRole {
  const key = normalizeUserKey(username);
  if (!key) return 'viewer';
  if (claim.ownerKey === key) return 'owner';
  for (const m of claim.members) {
    if (m.userKey === key) return m.role;
  }
  return 'viewer';
}

export function canUserDrawInClaim(claim: Claim, username: string): boolean {
  if (normalizeUserKey(username) === '') return false;
  if (claim.publicEdit) return true;
  const role = claimRoleForUser(claim, username);
  return role === 'owner' || role === 'admin' || role === 'editor';
}

export function rectsOverlap(
  aMinX: bigint,
  aMinY: bigint,
  aMaxX: bigint,
  aMaxY: bigint,
  bMinX: bigint,
  bMinY: bigint,
  bMaxX: bigint,
  bMaxY: bigint
): boolean {
  return aMinX <= bMaxX && aMaxX >= bMinX && aMinY <= bMaxY && aMaxY >= bMinY;
}

export function claimCenter(claim: Claim): readonly [bigint, bigint] {
  return [
    claim.minX + BigInt(Math.floor(claim.width / 2)),
    claim.minY + BigInt(Math.floor(claim.height / 2)),
  ];
}

export interface ViewportClaimBounds {
  minX: bigint;
  minY: bigint;
  maxX: bigint;
  maxY: bigint;
  width: number;
  height: number;
}

/** Compute a 512×512 (MAX_CLAIM_W×MAX_CLAIM_H) claim centered on the user's current viewport. */
export function viewportClaimBounds(
  camX: bigint,
  camY: bigint,
  viewW: number,
  viewH: number
): ViewportClaimBounds {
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
    height: MAX_CLAIM_H,
  };
}

export function findBlockingClaimForPoint(
  claims: readonly Claim[],
  x: bigint,
  y: bigint,
  username: string
): Claim | null {
  for (const cl of claims) {
    if (x >= cl.minX && x <= cl.maxX && y >= cl.minY && y <= cl.maxY) {
      if (!canUserDrawInClaim(cl, username)) {
        return cl;
      }
    }
  }
  return null;
}

function normalizeRectBounds(
  minX: bigint,
  minY: bigint,
  maxX: bigint,
  maxY: bigint
): readonly [bigint, bigint, bigint, bigint] {
  return [
    minX < maxX ? minX : maxX,
    minY < maxY ? minY : maxY,
    minX < maxX ? maxX : minX,
    minY < maxY ? maxY : minY,
  ];
}

export function findBlockingClaimForRect(
  claims: readonly Claim[],
  minX: bigint,
  minY: bigint,
  maxX: bigint,
  maxY: bigint,
  username: string
): Claim | null {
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

export function findOverlappingOtherClaim(
  claims: readonly Claim[],
  minX: bigint,
  minY: bigint,
  maxX: bigint,
  maxY: bigint,
  username: string
): Claim | null {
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
