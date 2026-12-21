import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("web pdf.js convert returns {uri} pages like native",()=>{
  const s=read("frontend/src/utils/pdf-to-image.ts");
  assert.match(s,/pages\.push\(\{ uri: rendered\.uri \}\)/);
});
test("web import resolves idb PDF bytes to blob and persists data URI",()=>{
  const s=read("frontend/src/utils/storage/patient-image-download.ts");
  assert.match(s,/getPatientArchivePdfBytes\(downloaded\.localUri\)/);
  assert.match(s,/URL\.createObjectURL/);
  assert.match(s,/Platform\.OS === "web"[\s\S]{0,400}data:image/);
  assert.match(s,/typeof page === "string" \? \{ uri: page \}/);
});
test("version 1.6.12/39",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.12"); assert.equal(app.android.versionCode,41);
});
