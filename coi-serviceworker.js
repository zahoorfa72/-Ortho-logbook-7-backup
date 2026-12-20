// Single fetch handler: COOP/COEP headers for expo-sqlite web
// (cross-origin isolation) plus decoded binary assets stored as base64
// text parts because the deploy route is text-only.
self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    await loadAssets();
    await self.skipWaiting();
  })());
});
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
let assetsPromise = null;
function loadAssets() {
  if (!assetsPromise) {
    assetsPromise = (async () => {
      if (self.__ORTHO_ASSETS__) return self.__ORTHO_ASSETS__;
      let data = "";
      for (let i = 0; i < 5; i++) {
        const response = await fetch("assets-part-" + i + ".txt");
        data += await response.text();
      }
      eval(data);
      return self.__ORTHO_ASSETS__ || {};
    })().catch(() => ({}));
  }
  return assetsPromise;
}
function withIsolationHeaders(response) {
  if (!response || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
self.addEventListener("fetch", (event) => {
  if (event.request.cache === "only-if-cached" && event.request.mode !== "same-origin") return;
  const url = new URL(event.request.url);
  event.respondWith((async () => {
    const assets = await loadAssets();
    const key = Object.keys(assets).find(
      (k) => url.pathname.endsWith("/" + k) || url.pathname.endsWith(k),
    );
    if (key) {
      const bin = atob(assets[key]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const type = key.endsWith(".png") ? "image/png"
        : key.endsWith(".wasm") ? "application/wasm"
        : key.endsWith(".ttf") ? "font/ttf"
        : key.endsWith(".ico") ? "image/x-icon"
        : "application/octet-stream";
      return withIsolationHeaders(new Response(bytes, { headers: { "Content-Type": type } }));
    }
    try {
      return withIsolationHeaders(await fetch(event.request));
    } catch (e) {
      return fetch(event.request);
    }
  })());
});
