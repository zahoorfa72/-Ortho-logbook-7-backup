// Pure zoom/pan/swipe logic for patient image viewer (guard-tested).
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 5;

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale));
}

export function zoomBy(scale: number, factor: number): number {
  return clampZoom(clampZoom(scale) * factor);
}

/** Keep the zoomed image from being panned completely off screen. */
export function clampPan(
  pan: { x: number; y: number },
  scale: number,
  box: { width: number; height: number },
): { x: number; y: number } {
  const s = clampZoom(scale);
  if (s <= 1) return { x: 0, y: 0 };
  const maxX = (box.width * (s - 1)) / 2;
  const maxY = (box.height * (s - 1)) / 2;
  return {
    x: Math.max(-maxX, Math.min(maxX, pan.x || 0)),
    y: Math.max(-maxY, Math.min(maxY, pan.y || 0)),
  };
}

/** Horizontal swipe at 1x moves between images; zoomed swipe pans instead. */
export function swipeDirection(dx: number, scale: number): "prev" | "next" | null {
  if (clampZoom(scale) > 1.02) return null;
  if (dx <= -60) return "next";
  if (dx >= 60) return "prev";
  return null;
}

export function pinchScale(startScale: number, startDistance: number, distance: number): number {
  if (!startDistance || startDistance <= 0) return clampZoom(startScale);
  return clampZoom(startScale * (distance / startDistance));
}

/** Drag pan from gesture start, clamped. */
export function dragPan(startPan:{x:number;y:number},dx:number,dy:number,scale:number,box:{width:number;height:number}){return clampPan({x:startPan.x+dx,y:startPan.y+dy},scale,box);}

/** Double-tap toggles between fit (1x) and a readable 2.5x zoom. */
export function doubleTapZoom(scale: number): number {
  return clampZoom(scale) > 1.02 ? 1 : 2.5;
}

/** Two quick, nearly stationary taps count as a double tap. */
export function isDoubleTap(prevAt: number, nowAt: number, dx: number, dy: number): boolean {
  return prevAt > 0 && nowAt - prevAt <= 350 && Math.abs(dx) <= 12 && Math.abs(dy) <= 12;
}
