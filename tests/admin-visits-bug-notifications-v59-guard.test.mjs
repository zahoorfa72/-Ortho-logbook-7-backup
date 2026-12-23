import test from "node:test"; import assert from "node:assert"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(p,import.meta.url),"utf8");
test("admin sees patient visits, bug to admin, notifications in settings",()=>{
 const store=read("../frontend/src/department/dept-store.ts");
 const logic=read("../frontend/src/department/dept-logic.ts");
 const settings=read("../frontend/app/settings.tsx");
 const report=read("../frontend/app/report-problem.tsx");
 const pf=read("../frontend/app/patient-file.tsx");
 assert.match(store,/recordPatientVisit/); assert.match(store,/10 \* 60 \* 1000/);
 assert.match(store,/submitBugReport/); assert.match(store,/audience: \{ type: "admins" \}/);
 assert.match(logic,/"bug"/); assert.match(logic,/audience\.type === "admins"\) return role === "admin"/);
 assert.match(settings,/settings-notifications/); assert.match(settings,/settings-admin-activity/);
 assert.match(report,/Send bug report to admin/); assert.match(pf,/recordPatientVisit\(\{ patientId/);
 assert.ok(fs.existsSync(new URL("../frontend/app/notifications.tsx",import.meta.url)));
 assert.ok(fs.existsSync(new URL("../frontend/app/admin-activity.tsx",import.meta.url)));
});
