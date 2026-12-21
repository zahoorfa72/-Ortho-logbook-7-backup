import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");

// Crash on open 1.4.0-1.4.3 ("Ortho Logbook keeps stopping", before
// dashboard): Auto is the default theme preference, and ThemeProvider
// startup called setColorScheme(null), which passed null straight to
// Appearance.setColorScheme. React Native ColorSchemeName is
// "light" | "dark" | "unspecified" (never null) and the Android native
// method takes a non-null Kotlin String, so the native thread threw
// where JS try/catch cannot catch it. 1.3.1 worked because startup only
// applied a saved Light/Dark and made no native call for Auto.
test("never pass null to Appearance.setColorScheme; Auto sends unspecified",()=>{
  const theme=read("frontend/src/theme.tsx");
  assert.match(theme,/Appearance\.setColorScheme\?\.\(scheme \?\? "unspecified"\)/);
  assert.doesNotMatch(theme,/Appearance\.setColorScheme\?\.\(scheme as any\)/);
  assert.doesNotMatch(theme,/Appearance\.setColorScheme\?\.\(null\)/);
});

test("startup makes no native Appearance call for Auto (1.3.1 path)",()=>{
  const theme=read("frontend/src/theme.tsx");
  assert.match(theme,/if \(preference !== "auto"\) setColorScheme\(preference\)/);
  assert.doesNotMatch(theme,/setColorScheme\(preference === "auto" \? null/);
  // Auto/Light/Dark still selectable and persisted.
  assert.match(theme,/ThemePreference = "auto" \| "light" \| "dark"/);
  assert.match(theme,/saveThemePreference/);
});

test("version bumped past crashing builds",()=>{
  const app=JSON.parse(read("frontend/app.json"));
  assert.equal(app.expo.version,"1.6.10");
  assert.equal(app.expo.android.versionCode,39);
});
