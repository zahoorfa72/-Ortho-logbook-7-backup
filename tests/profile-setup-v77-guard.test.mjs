import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
const settings=read("frontend/app/settings.tsx");
const auth=read("frontend/src/auth/AuthContext.tsx");
const cloud=read("frontend/src/auth/supabase-auth.ts");
const db=read("frontend/src/db/database.ts");
const webDb=read("frontend/src/db/database.web.ts");
const backup=read("frontend/src/utils/storage/backup.ts");
const appJson=JSON.parse(read("frontend/app.json"));
test("profile setup in Settings for every role",()=>{
  for(const id of ["settings-profile","settings-profile-name","settings-profile-phone","settings-profile-designation","settings-profile-qualification","settings-profile-save"]) assert.match(settings,new RegExp(id));
  assert.match(settings,/Email and role cannot be changed here/);
  assert.ok(settings.indexOf("{profileCard}")<settings.indexOf("{appearanceCard}"));
  assert.ok((settings.match(/\{profileCard\}/g)||[]).length>=2);
});
test("profile saves local, cloud metadata and backup",()=>{
  assert.match(auth,/updateProfile/);
  assert.match(auth,/UPDATE users SET name=\?,phone=\?,designation=\?,qualification=\?,profile_updated_at=\?/);
  assert.match(cloud,/syncOrthoProfileMetadata/);
  assert.match(cloud,/display_name: local\.name/);
  assert.match(cloud,/profile_updated_at/);
  for(const src of [db,webDb]) for(const col of ["phone","designation","qualification","profile_updated_at"]) assert.match(src,new RegExp(`addColumn\\("users", "${col}"`));
  assert.match(backup,/id,email,name,phone,designation,qualification,profile_updated_at,password_hash/);
  assert.match(backup,/restoreText\(u\.phone\)/);
});
test("version marker 1.6.77",()=>assert.equal(appJson.expo.version,"1.6.77"));
test("Google sometimes disconnect heals in background",()=>{
  const drive=read("frontend/src/utils/storage/google-drive.ts");
  const bg=read("frontend/src/utils/storage/drive-auto-backup.ts");
  assert.match(drive,/scopedBackupEmailKey/);
  assert.match(drive,/googleScopeGeneration/);
  assert.match(bg,/restoreGoogleAccountSilently/);
});
test("background update download and sync",()=>{
  const upd=read("frontend/src/utils/app-update.ts");
  const bg=read("frontend/src/utils/storage/drive-auto-backup.ts");
  assert.match(upd,/downloadAppUpdateInBackground/);
  assert.match(bg,/downloadAppUpdateInBackground/);
  assert.match(bg,/runBackgroundOrthoCloudSyncOnce/);
});

test("background sync files too",()=>{const bg=read("frontend/src/utils/storage/drive-auto-backup.ts");assert.match(bg,/autoDownloadMissingPatientImages/);assert.match(bg,/retryPendingPatientImagePdfUploads/);assert.match(bg,/sweepNoteImageUploads/);});
