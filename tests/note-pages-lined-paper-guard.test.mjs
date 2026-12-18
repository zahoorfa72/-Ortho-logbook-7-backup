import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");

test("note pages lined paper directly at top, swipe only, no prev/next or extra add button", () => {
  assert.ok(src.indexOf("<LinedNotePages") < src.indexOf("styles.sectionHead"), "notes above section content"); assert.doesNotMatch(src, /styles\.menuGrid/);
  assert.match(src, /note-pages-pager/);
  assert.match(src, /note-pages-dots/);
  assert.doesNotMatch(src, /Previous page|Next page|note-page-prev|note-page-next|Add note page|note-pages-top-add/);
  assert.doesNotMatch(src, /"Note Pages", "Reviews"/, "no duplicate Note Pages section");
});

test("handwriting only on outside paper, typing converts to strokes", () => {
  assert.match(src, /note-page-paper/);
  assert.match(src, /note-page-type-to-handwriting/);
  assert.match(src, /<StrokeView strokes=\{pen\}/);
  assert.doesNotMatch(src, /note-page-typed-lines/);
});

test("keyboard avoidance wraps whole file incl note page", () => {
  assert.match(src, /KeyboardAwareScrollView bottomOffset=\{140\} extraKeyboardSpace=\{24\}/);
  assert.ok(src.indexOf("KeyboardAwareScrollView") < src.indexOf("<LinedNotePages"));
});
