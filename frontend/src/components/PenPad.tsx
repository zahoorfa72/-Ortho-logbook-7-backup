import { useMemo, useRef, useState } from "react";
import { Modal, PanResponder, Pressable, Text, TextInput, View, useWindowDimensions } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";

import { PrimaryButton } from "@/src/components/PrimaryButton";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { filterStrokePoints, mapFingerPoint, penRenderBox, strokeSegmentGeometry, textToHandwritingStrokes, type Stroke } from "@/src/department/dept-logic";
import { penStrokesToText } from "@/src/department/pen-ocr";
import { useAuth } from "@/src/auth/AuthContext";

export type { Stroke };

/** Renders pen strokes as connected smooth line segments (never dots). */
export function StrokeView({ strokes, width, height, color, yOffset = 0, fill = false }: {
  strokes: Stroke[]; width: number; height: number; color?: string; yOffset?: number;
  /** fill: strokes were captured on this exact page box, render edge to
   * edge (note paper) instead of letterboxing to the pen canvas ratio. */
  fill?: boolean;
}) {
  const { colors } = useTheme();
  const ink = color || colors.onSurface;
  const segments = useMemo(() => {
    // Uniform scale only: preview boxes (320x200) must not squash writing
    // that was captured on the 360x380 canvas.
    const box = fill ? { width, height, offsetX: 0, offsetY: 0 } : penRenderBox(width, height);
    const out: { key: string; left: number; top: number; length: number; angle: number }[] = [];
    (strokes || []).forEach((stroke, si) => {
      const raw = (stroke || []).map((pt) => ({ x: pt.x, y: pt.y - yOffset })).filter((pt) => pt.y > -0.2 && pt.y < 1.2);
      const step = Math.max(1, Math.ceil(raw.length / 350));
      const pts = raw.filter((_, i) => i % step === 0 || i === raw.length - 1);
      for (let i = 1; i < pts.length; i += 1) {
        const g = strokeSegmentGeometry(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, box.width, box.height);
        if (g.length < 0.8) continue;
        out.push({ key: `${si}-${i}`, left: g.left + box.offsetX, top: g.top + box.offsetY, length: g.length, angle: g.angle });
      }
      if (pts.length === 1) {
        out.push({ key: `${si}-dot`, left: pts[0].x * box.width + box.offsetX, top: pts[0].y * box.height + box.offsetY, length: 3, angle: 0 });
      }
    });
    return out;
  }, [strokes, width, height, yOffset]);
  return (
    <View style={{ width, height, position: "relative", overflow: "hidden" }} pointerEvents="none">
      {segments.map((seg) => (
        <View
          key={seg.key}
          style={{
            position: "absolute", left: seg.left - 1.1, top: seg.top,
            width: seg.length + 2.2, height: 2.2, borderRadius: 2, backgroundColor: ink,
            transform: [{ rotate: `${seg.angle}rad` }],
          } as any}
        />
      ))}
    </View>
  );
}

/**
 * Full-screen pen page. Tapping "Write with pen" in any form opens this
 * page; the doctor writes with finger/stylus on the whole screen, then
 * Done returns the strokes to that form. Strokes are normalized 0..1 so
 * they render at any size and back up as small text data (no image bytes).
 */
export function PenPadModal({ visible, title, initial, onDone, onClose, onText }: {
  visible: boolean; title: string; initial: Stroke[];
  onDone: (strokes: Stroke[]) => void; onClose: () => void;
  onText?: (text: string) => void;
}) {
  const { user } = useAuth();
  const [typed, setTyped] = useState("");
  const [converted, setConverted] = useState("");
  const [converting, setConverting] = useState(false);
  const [convertError, setConvertError] = useState("");
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [strokes, setStrokes] = useState<Stroke[]>(initial || []);
  // Ink anchors where the finger touches; movement scaled 0.65 so many
  // words fit, but ink never teleports/clips (old cursor model bug).
  const WRITE_SCALE = 0.65; const LINE_H = 0.085;
  const gesture = useRef<{ fx: number; fy: number; ax: number; ay: number } | null>(null);
  const [box, setBox] = useState(() => ({ width: Math.max(200, width - spacing.lg * 2), height: 380 }));
  const boxRef = useRef(box);
  const canvasRef = useRef<View>(null);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const [writing, setWriting] = useState(false);
  const measureCanvas = () => {
    canvasRef.current?.measureInWindow((x, y, w, h) => {
      if (w > 0 && h > 0) {
        originRef.current = { x, y };
        if (Math.abs(w - boxRef.current.width) > 1 || Math.abs(h - boxRef.current.height) > 1) {
          boxRef.current = { width: w, height: h }; setBox(boxRef.current);
        }
      }
    });
  };
  // Ink from PAGE coordinates minus the measured canvas origin. Never use
  // locationX/locationY: they are relative to the touched child (a ruled
  // line or ink segment), which threw ink into huge vertical spikes.
  const touchPoint = (event: any) => {
    const o = originRef.current;
    if (o) return { x: event.nativeEvent.pageX - o.x, y: event.nativeEvent.pageY - o.y };
    return { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY };
  };

  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event) => {
      measureCanvas();
      setWriting(true);
      const b = boxRef.current;
      const tp = touchPoint(event);
      const anchor = { x: Math.max(0.005, Math.min(0.995, tp.x / Math.max(1, b.width))), y: Math.max(0.005, Math.min(0.995, tp.y / Math.max(1, b.height))) };
      gesture.current = { fx: tp.x, fy: tp.y, ax: anchor.x, ay: anchor.y };
      setStrokes((prev) => [...prev, [anchor]]);
    },
    onPanResponderMove: (event) => {
      const g = gesture.current; if (!g) return;
      const point = mapFingerPoint({ x: g.ax, y: g.ay }, { x: g.fx, y: g.fy }, touchPoint(event), boxRef.current, WRITE_SCALE);
      setStrokes((prev) => {
        if (!prev.length) return [[point]];
        const last = prev[prev.length - 1];
        const prevPoint = last[last.length - 1];
        if (Math.hypot(point.x - prevPoint.x, point.y - prevPoint.y) < 0.0012) return prev;
        return [...prev.slice(0, -1), [...last, point]];
      });
    },
    onPanResponderRelease: () => { gesture.current = null; setWriting(false); },
    onPanResponderTerminate: () => { gesture.current = null; setWriting(false); },
    onPanResponderTerminationRequest: () => false,
  }), []);

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAwareScrollView bottomOffset={90} scrollEnabled={!writing} keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.page, { paddingTop: insets.top + spacing.md, paddingBottom: insets.bottom + spacing.xl }]}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.help}>Write with finger on the page — ink starts where your finger touches and writes smaller, so many words fit on the ruled lines.</Text>
        <View
          ref={canvasRef}
          testID="penpad-fullscreen"
          style={styles.canvas}
          onLayout={measureCanvas}
          {...pan.panHandlers}
        >
          {Array.from({ length: 12 }).map((_, i) => (
            <View key={i} pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: ((i + 1) * LINE_H - 0.01) * box.height, height: 1, backgroundColor: "#D7E3DA" }} />
          ))}
          <StrokeView strokes={strokes} width={box.width} height={box.height} />
        </View>
        <View style={styles.row}>
          <View style={{ flex: 1 }}><PrimaryButton title="Clear" variant="secondary" onPress={() => setStrokes([])} /></View>
          <View style={{ flex: 1 }}><PrimaryButton title="Undo stroke" variant="secondary" onPress={() => setStrokes((p) => p.slice(0, -1))} /></View>
        </View>
        <View style={styles.row}>
          <View style={{ flex: 1 }}><PrimaryButton title={converting ? "Converting…" : "Convert pen to type"} variant="secondary" onPress={async () => {
            setConverting(true); setConvertError("");
            try { const text = await penStrokesToText(strokes.map((st) => filterStrokePoints(st))); setConverted(text); onText?.(text); }
            catch (e: any) { setConvertError(String(e?.message || "Could not read handwriting.")); }
            finally { setConverting(false); }
          }} /></View>
          <View style={{ flex: 1 }}><PrimaryButton title="Convert type to my handwriting" variant="secondary" onPress={() => {
            if (!typed.trim()) { setConvertError("Type text below first, then convert to handwriting."); return; }
            setStrokes(textToHandwritingStrokes(typed, user?.email || user?.id || user?.name || "user")); setConverted("Handwriting preview is on the page above. Tap Done to attach.");
            setConvertError("");
          }} /></View>
        </View>
        <TextInput value={typed} onChangeText={setTyped} placeholder="Type here to convert into your handwriting…" placeholderTextColor="#6B7A6E" style={styles.typeBox} />
        {!!converted && <TextInput value={converted} onChangeText={(t) => { setConverted(t); onText?.(t); }} multiline style={styles.typeBox} placeholder="Converted text (editable)" placeholderTextColor="#6B7A6E" />}
        {!!convertError && <Text style={styles.error}>{convertError}</Text>}
        <PrimaryButton title="Done — attach pen writing" testID="penpad-done" onPress={() => onDone(strokes)} />
        <PrimaryButton title="Cancel" variant="secondary" onPress={onClose} />
      </KeyboardAwareScrollView>
    </Modal>
  );
}


/** Pen entry for any form: button opens the full-screen pen page. */
export function PenField({ label, strokes, onChange, testID, onText }: {
  label: string; strokes: Stroke[]; onChange: (strokes: Stroke[]) => void; testID?: string;
  onText?: (text: string) => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const has = (strokes || []).some((s) => s.length > 0);
  return (
    <View style={{ gap: spacing.sm }}>
      <Pressable
        testID={testID || "pen-field-open"}
        style={styles.penButton}
        onPress={() => setOpen(true)}
      >
        <Ionicons name="create-outline" size={20} color={colors.brandPrimary} />
        <Text style={styles.penButtonText}>
          {has ? `Pen writing attached (${strokes.length} stroke${strokes.length === 1 ? "" : "s"}) — tap to edit full screen` : `Write with pen — ${label} (full screen)`}
        </Text>
      </Pressable>
      {has && (
        <View style={styles.preview}>
          <StrokeView strokes={strokes} width={320} height={200} />
        </View>
      )}
      {open && (
        <PenPadModal
          visible={open}
          title={label}
          initial={strokes}
          onClose={() => setOpen(false)}
          onText={onText}
          onDone={(next) => { onChange(next.map((st) => filterStrokePoints(st))); setOpen(false); }}
        />
      )}
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  page: { flexGrow: 1, backgroundColor: colors.surfaceSecondary, paddingHorizontal: spacing.lg, gap: spacing.md },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  help: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted },
  canvas: {
    height: 380, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: colors.borderStrong,
    borderRadius: radius.md, overflow: "hidden",
  },
  row: { flexDirection: "row", gap: spacing.md },
  penButton: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    borderWidth: 1, borderColor: colors.brandPrimary, borderRadius: radius.md,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.md, backgroundColor: colors.surface,
  },
  penButtonText: { flex: 1, fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  typeBox: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: colors.surface, color: colors.onSurface, fontFamily: fontFamily.regular, fontSize: fontSize.base },
  error: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.error || colors.muted },
  preview: {
    height: 200, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, overflow: "hidden", alignItems: "center",
  },
}));
