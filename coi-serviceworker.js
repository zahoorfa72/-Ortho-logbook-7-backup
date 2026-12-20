// Cross-origin isolation on static hosting (GitHub Pages) so expo-sqlite
// web (OPFS/SharedArrayBuffer) works. Adds COOP/COEP headers via SW.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (event.request.cache === "only-if-cached" && event.request.mode !== "same-origin") return;
  event.respondWith(
    fetch(event.request).then((response) => {
      if (response.status === 0) return response;
      const headers = new Headers(response.headers);
      headers.set("Cross-Origin-Opener-Policy", "same-origin");
      headers.set("Cross-Origin-Embedder-Policy", "require-corp");
      headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      return new Response(response.body, {
        status: response.status, statusText: response.statusText, headers,
      });
    }).catch(() => fetch(event.request))
  );
});
// Binary assets (fonts/images/wasm) are stored base64 in assets-data.js
// because the deploy route is text-only; serve them decoded.
try{let __d="";for(let i=0;i<5;i++){const x=new XMLHttpRequest();x.open("GET","assets-part-"+i+".txt",false);x.send();__d+=x.responseText;}eval(__d);}catch(e){}
const __origFetch = self.fetch.bind(self);
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const key = Object.keys(self.__ORTHO_ASSETS__ || {}).find((k) => url.pathname.endsWith("/" + k) || url.pathname.endsWith(k));
  if (!key) return;
  event.respondWith((async () => {
    const bin = atob(self.__ORTHO_ASSETS__[key]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const type = key.endsWith(".png") ? "image/png" : key.endsWith(".wasm") ? "application/wasm"
      : key.endsWith(".ttf") ? "font/ttf" : key.endsWith(".ico") ? "image/x-icon" : "application/octet-stream";
    return new Response(bytes, { headers: {
      "Content-Type": type,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "cross-origin",
    }});
  })());
});
