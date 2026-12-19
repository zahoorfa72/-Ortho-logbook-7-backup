import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");
import { noteTypingLineIndex, notePaperScrollOffset } from "../frontend/src/department/dept-logic.ts";

test("typing lines run with keyboard: current line + paper offset",()=>{
  assert.equal(noteTypingLineIndex("",0),0);
  assert.equal(noteTypingLineIndex("short",7),7); // screenshot line 8
  assert.equal(noteTypingLineIndex("a".repeat(35),7,34),8);
  assert.equal(noteTypingLineIndex("one\ntwo",2),3);
  // viewport 5 lines of 34, content 10 lines: line 7 scrolls, line 9 max
  const off=(line)=>notePaperScrollOffset({currentLine:line,lineHeight:34,viewportHeight:170,contentHeight:340});
  assert.equal(off(0),0); assert.ok(off(7)>0 && off(7)<off(8)); assert.equal(off(9),170);
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/note-page-paper-viewport/); assert.match(file,/note-page-paper-scroll/);
  assert.match(file,/paperScrollRef\.current\?\.scrollTo/);
  assert.doesNotMatch(file,/keyboardHeight/); // keyboard-height resizing caused page jump/flicker (video)
  assert.doesNotMatch(file,/KeyboardAwareScrollView bottomOffset=\{90\}/);
});

test("default Only type letters, tap line direct typing",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/isNew \|\| page\?\.payload\?\.typeStyle === "letters" \|\| !initialPen\.length \? "letters" : "hand"/);
  assert.match(file,/Tap a line and type letters there/);
  assert.match(file,/if \(!fullOpen\) openFull\("type"\)/);
  assert.match(file,/note-type-letters/); assert.match(file,/Only type letters/);
});

test("voice under page and inside full page",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/note-voice-under-page/);
  assert.match(file,/note-voice-inside-page/);
  assert.match(file,/\{editable && \(/);
});

test("theme Auto Light Dark selectable persisted",()=>{
  const theme=read("frontend/src/theme.tsx");
  assert.match(theme,/ThemePreference = "auto" \| "light" \| "dark"/);
  assert.match(theme,/parseThemePreference/); assert.match(theme,/saveThemePreference/);
  assert.match(theme,/themePreference === "dark" \? "dark"/);
  const dept=read("frontend/app/(tabs)/department.tsx");
  assert.match(dept,/theme-selector/); assert.match(dept,/THEME_PREFERENCES\.map/);
  assert.match(dept,/setThemePreference\(option\.id\)/);
});
