export interface AuthUser {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string;
}

export interface StarterBoundsDTO {
  minX: string;
  minY: string;
  maxX: string;
  maxY: string;
  centerX?: string;
  centerY?: string;
  tag?: string;
}

export interface StarterBounds {
  minX: bigint;
  minY: bigint;
  maxX: bigint;
  maxY: bigint;
  centerX: bigint;
  centerY: bigint;
  tag: string;
}

export interface MeResponseDTO {
  authEnabled: boolean;
  authenticated: boolean;
  allowGuestDraw: boolean;
  user: AuthUser | null;
  starterBounds: StarterBoundsDTO | null;
}

export interface AuthState {
  authEnabled: boolean;
  authenticated: boolean;
  allowGuestDraw: boolean;
  user: AuthUser | null;
  starterBounds: StarterBounds | null;
  userKey: string;
}

export function parseStarterBounds(dto: StarterBoundsDTO | null | undefined): StarterBounds | null {
  if (!dto) return null;
  try {
    const minX = BigInt(dto.minX);
    const minY = BigInt(dto.minY);
    const maxX = BigInt(dto.maxX);
    const maxY = BigInt(dto.maxY);
    if (maxX < minX || maxY < minY) return null;
    const centerX = dto.centerX ? BigInt(dto.centerX) : (minX + maxX + 1n) / 2n;
    const centerY = dto.centerY ? BigInt(dto.centerY) : (minY + maxY + 1n) / 2n;
    const tag = (dto.tag ?? '').trim();
    return { minX, minY, maxX, maxY, centerX, centerY, tag };
  } catch {
    return null;
  }
}

export function boundsOverlap(
  aMinX: bigint,
  aMinY: bigint,
  aMaxX: bigint,
  aMaxY: bigint,
  b: StarterBounds
): boolean {
  const loX = aMinX < aMaxX ? aMinX : aMaxX;
  const hiX = aMinX < aMaxX ? aMaxX : aMinX;
  const loY = aMinY < aMaxY ? aMinY : aMaxY;
  const hiY = aMinY < aMaxY ? aMaxY : aMinY;
  return loX <= b.maxX && hiX >= b.minX && loY <= b.maxY && hiY >= b.minY;
}

export function pointInBounds(x: bigint, y: bigint, b: StarterBounds): boolean {
  return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
}

export function rectInBounds(
  minX: bigint,
  minY: bigint,
  maxX: bigint,
  maxY: bigint,
  b: StarterBounds
): boolean {
  const loX = minX < maxX ? minX : maxX;
  const hiX = minX < maxX ? maxX : minX;
  const loY = minY < maxY ? minY : maxY;
  const hiY = minY < maxY ? maxY : minY;
  return loX >= b.minX && hiX <= b.maxX && loY >= b.minY && hiY <= b.maxY;
}

export function clampCameraToBounds(
  camX: bigint,
  camY: bigint,
  viewW: number,
  viewH: number,
  b: StarterBounds
): readonly [bigint, bigint] {
  const w = BigInt(Math.max(1, Math.trunc(viewW)));
  const h = BigInt(Math.max(1, Math.trunc(viewH)));
  const rawMaxX = b.maxX - w + 1n;
  const maxCamX = rawMaxX >= b.minX ? rawMaxX : b.minX;
  const rawMaxY = b.maxY - h + 1n;
  const maxCamY = rawMaxY >= b.minY ? rawMaxY : b.minY;

  let x = camX;
  if (x < b.minX) x = b.minX;
  if (x > maxCamX) x = maxCamX;

  let y = camY;
  if (y < b.minY) y = b.minY;
  if (y > maxCamY) y = maxCamY;

  return [x, y];
}

export function buildTwitchLoginURL(hash: string): string {
  const trimmed = hash.trim();
  if (trimmed.startsWith('#') && trimmed.length > 1) {
    return `/auth/twitch/login?hash=${encodeURIComponent(trimmed)}`;
  }
  return '/auth/twitch/login';
}

export function isSafeAvatarURL(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
