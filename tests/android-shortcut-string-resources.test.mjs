import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const plugin = fs.readFileSync(new URL("../frontend/plugins/with-app-shortcuts.js", import.meta.url), "utf8");

test("Android shortcut labels use generated string resources", () => {
  for (const id of ["my-patients", "reviews-pending", "operation-undone", "admit-qr"]) {
    const resource = id.replace(/-/g, "_");
    assert.ok(plugin.includes(`@string/shortcut_${resource}`));
    assert.ok(plugin.includes(`shortcut_${resource}`));
  }
  assert.match(plugin, /app_shortcut_strings\.xml/);
  assert.doesNotMatch(plugin, /android:shortcutShortLabel="\$\{s\.label\}"/);
  assert.doesNotMatch(plugin, /android:shortcutLongLabel="\$\{s\.label\}"/);
});
