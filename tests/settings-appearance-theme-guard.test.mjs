import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("Settings has Appearance Auto/Light/Dark selector, both roles",()=>{
 const s=read("frontend/app/settings.tsx");
 assert.match(s,/THEME_PREFERENCES/);
 assert.match(s,/testID="settings-appearance"/);
 assert.match(s,/settings-theme-\$\{option\.id\}/);
 assert.match(s,/setThemePreference\(option\.id\)/);
 // rendered in non-admin view and admin scroll view
 assert.ok((s.match(/\{appearanceCard\}/g)||[]).length>=2);
});
test("status bar strip follows theme, no fixed white root",()=>{
 const l=read("frontend/app/_layout.tsx");
 assert.match(l,/ThemedShell/);
 assert.match(l,/backgroundColor: colors\.surface/);
 assert.match(l,/backgroundColor=\{colors\.surface\}/);
 assert.doesNotMatch(l,/GestureHandlerRootView style=\{\{ flex: 1, backgroundColor: "#F9F8F6" \}\}/);
 assert.doesNotMatch(l,/backgroundColor: "#FFFFFF"/);
});
test("Auto startup unspecified guard kept, version 1.6.6/35",()=>{
 const t=read("frontend/src/theme.tsx");
 assert.match(t,/scheme \?\? "unspecified"/);
 assert.match(t,/if \(preference !== "auto"\) setColorScheme\(preference\)/);
 const app=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(app.version,"1.6.11"); assert.equal(app.android.versionCode,40);
});
