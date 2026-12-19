import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");

// PR58/59/65 crash: dashboard loaded every patient WITH photos_json
// (base64 images, up to 200 rows) on open -> memory exhausted -> app
// closed with no JS error. PR64 worked because it never did this.
test("dashboard never loads all patients/photos on open; search is lazy + photo-free",()=>{
  const dept=read("frontend/app/(tabs)/department.tsx");
  assert.doesNotMatch(dept,/listPatientsForDepartment\(/);
  assert.match(dept,/listPatientsForSearch\(q\)/);
  assert.match(dept,/if \(!q\) return \[\];/);
  const store=read("frontend/src/department/dept-store.ts");
  const fn=store.slice(store.indexOf("export function listPatientsForSearch"),store.indexOf("export function getPatientForDepartment"));
  assert.doesNotMatch(fn,/photos_json|photo_uri/);
  assert.match(fn,/photos: \[\]/);
});
test("theme never calls Appearance.setColorScheme(null) at module load",()=>{
  const theme=read("frontend/src/theme.tsx");
  assert.doesNotMatch(theme,/setColorScheme\(themes\.dark \? null/);
  assert.match(theme,/if \(!themes\.dark\) setColorScheme\(defaultScheme\);/);
});
test("doctor features still present",()=>{
  const dept=read("frontend/app/(tabs)/department.tsx");
  for(const id of ["doctor-shortcuts","daily-summary","today-list","search-everything","dark-mode-toggle","big-buttons-toggle"])
    assert.match(dept,new RegExp(id));
  assert.match(read("frontend/app/patient-file.tsx"),/VoiceNoteButton/);
});
