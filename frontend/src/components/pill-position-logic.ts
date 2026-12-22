// Pure position logic for the movable sync/backup indicator pills.
// No React Native imports so the guard test can import it directly.
//
// Default: right edge, vertically centred, stacked — away from the top
// header buttons and the bottom tab bar / Save-action buttons, which is
// where the old bottom defaults overlapped options. A saved position is
// kept exactly as the user dropped it UNLESS it sits in the header zone
// or the bottom action zone, or overlaps the other pill: then it
// auto-moves to the nearest safe spot (and that spot is saved). The
// pills stay draggable anywhere the user drops them outside those
// zones, with the position saved across restarts.

export type PillRect = { x: number; y: number; width: number; height: number };
export type PillBounds = { width: number; height: number; topInset: number; bottomInset: number };

export const PILL_HEADER_ZONE = 168; // below status bar: header/back buttons + screen title + first options row (pills overlapped the title at 56)
export const PILL_BOTTOM_ZONE = 170; // tab bar + bottom Save/action buttons (old defaults sat here)
export const PILL_GAP = 8;

export function safePillDefaults(bounds: PillBounds, pillWidth = 190): {
  sync: { x: number; y: number };
  backup: { x: number; y: number };
} {
  const x = Math.max(8, bounds.width - pillWidth - 8);
  const midY = Math.round(bounds.height * 0.42);
  return {
    backup: { x, y: midY },
    sync: { x, y: midY + 38 },
  };
}

export function clampPill(
  pos: { x: number; y: number }, size: { width: number; height: number }, bounds: PillBounds,
): { x: number; y: number } {
  return {
    x: Math.min(Math.max(4, pos.x), Math.max(4, bounds.width - size.width - 4)),
    y: Math.min(Math.max(4, pos.y), Math.max(4, bounds.height - size.height - 4)),
  };
}

export function pillInForbiddenZone(
  pos: { x: number; y: number }, size: { width: number; height: number }, bounds: PillBounds,
): boolean {
  if (pos.y < bounds.topInset + PILL_HEADER_ZONE) return true;
  if (pos.y + size.height > bounds.height - bounds.bottomInset - PILL_BOTTOM_ZONE) return true;
  return false;
}

export function pillsOverlap(a: PillRect, b: PillRect): boolean {
  return a.x < b.x + b.width + PILL_GAP && b.x < a.x + a.width + PILL_GAP &&
    a.y < b.y + b.height + PILL_GAP && b.y < a.y + a.height + PILL_GAP;
}

/**
 * Resolve where a pill actually sits: saved/default position clamped,
 * auto-moved out of header/bottom-action zones and away from the other
 * pill. `moved` tells the caller to persist the corrected position.
 */
export function resolvePillPosition(input: {
  saved: { x: number; y: number } | null;
  fallback: { x: number; y: number };
  size: { width: number; height: number };
  bounds: PillBounds;
  other?: PillRect | null;
}): { position: { x: number; y: number }; moved: boolean } {
  const { size, bounds } = input;
  let pos = clampPill(input.saved || input.fallback, size, bounds);
  let moved = false;
  if (pillInForbiddenZone(pos, size, bounds)) {
    pos = clampPill(input.fallback, size, bounds);
    moved = true;
  }
  if (input.other && pillsOverlap({ ...pos, ...size }, input.other)) {
    const below = clampPill(
      { x: pos.x, y: input.other.y + input.other.height + PILL_GAP }, size, bounds);
    const above = clampPill(
      { x: pos.x, y: input.other.y - size.height - PILL_GAP }, size, bounds);
    const candidates = [below, above, clampPill(input.fallback, size, bounds)];
    pos = candidates.find((c) =>
      !pillInForbiddenZone(c, size, bounds) &&
      !pillsOverlap({ ...c, ...size }, input.other as PillRect)) || below;
    moved = true;
  }
  return { position: pos, moved };
}
