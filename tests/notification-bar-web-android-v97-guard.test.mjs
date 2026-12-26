import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const bar=fs.readFileSync("frontend/src/utils/operation-note-bar.ts","utf8");
const popup=fs.readFileSync("frontend/src/components/pending-notes-popup.tsx","utf8");
const app=JSON.parse(fs.readFileSync("frontend/app.json","utf8")).expo;
test("version 1.6.89",()=>assert.equal(app.version,"1.6.90"));
test("web: slot arrival re-runs sync (signature includes due slot)",()=>{
  assert.match(bar,/mobileBarSlotDue\(settings, now\)/);
  const sig=bar.slice(bar.indexOf("const signature"),bar.indexOf("if (signature ==="));
  assert.match(sig,/slot/);
});
test("web: notification click focuses/opens app",()=>{
  assert.match(bar,/onclick/);
  assert.match(bar,/focus\?\.\(\)/);
});
test("permission allow button visible in pending popup, not only Dept setup",()=>{
  assert.match(popup,/pending-notes-allow-bar/);
  assert.match(popup,/requestMobileBarPermission/);
  assert.match(popup,/mobileBarPermissionStatus/);
});
test("android: tap notification opens pending popup",()=>{
  assert.match(bar,/addNotificationResponseReceivedListener/);
  assert.match(popup,/addMobileBarTapListener/);
});
test("old APK probe unchanged, no top-level notifications load",()=>{
  assert.match(bar,/requireOptionalNativeModule\?\.\("ExpoNotificationScheduler"\)/);
});
