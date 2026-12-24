// Root layout (1.6.62): diagnostic stage screen removed -- the app
// opens and works on the phone (proven 2026-12-24 on 1.6.61). The
// full app layout is still dynamic-imported behind a plain light
// "Opening…" screen with an error boundary, so a JS failure stays
// open with the exact error instead of a black close; no stage
// labels, no delays, no overlay. Web bypasses via _layout.web.tsx.
import React, { useEffect, useState } from "react";
import { Text, View } from "react-native";

class GateBoundary extends React.Component<{ children: React.ReactNode }, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(e: any) { return { error: String(e?.message || e || "unknown error") }; }
  render() {
    if (this.state.error) {
      return (
        <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <Text style={{ fontSize: 20, fontWeight: "700", color: "#A83232", textAlign: "center" }}>App opening FAILED</Text>
          <Text selectable style={{ fontSize: 14, color: "#5B6B62", textAlign: "center", marginTop: 10 }}>{this.state.error}</Text>
          <Text style={{ fontSize: 13, color: "#5B6B62", textAlign: "center", marginTop: 14 }}>Screenshot this screen and send it. Do not uninstall, do not clear data.</Text>
        </View>
      );
    }
    return this.props.children as any;
  }
}

export default function RootLayout() {
  const [Full, setFull] = useState<any>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    import("@/src/full-layout")
      .then((mod) => { if (!cancelled) setFull(() => mod.default); })
      .catch((e: any) => { if (!cancelled) setError(String(e?.message || e || "unknown error")); });
    return () => { cancelled = true; };
  }, []);

  if (Full) {
    return (
      <GateBoundary>
        <Full />
      </GateBoundary>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 22, fontWeight: "700", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook</Text>
      <Text style={{ fontSize: 14, color: "#5B6B62", textAlign: "center", marginTop: 12 }}>
        {error ? "App opening FAILED" : "Opening… please wait, do not close the app."}
      </Text>
      {error ? (
        <Text selectable style={{ fontSize: 14, color: "#A83232", textAlign: "center", marginTop: 10 }}>{error}</Text>
      ) : null}
    </View>
  );
}
