import { useMemo, useRef, useState } from "react";
import { Image, Modal, PanResponder, Pressable, Text, View, useWindowDimensions } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { clampPan, clampZoom, dragPan, pinchScale, swipeDirection, zoomBy } from "@/src/utils/image-zoom";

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

  // Live refs: PanResponder is created once, so reading scale/pan state in
  // its handlers froze them at 1x/{0,0} and zoomed image never moved.
  const scaleRef = useRef(1); const panRef = useRef({ x: 0, y: 0 }); const currentRef = useRef(0);
  currentRef.current = current;
  const setZoomPan = (s: number, p2: { x: number; y: number }) => { scaleRef.current = s; panRef.current = p2; setScale(s); setPan(p2); };
  const reset = () => setZoomPan(1, { x: 0, y: 0 });
  const go = (dir: "prev" | "next") => {
    const cur = currentRef.current;
    const next = dir === "next" ? Math.min(images.length - 1, cur + 1) : Math.max(0, cur - 1);
    if (next !== cur) { reset(); onIndex(next); }
  };
  const applyZoom = (next: number) => {
    const s = clampZoom(next);
    setZoomPan(s, clampPan(panRef.current, s, { width, height }));
  };

  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onStartShouldSetPanResponderCapture: () => true,
    onMoveShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponderCapture: () => true,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: (e) => {
      const touches = e.nativeEvent.touches || [];
      if (touches.length >= 2) {
        const dx = touches[0].pageX - touches[1].pageX;
        const dy = touches[0].pageY - touches[1].pageY;
        gesture.current = { mode: "pinch", startScale: scaleRef.current, startDist: Math.hypot(dx, dy), startPan: panRef.current, startX: 0, startY: 0 };
      } else {
        gesture.current = { mode: "drag", startScale: scaleRef.current, startDist: 0, startPan: panRef.current, startX: e.nativeEvent.pageX, startY: e.nativeEvent.pageY };
      }
    },
    onPanResponderMove: (e) => {
      const g = gesture.current; if (!g) return;
      const touches = e.nativeEvent.touches || [];
      if (touches.length >= 2) {
        const dx = touches[0].pageX - touches[1].pageX;
        const dy = touches[0].pageY - touches[1].pageY;
        if (g.mode !== "pinch") {
          gesture.current = { mode: "pinch", startScale: scaleRef.current, startDist: Math.hypot(dx, dy), startPan: panRef.current, startX: 0, startY: 0 };
          return;
        }
        applyZoom(pinchScale(g.startScale, g.startDist, Math.hypot(dx, dy)));
      } else if (g.mode === "drag" && scaleRef.current > 1.02) {
        setZoomPan(scaleRef.current, dragPan(g.startPan, e.nativeEvent.pageX - g.startX, e.nativeEvent.pageY - g.startY, scaleRef.current, { width, height }));
      }
    },
    onPanResponderRelease: (e) => {
      const g = gesture.current; gesture.current = null;
      if (g?.mode === "drag") {
        const dir = swipeDirection(e.nativeEvent.pageX - g.startX, scaleRef.current);
        if (dir) go(dir);
      }
    },
  }), [width, height, images.length]);

  if (!visible) return null;
  const btn = { width: 48, height: 48, borderRadius: 24, backgroundColor: "rgba(0,0,0,0.65)", alignItems: "center" as const, justifyContent: "center" as const };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.96)" }} testID="zoomable-image-viewer">
        <View style={{ flex: 1, overflow: "hidden" }} testID="image-zoom-surface" {...responder.panHandlers}>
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
