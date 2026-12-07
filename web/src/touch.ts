export interface PinchPoint {
  x: number;
  y: number;
}

export interface PinchMetrics {
  midX: number;
  midY: number;
  dist: number;
}

export function pinchMetrics(a: PinchPoint, b: PinchPoint): PinchMetrics {
  return {
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2,
    dist: Math.hypot(b.x - a.x, b.y - a.y),
  };
}

export function computePinchZoomIdx(
  startZoomIdx: number,
  startDist: number,
  curDist: number,
  zoomCount: number
): number {
  if (zoomCount <= 1) return 0;
  const safeStart = Math.max(10, startDist);
  const ratio = Math.max(0.1, curDist / safeStart);
  const steps = Math.round(Math.log2(ratio));
  return Math.max(0, Math.min(zoomCount - 1, startZoomIdx + steps));
}

export function computePinchCamera(
  anchorWX: bigint,
  anchorWY: bigint,
  midX: number,
  midY: number,
  rectLeft: number,
  rectTop: number,
  rectWidth: number,
  rectHeight: number,
  viewW: number,
  viewH: number
): { camX: bigint; camY: bigint } {
  const fracX = (midX - rectLeft) / Math.max(1, rectWidth);
  const fracY = (midY - rectTop) / Math.max(1, rectHeight);
  return {
    camX: anchorWX - BigInt(Math.round(fracX * viewW)),
    camY: anchorWY - BigInt(Math.round(fracY * viewH)),
  };
}
