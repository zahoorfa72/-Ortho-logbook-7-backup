import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");
// 2026-12-20 screenshot (General Note, inside view): ruled lines only
// top ~45% of screen, type/template/mic options below the paper, huge
// empty cream area above the bottom toolbar. User: page lines must
// completely open full screen, all options INSIDE the page, colours and
// design matching the page.
test("inside lines fill entire screen height, edge to edge",()=>{
  const file=read("frontend/app/patient-file.tsx");
  // fixed line height inside; line COUNT grows to fill measured height
  // (old: 10 lines stretched over a shrinking viewport = lines top only)
  assert.match(file,/const FULL_LINE_H = 34;/);
  assert.match(file,/contentLines = fullOpen \? Math\.max\(10, Math\.ceil\(fullViewportH \/ FULL_LINE_H\)\)/);
  assert.match(file,/Array\.from\(\{ length: contentLines \}\)/);
  assert.doesNotMatch(file,/Math\.floor\(fullPaperH \/ 10\)/);
  // paper width is the whole window inside, no side padding shrinking it
  assert.match(file,/const pageW = fullOpen \? win\.width : width;/);
});
test("all options inside the page as cream overlay, no empty area",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/"note-inside-overlay"/);
  assert.match(file,/position: "absolute", left: 0, right: 0, bottom: 0/);
  // overlay height measured so paper scrolls current line above it
  assert.match(file,/setInsideOverlayH/);
  assert.match(file,/viewportHeight: Math\.max\(FULL_LINE_H \* 2, paperViewportHRef\.current - insideOverlayH\)/);
  // the old options ScrollView must not flex-eat the screen as empty space
  assert.doesNotMatch(file,/flexShrink: 1, backgroundColor: "#FFFDF4"/);
});
test("outside preview unchanged, version 1.6.6/35",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/height: paperViewportH, backgroundColor: "#FFFDF4", borderWidth: 1/);
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.10"); assert.equal(app.android.versionCode,39);
});
test("mockup layout: two compact rows + Save Note inside page",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/note-mockup-footer/);
  assert.match(file,/Save Note/);
  assert.match(file,/hideLanguages language=\{voiceLanguage\}/);
  assert.match(file,/سنڌي Sindhi/);
  assert.match(file,/label: "Pen"/); assert.match(file,/label: "Grid"/);
  assert.match(file,/label: "Eraser"/); assert.match(file,/label: "Image"/);
  assert.match(file,/textAlign: "center", fontSize: 22/);
});
