import { Platform } from "react-native";

// Web equivalents for native-only file/print/share APIs.
// expo-print printToFileAsync, expo-sharing shareAsync, expo-file-system
// directories and StorageAccessFramework do not exist in a browser, so
// every PDF/backup/attachment flow must route through these helpers on web.

export const isWeb = () => Platform.OS === "web";

function doc(): any { return (globalThis as any).document; }
function win(): any { return (globalThis as any).window; }

export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = doc().createElement("a");
  a.href = url;
  a.download = fileName;
  doc().body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadText(text: string, fileName: string, mimeType = "application/json") {
  downloadBlob(new Blob([text], { type: mimeType }), fileName);
}

export function downloadDataUri(dataUri: string, fileName: string) {
  const a = doc().createElement("a");
  a.href = dataUri;
  a.download = fileName;
  doc().body.appendChild(a);
  a.click();
  a.remove();
}

export function openDataUri(dataUri: string) {
  const opened = win()?.open?.(dataUri, "_blank");
  if (!opened) downloadDataUri(dataUri, "attachment");
}

/** Print HTML in the browser (user can Save as PDF from the print dialog). */
export function printHtmlWeb(html: string): Promise<void> {
  return new Promise((resolve) => {
    const iframe = doc().createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.right = "0";
    iframe.style.bottom = "0";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.srcdoc = html;
    iframe.onload = () => {
      try {
        iframe.contentWindow?.focus?.();
        iframe.contentWindow?.print?.();
      } catch {}
      setTimeout(() => { iframe.remove(); resolve(); }, 600);
    };
    doc().body.appendChild(iframe);
  });
}

/** Share text via Web Share API, else copy to clipboard. Returns how it went. */
export async function shareTextWeb(title: string, text: string): Promise<"shared" | "copied"> {
  const nav: any = (globalThis as any).navigator;
  if (nav?.share) {
    try { await nav.share({ title, text }); return "shared"; } catch (e: any) {
      if (/abort|cancel/i.test(String(e?.name || e?.message || ""))) return "shared";
    }
  }
  if (nav?.clipboard?.writeText) { await nav.clipboard.writeText(text); return "copied"; }
  downloadText(text, title.replace(/[^a-z0-9]+/gi, "-") + ".txt", "text/plain");
  return "copied";
}

export async function readUriTextWeb(uri: string): Promise<string> {
  const response = await fetch(uri);
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.text();
}

export async function readUriBase64Web(uri: string): Promise<string> {
  if (/^data:[^;,]*;base64,/i.test(uri)) return uri.split(",")[1] || "";
  const response = await fetch(uri);
  if (!response.ok) throw new Error("HTTP " + response.status);
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

/**
 * Minimal multi-page text PDF (Helvetica) for web email attachments where
 * expo-print cannot produce a file. Returns base64 (no data: prefix).
 */
export function textPdfBase64Web(title: string, lines: string[]): string {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)").replace(/[^\x20-\x7E]/g, "?");
  const perPage = 46;
  const all = [title, "", ...lines];
  const pages: string[][] = [];
  for (let i = 0; i < all.length; i += perPage) pages.push(all.slice(i, i + perPage));
  if (!pages.length) pages.push([title]);
  const objects: string[] = [];
  const pageIds: number[] = [];
  // 1 catalog, 2 pages, 3 font; page/content pairs follow.
  pages.forEach((pageLines, index) => {
    const contentId = 4 + index * 2;
    const pageId = contentId + 1;
    pageIds.push(pageId);
    const stream = pageLines.map((line, i) =>
      "BT /F1 " + (index === 0 && i === 0 ? 15 : 10) + " Tf 42 " + (800 - i * 16) + " Td (" + esc(line.slice(0, 110)) + ") Tj ET"
    ).join("\n");
    objects[contentId] = "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream";
    objects[pageId] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents " + contentId + " 0 R /Resources << /Font << /F1 3 0 R >> >> >>";
  });
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pageIds.length + " >>";
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = pdf.length;
    pdf += id + " 0 obj\n" + objects[id] + "\nendobj\n";
  }
  const xref = pdf.length;
  pdf += "xref\n0 " + objects.length + "\n0000000000 65535 f \n";
  for (let id = 1; id < objects.length; id++) pdf += String(offsets[id]).padStart(10, "0") + " 00000 n \n";
  pdf += "trailer\n<< /Size " + objects.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF";
  return btoa(pdf);
}
