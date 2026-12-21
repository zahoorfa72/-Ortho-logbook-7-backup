import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parsePatientImageMeta, serializePatientImageMeta, reconcilePatientImageMeta, liveImageMeta, resolveNotePageImages, unionImageMetaTombstones } from "../frontend/src/utils/patient-image-policy.ts";
const read=(p)=>readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json"));
test("version/runtime",()=>{assert.equal(app.expo.version,"1.6.25");assert.equal(app.expo.runtimeVersion,"1.6.5");});
test("delete middle of 3 keeps tombstone alignment, live=2",()=>{
 const meta=[{id:"a",hash:"ha",addedById:"u1",addedByName:"",addedByEmail:"",addedAt:"",source:"upload"},{id:"b",hash:"hb",addedById:"u1",addedByName:"",addedByEmail:"",addedAt:"",source:"upload"},{id:"c",hash:"hc",addedById:"u1",addedByName:"",addedByEmail:"",addedAt:"",source:"upload"}];
 const r=reconcilePatientImageMeta({existing:meta,client:meta,addedHashes:[],removedHashes:["hb"],user:{id:"u1",role:"doctor"},nowIso:"2026-12-21T00:00:00Z",makeId:()=>"x"});
 assert.equal(r.entries.length,3); assert.equal(liveImageMeta(r.entries).length,2);
 assert.equal(r.entries[1].deletedAt,"2026-12-21T00:00:00Z"); assert.equal(r.deleted[0].id,"b");
 const round=parsePatientImageMeta(serializePatientImageMeta(r.entries));
 assert.equal(round[1].deletedAt,"2026-12-21T00:00:00Z");
 // stale phone row cannot resurrect
 const stale=unionImageMetaTombstones(meta,r.entries);
 assert.equal(liveImageMeta(stale).length,2);
 // deleted never resolves in note
 assert.deepEqual(resolveNotePageImages({imageUris:[null],imageRefs:[{id:"b",hash:"hb"}],photos:["file:///a","file:///c"],meta:r.entries,localMap:{b:"file:///b"}}),[]);
});
test("lag: idle writes do not dirty web DB, web shims",()=>{
 const db=read("frontend/src/db/database.web.ts");
 assert.match(db,/changes > 0/); assert.match(db,/ortho_sync_suppressed/);
 assert.match(read("frontend/src/components/keyboard.web.tsx"),/ScrollView/);
 assert.doesNotMatch(read("frontend/src/components/toast.tsx"),/reanimated/);
 assert.match(read("frontend/src/query-client.ts"),/refetchOnWindowFocus: Platform\.OS !== "web"/);
});
test("options: no bubbling, autocomplete timer, hydrate once",()=>{
 assert.match(read("frontend/src/components/SortMenu.tsx"),/stopPropagation/);
 assert.match(read("frontend/src/components/AutocompleteField.tsx"),/blurTimer/);
 assert.match(read("frontend/app/patient-form.tsx"),/hydratedForRef/);
 assert.match(read("frontend/src/components/web-alert.tsx"),/Dedupe identical/);
});
test("images: import skips deleted all modes, note attach only extra",()=>{
 const dl=read("frontend/src/utils/storage/patient-image-download.ts");
 assert.match(dl,/isDeletedImageMeta\(entry\)\) continue/);
 assert.match(dl,/const key = id;/);
 assert.match(read("frontend/app/patient-file.tsx"),/Attach ONLY genuinely new/);
});
