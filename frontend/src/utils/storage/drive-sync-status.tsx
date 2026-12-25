import React, { useEffect, useState } from "react";
import { ActivityIndicator, Text, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MovableOverlayPill } from "@/src/components/movable-overlay-pill";
import { safePillDefaults } from "@/src/components/pill-position-logic";

export type DriveSyncState =
  | { phase: "idle"; updates: number; message: string; source?: "backup" | "pdf" }
  | { phase: "waiting"; updates: number; message: string; source?: "backup" | "pdf" }
  | { phase: "uploading"; updates: number; message: string; source?: "backup" | "pdf" }
  | { phase: "watching"; updates: 0; message: string; source?: "backup" | "pdf" }
  | { phase: "success"; updates: 0; message: string; source?: "backup" | "pdf" }
  | { phase: "error"; updates: number; message: string; source?: "backup" | "pdf" };

// Stable indicator rules (the pill used to show/hide/show/hide):
// - A brief check/upload that finishes inside SHOW_DELAY_MS never appears:
//   the "uploading" state is held back, and a fast "already current"
//   success is swallowed instead of flashing the pill on and off.
// - Once shown, success/error stay for a minimum hold before auto-hiding,
//   and a new real state cancels the pending hide instead of racing it.
// - Trivial progress (trash 0/0, master 0.0 MB) is ignored outright; it
//   used to render null mid-upload, which read as the pill blinking.
// - Patient-PDF states never overwrite a main backup that is waiting or
//   uploading, so a PDF success cannot hide the backup indicator early.
const SHOW_DELAY_MS = 900;
const SUCCESS_HOLD_MS = 5000;
const ERROR_HOLD_MS = 15000;

let current: DriveSyncState = { phase: "idle", updates: 0, message: "" };
let currentShownAt = 0;
let pendingShow: DriveSyncState | null = null;
let pendingShowTimer: ReturnType<typeof setTimeout> | null = null;
let autoHideTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<(state: DriveSyncState) => void>();
let refreshHandler: (() => void) | null = null;

export function setDriveSyncRefreshHandler(handler: (() => void) | null) {
  refreshHandler = handler;
}

function emit(next: DriveSyncState) {
  if (current.phase === next.phase && current.updates === next.updates && current.message === next.message) return;
  const wasIdle = current.phase === "idle";
  current = next;
  if (wasIdle && next.phase !== "idle") currentShownAt = Date.now();
  listeners.forEach((listener) => listener(current));
}

function cancelPendingShow() {
  pendingShow = null;
  if (pendingShowTimer) { clearTimeout(pendingShowTimer); pendingShowTimer = null; }
}

function cancelAutoHide() {
  if (autoHideTimer) { clearTimeout(autoHideTimer); autoHideTimer = null; }
}

function scheduleAutoHide(phase: "success" | "error") {
  cancelAutoHide();
  autoHideTimer = setTimeout(() => {
    autoHideTimer = null;
    // Only hide the state that scheduled this; a newer state already
    // cancelled the timer, so reaching here with a different phase means
    // the indicator must stay.
    if (current.phase === phase) emit({ phase: "idle", updates: 0, message: "" });
  }, phase === "error" ? ERROR_HOLD_MS : SUCCESS_HOLD_MS);
}

const TRIVIAL_PROGRESS = /0\/0|0\.0 MB received|0\.0% \(0 KB/;
const BRIEF_CHECK = /Checking whether saved data changed|Checking saved records for changes/;

export function setDriveSyncState(next: DriveSyncState) {
  if (TRIVIAL_PROGRESS.test(next.message || "")) return;

  // A patient PDF finishing must not replace/hide a main backup that is
  // still waiting or uploading; the backup's own state decides the pill.
  if (next.source === "pdf" && (current.phase === "uploading" || current.phase === "waiting") && current.source !== "pdf") return;

  if (next.phase === "uploading" || (next.phase === "waiting" && BRIEF_CHECK.test(next.message || ""))) {
    if (current.phase !== "idle") {
      // Already visible: update in place, no show/hide cycle.
      cancelAutoHide();
      cancelPendingShow();
      emit(next);
      return;
    }
    // Hold brief checks back; only a transfer that is still running after
    // the delay earns the pill.
    pendingShow = next;
    if (!pendingShowTimer) {
      pendingShowTimer = setTimeout(() => {
        pendingShowTimer = null;
        if (pendingShow) { const state = pendingShow; pendingShow = null; emit(state); }
      }, SHOW_DELAY_MS);
    }
    return;
  }

  if (next.phase === "success") {
    const wasPendingBrief = pendingShow !== null;
    cancelPendingShow();
    const alreadyCurrent = /already current|no changed records/i.test(next.message || "");
    const userAsked = /up to date/i.test(next.message || "");
    // Fast no-change check: nothing was shown, show nothing now either.
    if (alreadyCurrent && !userAsked && current.phase === "idle" && wasPendingBrief) return;
    if (alreadyCurrent && !userAsked && current.phase === "idle" && Date.now() - currentShownAt > SUCCESS_HOLD_MS) return;
    cancelAutoHide();
    emit(next);
    scheduleAutoHide("success");
    return;
  }

  if (next.phase === "error") {
    cancelPendingShow();
    cancelAutoHide();
    emit(next);
    scheduleAutoHide("error");
    return;
  }

  if (next.phase === "idle") {
    cancelPendingShow();
    // Respect the minimum hold: an early idle request re-arms the hide
    // timer for the remaining time instead of blinking the pill away.
    if (current.phase === "success" || current.phase === "error") {
      const hold = current.phase === "error" ? ERROR_HOLD_MS : SUCCESS_HOLD_MS;
      if (Date.now() - currentShownAt < hold) { scheduleAutoHide(current.phase); return; }
    }
    cancelAutoHide();
    emit(next);
    return;
  }

  // waiting (sign-in / paused / newer edits queued) and watching are real,
  // user-relevant states: show them immediately and keep them up.
  cancelPendingShow();
  cancelAutoHide();
  emit(next);
}

export function subscribeDriveSync(listener: (state: DriveSyncState) => void) {
  listeners.add(listener);
  listener(current);
  return () => { listeners.delete(listener); };
}

export function DriveSyncIndicator() {
  const [state, setState] = useState<DriveSyncState>(current);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  useEffect(() => subscribeDriveSync(setState), []);

  if (state.phase === "idle") return null;
  const active = state.phase === "waiting" || state.phase === "uploading" || state.phase === "watching";
  const backgroundColor = state.phase === "error" ? "#FEE2E2" : state.phase === "success" ? "#DCFCE7" : "#DBEAFE";
  const color = state.phase === "error" ? "#991B1B" : state.phase === "success" ? "#166534" : "#1D4ED8";
  const pct = /([0-9]+(?:\.[0-9]+)?)%/.exec(state.message || "")?.[1];
  const label = state.phase === "waiting"
    ? "Backup waiting"
    : state.phase === "uploading"
      ? `Uploading backup${pct ? ` ${Math.round(Number(pct))}%` : "…"}`
      : state.phase === "watching" ? "Drive backup watching" : state.phase === "success" ? "Backup uploaded" : state.phase === "error" ? ("Drive backup failed · tap to retry · " + String(state.message || "").replace(/^Drive backup failed:\s*/i, "").slice(0, 90)) : "Uploading backup…";

  return (
    <MovableOverlayPill
      storageKey="ortho_drive_pill_position_v4"
      defaultPosition={safePillDefaults({ width, height, topInset: insets.top, bottomInset: insets.bottom }).backup}
      onTap={() => refreshHandler?.()}
      style={{ maxWidth: 330, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 4, borderRadius: 14, backgroundColor, opacity: 0.94 }}
    >
      {active ? <ActivityIndicator size="small" color={color} /> : null}
      <Text numberOfLines={2} style={{ color, fontSize: 10, fontWeight: "700", flexShrink: 1 }}>{label}</Text>
    </MovableOverlayPill>
  );
}
