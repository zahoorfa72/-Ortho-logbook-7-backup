import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
const manifest = JSON.parse(readFileSync("frontend/public/manifest.json", "utf8"));
const html = readFileSync("frontend/app/+html.tsx", "utf8");
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
test("web shortcut icon is Android SASIMS logo, not old Expo icon", () => {
  assert.equal(app.expo.version, "1.6.37");
  assert.equal(app.expo.icon, "./assets/images/ortho-logo-app-padded.png");
  const srcs = manifest.icons.map((i) => i.src);
  assert.deepEqual(srcs, ["icon-192.png", "icon-512.png", "icon-maskable-512.png"]);
  for (const f of [...srcs, "apple-touch-icon.png", "favicon.png"]) {
    assert.ok(existsSync(`frontend/public/${f}`), f);
    const buf = readFileSync(`frontend/public/${f}`);
    assert.equal(buf.subarray(1, 4).toString(), "PNG");
  }
  assert.ok(!JSON.stringify(manifest).includes("icon.774eb"));
  assert.ok(html.includes('href="apple-touch-icon.png"'));
  assert.ok(html.includes('href="favicon.png"'));
  assert.ok(!html.includes("icon.774eb"));
});
