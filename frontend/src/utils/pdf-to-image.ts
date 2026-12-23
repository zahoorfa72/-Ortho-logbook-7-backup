import { Platform } from "react-native";

// PDF page rendering: native module on Android/iOS; pdf.js in browser.
async function loadPdfJs(): Promise<any> {
  const w: any = globalThis as any;
  if (w.pdfjsLib?.GlobalWorkerOptions?.workerSrc) return w.pdfjsLib;
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("PDF reader could not load. Check internet and try again."));
    document.head.appendChild(script);
  });
  // Cloudflare sends a CSP whose worker-src does not allow a cross-origin
  // worker script, so pointing workerSrc straight at jsDelivr made the
  // downloaded Drive PDF fail to open on Cloudflare ("could not be opened
  // in this browser") while GitHub Pages (no CSP) worked. Fetch the worker
  // code (connect-src allows https:) and run it from a blob: URL, which
  // worker-src allows on both hosts. Fall back to the direct URL if the
  // fetch fails.
  const workerUrl =
    "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
  try {
    const workerCode = await (await fetch(workerUrl)).text();
    w.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
      new Blob([workerCode], { type: "text/javascript" })
    );
  } catch {
    w.pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
  }
  return w.pdfjsLib;
}

async function openPdf(uri: string): Promise<any> {
  const pdfjs = await loadPdfJs();
  const res = await fetch(uri);
  if (!res.ok) throw new Error("PDF could not be opened in this browser (HTTP " + res.status + ").");
  const data = await res.arrayBuffer();
  return pdfjs.getDocument({ data }).promise;
}
// Bytes-direct path: Cloudflare CSP connect-src blocked fetch(blob:)
// (GitHub Pages has no CSP, so it worked there only). Patient PDF
// auto-download must never round-trip bytes through a blob URL.
export async function convertPdfBytesToImages(bytes: Uint8Array, options: any = {}): Promise<any[]> {
  if (Platform.OS !== "web") throw new Error("PDF bytes conversion is web only.");
  const pdfjs = await loadPdfJs();
  // pdf.js may detach the buffer; hand it a copy.
  const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  const pages: any[] = [];
  for (let i = 0; i < pdf.numPages; i++) {
    const pdfPage = await pdf.getPage(i + 1);
    const scale = Number(options.scale || 2);
    const viewport = pdfPage.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("PDF page could not be rendered in this browser.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pdfPage.render({ canvasContext: ctx, viewport }).promise;
    pages.push({ uri: canvas.toDataURL("image/jpeg", Number(options.quality || 0.92)) });
  }
  return pages;
}

export async function getPdfInfo(uri: string): Promise<any> {
  if (Platform.OS !== "web") return require("@uzimandias/react-native-pdf-to-image").getPdfInfo(uri);
  const pdf = await openPdf(uri);
  return { pageCount: pdf.numPages };
}

export async function convertPage(uri: string, page: number, options: any = {}): Promise<any> {
  if (Platform.OS !== "web") return require("@uzimandias/react-native-pdf-to-image").convertPage(uri, page, options);
  const pdf = await openPdf(uri);
  const pdfPage = await pdf.getPage(page + 1);
  const scale = Number(options.scale || 2);
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("PDF page could not be rendered in this browser.");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pdfPage.render({ canvasContext: ctx, viewport }).promise;
  return { uri: canvas.toDataURL("image/jpeg", Number(options.quality || 0.92)) };
}

export async function convert(uri: string, options: any = {}): Promise<any[]> {
  if (Platform.OS !== "web") return require("@uzimandias/react-native-pdf-to-image").convert(uri, options);
  const info = await getPdfInfo(uri);
  const pages: any[] = [];
  for (let i = 0; i < info.pageCount; i++) {
    const rendered = await convertPage(uri, i, options);
    pages.push({ uri: rendered.uri });
  }
  return pages;
}
