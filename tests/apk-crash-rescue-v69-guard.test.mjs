import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const read=(p)=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("rescue boot: no native useUpdates hook, prompt deferred",()=>{
 const prompt=read("frontend/src/components/app-update-prompt.tsx");
 assert.doesNotMatch(prompt,/Updates\.useUpdates\(\)/);
 assert.match(prompt,/8000/);
 const layout=read("frontend/src/full-layout.tsx");
 assert.match(layout,/deferredReady \? <DeferredAppUpdatePrompt \/>/);
});
test("rescue boot: heavy DB scans deferred to repair",()=>{
 const db=read("frontend/src/db/database.ts");
 const init=db.slice(db.indexOf("export function initializeDatabase"),db.indexOf("type OrthoSyncTable"));
 assert.doesNotMatch(init,/mergeDuplicateInventoryRowsOnce\(\)|backfillReceiveStockIntoInventory\(\)/);
 const repair=db.slice(db.indexOf("export function repairDatabaseData"),db.indexOf("function ensureInventoryCategoryLinks"));
 assert.match(repair,/mergeDuplicateInventoryRowsOnce\(\)/);
 assert.match(repair,/backfillReceiveStockIntoInventory\(\)/);
});
test("version and pinned native deps",()=>{
 const app=JSON.parse(read("frontend/app.json"));
 assert.equal(app.expo.version,"1.6.58");
 assert.equal(app.expo.android.versionCode,86);
 assert.equal(app.expo.runtimeVersion,"1.6.57");
 const pkg=JSON.parse(read("frontend/package.json"));
 for(const [k,v] of Object.entries(pkg.dependencies)) assert.ok(!v.startsWith("~"),k+" floating "+v);
});
