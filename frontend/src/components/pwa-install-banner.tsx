import { useEffect, useRef, useState } from "react";
import { Alert, Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { fontFamily, fontSize, radius, spacing, useTheme } from "@/src/theme";
import {
  installBannerText, installPlatform, isStandaloneDisplay, shouldShowInstallBanner,
  type InstallPlatform,
} from "@/src/components/pwa-install-logic";

const DISMISS_KEY = "ortho_pwa_install_dismissed_v1";

/**
 * Web-only "Add to Home Screen" banner (iPhone + Android).
 * - Android: captures beforeinstallprompt; the Add button fires the
 *   real install prompt. If Chrome has not offered it, Add shows the
 *   honest Chrome-menu steps instead of pretending.
 * - iPhone: Safari has no install prompt API, so the button shows the
 *   exact Share → Add to Home Screen steps.
 * - Hidden when already installed/standalone, and dismiss is
 *   remembered on this browser. Native app: never renders.
 * No service worker is registered (a stale SW served mixed bundles and
 * crashed patient open); the manifest + icons still give the shortcut.
 */
export function PwaInstallBanner() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [visible, setVisible] = useState(false);
  const [platform, setPlatform] = useState<InstallPlatform>("other");
  const [hasPrompt, setHasPrompt] = useState(false);
  const promptRef = useRef<any>(null);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const nav: any = window.navigator;
    const standalone = isStandaloneDisplay({
      displayModeStandalone: !!window.matchMedia?.("(display-mode: standalone)")?.matches,
      navigatorStandalone: nav.standalone === true,
    });
    let dismissed = false;
    try { dismissed = window.localStorage.getItem(DISMISS_KEY) === "1"; } catch {}
    const detected = installPlatform(nav.userAgent || "");
    setPlatform(detected);
    setVisible(shouldShowInstallBanner({
      platform: detected, standalone, dismissed, installed: false,
    }));
    const onBeforeInstall = (event: any) => {
      event.preventDefault();
      promptRef.current = event;
      setHasPrompt(true);
    };
    const onInstalled = () => {
      promptRef.current = null;
      setHasPrompt(false);
      setVisible(false);
      try { window.localStorage.setItem(DISMISS_KEY, "1"); } catch {}
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  if (Platform.OS !== "web" || !visible) return null;
  const text = installBannerText(platform, hasPrompt);

  const dismiss = () => {
    setVisible(false);
    try { window.localStorage.setItem(DISMISS_KEY, "1"); } catch {}
  };

  const add = async () => {
    if (platform === "android" && promptRef.current) {
      try {
        await promptRef.current.prompt();
        const choice = await promptRef.current.userChoice;
        promptRef.current = null;
        setHasPrompt(false);
        if (choice?.outcome === "accepted") {
          setVisible(false);
          try { window.localStorage.setItem(DISMISS_KEY, "1"); } catch {}
        }
        return;
      } catch { /* fall through to steps */ }
    }
    Alert.alert(
      "Add to Home Screen",
      platform === "ios"
        ? "1. Tap the Share button in Safari (square with arrow up).\n" +
          "2. Scroll and tap Add to Home Screen.\n" +
          "3. Tap Add. Ortho Logbook icon appears on your Home Screen."
        : "1. Tap the Chrome menu ⋮ (top right).\n" +
          "2. Tap Install app, or Add to Home screen.\n" +
          "3. Tap Install / Add. Ortho Logbook icon appears on your Home Screen.",
    );
  };

  return (
    <View
      testID="pwa-install-banner"
      style={{
        position: "absolute", left: spacing.md, right: spacing.md,
        bottom: insets.bottom + 76, zIndex: 998, elevation: 11,
        flexDirection: "row", alignItems: "center", gap: spacing.sm,
        backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
        borderRadius: radius.lg, padding: spacing.md,
        shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 10, shadowOffset: { width: 0, height: 4 },
      }}
    >
      <View style={{ flex: 1 }}>
        <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.sm, color: colors.onSurface }}>
          {text.title}
        </Text>
        <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted, marginTop: 2 }}>
          {text.body}
        </Text>
      </View>
      <Pressable
        testID="pwa-install-add"
        accessibilityRole="button"
        onPress={() => void add()}
        style={{
          backgroundColor: colors.brandPrimary, borderRadius: radius.md,
          paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
        }}
      >
        <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.sm, color: colors.onBrandPrimary }}>
          {text.button}
        </Text>
      </Pressable>
      <Pressable
        testID="pwa-install-dismiss"
        accessibilityRole="button"
        accessibilityLabel="Dismiss add to home screen banner"
        onPress={dismiss}
        style={{ padding: spacing.xs }}
      >
        <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.muted }}>✕</Text>
      </Pressable>
    </View>
  );
}
