import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { undoneEmailDueAt, undoneReminderPlan } from "../frontend/src/department/dept-logic.ts";
const read=(p)=>readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
// PKT = UTC+5. Fri 2026-12-25 20:59 PKT = 15:59Z; 21:00 PKT = 16:00Z.
test("automatic undone email only Mon/Wed/Fri/Sun at/after 9pm PKT",()=>{
  assert.equal(undoneEmailDueAt(new Date("2026-12-25T15:59:00Z"),"2026-12-25"),false);
  assert.equal(undoneEmailDueAt(new Date("2026-12-25T16:00:00Z"),"2026-12-25"),true);
  assert.equal(undoneEmailDueAt(new Date("2026-12-25T18:30:00Z"),"2026-12-25"),true);
  // Saturday 9pm PKT: never. Sunday 9pm PKT: yes.
  assert.equal(undoneEmailDueAt(new Date("2026-12-26T16:00:00Z"),"2026-12-26"),false);
  assert.equal(undoneEmailDueAt(new Date("2026-12-27T16:00:00Z"),"2026-12-27"),true);
  // Stale Friday queue opened Sunday: held, fresh Sunday digest instead.
  assert.equal(undoneEmailDueAt(new Date("2026-12-27T16:00:00Z"),"2026-12-25"),false);
  // Whole week at 9pm PKT: exactly 4.
  const week=[21,22,23,24,25,26,27].map(d=>undoneEmailDueAt(new Date(`2026-12-${d}T16:00:00Z`),`2026-12-${d}`));
  assert.deepEqual(week,[true,false,true,false,true,false,true]);
});
test("plan: in-app daily, email gated by 9pm and day 2",()=>{
  const fri8=undoneReminderPlan({agesDays:[3],today:"2026-12-25",now:new Date("2026-12-25T15:00:00Z")});
  assert.deepEqual([fri8.dueInApp,fri8.dueEmail],[true,false]);
  const fri9=undoneReminderPlan({agesDays:[3],today:"2026-12-25",now:new Date("2026-12-25T16:00:00Z")});
  assert.deepEqual([fri9.dueInApp,fri9.dueEmail],[true,true]);
  assert.equal(undoneReminderPlan({agesDays:[1],today:"2026-12-25",now:new Date("2026-12-25T16:00:00Z")}).dueEmail,false);
});
test("queue drain holds automatic undone email off-schedule; manual bypass",()=>{
  const email=read("frontend/src/department/dept-email.ts");
  assert.match(email,/undoneEmailDueAt/);
  assert.match(email,/manualUndoneEmail/);
  const store=read("frontend/src/department/dept-store.ts");
  assert.match(store,/undoneEmailQueuedDay/);
  assert.match(read("frontend/src/full-layout.tsx"),/UndoneEmailBootstrap/);
  assert.equal(app.version,"1.6.78");
});
