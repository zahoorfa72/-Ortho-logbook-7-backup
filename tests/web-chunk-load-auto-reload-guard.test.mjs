import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHUNK_RELOAD_COOLDOWN_MS, isChunkLoadError, maybeAutoReloadForChunkError,
} from "../frontend/src/utils/chunk-load-recovery.ts";

const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const boundary = readFileSync("frontend/src/components/error-boundary.tsx", "utf8");
const layout = readFileSync("frontend/src/full-layout.tsx", "utf8"); // 1.6.61: install runs from effect in full-layout, not module top level

// Exact error from the user's 2026-12-21 19:38 PKT screenshot.
const screenshotError = new Error(
  "Loading module https://zahoorfa72.github.io/-Ortho-logbook-7-backup/_expo/static/js/web/patient-form-c667ce969a9bf92b1790bde97ef6358d.js failed. (error: https://zahoorfa72.github.io/-Ortho-logbook-7-backup/_expo/static/js/web/patient-form-c667ce969a9bf92b1790bde97ef6358d.js)",
);

function fakeEnv(start = 1_000_000) {
  const store = new Map();
  const env = {
    reloads: 0,
    time: start,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    },
    reload: () => { env.reloads += 1; },
    now: () => env.time,
  };
  return env;
}

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.36");
  assert.equal(app.expo.runtimeVersion, "1.6.57");
});

test("screenshot chunk error is recognised, ordinary errors are not", () => {
  assert.equal(isChunkLoadError(screenshotError), true);
  assert.equal(isChunkLoadError(new Error("ChunkLoadError: Loading chunk 42 failed")), true);
  assert.equal(isChunkLoadError(new Error("Failed to fetch dynamically imported module")), true);
  assert.equal(isChunkLoadError(new Error("Cannot read property 'id' of undefined")), false);
  assert.equal(isChunkLoadError(null), false);
});

test("chunk error auto-reloads once, never loops within cooldown", () => {
  const env = fakeEnv();
  assert.equal(maybeAutoReloadForChunkError(screenshotError, env), true);
  assert.equal(env.reloads, 1);
  // Reload landed on a still-broken build: same error again -> no loop.
  env.time += 5_000;
  assert.equal(maybeAutoReloadForChunkError(screenshotError, env), false);
  assert.equal(env.reloads, 1);
  // A later deploy much later may auto-reload again.
  env.time += CHUNK_RELOAD_COOLDOWN_MS;
  assert.equal(maybeAutoReloadForChunkError(screenshotError, env), true);
  assert.equal(env.reloads, 2);
});

test("no auto-reload for ordinary errors or without storage", () => {
  const env = fakeEnv();
  assert.equal(maybeAutoReloadForChunkError(new Error("boom"), env), false);
  assert.equal(env.reloads, 0);
  assert.equal(maybeAutoReloadForChunkError(screenshotError, { ...env, storage: null }), false);
  assert.equal(maybeAutoReloadForChunkError(screenshotError, null), false);
});

test("boundary and layout are wired", () => {
  assert.match(boundary, /maybeAutoReloadForChunkError\(error\)/);
  assert.match(boundary, /Updating app/);
  assert.match(layout, /installChunkLoadRecovery\(\)/);
});
