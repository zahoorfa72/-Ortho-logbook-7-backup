// Pure online / last-online logic for admin User management.
// No React Native imports so the guard test can import it directly.
//
// Presence source: the existing devices.last_seen_at heartbeat
// (registerOrthoDevice, re-registered by the sync pass at most every
// 45 s while the app is open/foreground on Android and web). A user is
// "online" when their newest device heartbeat is within the threshold;
// otherwise the label says how long ago they were last online.

export const ONLINE_THRESHOLD_MS = 150_000; // 2.5 min: heartbeat 45 s + sync slack

export type PresenceLabel = { online: boolean; label: string };

export function presenceLabel(
  lastSeenAt: string | number | null | undefined,
  now: number = Date.now(),
): PresenceLabel {
  const seen = typeof lastSeenAt === "number"
    ? lastSeenAt
    : Date.parse(String(lastSeenAt || ""));
  if (!Number.isFinite(seen) || seen <= 0) {
    return { online: false, label: "○ Offline · never online yet" };
  }
  const agoMs = Math.max(0, now - seen);
  if (agoMs < ONLINE_THRESHOLD_MS) {
    return { online: true, label: "● Online now" };
  }
  const minutes = Math.floor(agoMs / 60_000);
  let ago: string;
  if (minutes < 60) ago = minutes <= 1 ? "1 min ago" : `${minutes} min ago`;
  else if (minutes < 60 * 24) {
    const hours = Math.floor(minutes / 60);
    ago = hours === 1 ? "1 hr ago" : `${hours} hr ago`;
  } else if (minutes < 60 * 24 * 30) {
    const days = Math.floor(minutes / (60 * 24));
    ago = days === 1 ? "1 day ago" : `${days} days ago`;
  } else {
    ago = new Date(seen).toLocaleDateString();
  }
  return { online: false, label: `○ Offline · last online ${ago}` };
}
