import React, { useEffect, useState } from "react";
import { ActivityIndicator, Animated, PanResponder, Text, useWindowDimensions } from "react-native";

export type DriveSyncState =
  | { phase: "idle"; updates: number; message: string }
  | { phase: "waiting"; updates: number; message: string }
  | { phase: "uploading"; updates: number; message: string }
  | { phase: "watching"; updates: 0; message: string }
  | { phase: "success"; updates: 0; message: string }
  | { phase: "error"; updates: number; message: string };

let current: DriveSyncState = { phase: "idle", updates: 0, message: "" };
const listeners = new Set<(state: DriveSyncState) => void>();
let refreshHandler: (() => void) | null = null;

export function setDriveSyncRefreshHandler(handler: (() => void) | null) {
  refreshHandler = handler;
}

export function setDriveSyncState(next: DriveSyncState) {
  if (current.phase === next.phase && current.updates === next.updates && current.message === next.message) return;
  current = next;
  listeners.forEach((listener) => listener(current));
}

export function subscribeDriveSync(listener: (state: DriveSyncState) => void) {
  listeners.add(listener);
  listener(current);
  return () => { listeners.delete(listener); };
}

export function DriveSyncIndicator() {
  const [state, setState] = useState<DriveSyncState>(current);
  const { width, height } = useWindowDimensions();
  // Created once via state initializers (not ref reads during render) so
  // the pill can be dragged; the values never change after first render.
  const [position] = useState(() => new Animated.ValueXY({ x: 8, y: Math.max(120, height - 150) })) // bottom area, never covers header/tabs;
  const [panResponder] = useState(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 3 || Math.abs(gesture.dy) > 3,
    onPanResponderGrant: () => {
      position.stopAnimation((value) => {
        position.setOffset(value);
        position.setValue({ x: 0, y: 0 });
      });
    },
    onPanResponderMove: Animated.event([null, { dx: position.x, dy: position.y }], { useNativeDriver: false }),
    onPanResponderRelease: (_, gesture) => {
      position.flattenOffset();
      // A short touch refreshes/retries Drive sync; a drag only moves the tag.
      if (Math.abs(gesture.dx) < 8 && Math.abs(gesture.dy) < 8) refreshHandler?.();
    },
    onPanResponderTerminate: () => position.flattenOffset(),
  }));
  useEffect(() => subscribeDriveSync(setState), []);

  // Keep the confirmed upload visible long enough to notice; a new sync state replaces it.
  // An error banner must also clear by itself: it is absolutely positioned
  // over the screen, and leaving it up forever covered action buttons (for
  // example "Scan Existing Images" on Edit Patient) until the user happened
  // to drag it away. The queue itself is unaffected — a pending retry still
  // re-shows the indicator when it runs.
  useEffect(() => {
    if (state.phase !== "success" && state.phase !== "error") return;
    const timer = setTimeout(() => setDriveSyncState({ phase: "idle", updates: 0, message: "" }), state.phase === "error" ? 15000 : 7000);
    return () => clearTimeout(timer);
  }, [state.phase, state.message]);

  if (state.phase === "idle") return null;
  // Trivial progress (trash 0/0, master 0.0 MB) never shows as banner.
  if (/0\/0|0\.0 MB received|0\.0% \(0 KB/.test(state.message || "")) return null;
  const active = state.phase === "waiting" || state.phase === "uploading" || state.phase === "watching";
  const backgroundColor = state.phase === "error" ? "#FEE2E2" : state.phase === "success" ? "#DCFCE7" : "#DBEAFE";
  const color = state.phase === "error" ? "#991B1B" : state.phase === "success" ? "#166534" : "#1D4ED8";
  const pct = /([0-9]+(?:\.[0-9]+)?)%/.exec(state.message || "")?.[1];
  const label = state.phase === "waiting"
    ? "Backup waiting"
    : state.phase === "uploading"
      ? `Uploading backup${pct ? ` ${Math.round(Number(pct))}%` : "…"}`
      : state.phase === "watching" ? "Drive backup watching" : state.phase === "success" ? "Backup uploaded" : state.phase === "error" ? (state.message || "Backup error") : "Uploading backup…";

  return (
    <Animated.View {...panResponder.panHandlers} style={{ maxWidth: "100%" as any, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 4, borderRadius: 14, backgroundColor, opacity: 0.94 }}>
      {active ? <ActivityIndicator size="small" color={color} /> : null}
      <Text numberOfLines={1} style={{ color, fontSize: 10, fontWeight: "700", flexShrink: 1 }}>{label}</Text>
    </Animated.View>
  );
}
