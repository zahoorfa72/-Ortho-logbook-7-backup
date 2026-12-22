import React, { useEffect, useRef, useState } from "react";
import { Animated, PanResponder, useWindowDimensions } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  clampPill, resolvePillPosition, type PillRect,
} from "@/src/components/pill-position-logic";

// Live rects of the mounted pills, so each pill can auto-move when it
// would overlap the other indicator. Keyed by storageKey.
const pillRects = new Map<string, PillRect>();
function otherPillRect(storageKey: string): PillRect | null {
  for (const [key, rect] of pillRects) if (key !== storageKey) return rect;
  return null;
}

// A status pill that floats over the whole app screen and can be dragged
// anywhere on it. The old Drive/Supabase pills created a PanResponder but
// never applied the animated position to their style, and they sat in the
// layout flow at the top — so dragging changed values nobody rendered and
// the pill never moved, while appearing/disappearing shifted the screen.
// This component renders absolutely positioned with the transform applied,
// clamps the pill inside the window, and saves the dropped position so it
// stays where the user put it across restarts. Only the pill itself takes
// touches; the overlay parent uses pointerEvents="box-none".
export function MovableOverlayPill({
  storageKey,
  defaultPosition,
  onTap,
  style,
  children,
}: {
  storageKey: string;
  defaultPosition: { x: number; y: number };
  onTap?: () => void;
  style?: any;
  children: React.ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [position] = useState(() => new Animated.ValueXY(defaultPosition));
  const sizeRef = useRef({ width: 160, height: 30 });
  const boundsRef = useRef({ width, height });
  boundsRef.current = { width, height };
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  const currentRef = useRef(defaultPosition);

  const bounds = () => ({
    width: boundsRef.current.width, height: boundsRef.current.height,
    topInset: insets.top, bottomInset: insets.bottom,
  });
  const clamp = (x: number, y: number) =>
    clampPill({ x, y }, sizeRef.current, bounds());

  // Sit at the saved/default spot unless it overlaps header/bottom
  // buttons or the other pill: then auto-move to a safe spot and save
  // it. Still draggable anywhere safe, position saved as before.
  const settle = (candidate: { x: number; y: number } | null, persist: boolean) => {
    const { position: next, moved } = resolvePillPosition({
      saved: candidate, fallback: defaultPosition,
      size: sizeRef.current, bounds: bounds(), other: otherPillRect(storageKey),
    });
    currentRef.current = next;
    position.setValue(next);
    pillRects.set(storageKey, { ...next, ...sizeRef.current });
    if (persist && moved) {
      AsyncStorage.setItem(storageKey, JSON.stringify(next)).catch(() => {});
    }
    return next;
  };

  // Restore the saved position once; clamp it to this screen so a position
  // saved on a larger display can never strand the pill off-screen.
  useEffect(() => {
    let active = true;
    AsyncStorage.getItem(storageKey)
      .then((raw) => {
        if (!active || !raw) return;
        const saved = JSON.parse(raw);
        if (typeof saved?.x === "number" && typeof saved?.y === "number") {
          settle({ x: saved.x, y: saved.y }, true);
        } else {
          settle(null, false);
        }
      })
      .catch(() => { if (active) settle(null, false); });
    return () => { active = false; pillRects.delete(storageKey); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  // Rotation / window resize: pull the pill back inside the new bounds.
  useEffect(() => {
    settle({ ...currentRef.current }, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width, height]);

  const [panResponder] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 3 || Math.abs(gesture.dy) > 3,
      onPanResponderGrant: () => {
        position.stopAnimation((value) => {
          currentRef.current = value;
          position.setOffset(value);
          position.setValue({ x: 0, y: 0 });
        });
      },
      onPanResponderMove: Animated.event([null, { dx: position.x, dy: position.y }], { useNativeDriver: false }),
      onPanResponderRelease: (_, gesture) => {
        position.flattenOffset();
        const dropped = clamp(currentRef.current.x + gesture.dx, currentRef.current.y + gesture.dy);
        // A short touch is a tap (refresh/retry); a drag only moves the pill.
        if (Math.abs(gesture.dx) < 8 && Math.abs(gesture.dy) < 8) {
          currentRef.current = dropped;
          position.setValue(dropped);
          pillRects.set(storageKey, { ...dropped, ...sizeRef.current });
          onTapRef.current?.();
        } else {
          const settled = settle(dropped, false);
          AsyncStorage.setItem(storageKey, JSON.stringify(settled)).catch(() => {});
        }
      },
      onPanResponderTerminate: () => {
        position.flattenOffset();
        const settled = clamp(currentRef.current.x, currentRef.current.y);
        currentRef.current = settled;
        position.setValue(settled);
      },
    })
  );

  return (
    <Animated.View
      {...panResponder.panHandlers}
      onLayout={(event) => {
        sizeRef.current = {
          width: event.nativeEvent.layout.width,
          height: event.nativeEvent.layout.height,
        };
        settle({ ...currentRef.current }, true);
      }}
      style={[
        {
          position: "absolute",
          left: 0,
          top: 0,
          zIndex: 999,
          elevation: 12,
          transform: position.getTranslateTransform(),
        },
        style,
      ]}
    >
      {children}
    </Animated.View>
  );
}
