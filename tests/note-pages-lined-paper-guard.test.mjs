import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");

test("note pages lined paper directly at top, swipe only, no prev/next or extra add button", () => {
  assert.ok(src.indexOf("<LinedNotePages") < src.indexOf("styles.menuGrid"), "notes above menu grid");
  assert.match(src, /note-pages-pager/);
  assert.match(src, /note-pages-dots/);
  assert.doesNotMatch(src, /Previous page|Next page|note-page-prev|note-page-next|Add note page|note-pages-top-add/);
  assert.doesNotMatch(src, /"Note Pages", "Reviews"/, "no duplicate Note Pages section");
});

test("typing directly on note page lines, pen same page", () => {
  assert.match(src, /note-page-typed-lines/);
  assert.match(src, /lineHeight: NOTE_LINE_H/);
  assert.match(src, /<StrokeView strokes=\{pen\}/);
  assert.match(src, /onBlur=\{save\}/);
  assert.match(src, /New page — type or write with pen directly on the lines/);
});

test("keyboard avoidance wraps whole file incl note page", () => {
  assert.match(src, /KeyboardAwareScrollView bottomOffset=\{140\} extraKeyboardSpace=\{24\}/);
  assert.ok(src.indexOf("KeyboardAwareScrollView") < src.indexOf("<LinedNotePages"));
});
