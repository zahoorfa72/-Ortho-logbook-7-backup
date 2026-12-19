import React, { useEffect, useRef, useState } from "react";
import { Animated, PanResponder, useWindowDimensions } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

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
  const [position] = useState(() => new Animated.ValueXY(defaultPosition));
  const sizeRef = useRef({ width: 160, height: 30 });
  const boundsRef = useRef({ width, height });
  boundsRef.current = { width, height };
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  const currentRef = useRef(defaultPosition);

  const clamp = (x: number, y: number) => {
    const { width: w, height: h } = boundsRef.current;
    return {
      x: Math.min(Math.max(4, x), Math.max(4, w - sizeRef.current.width - 4)),
      y: Math.min(Math.max(4, y), Math.max(4, h - sizeRef.current.height - 4)),
    };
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
          const next = clamp(saved.x, saved.y);
          currentRef.current = next;
          position.setValue(next);
        }
      })
      .catch(() => {});
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  // Rotation / window resize: pull the pill back inside the new bounds.
  useEffect(() => {
    const next = clamp(currentRef.current.x, currentRef.current.y);
    if (next.x !== currentRef.current.x || next.y !== currentRef.current.y) {
      currentRef.current = next;
      position.setValue(next);
    }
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
        currentRef.current = dropped;
        position.setValue(dropped);
        // A short touch is a tap (refresh/retry); a drag only moves the pill.
        if (Math.abs(gesture.dx) < 8 && Math.abs(gesture.dy) < 8) {
          onTapRef.current?.();
        } else {
          AsyncStorage.setItem(storageKey, JSON.stringify(dropped)).catch(() => {});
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
