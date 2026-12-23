import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const h=fs.readFileSync(new URL("../frontend/public/_headers",import.meta.url),"utf8");
test("html shell never cached, hashed chunks immutable",()=>{
 assert.match(h,/\/\*\n/); assert.match(h,/\/\*\.html\n  Cache-Control: no-store/);
 assert.match(h,/\/_expo\/static\/js\/web\/\*\n  Cache-Control: public, max-age=31536000, immutable/);
 assert.match(h,/worker-src 'self' blob: https:\/\/cdn\.jsdelivr\.net/);
});
