import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("pen small writing ruled lines placeholder",()=>{
 const pen=read("frontend/src/components/PenPad.tsx");
 assert.match(pen,/WRITE_SCALE = 0\.65/); assert.match(pen,/Write with finger/);
 assert.match(pen,/placeholderTextColor/); assert.doesNotMatch(pen,/out\.length > 2500/);
 assert.match(pen,/ruled lines/);
});
test("side menu all options dept and patient file",()=>{
 assert.match(read("frontend/src/components/SideMenu.tsx"),/side-menu-drawer/);
 const dept=read("frontend/app/(tabs)/department.tsx");
 assert.match(dept,/SideMenuButton/); assert.match(dept,/heading: "Ward"/); assert.doesNotMatch(dept,/styles\.menuGrid/); assert.match(dept,/Alerts for you/);
 const pf=read("frontend/app/patient-file.tsx");
 assert.match(pf,/SideMenuButton/); assert.match(pf,/heading: "Patient file"/);
});
test("banners reserved bar not absolute overlay",()=>{
 for(const f of ["frontend/src/utils/storage/drive-sync-status.tsx","frontend/src/components/supabase-sync-status.tsx"]){
   assert.doesNotMatch(read(f),/position: "absolute"/,f);
 }
 assert.match(read("frontend/app/_layout.tsx"),/DriveSyncIndicator/);
});
test("ocr line segmentation",()=>{
 const ocr=read("frontend/src/department/pen-ocr.ts");
 assert.match(ocr,/lines/); assert.match(ocr,/Could not read handwriting/);
});
