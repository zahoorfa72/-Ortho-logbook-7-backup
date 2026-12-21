import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { Redirect } from "expo-router";
import { Image } from "expo-image";
import { ActivityIndicator, Text, View } from "react-native";

import { useAuth } from "@/src/auth/AuthContext";
import { useTheme } from "@/src/theme";

export default function Index() {
  const { user, initializing } = useAuth();
  const { colors } = useTheme();

  if (initializing) {
    return (
      <View
        testID="app-loading"
        style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface }}
      >
        <Image source={require("../assets/images/ortho-logo-app.png")} contentFit="contain" style={{ width: 164, height: 164, marginBottom: 20 }} />
        <ActivityIndicator size="large" color={colors.brandPrimary} />
        <Text style={{ marginTop: 16, color: colors.onSurface, fontSize: 15, fontWeight: "600" }}>Opening your saved records…</Text>
        <Text style={{ marginTop: 6, color: colors.muted, fontSize: 12, textAlign: "center", maxWidth: 260 }}>Cloud sync runs separately. Your local app can open while the cloud reconnects.</Text>
      </View>
    );
  }

  return <Redirect href={user ? "/(tabs)" : "/login"} />;
}
