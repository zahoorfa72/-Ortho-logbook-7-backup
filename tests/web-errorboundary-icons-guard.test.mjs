import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("web: router ErrorBoundary exported, Ionicons font registered, 1.6.6",()=>{
 const layout=read("frontend/app/_layout.tsx");
 assert.match(layout,/export const ErrorBoundary = RouteErrorBoundary/);
 assert.match(layout,/Ionicons: require\("@react-native-vector-icons\/ionicons\/fonts\/Ionicons\.ttf"\)/);
 assert.match(read("frontend/app/(tabs)/_layout.tsx"),/export const ErrorBoundary/);
 assert.match(read("frontend/src/components/error-boundary.tsx"),/export function RouteErrorBoundary/);
 assert.match(read("frontend/src/components/error-boundary.tsx"),/window\.location\.reload/);
 assert.ok(fs.existsSync(new URL("../frontend/app/+not-found.tsx",import.meta.url)));
 const app=JSON.parse(read("frontend/app.json")).expo;
 assert.equal(app.version,"1.6.10"); assert.equal(app.android.versionCode,39);
});
