import assert from "node:assert"; import fs from "node:fs";
const pop=fs.readFileSync(new URL("../frontend/src/components/pending-notes-popup.tsx",import.meta.url),"utf8");
assert.ok(pop.includes("result.queue.length"),"popup starts when web queue arrives");
assert.ok(pop.includes("visibilitychange")&&pop.includes("60000")&&pop.includes("document.hidden"),"web popup refresh");
const ui=fs.readFileSync(new URL("../frontend/app/(tabs)/department.tsx",import.meta.url),"utf8");
for(const s of ["Undone note email setup (admin)","Email days (select multiple)","Patients limit in one email","Count now"]) assert.ok(ui.includes(s),s);
const {undoneEmailDueAt,normalizePendingNoteSettings,undoneReminderPlan}=await import("../frontend/src/department/dept-logic.ts");
const d=normalizePendingNoteSettings({}); assert.deepStrictEqual(d.emailDays,[1,3,5,0]); assert.strictEqual(d.emailHourPkt,21);
// Fri 2026-12-25 21:00 PKT = 16:00Z
assert.ok(undoneEmailDueAt(new Date("2026-12-25T16:00:00Z"),"2026-12-25",d));
assert.ok(!undoneEmailDueAt(new Date("2026-12-25T15:59:00Z"),"2026-12-25",d));
const custom=normalizePendingNoteSettings({emailDays:[2,4],emailHourPkt:20,emailMinAgeDays:3,emailPatientLimit:10});
assert.ok(!undoneEmailDueAt(new Date("2026-12-25T16:00:00Z"),"2026-12-25",custom),"admin days respected");
assert.strictEqual(undoneReminderPlan({agesDays:[1,3,4],today:"2026-12-29",now:new Date("2026-12-29T15:00:00Z"),emailSettings:custom}).overdueCount,2);
console.log("web-popup-admin-mail-v88 guard pass");
