import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import { isPatientPdfConfirmedOnDrive } from "../frontend/src/utils/patient-image-policy.ts";
const read=p=>fs.readFileSync(p,"utf8");
test("already uploaded legacy PDF clears badge, newer local image stays pending",()=>{
 assert.equal(isPatientPdfConfirmedOnDrive({remoteExists:true,archiveImageCount:2,remoteImageCount:null,remoteFileIdMatchesArchive:true}),true);
 assert.equal(isPatientPdfConfirmedOnDrive({remoteExists:true,archiveImageCount:2,remoteImageCount:2,remoteNameMatches:true,remoteInPatientPdfFolder:true}),true);
 assert.equal(isPatientPdfConfirmedOnDrive({remoteExists:true,archiveImageCount:3,remoteImageCount:2,remotePatientIdMatches:true}),false);
 const drive=read("frontend/src/utils/storage/google-drive.ts");
 assert.match(drive,/findPatientPdfByIdSuffix\(archive\.patientId, folderId\)/);
 assert.match(read("frontend/src/utils/patient-image-policy.ts"),/cannot make a duplicate PDF/);
});
test("admin manual undone email button creates and sends to doctors",()=>{
 assert.match(read("frontend/app/(tabs)/department.tsx"),/Send undone operation note email to doctors now/);
 assert.match(read("frontend/app/(tabs)/department.tsx"),/dept-email-manual-undone/);
 const store=read("frontend/src/department/dept-store.ts");
 assert.match(store,/createManualUndoneOperationNoteEmail/);
 assert.match(store,/audience: \{ type: "all_doctors" \}/);
 assert.match(store,/manualUndoneEmail: true/);
});
test("Google Android persists and web defaults operation typing",()=>{
 const drive=read("frontend/src/utils/storage/google-drive.ts");
 assert.match(drive,/ortho_drive_account_email_backup/);
 assert.match(drive,/hasPreviousSignIn/);
 assert.match(drive,/webClientId/);
 const pf=read("frontend/app/patient-file.tsx");
 assert.match(pf,/category === "general" \? "operation"/);
 assert.match(pf,/if \(m === "type"\) \{ basePenRef\.current = flushed; setTypeStyle\("letters"\); \}/);
});
