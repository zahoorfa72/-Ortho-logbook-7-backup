import * as FileSystem from "expo-file-system/legacy";
import { recognizeText } from "@/src/utils/ocr";
import { smoothStroke, type Stroke } from "@/src/department/dept-logic";

/** Render strokes to a BMP image in cache and run on-device OCR (expo-ocr-kit).
 * Handwriting recognition quality depends on clear writing; result is
 * always shown editable, never saved silently. No image leaves the phone. */
async function ocrStrokes(strokes: Stroke[]): Promise<string> {
  const all = (strokes || []).flat();
  if (!all.length) return "";
  const minX = Math.min(...all.map((p) => p.x)); const maxX = Math.max(...all.map((p) => p.x));
  const minY = Math.min(...all.map((p) => p.y)); const maxY = Math.max(...all.map((p) => p.y));
  const spanX = Math.max(0.05, maxX - minX); const spanY = Math.max(0.03, maxY - minY);
  const W = 1600; const H = Math.max(300, Math.min(1200, Math.round(1600 * spanY / spanX)));
  const px = new Uint8Array(W * H).fill(255);
  const draw = (x: number, y: number) => {
    for (let dy = -3; dy <= 3; dy += 1) for (let dx = -3; dx <= 3; dx += 1) {
      const xx = Math.round(x) + dx; const yy = Math.round(y) + dy;
      if (xx >= 0 && xx < W && yy >= 0 && yy < H) px[yy * W + xx] = 0;
    }
  };
  for (const stroke of strokes || []) {
    const pts = smoothStroke(stroke || [], 0.004);
    for (const p of pts) draw(((p.x - minX) / spanX) * (W - 80) + 40, ((p.y - minY) / spanY) * (H - 80) + 40);
  }
  // 24-bit BMP, bottom-up rows padded to 4 bytes.
  const rowSize = Math.ceil((W * 3) / 4) * 4;
  const dataSize = rowSize * H;
  const buf = new Uint8Array(54 + dataSize);
  const view = new DataView(buf.buffer);
  buf[0] = 0x42; buf[1] = 0x4d;
  view.setUint32(2, buf.length, true); view.setUint32(10, 54, true);
  view.setUint32(14, 40, true); view.setInt32(18, W, true); view.setInt32(22, H, true);
  view.setUint16(26, 1, true); view.setUint16(28, 24, true); view.setUint32(34, dataSize, true);
  for (let y = 0; y < H; y += 1) {
    const srcY = H - 1 - y;
    for (let x = 0; x < W; x += 1) {
      const v = px[srcY * W + x]; const o = 54 + y * rowSize + x * 3;
      buf[o] = v; buf[o + 1] = v; buf[o + 2] = v;
    }
  }
  let binary = "";
  for (let i = 0; i < buf.length; i += 8192) binary += String.fromCharCode(...buf.subarray(i, i + 8192));
  const uri = `${FileSystem.cacheDirectory}pen-ocr-${Date.now()}.bmp`;
  await FileSystem.writeAsStringAsync(uri, btoa(binary), { encoding: FileSystem.EncodingType.Base64 });
  try {
    const result: any = await recognizeText(uri);
    const text = String(result?.text || result?.fullText || (Array.isArray(result?.blocks) ? result.blocks.map((b: any) => b.text).join("\n") : "") || "").trim();
    return text;
  } finally {
    FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
  }
}

/** Pen -> type: split writing into lines by vertical gaps, OCR each line
 * cropped/upscaled, join. Editable result; clear error if unreadable. */
export async function penStrokesToText(strokes: Stroke[]): Promise<string> {
  const clean = (strokes || []).filter((st) => st.length);
  if (!clean.length) throw new Error("Write with pen first, then convert to type.");
  const sorted = [...clean].sort((a, b) => Math.min(...a.map((p) => p.y)) - Math.min(...b.map((p) => p.y)));
  const lines: Stroke[][] = [];
  for (const st of sorted) {
    const top = Math.min(...st.map((p) => p.y)); const bottom = Math.max(...st.map((p) => p.y));
    const line = lines.find((l) => {
      const lt = Math.min(...l.flat().map((p) => p.y)); const lb = Math.max(...l.flat().map((p) => p.y));
      return top < lb && bottom > lt;
    });
    if (line) line.push(st); else lines.push([st]);
  }
  const parts: string[] = [];
  for (const line of lines) {
    const text = await ocrStrokes(line).catch(() => "");
    if (text) parts.push(text);
  }
  const joined = parts.join("\n").trim();
  if (!joined) throw new Error("Could not read handwriting. Write clear separate letters on the ruled lines, then convert again. You can also type the text below.");
  return joined;
}
