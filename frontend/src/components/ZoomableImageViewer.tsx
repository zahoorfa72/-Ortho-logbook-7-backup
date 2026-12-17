import { useRef, useState } from "react";
import { Image, Modal, PanResponder, Pressable, Text, View, useWindowDimensions } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { clampPan, clampZoom, pinchScale, swipeDirection, zoomBy } from "@/src/utils/image-zoom";

/**
 * Full-screen patient image viewer: pinch zoom in/out, drag to move the
 * zoomed image with finger, +/- and reset buttons, swipe (at 1x) or
 * prev/next buttons between images.
 */
export function ZoomableImageViewer({ images, index, onIndex, onClose }: {
  images: string[]; index: number | null;
  onIndex: (i: number) => void; onClose: () => void;
}) {
  const { width, height } = useWindowDimensions();
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const gesture = useRef<{ mode: string; startScale: number; startDist: number; startPan: { x: number; y: number }; startX: number; startY: number } | null>(null);
  const visible = index !== null && images.length > 0;
  const current = visible ? Math.max(0, Math.min(images.length - 1, index as number)) : 0;

  const reset = () => { setScale(1); setPan({ x: 0, y: 0 }); };
  const go = (dir: "prev" | "next") => {
    const next = dir === "next" ? Math.min(images.length - 1, current + 1) : Math.max(0, current - 1);
    if (next !== current) { reset(); onIndex(next); }
  };
  const applyZoom = (next: number) => {
    const s = clampZoom(next);
    setScale(s);
    setPan((p) => clampPan(p, s, { width, height }));
  };

  const responder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const touches = e.nativeEvent.touches || [];
      if (touches.length >= 2) {
        const dx = touches[0].pageX - touches[1].pageX;
        const dy = touches[0].pageY - touches[1].pageY;
        gesture.current = { mode: "pinch", startScale: scale, startDist: Math.hypot(dx, dy), startPan: pan, startX: 0, startY: 0 };
      } else {
        gesture.current = { mode: "drag", startScale: scale, startDist: 0, startPan: pan, startX: e.nativeEvent.pageX, startY: e.nativeEvent.pageY };
      }
    },
    onPanResponderMove: (e) => {
      const g = gesture.current; if (!g) return;
      const touches = e.nativeEvent.touches || [];
      if (touches.length >= 2) {
        const dx = touches[0].pageX - touches[1].pageX;
        const dy = touches[0].pageY - touches[1].pageY;
        if (g.mode !== "pinch") {
          gesture.current = { mode: "pinch", startScale: scale, startDist: Math.hypot(dx, dy), startPan: pan, startX: 0, startY: 0 };
          return;
        }
        applyZoom(pinchScale(g.startScale, g.startDist, Math.hypot(dx, dy)));
      } else if (g.mode === "drag" && scale > 1.02) {
        setPan(clampPan(
          { x: g.startPan.x + (e.nativeEvent.pageX - g.startX), y: g.startPan.y + (e.nativeEvent.pageY - g.startY) },
          scale, { width, height },
        ));
      }
    },
    onPanResponderRelease: (e) => {
      const g = gesture.current; gesture.current = null;
      if (g?.mode === "drag") {
        const dir = swipeDirection(e.nativeEvent.pageX - g.startX, scale);
        if (dir) go(dir);
      }
    },
  })).current;

  if (!visible) return null;
  const btn = { width: 48, height: 48, borderRadius: 24, backgroundColor: "rgba(0,0,0,0.65)", alignItems: "center" as const, justifyContent: "center" as const };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.96)" }} testID="zoomable-image-viewer">
        <View style={{ flex: 1, overflow: "hidden" }} {...responder.panHandlers}>
          <Image
            source={{ uri: images[current] }}
            style={{ width, height: height - 150, transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }] }}
            resizeMode="contain"
          />
        </View>
        <Text style={{ color: "#fff", textAlign: "center", paddingVertical: 6 }}>
          Image {current + 1} of {images.length} · {Math.round(scale * 100)}% — pinch to zoom, drag to move, swipe for next
        </Text>
        <View style={{ flexDirection: "row", justifyContent: "center", gap: 12, paddingBottom: 28 }}>
          <Pressable style={btn} onPress={() => go("prev")} testID="image-prev" accessibilityLabel="Previous image"><Ionicons name="chevron-back" size={26} color="#fff" /></Pressable>
          <Pressable style={btn} onPress={() => applyZoom(zoomBy(scale, 0.75))} testID="image-zoom-out" accessibilityLabel="Zoom out"><Ionicons name="remove" size={26} color="#fff" /></Pressable>
          <Pressable style={btn} onPress={reset} testID="image-zoom-reset" accessibilityLabel="Reset zoom"><Ionicons name="scan-outline" size={22} color="#fff" /></Pressable>
          <Pressable style={btn} onPress={() => applyZoom(zoomBy(scale, 1.35))} testID="image-zoom-in" accessibilityLabel="Zoom in"><Ionicons name="add" size={26} color="#fff" /></Pressable>
          <Pressable style={btn} onPress={() => go("next")} testID="image-next" accessibilityLabel="Next image"><Ionicons name="chevron-forward" size={26} color="#fff" /></Pressable>
          <Pressable style={btn} onPress={onClose} testID="image-viewer-close" accessibilityLabel="Close image"><Ionicons name="close" size={26} color="#fff" /></Pressable>
        </View>
      </View>
    </Modal>
  );
}
