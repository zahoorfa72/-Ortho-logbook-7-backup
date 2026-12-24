import React, { createContext, useContext, useEffect, useState } from "react";
import { InteractionManager } from "react-native";
import * as Crypto from "expo-crypto";
import { queryClient } from "@/src/query-client";
import { storage } from "@/src/utils/storage";
import { db, initializeDatabase, addDatabaseChangeListener } from "@/src/db/database";
import { linkOrthoLocalAccountToCloud, resumeOrthoCloudSession, signInOrthoCloudUser, logoutOrthoCloudSession, syncOrthoProfileMetadata } from "@/src/auth/supabase-auth";
import { supabase, ORTHO_SUPABASE_CONFIGURED } from "@/src/lib/supabase";

export type User = { id: string; email: string; name: string; phone: string; designation: string; qualification: string; profileUpdatedAt: string; role: "admin" | "doctor" | "staff"; canEditPatients: boolean; fullAppAccess: boolean };
export type ProfileInput = { name: string; phone: string; designation: string; qualification: string };
type AuthState = {
  user: User | null; initializing: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (name: string, email: string, password: string) => Promise<string>;
  checkAdminSignupApproval: (requestId: string, email: string) => Promise<string>;
  sendSignupOtp: (name: string, email: string, password: string, requestId: string) => Promise<void>;
  resendSignupOtp: (email: string, requestId: string) => Promise<void>;
  verifySignupOtp: (name: string, email: string, password: string, token: string, requestId: string) => Promise<void>;
  sendPasswordResetOtp: (email: string) => Promise<void>;
  resetPasswordWithOtp: (email: string, token: string, newPassword: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  updateProfile: (profile: ProfileInput) => Promise<User>;
  logout: () => Promise<void>;
};
const AuthContext = createContext<AuthState | undefined>(undefined);
export const CURRENT_USER_KEY = "ortho_current_user";

const id = () => Crypto.randomUUID();
async function hashPassword(password: string, salt: string) {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, `${salt}:${password}`);
}
function isNetworkFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  return /network request failed|failed to fetch|network error|timed? ?out|connection (?:lost|refused|reset)|internet connection/i.test(message);
}
const toUser = (r: any): User => ({
  id: r.id, email: r.email, name: r.name,
  phone: String(r.phone || ""), designation: String(r.designation || ""),
  qualification: String(r.qualification || ""), profileUpdatedAt: String(r.profile_updated_at || ""),
  role: (r.role || "doctor") as User["role"],
  canEditPatients: Number(r.can_edit_patients ?? 1) === 1,
  fullAppAccess: r.role === "admin" || Number(r.full_app_access ?? 0) === 1,
});
function getUserById(userId: string) {
  const row = db.getFirstSync<any>(
    `SELECT ${USER_COLUMNS} FROM users WHERE id=? AND disabled=0 LIMIT 1`,
    [userId],
  );
  return row ? toUser(row) : null;
}
function ensureFullAppAccessColumn() {
  try { db.execSync("ALTER TABLE users ADD COLUMN full_app_access INTEGER NOT NULL DEFAULT 0"); } catch {}
  for (const column of ["phone", "designation", "qualification", "profile_updated_at"]) {
    try { db.execSync(`ALTER TABLE users ADD COLUMN ${column} TEXT`); } catch {}
  }
}
const USER_COLUMNS = "id,email,name,phone,designation,qualification,profile_updated_at,role,can_edit_patients,full_app_access";

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [initializing, setInitializing] = useState(true);
  useEffect(() => {
    // 1.6.64 failsafe: a hanging storage read must not leave the web
    // app on the logo splash forever; fall through to login instead.
    const t = setTimeout(() => setInitializing(false), 10000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    (async () => {
      try {
        // DatabaseBootstrap initializes SQLite before AuthProvider mounts.
        // Keep the lightweight compatibility column check, but do not rerun all migrations.
        ensureFullAppAccessColumn();
        const saved = await storage.secureGet(CURRENT_USER_KEY, null);
        if (typeof saved === "string" && saved) {
          const restored = getUserById(saved);
          if (restored) {
            setUser(restored);
            // Let the local screen paint before starting any cloud work. Cloud
            // reconnection is best-effort and must never compete with local startup.
            InteractionManager.runAfterInteractions(() => {
              void resumeOrthoCloudSession({ email: restored.email, name: restored.name, role: restored.role }).then(() => {
                const refreshed = db.getFirstSync<any>(`SELECT ${USER_COLUMNS},password_hash FROM users WHERE id=? AND disabled=0 LIMIT 1`, [restored.id]);
                if (refreshed) setUser(toUser(refreshed));
              }).catch((error) => {
                console.warn("[auth] cloud resume callback deferred; local account remains active:", error);
              });
            });
          }
          else await storage.secureRemove(CURRENT_USER_KEY);
        }
      } catch (e) {
        console.error("[auth] startup restore failed:", e);
        setUser(null);
      } finally {
        setInitializing(false);
      }
    })();
  }, []);

  useEffect(() => {
    if (!user) return;
    const refreshLocalPermissions = () => {
      try {
        const refreshed = db.getFirstSync<any>(
          `SELECT ${USER_COLUMNS},password_hash FROM users WHERE id=? AND disabled=0 LIMIT 1`,
          [user.id],
        );
        if (!refreshed) return;
        const next = toUser(refreshed);
        if (
          next.name !== user.name || next.phone !== user.phone ||
          next.designation !== user.designation || next.qualification !== user.qualification ||
          next.role !== user.role ||
          next.canEditPatients !== user.canEditPatients ||
          Boolean(next.fullAppAccess) !== Boolean(user.fullAppAccess)
        ) setUser(next);
      } catch (error) {
        console.warn("[auth] local permission refresh deferred:", error);
      }
    };
    // React to actual profile/permission writes instead of polling SQLite every
    // five seconds. This removes constant synchronous database work from the
    // UI thread while keeping permission changes visible immediately.
    const subscription = addDatabaseChangeListener((event: any) => {
      if (String(event?.tableName || "") !== "users") return;
      refreshLocalPermissions();
    });
    return () => subscription.remove();
  }, [user?.id, user?.name, user?.phone, user?.designation, user?.qualification, user?.role, user?.canEditPatients, user?.fullAppAccess]);

  const signup = async (name: string, email: string, password: string): Promise<string> => {
    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanName || !cleanEmail || password.length < 6) throw new Error("Name, email, and a password of at least 6 characters are required.");
    if (!ORTHO_SUPABASE_CONFIGURED) throw new Error("Administrator approval requires the connected Supabase project.");
    initializeDatabase();
    ensureFullAppAccessColumn();
    if (db.getFirstSync<any>("SELECT id FROM users WHERE role='admin' AND disabled=0 LIMIT 1")) throw new Error("An administrator already exists. Ask the clinic owner for an account.");
    // Do not create an Auth identity or send an OTP yet. The workspace owner
    // must approve the request before the email verification step can begin.
    const { data, error } = await supabase.rpc("request_admin_account", {
      p_display_name: cleanName,
      p_email: cleanEmail,
    });
    if (error) throw new Error(error.message);
    const requestId = String(data || "").trim();
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(requestId)) {
      throw new Error("Supabase did not return an administrator approval request ID.");
    }
    return requestId;
  };

  const checkAdminSignupApproval = async (requestId: string, email: string): Promise<string> => {
    if (!ORTHO_SUPABASE_CONFIGURED) throw new Error("Supabase is not configured in this build.");
    const { data, error } = await supabase.rpc("get_admin_account_request", {
      p_request_id: requestId,
      p_email: email.trim().toLowerCase(),
    });
    if (error) throw new Error(error.message);
    if (!data || typeof data.status !== "string") throw new Error("Administrator approval request was not found.");
    return String(data.status);
  };

  const sendSignupOtp = async (name: string, email: string, password: string, requestId: string) => {
    if (!ORTHO_SUPABASE_CONFIGURED) throw new Error("Supabase email verification is not configured in this build.");
    const cleanEmail = email.trim().toLowerCase();
    const approval = await checkAdminSignupApproval(requestId, cleanEmail);
    if (approval !== "approved") throw new Error("The clinic workspace owner must approve this request before Supabase sends the email OTP.");
    const { data, error } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: { data: { display_name: name.trim() } },
    });
    if (error) throw error;
    if (!data.user) throw new Error("Supabase did not create the signup identity. Please try again.");
    if (data.session || data.user.email_confirmed_at) {
      await supabase.auth.signOut();
      throw new Error("Email confirmation must remain enabled in Supabase. No administrator account was created.");
    }
  };

  const resendSignupOtp = async (email: string, requestId: string) => {
    if (!ORTHO_SUPABASE_CONFIGURED) throw new Error("Supabase email verification is not configured in this build.");
    const approval = await checkAdminSignupApproval(requestId, email);
    if (approval !== "approved") throw new Error("The clinic workspace owner must approve this request before an OTP can be resent.");
    const { error } = await supabase.auth.resend({ type: "signup", email: email.trim().toLowerCase() });
    if (error) throw error;
  };

  const verifySignupOtp = async (name: string, email: string, password: string, token: string, requestId: string) => {
    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();
    const code = token.replace(/\s/g, "");
    if (!/^\d{6}$/.test(code)) throw new Error("Enter the six-digit code sent to your email.");
    const approval = await checkAdminSignupApproval(requestId, cleanEmail);
    if (approval !== "approved") throw new Error("The clinic workspace owner has not approved this administrator account.");
    const { data, error } = await supabase.auth.verifyOtp({ email: cleanEmail, token: code, type: "signup" });
    if (error) throw error;
    if (!data.user || !data.session) throw new Error("Email verification did not return a signed-in account. Request a new code and try again.");
    // The database independently verifies the approved request, verified
    // Supabase email, and exact email match before granting admin membership.
    const { error: activationError } = await supabase.rpc("activate_approved_admin_account", {
      p_request_id: requestId,
    });
    if (activationError) {
      await supabase.auth.signOut();
      throw new Error(activationError.message);
    }
    initializeDatabase();
    ensureFullAppAccessColumn();
    if (db.getFirstSync<any>("SELECT id FROM users WHERE role='admin' AND disabled=0 LIMIT 1")) {
      await supabase.auth.signOut();
      throw new Error("An administrator already exists on this device. Sign in instead.");
    }
    const userId = data.user.id;
    const salt = id();
    const passwordHash = await hashPassword(password, salt);
    db.runSync(
      "INSERT OR REPLACE INTO users (id,email,name,password_hash,recovery_code,role,can_edit_patients,full_app_access,disabled,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [userId, cleanEmail, cleanName, salt + ":" + passwordHash, null, "admin", 1, 1, 0, new Date().toISOString()],
    );
    await storage.secureSet(CURRENT_USER_KEY, userId);
    const u: User = { id: userId, email: cleanEmail, name: cleanName, phone: "", designation: "", qualification: "", profileUpdatedAt: "", role: "admin", canEditPatients: true, fullAppAccess: true };
    setUser(u);
    await linkOrthoLocalAccountToCloud({ email: cleanEmail, name: cleanName, role: "admin" }, password);
  };

  const sendPasswordResetOtp = async (email: string) => {
    if (!ORTHO_SUPABASE_CONFIGURED) throw new Error("Password recovery requires the connected Supabase project.");
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) throw new Error("Enter your registered email address.");
    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail);
    if (error) throw error;
  };

  const resetPasswordWithOtp = async (email: string, token: string, newPassword: string) => {
    const cleanEmail = email.trim().toLowerCase();
    const code = token.replace(/\s/g, "");
    if (!/^\d{6}$/.test(code)) throw new Error("Enter the six-digit recovery code.");
    if (newPassword.length < 6) throw new Error("Password must be at least 6 characters.");
    const { data, error } = await supabase.auth.verifyOtp({ email: cleanEmail, token: code, type: "recovery" });
    if (error) throw error;
    if (!data.user) throw new Error("Recovery verification failed. Request a new code.");
    const { error: updateError } = await supabase.auth.updateUser({ password: newPassword });
    if (updateError) throw updateError;
    const local = db.getFirstSync<any>("SELECT id FROM users WHERE lower(email)=? AND disabled=0 LIMIT 1", [cleanEmail]);
    if (local?.id) {
      const salt = id();
      const passwordHash = await hashPassword(newPassword, salt);
      db.runSync("UPDATE users SET password_hash=? WHERE id=?", [salt + ":" + passwordHash, local.id]);
    }
    await supabase.auth.signOut();
  };

  const login = async (email:string,password:string) => {
    initializeDatabase();
    ensureFullAppAccessColumn();
    const cleanEmail = email.trim().toLowerCase();
    const r=db.getFirstSync<any>(`SELECT ${USER_COLUMNS},password_hash,disabled FROM users WHERE email=? LIMIT 1`,[cleanEmail]);
    if (r && Number(r.disabled) === 1) throw new Error("This account is disabled. Contact your administrator.");
    if (!r) {
      // A staff account may be logging in on a phone that has never stored its
      // local SQLite profile. Authenticate with Supabase, verify workspace
      // membership, then create a local offline-capable credential record.
      let cloud: Awaited<ReturnType<typeof signInOrthoCloudUser>>;
      try {
        cloud = await signInOrthoCloudUser(cleanEmail, password);
      } catch (error) {
        if (isNetworkFailure(error)) {
          throw new Error("This account has not been saved on this phone for offline login yet. Connect to the internet and sign in once; future logins on this phone will work offline.");
        }
        throw error;
      }
      const salt = id();
      const hash = await hashPassword(password, salt);
      db.runSync(
        "INSERT INTO users (id,email,name,phone,designation,qualification,profile_updated_at,password_hash,recovery_code,role,can_edit_patients,disabled,created_at,full_app_access) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [cloud.id, cloud.email, cloud.name, cloud.phone || null, cloud.designation || null, cloud.qualification || null, cloud.profileUpdatedAt || null, salt + ":" + hash, null, cloud.role, cloud.canEditPatients ? 1 : 0, 0, new Date().toISOString(), cloud.fullAppAccess ? 1 : 0],
      );
      const u: User = {
        id: cloud.id, email: cloud.email, name: cloud.name,
        phone: cloud.phone || "", designation: cloud.designation || "",
        qualification: cloud.qualification || "", profileUpdatedAt: cloud.profileUpdatedAt || "",
        role: cloud.role, canEditPatients: cloud.canEditPatients, fullAppAccess: cloud.fullAppAccess,
      };
      await storage.secureSet(CURRENT_USER_KEY, u.id);
      setUser(u);
      void resumeOrthoCloudSession({ email: u.email, name: u.name, role: u.role });
      return;
    }
    const s=r.password_hash.indexOf(":");
    if(s<=0) throw new Error("Invalid account password data.");
    const hash=await hashPassword(password,r.password_hash.slice(0,s));
    if(hash!==r.password_hash.slice(s+1)) {
      // An administrator may have reset this member's cloud password. If the
      // local cached password no longer matches, authenticate online and update
      // this phone's local offline credential only after cloud membership passes.
      try {
        const cloud = await signInOrthoCloudUser(cleanEmail, password);
        const salt = id();
        const newHash = await hashPassword(password, salt);
        db.runSync(
          "UPDATE users SET password_hash=?,role=?,can_edit_patients=?,full_app_access=? WHERE id=?",
          [salt + ":" + newHash, cloud.role, cloud.canEditPatients ? 1 : 0, cloud.fullAppAccess ? 1 : 0, r.id],
        );
        const u: User = {
          id: r.id, email: cloud.email, name: cloud.name,
          phone: cloud.phone || String(r.phone || ""), designation: cloud.designation || String(r.designation || ""),
          qualification: cloud.qualification || String(r.qualification || ""),
          profileUpdatedAt: cloud.profileUpdatedAt || String(r.profile_updated_at || ""),
          role: cloud.role, canEditPatients: cloud.canEditPatients, fullAppAccess: cloud.fullAppAccess,
        };
        await storage.secureSet(CURRENT_USER_KEY, u.id);
        setUser(u);
        void resumeOrthoCloudSession({ email: u.email, name: u.name, role: u.role }).then(() => {
          const refreshed = db.getFirstSync<any>(`SELECT ${USER_COLUMNS},password_hash FROM users WHERE id=? AND disabled=0 LIMIT 1`, [u.id]);
          if (refreshed) setUser(toUser(refreshed));
        });
        return;
      } catch (error) {
        if (isNetworkFailure(error)) {
          throw new Error("You are offline and this password does not match the last password saved on this phone. Reconnect once to verify the updated password.");
        }
        throw new Error("Invalid email or password.");
      }
    }
    const u=toUser(r); await storage.secureSet(CURRENT_USER_KEY,u.id); setUser(u);
    // Never block offline login on Supabase. A successful cloud login links this
    // device and provisions/loads its workspace; failed network attempts retry
    // on the next sign-in without changing local records.
    void linkOrthoLocalAccountToCloud({ email: u.email, name: u.name, role: u.role }, password).then(() => {
      const refreshed = db.getFirstSync<any>(`SELECT ${USER_COLUMNS},password_hash FROM users WHERE id=? AND disabled=0 LIMIT 1`, [u.id]);
      if (refreshed) setUser(toUser(refreshed));
    }).catch((error) => {
      // Cloud authentication is best-effort after a valid local login.
      console.warn("[auth] cloud reconnect deferred; offline session remains active:", error);
    });
  };

  const resetPassword = async (email:string, recoveryCode:string, newPassword:string) => {
    initializeDatabase();
    if(newPassword.length<6) throw new Error("Password must be at least 6 characters.");
    const r=db.getFirstSync<any>("SELECT id,recovery_code FROM users WHERE email=? AND disabled=0 LIMIT 1",[email.trim().toLowerCase()]);
    if(!r || !r.recovery_code || String(r.recovery_code)!==recoveryCode.trim()) throw new Error("Invalid email or recovery code.");
    const salt=id(), hash=await hashPassword(newPassword,salt);
    db.runSync("UPDATE users SET password_hash=? WHERE id=?",[salt+":"+hash,r.id]);
  };

  // Change password with the EXISTING password only — no email
  // verification / OTP. The signed-in user proves the current password
  // against this device's saved hash; the cloud password is updated too
  // when a Supabase session for the same account is present, so the new
  // password works on web and Android. Offline: local password changes
  // now and cloud sign-in re-links on next online login.
  const changePassword = async (currentPassword: string, newPassword: string) => {
    if (!user) throw new Error("Sign in first, then change your password.");
    if (newPassword.length < 6) throw new Error("New password must be at least 6 characters.");
    if (newPassword === currentPassword) throw new Error("New password is the same as the existing password.");
    initializeDatabase();
    const r = db.getFirstSync<any>("SELECT id,email,password_hash FROM users WHERE id=? AND disabled=0 LIMIT 1", [user.id]);
    if (!r) throw new Error("Account not found on this device.");
    const sep = String(r.password_hash || "").indexOf(":");
    if (sep <= 0) throw new Error("Invalid account password data.");
    const hash = await hashPassword(currentPassword, String(r.password_hash).slice(0, sep));
    if (hash !== String(r.password_hash).slice(sep + 1)) throw new Error("Existing password is wrong.");
    if (ORTHO_SUPABASE_CONFIGURED) {
      try {
        const { data } = await supabase.auth.getSession();
        const sessionEmail = String(data.session?.user?.email || "").trim().toLowerCase();
        if (sessionEmail && sessionEmail === String(r.email || "").trim().toLowerCase()) {
          const { error } = await supabase.auth.updateUser({ password: newPassword });
          if (error && !isNetworkFailure(error)) throw new Error(error.message);
        }
      } catch (error) {
        if (!isNetworkFailure(error)) throw error;
      }
    }
    const salt = id();
    const newHash = await hashPassword(newPassword, salt);
    db.runSync("UPDATE users SET password_hash=? WHERE id=?", [salt + ":" + newHash, r.id]);
  };

  const updateProfile = async (profile: ProfileInput): Promise<User> => {
    if (!user) throw new Error("Sign in first, then update your profile.");
    const clean = {
      name: profile.name.trim().replace(/\s+/g, " "),
      phone: profile.phone.trim(),
      designation: profile.designation.trim().replace(/\s+/g, " "),
      qualification: profile.qualification.trim().replace(/\s+/g, " "),
    };
    if (clean.name.length < 2) throw new Error("Enter your full name.");
    if (clean.name.length > 80) throw new Error("Name is too long.");
    if (clean.phone && !/^[+()\d][\d ()-]{6,19}$/.test(clean.phone)) throw new Error("Enter a correct phone / WhatsApp number, or leave it blank.");
    if (clean.designation.length > 80 || clean.qualification.length > 120) throw new Error("Designation or qualification is too long.");
    initializeDatabase(); ensureFullAppAccessColumn();
    const updatedAt = new Date().toISOString();
    db.runSync(
      "UPDATE users SET name=?,phone=?,designation=?,qualification=?,profile_updated_at=? WHERE id=? AND disabled=0",
      [clean.name, clean.phone || null, clean.designation || null, clean.qualification || null, updatedAt, user.id],
    );
    const next: User = { ...user, ...clean, profileUpdatedAt: updatedAt };
    setUser(next);
    // Local save is immediate/offline. Cloud metadata carries the same
    // profile to web/Android; a network failure retries on cloud resume
    // because profile_updated_at remains newer than the cloud copy.
    void syncOrthoProfileMetadata(next.email).catch((error) => {
      console.warn("[auth] profile cloud sync deferred; local profile saved:", error);
    });
    void import("@/src/utils/storage/drive-auto-backup")
      .then((m) => m.triggerAutomaticDriveBackup("users"))
      .catch(() => undefined);
    return next;
  };

  const logout = async () => { await logoutOrthoCloudSession(); await storage.secureRemove(CURRENT_USER_KEY); setUser(null); queryClient.clear(); };
  return <AuthContext.Provider value={{user,initializing,login,signup,checkAdminSignupApproval,sendSignupOtp,resendSignupOtp,verifySignupOtp,sendPasswordResetOtp,resetPasswordWithOtp,changePassword,updateProfile,logout}}>{children}</AuthContext.Provider>;
}
export function useAuth(){ const ctx=useContext(AuthContext); if(!ctx) throw new Error("useAuth must be used within AuthProvider"); return ctx; }
