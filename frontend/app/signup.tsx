import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAuth } from "@/src/auth/AuthContext";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { db, initializeDatabase } from "@/src/db/database";

type SignupStage = "details" | "owner" | "verify";

export default function Signup() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { signup, checkAdminSignupApproval, sendSignupOtp, resendSignupOtp, verifySignupOtp } = useAuth();
  const toast = useToast();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [requestId, setRequestId] = useState("");
  const [stage, setStage] = useState<SignupStage>("details");
  const [approvalStatus, setApprovalStatus] = useState("checking");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    try {
      initializeDatabase();
      const row = db.getFirstSync<any>("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND disabled=0");
      if (Number(row?.n || 0) > 0) {
        toast("Sign-up is disabled. Ask your clinic owner for an account.", "error");
        router.replace("/login");
      }
    } catch {}
  }, [toast]);

  useEffect(() => {
    if (stage !== "owner" || !requestId) return;
    let active = true;
    const checkStatus = async () => {
      try {
        const status = await checkAdminSignupApproval(requestId, email);
        if (!active) return;
        setApprovalStatus(status);
      } catch (error: any) {
        if (!active) return;
        setApprovalStatus("unavailable");
        console.warn("[admin-signup] approval status check deferred:", error?.message || error);
      }
    };
    void checkStatus();
    const timer = setInterval(() => { void checkStatus(); }, 8000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [stage, requestId, email, checkAdminSignupApproval]);

  const sendRequest = async () => {
    if (!name.trim() || !email.trim() || !password) {
      toast("Please fill in all fields.", "error");
      return;
    }
    if (password.length < 6) {
      toast("Password must be at least 6 characters.", "error");
      return;
    }
    setLoading(true);
    try {
      const id = await signup(name, email, password);
      setRequestId(id);
      setApprovalStatus("pending");
      setStage("owner");
      toast("Administrator request sent to the clinic owner. No OTP has been sent yet.", "success");
    } catch (e: any) {
      toast(e?.message || "Could not submit the administrator request.", "error");
    } finally {
      setLoading(false);
    }
  };

  const sendCode = async () => {
    if (!requestId || approvalStatus !== "approved") {
      toast("The clinic owner must approve the request before an OTP can be sent.", "error");
      return;
    }
    setLoading(true);
    try {
      await sendSignupOtp(name, email, password, requestId);
      setStage("verify");
      toast("The owner approved your request. A Supabase email verification code has been requested.", "success");
    } catch (e: any) {
      toast(e?.message || "Could not send the verification code.", "error");
    } finally {
      setLoading(false);
    }
  };

  const verify = async () => {
    if (!/^\d{6}$/.test(code.trim())) {
      toast("Enter the six-digit code from your email.", "error");
      return;
    }
    setLoading(true);
    try {
      await verifySignupOtp(name, email, password, code, requestId);
      toast("Email verified and owner-approved administrator account activated.", "success");
      router.replace("/(tabs)");
    } catch (e: any) {
      toast(e?.message || "Verification failed.", "error");
    } finally {
      setLoading(false);
    }
  };

  const resend = async () => {
    setLoading(true);
    try {
      await resendSignupOtp(email, requestId);
      toast("A new verification code has been requested.", "success");
    } catch (e: any) {
      toast(e?.message || "Could not resend code.", "error");
    } finally {
      setLoading(false);
    }
  };

  const checkNow = async () => {
    setLoading(true);
    try {
      setApprovalStatus(await checkAdminSignupApproval(requestId, email));
    } catch (error: any) {
      toast(error?.message || "Could not check the approval status.", "error");
    } finally {
      setLoading(false);
    }
  };

  const title = stage === "details" ? "Request Admin Account" : stage === "owner" ? "Owner Approval Required" : "Verify Your Email";
  const icon = stage === "details" ? "person-add" : stage === "owner" ? "shield-checkmark" : "mail-open";
  const subtitle = stage === "details"
    ? "The clinic owner must approve before Supabase sends an OTP."
    : stage === "owner"
      ? "Your request is waiting for the clinic workspace owner."
      : "Enter the six-digit code sent to " + email;

  return (
    <View style={styles.container}>
      <KeyboardAwareScrollView contentContainerStyle={[styles.scroll, { paddingTop: insets.top + spacing.xxl, paddingBottom: insets.bottom + spacing.xl }]} bottomOffset={24} keyboardShouldPersistTaps="handled">
        <Pressable
          testID="signup-back-button"
          style={[styles.back, { top: insets.top + spacing.xs }]}
          onPress={() => stage === "verify" ? setStage("owner") : stage === "owner" ? setStage("details") : router.back()}
        >
          <Ionicons name="chevron-back" size={26} color={colors.onSurface} />
        </Pressable>
        <View style={styles.logoWrap}><Ionicons name={icon as any} size={36} color={colors.onBrandPrimary} /></View>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.subtitle}>{subtitle}</Text>

        <View style={styles.form}>
          {stage === "details" ? (
            <>
              <Field label="Full Name" testID="signup-name-input" value={name} onChangeText={setName} placeholder="Dr. Jane Doe" autoCapitalize="words" />
              <Field label="Email" testID="signup-email-input" value={email} onChangeText={setEmail} placeholder="you@hospital.com" autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
              <Field label="Password" testID="signup-password-input" value={password} onChangeText={setPassword} placeholder="At least 6 characters" secureTextEntry />
              <PrimaryButton title="Request Owner Approval" testID="signup-submit-button" onPress={sendRequest} loading={loading} />
            </>
          ) : null}

          {stage === "owner" ? (
            <View style={styles.approvalCard}>
              <Ionicons
                name={approvalStatus === "approved" ? "checkmark-circle" : approvalStatus === "rejected" || approvalStatus === "expired" ? "close-circle" : "time"}
                size={32}
                color={approvalStatus === "approved" ? colors.success : approvalStatus === "rejected" || approvalStatus === "expired" ? colors.error : colors.warning}
              />
              <Text style={styles.approvalTitle}>
                {approvalStatus === "approved" ? "Request approved" :
                  approvalStatus === "rejected" ? "Request declined" :
                  approvalStatus === "expired" ? "Request expired" :
                  approvalStatus === "unavailable" ? "Could not reach approval service" :
                  "Waiting for owner approval"}
              </Text>
              <Text style={styles.approvalBody}>
                {approvalStatus === "approved"
                  ? "The clinic owner approved this account. You can now request your Supabase email OTP."
                  : approvalStatus === "rejected"
                    ? "The clinic owner declined this administrator request. No OTP was sent and no administrator account was created."
                    : approvalStatus === "expired"
                      ? "This request has expired. Return to the details step and submit a new request."
                      : "No Supabase Auth account or OTP is created until the clinic workspace owner approves this request."}
              </Text>
              {approvalStatus === "approved" ? (
                <PrimaryButton title="Send Supabase Email OTP" onPress={sendCode} loading={loading} />
              ) : approvalStatus === "rejected" || approvalStatus === "expired" ? (
                <PrimaryButton title="Submit a New Request" onPress={() => { setRequestId(""); setApprovalStatus("checking"); setStage("details"); }} />
              ) : (
                <Pressable disabled={loading} onPress={checkNow} style={styles.checkButton}>
                  <Ionicons name="refresh-outline" size={17} color={colors.brandPrimary} />
                  <Text style={styles.checkText}>{loading ? "Checking…" : "Check approval now"}</Text>
                </Pressable>
              )}
            </View>
          ) : null}

          {stage === "verify" ? (
            <>
              <Field label="Six-digit email code" value={code} onChangeText={v => setCode(v.replace(/\D/g, "").slice(0, 6))} placeholder="123456" keyboardType="number-pad" />
              <PrimaryButton title="Verify Email & Activate Admin" onPress={verify} loading={loading} />
              <Pressable disabled={loading} onPress={resend} style={styles.resend}><Text style={styles.link}>Resend code</Text></Pressable>
            </>
          ) : null}
        </View>

        <View style={styles.footer}>
          <Text style={styles.footerText}>Already have an account?</Text>
          <Pressable testID="go-to-login-button" onPress={() => router.replace("/login")}><Text style={styles.link}>Log in</Text></Pressable>
        </View>
      </KeyboardAwareScrollView>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  scroll: { flexGrow: 1, paddingHorizontal: spacing.xl, justifyContent: "center" },
  back: { position: "absolute", left: spacing.md, padding: spacing.sm, zIndex: 2 },
  logoWrap: { width: 76, height: 76, borderRadius: radius.lg, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", alignSelf: "center", marginBottom: spacing.lg },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onSurface, textAlign: "center" },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, textAlign: "center", marginTop: spacing.xs, marginBottom: spacing.xxl },
  form: { marginBottom: spacing.lg },
  approvalCard: { backgroundColor: colors.surfaceSecondary, borderRadius: radius.lg, padding: spacing.lg, borderWidth: 1, borderColor: colors.border, alignItems: "center", gap: spacing.md },
  approvalTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, textAlign: "center" },
  approvalBody: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, lineHeight: 21, textAlign: "center" },
  checkButton: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: spacing.sm },
  checkText: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.brandPrimary },
  footer: { flexDirection: "row", justifyContent: "center", gap: spacing.xs, marginTop: spacing.md },
  footerText: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted },
  link: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.brandPrimary },
  resend: { alignItems: "center", padding: spacing.lg },
}));
