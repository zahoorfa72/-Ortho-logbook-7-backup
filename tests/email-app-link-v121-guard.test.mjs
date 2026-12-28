import assert from "node:assert";
import fs from "node:fs";
const logic = fs.readFileSync("frontend/src/department/dept-logic.ts","utf8");
const open = fs.readFileSync("frontend/app/open-patient.tsx","utf8");
const login = fs.readFileSync("frontend/app/login.tsx","utf8");
const store = fs.readFileSync("frontend/src/department/dept-store.ts","utf8");
const app = JSON.parse(fs.readFileSync("frontend/app.json","utf8"));
// Android intent URL: exact package + scheme + web fallback
assert(logic.includes("intent://patient-file?id="));
assert(logic.includes("package=${ORTHO_ANDROID_PACKAGE}"));
assert(logic.includes('"com.orthologbook.com"'));
assert(logic.includes("S.browser_fallback_url="));
assert(logic.includes("orthopaedic-department-sasims.pages.dev/patient-file?id="));
// one smart email link unchanged
assert(logic.includes("smart: `https://orthopaedic-department-sasims.pages.dev/open-patient?id=${id}`"));
// open-patient: Android intent, iOS scheme, desktop web, route parse
assert(open.includes("patientAppIntentUrl(patientId)"));
assert(open.includes("/Android/i"));
assert(open.includes("links.app"));
assert(open.includes("links.web"));
assert(open.includes('pathname: "/patient-file", params: { id: patientId }'));
// logged-out queue -> login -> exact patient
assert(open.includes("pending_patient_deep_link_id"));
assert(login.includes("pending_patient_deep_link_id"));
// https app-link intent filter for future APK
const f = app.expo.android.intentFilters?.[0];
assert.equal(f?.data?.[0]?.host, "orthopaedic-department-sasims.pages.dev");
assert.equal(f?.data?.[0]?.pathPrefix, "/open-patient");
// removed guidance line: email text/html + body + open screen, one smart link kept
for (const src of [logic, store, open]) assert(!/app if installed, otherwise (the )?web/i.test(src));
assert(logic.includes('"Open patient file:"'));
assert(logic.includes('>Open patient file</div>'));
console.log("email-app-link-v121 guard PASS");
