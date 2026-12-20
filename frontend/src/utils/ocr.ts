import { Platform } from "react-native";

// OCR: native expo-ocr-kit on Android/iOS; Tesseract.js in the browser
// (loaded from CDN only when OCR is actually used on web).
export async function recognizeText(uri: string): Promise<any> {
  if (Platform.OS !== "web") {
    const native = require("expo-ocr-kit");
    return native.recognizeText(uri);
  }
  const w: any = globalThis as any;
  if (!w.Tesseract) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("OCR could not load. Check internet and try again."));
      document.head.appendChild(script);
    });
  }
  const result = await w.Tesseract.recognize(uri, "eng");
  const text = String(result?.data?.text || "");
  const blocks = (result?.data?.blocks || []).map((b: any) => ({
    text: String(b?.text || ""),
    boundingBox: b?.bbox
      ? { x: b.bbox.x0, y: b.bbox.y0, width: b.bbox.x1 - b.bbox.x0, height: b.bbox.y1 - b.bbox.y0 }
      : undefined,
  }));
  return { text, blocks };
}
