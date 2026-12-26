// @ts-nocheck
import { ScrollViewStyleReset } from "expo-router/html";
import type { PropsWithChildren } from "react";

export default function Root({ children }: PropsWithChildren) {
  return (
    <html lang="en" style={{ height: "100%" }}>
      <head>
        <meta charSet="utf-8" />
        <title>Ortho Logbook</title>
        <link rel="manifest" href="manifest.json" />
        <meta name="theme-color" content="#0f766e" />
        <meta name="referrer" content="strict-origin-when-cross-origin" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content="Ortho Logbook" />
        <link rel="icon" type="image/png" sizes="64x64" href="favicon.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="apple-touch-icon.png" />
        {/* No service worker: a stale SW/loader served mixed bundle parts,
            which made expo-router route modules undefined on patient open.
            Unregister any old SW and clear its caches once per load. */}
        <script dangerouslySetInnerHTML={{ __html: "try{if(!localStorage.getItem('ortho-sw-cleaned-v1')){localStorage.setItem('ortho-sw-cleaned-v1','1');if('serviceWorker' in navigator){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){r.unregister();});}).catch(function(){});}if(window.caches){caches.keys().then(function(ks){ks.forEach(function(k){caches.delete(k);});}).catch(function(){});}}}catch(e){}" }} />
        {/* Persist exports the WHOLE sql.js database (photos included) on the main thread, so it runs only when dirty, debounced 6s and in idle time; pagehide/hidden still flush immediately. */}
        {/* Web SQLite (sql.js) preloaded before the app bundle runs;
            database.web.ts reads window.__ORTHO_WEB_DB__. The root layout
            waits for __ORTHO_WEB_DB_READY__ before initializing. */}
        <link rel="preconnect" href="https://cdn.jsdelivr.net" crossOrigin="anonymous" />
        {/* GIS preloaded: lazy-loading it inside the Connect tap outlasted the browser gesture, so the renewal popup was blocked and Google looked disconnected every time. */}
        <link rel="preconnect" href="https://accounts.google.com" />
        <script src="https://accounts.google.com/gsi/client" async />
        <link rel="preload" as="fetch" crossOrigin="anonymous" href="https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/sql-wasm.wasm" />
        <script src="https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/sql-wasm.js" />
        <script dangerouslySetInnerHTML={{ __html: "window.__ORTHO_WEB_DB_READY__=(async()=>{const SQL=await initSqlJs({locateFile:f=>'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/'+f});const idb=await new Promise((res,rej)=>{const r=indexedDB.open('ortho-web-db',1);r.onupgradeneeded=()=>r.result.createObjectStore('db');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});const saved=await new Promise(res=>{const t=idb.transaction('db','readonly').objectStore('db').get('main');t.onsuccess=()=>res(t.result||null);t.onerror=()=>res(null)});window.__ORTHO_WEB_DB__=saved?new SQL.Database(new Uint8Array(saved)):new SQL.Database();let timer=null,dirty=false;const flush=()=>{clearTimeout(timer);timer=null;if(!dirty)return;dirty=false;try{const b=window.__ORTHO_WEB_DB__.export();idb.transaction('db','readwrite').objectStore('db').put(b.buffer,'main')}catch(e){dirty=true}};let lastInteract=0;['pointerdown','keydown','touchstart'].forEach(ev=>window.addEventListener(ev,()=>{lastInteract=Date.now()},{passive:true}));const scheduleFlush=(waited)=>{clearTimeout(timer);timer=setTimeout(()=>{if(Date.now()-lastInteract<4000&&waited<60000){scheduleFlush(waited+4000);return;}if(window.requestIdleCallback)requestIdleCallback(flush,{timeout:4000});else flush()},6000)};window.__ORTHO_WEB_DB_PERSIST__=()=>{dirty=true;scheduleFlush(0)};window.addEventListener('pagehide',flush);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')flush()});})();" }} />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, shrink-to-fit=no"
        />
        {/*
          Disable body scrolling on web to make ScrollView components work correctly.
          If you want to enable scrolling, remove `ScrollViewStyleReset` and
          set `overflow: auto` on the body style below.
        */}
        <ScrollViewStyleReset />
        <style
          dangerouslySetInnerHTML={{
            __html: `
              /* Icon glyphs: exported font asset was missing on gh-pages
                 (404), so every icon rendered as a tofu box. Load the
                 exact Ionicons font from CDN as the family the icon
                 component requests. */
              @font-face { font-family: 'Ionicons'; src: url('https://cdn.jsdelivr.net/npm/@react-native-vector-icons/ionicons@13.1.4/fonts/Ionicons.ttf') format('truetype'); font-display: swap; }
              body > div:first-child { position: fixed !important; top: 0; left: 0; right: 0; bottom: 0; }
              [role="tablist"] [role="tab"] * { overflow: visible !important; }
              [role="heading"], [role="heading"] * { overflow: visible !important; }
            `,
          }}
        />
      </head>
      <body
        style={{
          margin: 0,
          height: "100%",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {children}
      </body>
    </html>
  );
}
