// Pure decision logic for the web "Add to Home Screen" banner.
// No React Native imports so the guard test can import it directly.

export type InstallPlatform = "ios" | "android" | "other";

export function installPlatform(userAgent: string): InstallPlatform {
  const ua = String(userAgent || "");
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  // iPadOS Safari reports as Macintosh with touch.
  if (/Macintosh/i.test(ua) && /Safari/i.test(ua) && !/Chrome/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "other";
}

export function isStandaloneDisplay(input: {
  displayModeStandalone?: boolean;
  navigatorStandalone?: boolean;
}): boolean {
  return input.displayModeStandalone === true || input.navigatorStandalone === true;
}

/**
 * Show the install banner only on web phones that have not added the
 * shortcut yet: hidden when already installed/standalone, hidden after
 * the user dismisses it (remembered), shown otherwise on iPhone and
 * Android. Desktop/other browsers get no banner.
 */
export function shouldShowInstallBanner(input: {
  platform: InstallPlatform;
  standalone: boolean;
  dismissed: boolean;
  installed: boolean;
}): boolean {
  if (input.standalone || input.installed || input.dismissed) return false;
  return input.platform === "ios" || input.platform === "android";
}

export function installBannerText(platform: InstallPlatform, hasNativePrompt: boolean): {
  title: string; body: string; button: string;
} {
  if (platform === "ios") {
    return {
      title: "Add Ortho Logbook to Home Screen",
      body: "Tap Share, then Add to Home Screen. It opens like an app.",
      button: "Show steps",
    };
  }
  return {
    title: "Add Ortho Logbook to Home Screen",
    body: hasNativePrompt
      ? "Install the shortcut: it opens like an app, no browser bars."
      : "Tap Add, or Chrome menu ⋮ → Install app / Add to Home screen.",
    button: "Add",
  };
}
