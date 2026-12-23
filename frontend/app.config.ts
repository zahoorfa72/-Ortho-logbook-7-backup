import type { ConfigContext, ExpoConfig } from "expo/config";
import appJson from "./app.json";

/**
 * White-label build configuration.
 *
 * Set APP_DISPLAY_NAME, APP_PACKAGE_ID and optional image paths in the build
 * environment. The native launcher icon and Android package are build-time
 * settings; the in-app clinic/PDF logos remain editable in Settings > Branding.
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  const base = { ...appJson.expo, ...config } as ExpoConfig;
  const displayName = String(process.env.APP_DISPLAY_NAME || base.name || "Ortho Logbook").trim();
  const packageId = String(process.env.APP_PACKAGE_ID || "com.orthologbook.com").trim();
  // Default slug must stay the EAS project slug from app.json ("ortho"):
  // the APK build previously overrode it with "ortho-logbook-custom",
  // so the installed build's identity differed from the OTA project.
  const slug = String(process.env.APP_SLUG || base.slug || "ortho").trim();
  const iconPath = String(process.env.APP_ICON_PATH || base.icon || "./assets/images/ortho-logo-app-padded.png").trim();
  const adaptiveIconPath = String(process.env.APP_ADAPTIVE_ICON_PATH || (process.env.APP_ICON_PATH ? iconPath : "./assets/images/ortho-logo-app-adaptive.png")).trim();
  const splashImagePath = String(process.env.APP_SPLASH_IMAGE_PATH || iconPath).trim();

  if (!displayName) throw new Error("APP_DISPLAY_NAME cannot be empty.");
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageId)) {
    throw new Error("APP_PACKAGE_ID must be a valid reverse-domain application ID.");
  }

  const googleIosClientId = String(process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID || "").trim();
  const googleIosUrlScheme = googleIosClientId
    ? `com.googleusercontent.apps.${googleIosClientId
        .replace(/\\.apps\\.googleusercontent\\.com$/i, "")
        .split(".")
        .pop()}`
    : "";

  // Google Sign-In on iOS requires the reversed iOS OAuth client ID URL
  // scheme. Keep Android builds unchanged and allow the iOS client ID to be
  // supplied as a GitHub/EAS secret instead of committing OAuth credentials.
  const plugins = (base.plugins || []).map((entry: any) => {
    if (Array.isArray(entry) && entry[0] === "expo-splash-screen") {
      return [entry[0], { ...entry[1], image: splashImagePath }];
    }
    if (entry === "@react-native-google-signin/google-signin" && googleIosUrlScheme) {
      return [entry, { iosUrlScheme: googleIosUrlScheme }];
    }
    return entry;
  }) as ExpoConfig["plugins"];

  // One-time EAS Update setup (no own website needed): the admin creates a
  // free Expo account and runs `eas init` + `eas update:configure`, which
  // writes extra.eas.projectId and updates.url into app.json. Until then,
  // EAS_PROJECT_ID / EXPO_OWNER build env vars can supply the same values.
  // No project id is invented here; without one, OTA checks stay disabled
  // and the app says updates are not set up in this build.
  const easProjectId = String(
    process.env.EAS_PROJECT_ID || (base as any).extra?.eas?.projectId || "",
  ).trim();
  const owner = String(process.env.EXPO_OWNER || (base as any).owner || "").trim();

  return {
    ...base,
    ...(owner ? { owner } : {}),
    updates: {
      ...(base as any).updates,
      ...(easProjectId ? { url: `https://u.expo.dev/${easProjectId}` } : {}),
    },
    extra: {
      ...(base as any).extra,
      ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
    },
    name: displayName,
    slug,
    icon: iconPath,
    android: {
      ...base.android,
      package: packageId,
      adaptiveIcon: {
        ...base.android?.adaptiveIcon,
        foregroundImage: adaptiveIconPath,
      },
    },
    ios: {
      ...base.ios,
      bundleIdentifier: packageId,
    },
    web: {
      ...base.web,
      favicon: iconPath,
    },
    plugins,
  };
};
