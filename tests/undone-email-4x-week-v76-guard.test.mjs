import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { undoneReminderPlan, UNDONE_EMAIL_WEEKDAYS } from "../frontend/src/department/dept-logic.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8")).expo;

// User 2026-12-24: undone operation-note email 4 times a week only.
test("email exactly 4 days a week (Mon/Wed/Fri/Sun), in-app daily", () => {
  assert.deepEqual([...UNDONE_EMAIL_WEEKDAYS].sort(), [0, 1, 3, 5]);
  // Mon 2026-12-21 .. Sun 2026-12-27
  const week = ["2026-12-21","2026-12-22","2026-12-23","2026-12-24","2026-12-25","2026-12-26","2026-12-27"];
  const plans = week.map((today) => undoneReminderPlan({ agesDays: [3], today }));
  assert.equal(plans.filter((p) => p.dueEmail).length, 4);
  assert.equal(plans.filter((p) => p.dueInApp).length, 7);
  assert.deepEqual(plans.map((p) => p.dueEmail),
    [true, false, true, false, true, false, true]);
});

test("no email before day 2 even on an email day; version bumped", () => {
  assert.equal(undoneReminderPlan({ agesDays: [1], today: "2026-12-23" }).dueEmail, false);
  assert.equal(app.version, "1.6.63");
  assert.equal(app.runtimeVersion, "1.6.57");
});
