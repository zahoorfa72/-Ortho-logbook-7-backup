// Single fetch handler: COOP/COEP headers for expo-sqlite web
// (cross-origin isolation) plus decoded binary assets stored as base64
// text parts because the deploy route is text-only.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
try {
  let data = "";
  for (let i = 0; i < 5; i++) {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "assets-part-" + i + ".txt", false);
    xhr.send();
    data += xhr.responseText;
  }
  eval(data);
} catch (e) {}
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
  const assets = self.__ORTHO_ASSETS__ || {};
  const key = Object.keys(assets).find(
    (k) => url.pathname.endsWith("/" + k) || url.pathname.endsWith(k),
  );
  if (key) {
    event.respondWith((async () => {
      const bin = atob(assets[key]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const type = key.endsWith(".png") ? "image/png"
        : key.endsWith(".wasm") ? "application/wasm"
        : key.endsWith(".ttf") ? "font/ttf"
        : key.endsWith(".ico") ? "image/x-icon"
        : "application/octet-stream";
      return withIsolationHeaders(new Response(bytes, { headers: { "Content-Type": type } }));
    })());
    return;
  }
  event.respondWith(
    fetch(event.request).then(withIsolationHeaders).catch(() => fetch(event.request)),
  );
});
