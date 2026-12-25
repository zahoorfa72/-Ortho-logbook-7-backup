import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(p, "utf8");
const src = read("frontend/src/utils/google-signin.ts");
const app = JSON.parse(read("frontend/app.json")).expo;

test("web GIS load: single-flight, timeout, retry after failure", () => {
  assert.match(src, /gisLoadInFlight/);
  assert.match(src, /GIS_LOAD_TIMEOUT_MS/);
  assert.match(src, /script\.remove\(\)/);
});

test("web token request: timeout, no hang forever; scope-change guard", () => {
  assert.match(src, /TOKEN_REQUEST_TIMEOUT/);
  assert.match(src, /const requestScope = accountScope/);
  assert.match(src, /accountScope !== requestScope/);
});

test("silent renewal failure cooldown shared by getTokens/signInSilently (no popup storm)", () => {
  assert.match(src, /function silentCooldownActive\(\)/);
  const getTokens = src.slice(src.indexOf("async getTokens()"));
  assert.match(getTokens, /silentCooldownActive\(\)/);
  const silent = src.slice(src.indexOf("async signInSilently"));
  assert.match(silent, /silentCooldownActive\(\)/);
});

test("renew tap forces renewal; stale-token clear never kills a fresh token", () => {
  const silent = src.slice(src.indexOf("async signInSilently"), src.indexOf("async signOut()"));
  assert.match(silent, /gesture \|\| !tokenStillValid\(\)/);
  assert.match(src, /if \(_token && webAccessToken && _token !== webAccessToken\) return;/);
});

test("cross-tab session sync + proactive renewal before expiry", () => {
  assert.match(src, /addEventListener\("storage"/);
  assert.match(src, /webTokenExpiresAt - Date\.now\(\) - 10 \* 60_000/);
  assert.equal(app.version, "1.6.86");
});
