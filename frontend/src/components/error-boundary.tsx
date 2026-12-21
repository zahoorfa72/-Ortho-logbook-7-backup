// App level error boundary, mounted once in app/_layout.tsx. A render crash
// shows a reload screen instead of a blank app; the error is also logged so
// it shows up in the Metro output. Do not mount additional boundaries.

import { reloadAppAsync } from "expo";
import { Component, type ErrorInfo, type PropsWithChildren, useEffect, useState } from "react";
import { Alert, Platform, Pressable, ScrollView, Share, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";

import { makeStyles } from "@/src/theme";
import { buildProblemReport, recordDiagnosticError } from "@/src/utils/problem-report";
import { shareTextWeb } from "@/src/utils/web-file";
import { isChunkLoadError, maybeAutoReloadForChunkError } from "@/src/utils/chunk-load-recovery";

type ErrorBoundaryState = { error: Error | null };

export class ErrorBoundary extends Component<PropsWithChildren, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ErrorBoundary] render crash:", error, info.componentStack ?? "");
    void recordDiagnosticError(error, info.componentStack ?? "React render crash", true, info.componentStack ?? "");
  }

  resetError = (): void => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      return <ErrorFallback error={this.state.error} resetError={this.resetError} />;
    }
    return this.props.children;
  }
}

function ErrorFallback({ error, resetError }: { error: Error; resetError: () => void }) {
  const styles = useStyles();
  const [showDetails, setShowDetails] = useState(false);
  // Stale tab after a web deploy: the old hashed route chunk is gone.
  // Reload once automatically to fetch the new build instead of stranding
  // the user on this crash screen.
  const [autoReloading, setAutoReloading] = useState(false);
  useEffect(() => {
    if (Platform.OS === "web" && isChunkLoadError(error) && maybeAutoReloadForChunkError(error)) {
      setAutoReloading(true);
    }
  }, [error]);
  if (autoReloading) {
    return (
      <View style={styles.container} testID="error-fallback-reloading">
        <View style={styles.content}>
          <Text style={styles.title}>Updating app…</Text>
          <Text style={styles.message}>A new version is available. Reloading once.</Text>
        </View>
      </View>
    );
  }

  const handleCopyReport = async () => {
    try {
      await Clipboard.setStringAsync(await buildProblemReport("", error));
      Alert.alert("Report copied", "The crash report is copied. You can paste it into your message to the developer.");
    } catch {
      Alert.alert("Could not copy report", "Please use Show details and copy the error text.");
    }
  };

  const handleShareReport = async () => {
    try {
      const report = await buildProblemReport("", error);
      if (Platform.OS === "web") await shareTextWeb("Ortho Logbook crash report", report);
      else await Share.share({ title: "Ortho Logbook crash report", message: report });
    } catch {
      Alert.alert("Could not share report", "Please use the Report a Problem option after reopening the app.");
    }
  };

  const handleReload = async () => {
    if (Platform.OS === "web" && typeof window !== "undefined") {
      window.location.reload();
      return;
    }
    try {
      await reloadAppAsync();
    } catch {
      // Reload is unavailable in some environments; retry the render instead.
      resetError();
    }
  };

  return (
    <View style={styles.container} testID="error-fallback">
      <View style={styles.content}>
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.message}>Please reload the app to continue.</Text>
        <Text style={styles.devMessage}>{error.message}</Text>
        <Pressable onPress={handleCopyReport} accessibilityRole="button" style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}>
          <Text style={styles.buttonText}>Copy crash report</Text>
        </Pressable>
        <Pressable onPress={handleShareReport} accessibilityRole="button" style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}>
          <Text style={styles.buttonText}>Share crash report</Text>
        </Pressable>
        <Pressable
          onPress={handleReload}
          testID="error-fallback-reload"
          accessibilityRole="button"
          style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
        >
          <Text style={styles.buttonText}>Reload app</Text>
        </Pressable>
        {true ? (
          <Pressable onPress={() => setShowDetails((v) => !v)} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.detailsToggle}>{showDetails ? "Hide details" : "Show details"}</Text>
          </Pressable>
        ) : null}
      </View>
      {showDetails ? (
        <ScrollView style={styles.details} contentContainerStyle={styles.detailsContent}>
          <Text selectable style={styles.detailsText}>
            {error.stack ?? error.message}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: {
    flex: 1,
    backgroundColor: colors.surface,
    justifyContent: "center",
    padding: 24,
  },
  content: {
    alignItems: "center",
    gap: 12,
  },
  title: {
    color: colors.onSurface,
    fontSize: 22,
    fontWeight: "700",
    textAlign: "center",
  },
  message: {
    color: colors.muted,
    fontSize: 15,
    textAlign: "center",
  },
  devMessage: {
    color: colors.error,
    fontSize: 13,
    textAlign: "center",
  },
  button: {
    marginTop: 8,
    backgroundColor: colors.brandPrimary,
    borderRadius: 12,
    paddingHorizontal: 24,
    paddingVertical: 14,
    minWidth: 180,
  },
  buttonPressed: {
    opacity: 0.85,
  },
  buttonText: {
    color: colors.onBrandPrimary,
    fontSize: 15,
    fontWeight: "600",
    textAlign: "center",
  },
  detailsToggle: {
    color: colors.muted,
    fontSize: 13,
    textDecorationLine: "underline",
    paddingVertical: 8,
  },
  details: {
    marginTop: 16,
    maxHeight: 260,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSecondary,
  },
  detailsContent: {
    padding: 12,
  },
  detailsText: {
    color: colors.onSurfaceSecondary,
    fontSize: 12,
    lineHeight: 18,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
}));

/** Router-compatible boundary (expo-router passes { error, retry }). */
export function RouteErrorBoundary({ error, retry }: { error: Error; retry: () => void }) {
  return <ErrorFallback error={error} resetError={retry} />;
}
