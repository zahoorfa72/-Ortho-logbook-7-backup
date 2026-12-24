import assert from 'node:assert'; import fs from 'node:fs';
const layout=fs.readFileSync('frontend/src/full-layout.tsx','utf8');
const auth=fs.readFileSync('frontend/src/auth/AuthContext.tsx','utf8');
assert.match(layout,/Promise\.race/); assert.match(layout,/20000/);
assert.match(layout,/Web database took too long/);
assert.match(auth,/setInitializing\(false\), 10000/);
console.log('web splash timeout guard ok');
