import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const dept=fs.readFileSync("frontend/app/(tabs)/department.tsx","utf8");
const menu=fs.readFileSync("frontend/src/components/SideMenu.tsx","utf8");
const file=fs.readFileSync("frontend/app/patient-file.tsx","utf8");
test("dept outside duplicate grid removed, side menu only options",()=>{
 assert.doesNotMatch(dept,/styles\.menuGrid/); assert.doesNotMatch(dept,/dept-menu-admit/);
 assert.match(dept,/heading: "Ward"/); assert.match(dept,/heading: "Patients"/); assert.match(dept,/heading: "Work"/);
 assert.match(dept,/label: "Reviews"[^}]*badge: data\.pendingReviews\.length/);
 assert.match(dept,/dept-back-dashboard/);
});
test("side menu compact icon rows headings badges safe area",()=>{
 assert.match(menu,/useSafeAreaInsets/); assert.match(menu,/paddingTop: insets\.top/);
 assert.match(menu,/styles\.heading/); assert.match(menu,/iconWrap/); assert.match(menu,/badgeText/);
 assert.doesNotMatch(menu,/borderWidth: 1, borderColor: colors\.border, marginBottom/);
});
test("patient section chips removed, side menu only, note paper shadow blue ink outside",()=>{
 assert.match(file,/SECTION_ICONS/); assert.doesNotMatch(file,/styles\.menuGrid/); assert.match(file,/Sections in side menu/);
 assert.match(file,/shadowOpacity: 0\.14/); assert.match(file,/color="#1D4ED8"/);
 assert.match(file,/LinedNotePages/); assert.doesNotMatch(file,/Pen writing attached/);
});
