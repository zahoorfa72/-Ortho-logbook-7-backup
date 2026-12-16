import { useMemo, useState } from "react";
import { Modal, PanResponder, Pressable, Text, TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";

import { PrimaryButton } from "@/src/components/PrimaryButton";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { filterStrokePoints, smoothStroke, textToHandwritingStrokes, type Stroke } from "@/src/department/dept-logic";
import { penStrokesToText } from "@/src/department/pen-ocr";
import { useAuth } from "@/src/auth/AuthContext";

export type { Stroke };

/** Renders pen strokes as connected smooth line segments (never dots). */
export function StrokeView({ strokes, width, height, color }: {
  strokes: Stroke[]; width: number; height: number; color?: string;
}) {
  const { colors } = useTheme();
  const ink = color || colors.onSurface;
  const segments = useMemo(() => {
    const out: { key: string; left: number; top: number; length: number; angle: number }[] = [];
    (strokes || []).forEach((stroke, si) => {
      const pts = smoothStroke(stroke || []);
      for (let i = 1; i < pts.length; i += 1) {
        const x1 = pts[i - 1].x * width; const y1 = pts[i - 1].y * height;
        const x2 = pts[i].x * width; const y2 = pts[i].y * height;
        const length = Math.hypot(x2 - x1, y2 - y1);
        if (length < 1.2 || out.length > 2500) continue;
        out.push({
          key: `${si}-${i}`, left: x1, top: y1, length,
          angle: Math.atan2(y2 - y1, x2 - x1),
        });
      }
      if (pts.length === 1) {
        out.push({ key: `${si}-dot`, left: pts[0].x * width, top: pts[0].y * height, length: 3, angle: 0 });
      }
    });
    return out;
  }, [strokes, width, height]);
  return (
    <View style={{ width, height, position: "relative", overflow: "hidden" }} pointerEvents="none">
      {segments.map((seg) => (
        <View
          key={seg.key}
          style={{
            position: "absolute", left: seg.left, top: seg.top - 1.5,
            width: seg.length + 3, height: 3, borderRadius: 2, backgroundColor: ink,
            transform: [{ rotate: `${seg.angle}rad` }],
            transformOrigin: "0 50%",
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
  const [box, setBox] = useState(() => ({ width: Math.max(200, width - spacing.lg * 2), height: Math.max(240, height - 260) }));

  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event) => {
      const { locationX, locationY } = event.nativeEvent;
      const b = box;
      setStrokes((prev) => [...prev, [{ x: clamp01(locationX / b.width), y: clamp01(locationY / b.height) }]]);
    },
    onPanResponderMove: (event) => {
      const { locationX, locationY } = event.nativeEvent;
      const b = box;
      const point = { x: clamp01(locationX / b.width), y: clamp01(locationY / b.height) };
      setStrokes((prev) => {
        if (!prev.length) return [[point]];
        const last = prev[prev.length - 1];
        const prevPoint = last[last.length - 1];
        // Interpolate so fast writing is a continuous line, not dots.
        if (Math.hypot(point.x - prevPoint.x, point.y - prevPoint.y) < 0.0015) return prev;
        const filled = smoothStroke([prevPoint, point], 0.006).slice(1);
        return [...prev.slice(0, -1), [...last, ...filled]];
      });
    },
  }), [box]);

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.page, { paddingTop: insets.top + spacing.md, paddingBottom: insets.bottom + spacing.md }]}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.help}>Write with finger or pen on the full page below.</Text>
        <View
          testID="penpad-fullscreen"
          style={styles.canvas}
          onLayout={(e) => {
            const next = { width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height };
            setBox(next);
          }}
          {...pan.panHandlers}
        >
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
            setStrokes(textToHandwritingStrokes(typed, user?.email || user?.id || user?.name || "user"));
            setConvertError("");
          }} /></View>
        </View>
        <TextInput value={typed} onChangeText={setTyped} placeholder="Type here to convert into your handwriting…" style={styles.typeBox} />
        {!!converted && <TextInput value={converted} onChangeText={(t) => { setConverted(t); onText?.(t); }} multiline style={styles.typeBox} placeholder="Converted text (editable)" />}
        {!!convertError && <Text style={styles.error}>{convertError}</Text>}
        <PrimaryButton title="Done — attach pen writing" testID="penpad-done" onPress={() => onDone(strokes)} />
        <PrimaryButton title="Cancel" variant="secondary" onPress={onClose} />
      </View>
    </Modal>
  );
}

function clamp01(n: number) { return Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0)); }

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
          <StrokeView strokes={strokes} width={320} height={120} />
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
  page: { flex: 1, backgroundColor: colors.surfaceSecondary, paddingHorizontal: spacing.lg, gap: spacing.md },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  help: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted },
  canvas: {
    flex: 1, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: colors.borderStrong,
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
    height: 120, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, overflow: "hidden", alignItems: "center",
  },
}));
