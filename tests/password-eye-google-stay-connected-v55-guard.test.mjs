import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("password eye in shared Field (login web+Android)",()=>{
 const s=read("frontend/src/components/Field.tsx");
 assert.match(s,/eye-outline/); assert.match(s,/show-password/);
 assert.match(s,/secureTextEntry=\{!!secureTextEntry && !visible\}/);
 const login=read("frontend/app/login.tsx"); assert.match(login,/login-password-input/);
});
test("change password existing only, no email verification",()=>{
 const a=read("frontend/src/auth/AuthContext.tsx");
 assert.match(a,/changePassword/); assert.match(a,/Existing password is wrong/);
 const seg=a.slice(a.indexOf("const changePassword"),a.indexOf("const logout"));
 assert.doesNotMatch(seg,/verifyOtp|resetPasswordForEmail|sendPasswordResetOtp/);
 const st=read("frontend/app/settings.tsx");
 assert.match(st,/settings-change-password/); assert.match(st,/no email verification/);
 assert.equal((st.match(/\{changePasswordCard\}/g)||[]).length,2);
});
test("google stay connected: drive-only scope, silent none, click renewal",()=>{
 const g=read("frontend/src/utils/storage/google-drive.ts");
 assert.match(g,/configure\(\{ scopes: \[GOOGLE_DRIVE_SCOPE\]/);
 assert.match(g,/ensureGmailScope/);
 const w=read("frontend/src/utils/google-signin.ts");
 assert.match(w,/requestTokenOnce\("none"\)/);
 assert.doesNotMatch(w,/addEventListener\("click", \(\) => \{ void renewTokenSilently\(false, true\)/);
 assert.doesNotMatch(w,/addEventListener\("pointerdown", handler/);
 assert.match(w,/ortho-google-token-renewed/);
});
test("version 1.6.42/70 runtime 1.6.5",()=>{const a=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(a.version,"1.6.42"); assert.equal(a.android.versionCode,70); assert.equal(a.runtimeVersion,"1.6.5");});
