import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import React, { useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { useToast } from "@/src/components/toast";
import { useAuth } from "@/src/auth/AuthContext";
import { connectOrthoCloudAdminAccount } from "@/src/auth/supabase-auth";
import { fontFamily, fontSize, makeStyles, spacing, useTheme } from "@/src/theme";

export default function ConnectCloudScreen() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { user } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  if (user?.role !== "admin") return <View style={styles.container}><Text style={styles.title}>Administrator only</Text></View>;
  const connect = async () => {
    if (!email.trim() || password.length < 6) { toast("Enter the cloud email and password (at least 6 characters).", "error"); return; }
    setBusy(true);
    try {
      await connectOrthoCloudAdminAccount(email, password, user.name);
      toast("Cloud administrator connected. Sync is starting.", "success");
      router.back();
    } catch (error: any) {
      Alert.alert("Cloud connection failed", String(error?.message || error || "Unknown connection error"));
    } finally { setBusy(false); }
  };
  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => router.back()} style={styles.back}><Ionicons name="arrow-back" size={24} color={colors.onSurface} /></Pressable>
        <Text style={styles.headerTitle}>Connect cloud account</Text><View style={styles.back} />
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }}>
        <Text style={styles.title}>Connect your administrator account</Text>
        <Text style={styles.body}>Use the Supabase cloud email and password. They can be different from your existing local app login. Your patients and other local data will not be deleted or replaced.</Text>
        <Field label="Cloud account email" value={email} onChangeText={setEmail} placeholder="admin@example.com" autoCapitalize="none" keyboardType="email-address" />
        <Field label="Cloud account password" value={password} onChangeText={setPassword} placeholder="Cloud password" secureTextEntry />
        <PrimaryButton title="Connect and create clinic workspace" onPress={connect} loading={busy} />
        <Text style={styles.note}>The first connected administrator becomes the clinic administrator. Doctors and staff must be invited by an administrator.</Text>
      </ScrollView>
    </View>
  );
}
const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, paddingBottom: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  back: { width: 40, height: 40, justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface, marginBottom: spacing.md },
  body: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, lineHeight: 22, marginBottom: spacing.lg },
  note: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, lineHeight: 20, marginTop: spacing.lg },
}));
