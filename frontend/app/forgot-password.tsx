import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { router } from "expo-router";
import { useState } from "react";
import { Text, View, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useAuth } from "@/src/auth/AuthContext";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, spacing, useTheme } from "@/src/theme";

export default function ForgotPassword() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { sendPasswordResetOtp, resetPasswordWithOtp } = useAuth();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [stage, setStage] = useState<"email" | "reset">("email");
  const [loading, setLoading] = useState(false);

  const sendCode = async () => {
    if (!email.trim()) { toast("Enter your registered email address.", "error"); return; }
    setLoading(true);
    try {
      await sendPasswordResetOtp(email);
      setStage("reset");
      toast("A six-digit recovery code has been sent to your email.", "success");
    } catch (e: any) {
      toast(e?.message || "Could not send recovery code.", "error");
    } finally { setLoading(false); }
  };

  const resend = async () => {
    setLoading(true);
    try {
      await sendPasswordResetOtp(email);
      toast("A new recovery code has been sent.", "success");
    } catch (e: any) { toast(e?.message || "Could not resend code.", "error"); }
    finally { setLoading(false); }
  };

  const submit = async () => {
    if (!/^\d{6}$/.test(code.trim())) { toast("Enter the six-digit recovery code.", "error"); return; }
    if (password.length < 6) { toast("Password must be at least 6 characters.", "error"); return; }
    setLoading(true);
    try {
      await resetPasswordWithOtp(email, code, password);
      toast("Password reset successfully. You can now log in.", "success");
      router.replace("/login");
    } catch (e: any) {
      toast(e?.message || "Could not reset password.", "error");
    } finally { setLoading(false); }
  };

  return (
    <View style={styles.container}>
      <KeyboardAwareScrollView contentContainerStyle={[styles.scroll, { paddingTop: insets.top + spacing.xxl, paddingBottom: insets.bottom + spacing.xl }]} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Forgot Password</Text>
        <Text style={styles.subtitle}>{stage === "email" ? "We will send a six-digit recovery code to your registered email." : "Enter the code sent to " + email + " and choose a new password."}</Text>
        <Field label="Registered email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" placeholder="you@hospital.com" />
        {stage === "reset" ? <>
          <Field label="Six-digit recovery code" value={code} onChangeText={v => setCode(v.replace(/\D/g, "").slice(0, 6))} keyboardType="number-pad" placeholder="123456" />
          <Field label="New password" value={password} onChangeText={setPassword} secureTextEntry placeholder="At least 6 characters" />
          <PrimaryButton title="Verify Code & Reset Password" onPress={submit} loading={loading} />
          <Pressable disabled={loading} onPress={resend} style={styles.back}><Text style={styles.link}>Resend recovery code</Text></Pressable>
        </> : <PrimaryButton title="Send Recovery Code" onPress={sendCode} loading={loading} />}
        <Pressable onPress={() => router.replace("/login")} style={styles.back}><Text style={styles.link}>Back to login</Text></Pressable>
      </KeyboardAwareScrollView>
    </View>
  );
}

const useStyles = makeStyles(colors => ({
  container: { flex: 1, backgroundColor: colors.surface },
  scroll: { flexGrow: 1, justifyContent: "center", paddingHorizontal: spacing.xl },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onSurface, textAlign: "center" },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, textAlign: "center", marginVertical: spacing.xl },
  back: { alignItems: "center", padding: spacing.lg },
  link: { fontFamily: fontFamily.bold, color: colors.brandPrimary, fontSize: fontSize.base },
}));
