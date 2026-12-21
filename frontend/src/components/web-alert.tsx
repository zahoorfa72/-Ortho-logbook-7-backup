import React, { useEffect, useState } from "react";
import { Alert, Modal, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

// React Native Web's Alert.alert only shows window.alert and silently
// drops every button, so on web every confirm/delete/choice dialog did
// nothing at all. Patch Alert.alert on web to a real in-app dialog that
// renders all buttons (Cancel / destructive / multi-choice) and runs
// their onPress handlers exactly like Android.
type WebAlertButton = { text?: string; style?: string; onPress?: () => void };
type WebAlertRequest = {
  id: number;
  title: string;
  message?: string;
  buttons: WebAlertButton[];
  onDismiss?: () => void;
};

let nextId = 1;
let queue: WebAlertRequest[] = [];
const listeners = new Set<() => void>();
function emit() { listeners.forEach((fn) => fn()); }

export function installWebAlert() {
  if (Platform.OS !== "web") return;
  const target: any = Alert as any;
  if (target.__orthoWebAlertInstalled) return;
  target.__orthoWebAlertInstalled = true;
  target.alert = (title: string, message?: string, buttons?: WebAlertButton[], options?: any) => {
    const list = Array.isArray(buttons) && buttons.length ? buttons : [{ text: "OK" }];
    // Duplicate press (web bubbling) queues same dialog twice; closing
    // one auto-opened the second. Dedupe identical queued dialogs.
    if (queue.some((q:any) => q.title === String(title || "") && q.message === (message ? String(message) : undefined))) return;
    queue = [...queue, {
      id: nextId++,
      title: String(title || ""),
      message: message ? String(message) : undefined,
      buttons: list,
      onDismiss: options?.onDismiss,
    }];
    emit();
  };
}

export function WebAlertHost() {
  const { colors } = useTheme();
  const styles = useStyles();
  const [, force] = useState(0);
  useEffect(() => {
    installWebAlert();
    const fn = () => force((n) => n + 1);
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }, []);
  if (Platform.OS !== "web") return null;
  const current = queue[0];
  if (!current) return null;
  const choose = (button?: WebAlertButton) => {
    queue = queue.slice(1);
    emit();
    try { button?.onPress?.(); } catch {}
    if (!button) { try { current.onDismiss?.(); } catch {} }
  };
  return (
    <Modal transparent animationType="fade" visible onRequestClose={() => choose(current.buttons.find((b) => b.style === "cancel"))}>
      <View style={styles.backdrop}>
        <View style={styles.card} testID="web-alert-dialog">
          {!!current.title && <Text style={styles.title}>{current.title}</Text>}
          {!!current.message && (
            <ScrollView style={styles.messageWrap}>
              <Text style={styles.message}>{current.message}</Text>
            </ScrollView>
          )}
          <View style={styles.buttons}>
            {current.buttons.map((button, index) => {
              const destructive = button.style === "destructive";
              const cancel = button.style === "cancel";
              return (
                <Pressable
                  key={index}
                  onPress={() => choose(button)}
                  style={[styles.button, destructive && { backgroundColor: colors.error }, cancel && styles.cancelButton]}
                  testID={"web-alert-button-" + index}
                >
                  <Text style={[styles.buttonText, cancel && { color: colors.onSurface }]}>{button.text || "OK"}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)", alignItems: "center", justifyContent: "center", padding: spacing.lg },
  card: { width: "100%", maxWidth: 440, maxHeight: "85%", backgroundColor: colors.surface, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.md },
  title: { color: colors.onSurface, fontFamily: fontFamily.bold, fontSize: fontSize.lg },
  messageWrap: { maxHeight: 320 },
  message: { color: colors.onSurface, fontFamily: fontFamily.regular, fontSize: fontSize.sm, lineHeight: 20 },
  buttons: { gap: spacing.sm },
  button: { minHeight: 46, borderRadius: radius.md, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", paddingHorizontal: spacing.md },
  cancelButton: { backgroundColor: colors.surfaceTertiary },
  buttonText: { color: colors.onBrandPrimary, fontFamily: fontFamily.semibold, fontSize: fontSize.sm, textAlign: "center" },
}));
