import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, PanResponder, Pressable, Text, TextInput, View, useWindowDimensions } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";

import { PrimaryButton } from "@/src/components/PrimaryButton";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { autoAdjustHandwriting, DEFAULT_PEN_COLOR, eraseStrokesNear, filterStrokePoints, handwritingCursorAfterExisting, mapFingerPoint, PEN_COLORS, penInkWidthPx, penRenderBox, strokeColor, strokeSegmentGeometry, textToHandwritingStrokes, type HandwritingCursor, type Stroke } from "@/src/department/dept-logic";
import { penStrokesToText } from "@/src/department/pen-ocr";
import { useAuth } from "@/src/auth/AuthContext";

export type { Stroke };

/** Renders pen strokes as connected smooth line segments (never dots).
 * Each stroke renders in the colour it was written in (legacy strokes
 * without a colour use the caller's default), and ink width scales
 * with the rendered letter size: small adjusted letters get thinner
 * ink so they stay readable, not blobby. */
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
    const out: { key: string; left: number; top: number; length: number; angle: number; inkWidth: number; segColor: string }[] = [];
    (strokes || []).forEach((stroke, si) => {
      const raw = (stroke || []).map((pt) => ({ x: pt.x, y: pt.y - yOffset })).filter((pt) => pt.y > -0.2 && pt.y < 1.2);
      if (!raw.length) return;
      const segColor = strokeColor(stroke, ink);
      const ys = raw.map((pt) => pt.y);
      const letterHeightPx = (Math.max(...ys) - Math.min(...ys)) * box.height;
      const inkWidth = penInkWidthPx(letterHeightPx);
      const step = Math.max(1, Math.ceil(raw.length / 350));
      const pts = raw.filter((_, i) => i % step === 0 || i === raw.length - 1);
      for (let i = 1; i < pts.length; i += 1) {
        const g = strokeSegmentGeometry(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, box.width, box.height, inkWidth);
        if (g.length < 0.8) continue;
        out.push({ key: `${si}-${i}`, left: g.left + box.offsetX, top: g.top + box.offsetY, length: g.length, angle: g.angle, inkWidth, segColor });
      }
      if (pts.length === 1) {
        out.push({ key: `${si}-dot`, left: pts[0].x * box.width + box.offsetX - inkWidth / 2, top: pts[0].y * box.height + box.offsetY - inkWidth / 2, length: inkWidth, angle: 0, inkWidth, segColor });
      }
    });
    return out;
  }, [strokes, width, height, yOffset, ink]);
  return (
    <View style={{ width, height, position: "relative", overflow: "hidden" }} pointerEvents="none">
      {segments.map((seg) => (
        <View
          key={seg.key}
          style={{
            position: "absolute", left: seg.left - seg.inkWidth / 2, top: seg.top,
            width: seg.length + seg.inkWidth, height: seg.inkWidth, borderRadius: seg.inkWidth / 2, backgroundColor: seg.segColor,
            transform: [{ rotate: `${seg.angle}rad` }],
          } as any}
        />
      ))}
    </View>
  );
}

/** Compact pen colour dots: Blue (default) / Red / Black / Green.
 * Selecting a colour applies to new strokes only; existing writing
 * keeps its colour. Shared by the note page and every pen field. */
export function PenColorDots({ value, onChange, testIDPrefix }: {
  value: string; onChange: (color: string) => void; testIDPrefix: string;
}) {
  return (
    <View testID={`${testIDPrefix}-pen-colors`} style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
      {PEN_COLORS.map((c) => (
        <Pressable key={c.id} testID={`${testIDPrefix}-pen-color-${c.id}`} accessibilityLabel={c.label}
          onPress={() => onChange(c.value)}
          style={{
            width: 24, height: 24, borderRadius: 12, backgroundColor: c.value,
            borderWidth: value === c.value ? 3 : 1,
            borderColor: value === c.value ? "#2F5D46" : "#C9D4CC",
          }} />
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
  const [box, setBox] = useState(() => ({ width: Math.max(200, width - 32), height: 520 }));
  const boxRef = useRef(box);
  const canvasRef = useRef<View>(null);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const [writing, setWriting] = useState(false);
  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [penColor, setPenColor] = useState(DEFAULT_PEN_COLOR);
  const penColorRef = useRef(penColor); penColorRef.current = penColor;
  const toolRef = useRef(tool); toolRef.current = tool;
  // Handwriting auto-adjust (same as note page): pending strokes stay
  // where the finger writes; on word/sentence completion (short pause
  // after pen lift, Done, tool switch or close) they set same-size on
  // the upper ruled line, word-by-word and line-by-line. Adjusted and
  // type-to-handwriting strokes never move again.
  const strokesRef = useRef<Stroke[]>(initial || []); strokesRef.current = strokes;
  const pendingPenRef = useRef(0);
  const adjustCursorRef = useRef<HandwritingCursor | null>(null);
  const adjustTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelAdjustTimer = () => { if (adjustTimerRef.current) { clearTimeout(adjustTimerRef.current); adjustTimerRef.current = null; } };
  useEffect(() => cancelAdjustTimer, []);
  const flushHandwritingAdjust = (): Stroke[] => {
    cancelAdjustTimer();
    const current = strokesRef.current;
    const count = Math.min(pendingPenRef.current, current.length);
    pendingPenRef.current = 0;
    if (!count) return current;
    const existing = current.slice(0, -count);
    const b = boxRef.current;
    const page = { pageWidthPx: b.width, pageHeightPx: b.height, lineHeightPx: b.height / 10 };
    const start = adjustCursorRef.current
      ?? handwritingCursorAfterExisting(existing, { ...page, line: 0 });
    const result = autoAdjustHandwriting(current.slice(-count),
      { ...page, startLine: start.line, startXPx: start.xPx, startScale: start.scale });
    const next = [...existing, ...result.strokes];
    adjustCursorRef.current = result.cursor;
    strokesRef.current = next; setStrokes(next);
    return next;
  };
  const scheduleHandwritingAdjust = () => {
    cancelAdjustTimer();
    if (!pendingPenRef.current) return;
    adjustTimerRef.current = setTimeout(() => { adjustTimerRef.current = null; flushHandwritingAdjust(); }, 1100);
  };
  const resetHandwritingAdjust = () => { cancelAdjustTimer(); pendingPenRef.current = 0; adjustCursorRef.current = null; };
  const undoStroke = () => {
    cancelAdjustTimer();
    const current = strokesRef.current;
    if (!current.length) return;
    const next = current.slice(0, -1);
    if (pendingPenRef.current > 0) {
      pendingPenRef.current -= 1;
      if (pendingPenRef.current > 0) scheduleHandwritingAdjust();
    } else if (adjustCursorRef.current) {
      const b = boxRef.current;
      adjustCursorRef.current = { ...handwritingCursorAfterExisting(next,
        { pageWidthPx: b.width, pageHeightPx: b.height, lineHeightPx: b.height / 10, line: adjustCursorRef.current.line }),
        scale: adjustCursorRef.current.scale };
    }
    strokesRef.current = next; setStrokes(next);
  };
  // Same lined paper as note pages, full mobile screen height.
  const canvasH = Math.max(420, height - insets.top - insets.bottom - 300);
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
      cancelAdjustTimer();
      setWriting(true);
      const b = boxRef.current;
      const tp = touchPoint(event);
      const anchor = { x: Math.max(0.005, Math.min(0.995, tp.x / Math.max(1, b.width))), y: Math.max(0.005, Math.min(0.995, tp.y / Math.max(1, b.height))), c: penColorRef.current };
      gesture.current = { fx: tp.x, fy: tp.y, ax: anchor.x, ay: anchor.y };
      if (toolRef.current === "eraser") { resetHandwritingAdjust(); setStrokes((prev) => eraseStrokesNear(prev, anchor)); }
      else { pendingPenRef.current += 1; setStrokes((prev) => [...prev, [anchor]]); }
    },
    onPanResponderMove: (event) => {
      if (toolRef.current === "eraser") { const tp2 = touchPoint(event); setStrokes((prev) => eraseStrokesNear(prev, { x: tp2.x / Math.max(1, boxRef.current.width), y: tp2.y / Math.max(1, boxRef.current.height) })); return; }
      const g = gesture.current; if (!g) return;
      const point = { ...mapFingerPoint({ x: g.ax, y: g.ay }, { x: g.fx, y: g.fy }, touchPoint(event), boxRef.current, WRITE_SCALE), c: penColorRef.current };
      setStrokes((prev) => {
        if (!prev.length) return [[point]];
        const last = prev[prev.length - 1];
        const prevPoint = last[last.length - 1];
        if (Math.hypot(point.x - prevPoint.x, point.y - prevPoint.y) < 0.0012) return prev;
        return [...prev.slice(0, -1), [...last, point]];
      });
    },
    onPanResponderRelease: () => { gesture.current = null; setWriting(false); if (toolRef.current === "pen") scheduleHandwritingAdjust(); },
    onPanResponderTerminate: () => { gesture.current = null; setWriting(false); if (toolRef.current === "pen") scheduleHandwritingAdjust(); },
    onPanResponderTerminationRequest: () => false,
  }), []);

  const iconBtn = (active: boolean) => ({ padding: 6, borderRadius: 15, backgroundColor: active ? "#DCE9DE" : "#E7EFE8" });
  const today = new Date().toISOString().slice(0, 10);
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={() => { flushHandwritingAdjust(); onClose(); }} statusBarTranslucent>
      <KeyboardAwareScrollView bottomOffset={90} extraKeyboardSpace={16} scrollEnabled={!writing} keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.page, { paddingTop: insets.top + spacing.md, paddingBottom: insets.bottom + spacing.lg }]}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }} testID="penpad-fullscreen-header">
          <Pressable testID="penpad-close" accessibilityLabel="Close full screen writing" onPress={() => { flushHandwritingAdjust(); onClose(); }} style={iconBtn(false)}>
            <Ionicons name="close" size={20} color="#2F5D46" />
          </Pressable>
          <Text style={[styles.title, { flex: 1 }]}>{title}</Text>
          <Text testID="penpad-author-corner" style={{ fontSize: 11, color: "#2F5D46", fontWeight: "600" }}>{user?.name || "Doctor"} · {today}</Text>
          <Pressable testID="penpad-done" accessibilityLabel="Save pen writing" onPress={() => onDone(flushHandwritingAdjust())}
            style={{ padding: 8, borderRadius: 18, backgroundColor: "#2F5D46" }}>
            <Ionicons name="checkmark" size={22} color="#fff" />
          </Pressable>
        </View>
        <View
          ref={canvasRef}
          testID="penpad-fullscreen"
          style={[styles.canvas, { height: canvasH }]}
          onLayout={measureCanvas}
          {...pan.panHandlers}
        >
          {Array.from({ length: 10 }).map((_, i) => (
            <View key={i} pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: ((i + 1) / 10) * box.height - 1, height: 1, backgroundColor: "#CFE0D2" }} />
          ))}
          <View pointerEvents="none" style={{ position: "absolute", left: 34, top: 0, bottom: 0, width: 1, backgroundColor: "#F0C4C4" }} />
          <StrokeView strokes={strokes} width={box.width} height={box.height} fill color="#1D4ED8" />
        </View>
        <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }} testID="penpad-toolbar">
          <Pressable testID="penpad-pen" accessibilityLabel="Pen" style={iconBtn(tool === "pen")} onPress={() => { flushHandwritingAdjust(); setTool("pen"); }}>
            <Ionicons name="create-outline" size={20} color="#2F5D46" /></Pressable>
          <Pressable testID="penpad-eraser" accessibilityLabel="Eraser" style={iconBtn(tool === "eraser")} onPress={() => { flushHandwritingAdjust(); setTool("eraser"); }}>
            <Ionicons name="bandage-outline" size={20} color="#2F5D46" /></Pressable>
          <Pressable testID="penpad-undo" accessibilityLabel="Undo last stroke" style={iconBtn(false)} onPress={undoStroke}>
            <Ionicons name="arrow-undo-outline" size={20} color="#2F5D46" /></Pressable>
          <Pressable testID="penpad-clear" accessibilityLabel="Clear page" style={iconBtn(false)} onPress={() => { resetHandwritingAdjust(); strokesRef.current = []; setStrokes([]); }}>
            <Ionicons name="trash-outline" size={20} color="#2F5D46" /></Pressable>
          <Pressable testID="penpad-pen-to-type" accessibilityLabel="Convert pen to type" style={iconBtn(false)} onPress={async () => {
            setConverting(true); setConvertError("");
            try { const text = await penStrokesToText(flushHandwritingAdjust().map((st) => filterStrokePoints(st))); setConverted(text); onText?.(text); }
            catch (e: any) { setConvertError(String(e?.message || "Could not read handwriting.")); }
            finally { setConverting(false); }
          }}>
            <Ionicons name="text-outline" size={20} color="#2F5D46" /></Pressable>
          <PenColorDots testIDPrefix="penpad" value={penColor} onChange={(c) => { setPenColor(c); setTool("pen"); }} />
          <View style={{ flex: 1 }} />
          {converting && <Text style={styles.help}>Converting…</Text>}
        </View>
        <View style={{ flexDirection: "row", gap: spacing.sm }}>
          <TextInput value={typed} onChangeText={setTyped} placeholder="Type here — becomes handwriting…" placeholderTextColor="#6B7A6E" style={[styles.typeBox, { flex: 1 }]} />
          <Pressable testID="penpad-type-to-hand" accessibilityLabel="Convert type to my handwriting" style={iconBtn(false)} onPress={() => {
            if (!typed.trim()) { setConvertError("Type text first, then convert to handwriting."); return; }
            resetHandwritingAdjust();
            const convertedStrokes = textToHandwritingStrokes(typed, user?.email || user?.id || user?.name || "user", { color: penColorRef.current });
            strokesRef.current = convertedStrokes; setStrokes(convertedStrokes);
            setConverted(""); setConvertError("");
          }}>
            <Ionicons name="checkmark-done-outline" size={20} color="#2F5D46" /></Pressable>
        </View>
        {!!converted && <TextInput value={converted} onChangeText={(t) => { setConverted(t); onText?.(t); }} multiline style={styles.typeBox} placeholder="Converted text (editable)" placeholderTextColor="#6B7A6E" />}
        {!!convertError && <Text style={styles.error}>{convertError}</Text>}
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
  page: { flexGrow: 1, backgroundColor: "#F4F6F1", paddingHorizontal: 16, gap: spacing.sm },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  help: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted },
  canvas: {
    backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9",
    borderRadius: 12, overflow: "hidden",
    shadowColor: "#334155", shadowOpacity: 0.14, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 4,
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
    height: 200, backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9",
    borderRadius: radius.md, overflow: "hidden", alignItems: "center",
  },
}));
