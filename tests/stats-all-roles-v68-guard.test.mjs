import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// 2026-12-23 user: stats data not shown web + Android. Cause: /stats
// filtered non-admins to created_by = own id; patients entered by
// Zahoor, so doctor/staff saw 0. Department stats for all roles.
const client = readFileSync(new URL("../frontend/src/api/client.ts", import.meta.url), "utf8");
const stats = readFileSync(new URL("../frontend/app/(tabs)/stats.tsx", import.meta.url), "utf8");
const block = client.slice(client.indexOf('normalizedPath.startsWith("/stats")'));
const statsBlock = block.slice(0, block.indexOf("throw new Error"));

test("stats not scoped to creator for non-admin", () => {
  assert.doesNotMatch(statsBlock, /AND created_by/);
  assert.match(statsBlock, /Department statistics for EVERY role/);
});

test("monthly/yearly/custom all filter by patient date", () => {
  assert.match(statsBlock, /substr\(date,1,7\)/);
  assert.match(statsBlock, /substr\(date,1,4\)/);
  assert.match(statsBlock, /substr\(date,1,10\) >= \?/);
  assert.match(statsBlock, /params\.get\("from"\)/);
});

test("stats screen shows real error, not fake zero/empty", () => {
  assert.match(stats, /isError/);
  assert.match(stats, /Statistics could not load/);
});
