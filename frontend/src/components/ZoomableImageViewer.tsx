import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Image, Modal, PanResponder, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { clampPan, clampZoom, doubleTapZoom, dragPan, isDoubleTap, pinchScale, swipeDirection, zoomBy } from "@/src/utils/image-zoom";

export type ZoomableImageAction = {
  label: string; icon: string; testID: string; disabled?: boolean;
  onPress: (uri: string, index: number) => void;
};

/**
 * Full-screen patient image viewer: pinch zoom in/out, drag to move the
 * zoomed image with finger in every direction, double-tap zoom/reset,
 * +/- and reset buttons, swipe (at 1x) or prev/next buttons between images.
 *
 * Plain PanResponder on purpose: the old Edit Patient viewer used
 * gesture-handler/Reanimated worklets, but this app has no Babel worklet
 * plugin configured, so its pan callback never moved the image on the
 * phone. PanResponder needs no worklets and cannot be stolen by a
 * ScrollView/Pressable because the surface captures every touch.
 */
export function ZoomableImageViewer({ images, index, onIndex, onClose, actions, captions, sourceName, onSource }: {
  images: string[]; index: number | null;
  onIndex: (i: number) => void; onClose: () => void;
  actions?: ZoomableImageAction[];
  // 1.7.1 AI pictures: caption + source shown IN APP; external link
  // only from the separate small Source button (onSource), never tap.
  captions?: string[]; sourceName?: string;
  onSource?: (uri: string, index: number) => void;
}) {
  const { width, height } = useWindowDimensions();
  const [scale, setScale] = useState(1);
  const [imgLoading, setImgLoading] = useState(true);
  const [imgError, setImgError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const gesture = useRef<{ mode: string; startScale: number; startDist: number; startPan: { x: number; y: number }; startX: number; startY: number; startAt: number } | null>(null);
  const lastTapAt = useRef(0);
  const visible = index !== null && images.length > 0;
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  // Back must close ONLY the viewer and return to the same place in the
  // patient file — never exit the file. Android: explicit BackHandler.
  // Web: the viewer pushes one history entry; browser back pops it and
  // closes the viewer instead of navigating away from the patient.
  useEffect(() => {
    if (!visible) return;
    if (Platform.OS !== "web") {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        onCloseRef.current();
        return true;
      });
      return () => sub.remove();
    }
    const w: any = globalThis as any;
    if (!w.history?.pushState || !w.addEventListener) return;
    let closedByPop = false;
    w.history.pushState({ orthoImageViewer: true }, "");
    const onPop = () => { closedByPop = true; onCloseRef.current(); };
    w.addEventListener("popstate", onPop);
    return () => {
      w.removeEventListener("popstate", onPop);
      // Closed by X/button: remove our history entry so the next back
      // press behaves normally (one step, not a dead viewer entry).
      if (!closedByPop && w.history?.state?.orthoImageViewer) w.history.back();
    };
  }, [visible]);
  const current = visible ? Math.max(0, Math.min(images.length - 1, index as number)) : 0;

  // Live refs: PanResponder is created once per size, so reading
  // scale/pan/images state in its handlers would freeze them stale.
  const scaleRef = useRef(1); const panRef = useRef({ x: 0, y: 0 }); const currentRef = useRef(0);
  const imagesRef = useRef(images); const onIndexRef = useRef(onIndex);
  currentRef.current = current; imagesRef.current = images; onIndexRef.current = onIndex;
  const setZoomPan = (s: number, p2: { x: number; y: number }) => { scaleRef.current = s; panRef.current = p2; setScale(s); setPan(p2); };
  const reset = () => setZoomPan(1, { x: 0, y: 0 });
  // Opening a different image (thumbnail tap) always starts unzoomed.
  useEffect(() => { reset(); lastTapAt.current = 0; setImgLoading(true); setImgError(false); }, [current, visible, retryKey]);
  const go = (dir: "prev" | "next") => {
    const cur = currentRef.current;
    const next = dir === "next" ? Math.min(imagesRef.current.length - 1, cur + 1) : Math.max(0, cur - 1);
    if (next !== cur) { reset(); onIndexRef.current(next); }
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
        gesture.current = { mode: "pinch", startScale: scaleRef.current, startDist: Math.hypot(dx, dy), startPan: panRef.current, startX: 0, startY: 0, startAt: e.nativeEvent.timestamp ?? 0 };
      } else {
        gesture.current = { mode: "drag", startScale: scaleRef.current, startDist: 0, startPan: panRef.current, startX: e.nativeEvent.pageX, startY: e.nativeEvent.pageY, startAt: e.nativeEvent.timestamp ?? 0 };
      }
    },
    onPanResponderMove: (e) => {
      const g = gesture.current; if (!g) return;
      const touches = e.nativeEvent.touches || [];
      if (touches.length >= 2) {
        const dx = touches[0].pageX - touches[1].pageX;
        const dy = touches[0].pageY - touches[1].pageY;
        if (g.mode !== "pinch") {
          gesture.current = { mode: "pinch", startScale: scaleRef.current, startDist: Math.hypot(dx, dy), startPan: panRef.current, startX: 0, startY: 0, startAt: e.nativeEvent.timestamp ?? 0 };
          return;
        }
        applyZoom(pinchScale(g.startScale, g.startDist, Math.hypot(dx, dy)));
      } else if (g.mode === "pinch") {
        // One finger lifted after pinch: keep dragging with the finger
        // still down instead of ignoring it until full release.
        gesture.current = { mode: "drag", startScale: scaleRef.current, startDist: 0, startPan: panRef.current, startX: e.nativeEvent.pageX, startY: e.nativeEvent.pageY, startAt: e.nativeEvent.timestamp ?? 0 };
      } else if (g.mode === "drag" && scaleRef.current > 1.02) {
        setZoomPan(scaleRef.current, dragPan(g.startPan, e.nativeEvent.pageX - g.startX, e.nativeEvent.pageY - g.startY, scaleRef.current, { width, height }));
      }
    },
    onPanResponderRelease: (e) => {
      const g = gesture.current; gesture.current = null;
      if (!g || g.mode !== "drag") return;
      const dx = e.nativeEvent.pageX - g.startX;
      const dy = e.nativeEvent.pageY - g.startY;
      const now = e.nativeEvent.timestamp ?? g.startAt + 350;
      if (isDoubleTap(lastTapAt.current, now, dx, dy)) {
        lastTapAt.current = 0;
        const s = doubleTapZoom(scaleRef.current);
        setZoomPan(s, s <= 1.02 ? { x: 0, y: 0 } : clampPan(panRef.current, s, { width, height }));
        return;
      }
      if (Math.abs(dx) <= 12 && Math.abs(dy) <= 12 && now - g.startAt <= 300) lastTapAt.current = now;
      const dir = swipeDirection(dx, scaleRef.current);
      if (dir) go(dir);
    },
    onPanResponderTerminate: () => { gesture.current = null; },
  }), [width, height]);

  if (!visible) return null;
  const btn = { width: 48, height: 48, borderRadius: 24, backgroundColor: "rgba(0,0,0,0.65)", alignItems: "center" as const, justifyContent: "center" as const };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.96)" }} testID="zoomable-image-viewer">
        <View style={{ flex: 1, overflow: "hidden" }} testID="image-zoom-surface" {...responder.panHandlers}>
          <Image
            key={images[current] + ":" + retryKey}
            source={{ uri: images[current] }}
            style={{ width, height: height - 210, transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }] }}
            resizeMode="contain"
            onLoadStart={() => { setImgLoading(true); setImgError(false); }}
            onLoadEnd={() => setImgLoading(false)}
            onError={() => { setImgLoading(false); setImgError(true); }}
          />
          {imgLoading && !imgError && (
            <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: "40%", alignItems: "center" }}>
              <ActivityIndicator size="large" color="#ffffff" testID="image-viewer-loading" />
              <Text style={{ color: "#fff", marginTop: 8 }}>Loading picture…</Text>
            </View>
          )}
        </View>
        {!!captions?.[current] && (
          <Text testID="image-viewer-caption" style={{ color: "#fff", textAlign: "center", paddingHorizontal: 18, paddingTop: 6, fontSize: 13 }} numberOfLines={3}>
            {captions[current]}{sourceName ? ` · ${sourceName}` : ""}
          </Text>
        )}
        {imgError && (
          <View style={{ alignItems: "center", paddingVertical: 4 }}>
            <Text style={{ color: "#fff" }}>Picture could not load. Check internet.</Text>
            <Pressable testID="image-viewer-retry" onPress={() => setRetryKey((k) => k + 1)}
              style={{ marginTop: 6, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999, backgroundColor: "#0f766e" }}>
              <Text style={{ color: "#fff", fontWeight: "700" }}>Retry</Text>
            </Pressable>
          </View>
        )}
        <Text style={{ color: "#fff", textAlign: "center", paddingVertical: 6 }}>
          Image {current + 1} of {images.length} · {Math.round(scale * 100)}% — pinch to zoom, drag to move, double-tap reset{images.length > 1 ? ", swipe for next" : ""}
        </Text>
        {!!onSource && (
          <Pressable testID="image-viewer-source" onPress={() => onSource(images[current], current)}
            style={{ alignSelf: "center", marginBottom: 8, paddingHorizontal: 14, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: "rgba(255,255,255,0.4)" }}>
            <Text style={{ color: "#fff", fontSize: 12, fontWeight: "700" }}>Source{sourceName ? `: ${sourceName}` : ""} ↗</Text>
          </Pressable>
        )}
        {!!actions?.length && (
          <View style={{ flexDirection: "row", justifyContent: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: 16, paddingBottom: 10 }}>
            {actions.map((a) => (
              <Pressable key={a.testID} disabled={a.disabled} onPress={() => a.onPress(images[current], current)} testID={a.testID}
                style={{ minWidth: 118, height: 46, borderRadius: 23, paddingHorizontal: 14, backgroundColor: "rgba(0,0,0,0.68)", borderWidth: 1, borderColor: "rgba(255,255,255,0.25)", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, opacity: a.disabled ? 0.5 : 1 }}>
                <Ionicons name={a.icon as any} size={19} color="#FFFFFF" />
                <Text style={{ color: "#FFFFFF", fontSize: 14, fontWeight: "600" }}>{a.label}</Text>
              </Pressable>
            ))}
          </View>
        )}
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
