import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");

// Video 2026-12-19 General Note: typed "Hshsh" showed on paper AND in
// box below (duplicate), page jumped up/down, header/author slid under
// status bar (Zahoor date overlapping LTE/battery).
test("typed text only once, on selected paper line",()=>{
  const file=read("frontend/app/patient-file.tsx");
  // exactly one typing input, positioned on the paper at startLine
  assert.equal((file.match(/note-page-type-to-handwriting/g)||[]).length,1);
  assert.match(file,/position: "absolute", left: 42, top: startLine \* lineH \+ 3/);
  // paper copy hidden while typing (input is the only copy)
  assert.match(file,/typeStyle === "letters" && !!draft && mode !== "type"/);
  // no duplicate bordered input box under the page
  assert.doesNotMatch(file,/letters show on selected line/);
});

test("stable viewport, fixed header, no keyboard jump",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.doesNotMatch(file,/keyboardHeight/);
  assert.doesNotMatch(file,/keyboardDidShow/);
  // fullscreen is fixed View with safe-area top, not outer ScrollView
  assert.match(file,/testID="note-page-fullscreen"\n\s+style=\{\{ flex: 1,[^}]*paddingTop: insets\.top,/);
  // paper flexes inside, scroll only on typing-line change, no animation
  assert.match(file,/flex: 1, minHeight: 34 \* 4, backgroundColor: "#FFFDF4", overflow: "hidden"/); assert.doesNotMatch(file,/maxHeight: paperViewportH/);
  assert.match(file,/lastScrolledLineRef\.current === currentTypingLine/);
  assert.match(file,/scrollTo\(\{ y: offset, animated: false \}\)/);
});

test("version 1.5.5/24",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.5.5"); assert.equal(app.android.versionCode,24);
});
