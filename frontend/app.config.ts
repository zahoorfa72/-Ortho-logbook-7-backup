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
  const packageId = String(process.env.APP_PACKAGE_ID || "com.zahoorfa72.orthologbook.custom").trim();
  const slug = String(process.env.APP_SLUG || "ortho-logbook-custom").trim();
  const iconPath = String(process.env.APP_ICON_PATH || base.icon || "./assets/images/ortho-logo-app-padded.png").trim();
  const adaptiveIconPath = String(process.env.APP_ADAPTIVE_ICON_PATH || (process.env.APP_ICON_PATH ? iconPath : "./assets/images/ortho-logo-app-adaptive.png")).trim();
  const splashImagePath = String(process.env.APP_SPLASH_IMAGE_PATH || iconPath).trim();

  if (!displayName) throw new Error("APP_DISPLAY_NAME cannot be empty.");
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageId)) {
    throw new Error("APP_PACKAGE_ID must be a valid reverse-domain application ID.");
  }

  const plugins = (base.plugins || []).map((entry: any) => {
    if (Array.isArray(entry) && entry[0] === "expo-splash-screen") {
      return [entry[0], { ...entry[1], image: splashImagePath }];
    }
    return entry;
  }) as ExpoConfig["plugins"];

  return {
    ...base,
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
