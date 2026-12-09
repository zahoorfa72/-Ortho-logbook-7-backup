/**
 * On-device automatic X-ray fracture screen (heuristic aid, NOT a diagnosis).
 *
 * Why this exists: the user asked Intelligence to take X-ray images from the
 * patient's image data, automatically recognise fractures and give a report,
 * with nothing stored in Supabase. No trained fracture model can be bundled
 * or verified here (no Android SDK, no device, no validated TFLite model
 * file was available — inventing a model URL/SHA would be fabrication), so
 * this module is the closest honest on-device step:
 *
 *  1. A pure-JS baseline-JPEG decoder (no dependencies) that reads the
 *     luminance (Y) plane of a patient X-ray image entirely on the phone.
 *  2. A Sobel edge screen that looks for long, thin, dark, high-contrast
 *     lines — the image pattern a fracture line makes — and reports a
 *     screen score, a verdict and the strongest line's bounding box.
 *  3. A report builder that emits the existing OrthopaedicInferenceResult
 *     shape, always with clinicianReviewRequired: true and limitations that
 *     say the score is a heuristic pattern score, not a diagnostic
 *     probability.
 *
 * The screen CANNOT diagnose a fracture. A real diagnosis needs a validated
 * fracture-detection model (see frontend/src/services/orthopaedic-ai/
 * model-contract.ts) plus clinical validation on real X-rays and a device
 * test. Until then every positive screen must be reviewed by a clinician,
 * and a negative screen must never be read as "no fracture".
 *
 * This file has no imports so the repo's Node harness can import it
 * directly and run it against real JPEGs. Image bytes and the SHA-256 are
 * supplied by the caller (expo-crypto / FileSystem on device, node:crypto
 * in tests) so no platform code leaks in here.
 */

export type DecodedGrayImage = {
  width: number;
  height: number;
  /** Luminance plane, one byte per pixel, row-major. */
  gray: Uint8Array;
};

export type FractureScreenQuality =
  | "usable" | "too_small" | "too_dark" | "too_bright" | "low_contrast";

export type FractureScreenVerdict =
  | "no_line_detected" | "possible_line" | "line_detected";

export type FractureScreenResult = {
  verdict: FractureScreenVerdict;
  /** Heuristic pattern score 0..1. NOT a diagnostic probability. */
  screenScore: number;
  /** Strongest line's bounding box in normalized 0..1 coordinates, if any. */
  boundingBox: { x: number; y: number; width: number; height: number } | null;
  /** Fraction of pixels that are strong edges (0..1). */
  edgeDensity: number;
  /** Length of the longest strong-edge run, in pixels of the screened image. */
  longestRun: number;
  quality: FractureScreenQuality;
  width: number;
  height: number;
};

export type FractureAidReport = {
  status: "completed" | "needs_review";
  modelId: string;
  modelVersion: string;
  imageSha256: string;
  createdAt: string;
  findings: {
    task: "fracture_detection";
    label: string;
    confidence: number;
    boundingBox?: { x: number; y: number; width: number; height: number };
  }[];
  limitations: string[];
  clinicianReviewRequired: true;
};

export const FRACTURE_SCREEN_MODEL_ID = "on-device-fracture-screen-v1";
export const FRACTURE_SCREEN_MODEL_VERSION = "1.0.0";

// ---------------------------------------------------------------------------
// Baseline JPEG decoder (grayscale output only)
// ---------------------------------------------------------------------------

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
  28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37,
  44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
];

const COS: number[][] = [];
for (let y = 0; y < 8; y++) {
  COS[y] = [];
  for (let u = 0; u < 8; u++) COS[y][u] = Math.cos(((2 * y + 1) * u * Math.PI) / 16);
}
const CIDCT = [1 / Math.SQRT2, 1, 1, 1, 1, 1, 1, 1];

type HuffmanTable = {
  /** per-length maps: code -> symbol, index 1..16 */
  byLength: Map<number, number>[];
};

function buildHuffmanTable(counts: Uint8Array, symbols: Uint8Array): HuffmanTable {
  const byLength: Map<number, number>[] = [];
  for (let i = 0; i <= 16; i++) byLength.push(new Map());
  let code = 0;
  let offset = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]; i++) {
      byLength[len].set(code, symbols[offset++]);
      code++;
    }
    code <<= 1;
  }
  return { byLength };
}

class BitReader {
  private bytes: Uint8Array;
  private pos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.pos >= this.bytes.length) return 0;
      let byte = this.bytes[this.pos++];
      if (byte === 0xff && this.pos < this.bytes.length && this.bytes[this.pos] === 0x00) {
        this.pos++; // byte-stuffed 0xFF data byte
      }
      this.bitBuf = byte;
      this.bitCount = 8;
    }
    this.bitCount--;
    return (this.bitBuf >> this.bitCount) & 1;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = (value << 1) | this.readBit();
    return value;
  }

  decode(table: HuffmanTable): number {
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | this.readBit();
      const symbol = table.byLength[len].get(code);
      if (symbol !== undefined) return symbol;
    }
    return 0;
  }

  /** Align to the next byte boundary (used at restart markers). */
  align(): void {
    this.bitCount = 0;
  }
}

function receiveExtend(reader: BitReader, size: number): number {
  if (size === 0) return 0;
  const value = reader.readBits(size);
  // JPEG sign extension: values below 2^(size-1) are negative.
  if (value < 1 << (size - 1)) return value - (1 << size) + 1;
  return value;
}

type JpegComponent = {
  id: number;
  h: number;
  v: number;
  quantId: number;
  dcTable: number;
  acTable: number;
};

/** Decode a baseline JPEG into its luminance plane. Returns null when the
 * file is not a baseline 8-bit JPEG (progressive, 12-bit, CMYK, corrupt). */
export function decodeBaselineJpeg(bytes: Uint8Array): DecodedGrayImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  return parseJpegSegments(bytes);
}

function parseJpegSegments(bytes: Uint8Array): DecodedGrayImage | null {
  let pos = 2;
  let width = 0;
  let height = 0;
  let components: JpegComponent[] = [];
  const quantTables: (Float64Array | null)[] = [null, null, null, null];
  const dcTables: (HuffmanTable | null)[] = [null, null, null, null];
  const acTables: (HuffmanTable | null)[] = [null, null, null, null];
  let restartInterval = 0;

  while (pos + 3 < bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    const marker = bytes[pos + 1];
    pos += 2;
    if (marker === 0xd9) break;
    if (marker === 0xda) {
      // Start of scan: header, then entropy-coded data until next marker.
      const length = (bytes[pos] << 8) | bytes[pos + 1];
      const scanHeaderEnd = pos + length;
      const compCount = bytes[pos + 2];
      const scanComponents: { id: number; dcTable: number; acTable: number }[] = [];
      for (let i = 0; i < compCount; i++) {
        const id = bytes[pos + 3 + i * 2];
        const tables = bytes[pos + 4 + i * 2];
        scanComponents.push({ id, dcTable: tables >> 4, acTable: tables & 0x0f });
      }
      for (const sc of scanComponents) {
        const comp = components.find((c) => c.id === sc.id);
        if (comp) {
          comp.dcTable = sc.dcTable;
          comp.acTable = sc.acTable;
        }
      }
      return decodeScan(
        bytes, scanHeaderEnd, width, height, components,
        quantTables, dcTables, acTables, restartInterval,
      );
    }
    if (marker === 0xdd) {
      restartInterval = (bytes[pos] << 8) | bytes[pos + 1];
      pos += 2;
      continue;
    }
    const length = (bytes[pos] << 8) | bytes[pos + 1];
    if (length < 2 || pos + length > bytes.length + 2) return null;
    const dataStart = pos + 2;
    const dataEnd = pos + length;
    if (marker === 0xc0) {
      // SOF0 baseline only. SOF1 (extended sequential) uses the same
      // Huffman path but is rare from phones; treat as unsupported.
      const precision = bytes[dataStart];
      if (precision !== 8) return null;
      height = (bytes[dataStart + 1] << 8) | bytes[dataStart + 2];
      width = (bytes[dataStart + 3] << 8) | bytes[dataStart + 4];
      const count = bytes[dataStart + 5];
      if (count !== 1 && count !== 3) return null;
      components = [];
      for (let i = 0; i < count; i++) {
        const o = dataStart + 6 + i * 3;
        components.push({
          id: bytes[o],
          h: bytes[o + 1] >> 4,
          v: bytes[o + 1] & 0x0f,
          quantId: bytes[o + 2],
          dcTable: 0,
          acTable: 0,
        });
      }
    } else if (marker === 0xc2) {
      return null; // progressive JPEG: not supported by this decoder
    } else if (marker === 0xdb) {
      let p = dataStart;
      while (p < dataEnd) {
        const pq = bytes[p] >> 4;
        const tq = bytes[p] & 0x0f;
        p++;
        const table = new Float64Array(64);
        for (let i = 0; i < 64; i++) {
          const v = pq === 0 ? bytes[p++] : (bytes[p] << 8) | bytes[p + 1];
          if (pq === 1) p += 2;
          table[ZIGZAG[i]] = v;
        }
        quantTables[tq] = table;
      }
    } else if (marker === 0xc4) {
      let p = dataStart;
      while (p < dataEnd) {
        const tc = bytes[p] >> 4;
        const th = bytes[p] & 0x0f;
        p++;
        const counts = new Uint8Array(16);
        let total = 0;
        for (let i = 0; i < 16; i++) {
          counts[i] = bytes[p++];
          total += counts[i];
        }
        const symbols = new Uint8Array(total);
        for (let i = 0; i < total; i++) symbols[i] = bytes[p++];
        const table = buildHuffmanTable(counts, symbols);
        if (tc === 0) dcTables[th] = table;
        else acTables[th] = table;
      }
    }
    pos = dataEnd;
  }
  return null;
}

function decodeScan(
  bytes: Uint8Array,
  scanStart: number,
  width: number,
  height: number,
  components: JpegComponent[],
  quantTables: (Float64Array | null)[],
  dcTables: (HuffmanTable | null)[],
  acTables: (HuffmanTable | null)[],
  restartInterval: number,
): DecodedGrayImage | null {
  if (!width || !height || components.length === 0) return null;
  // Split the entropy-coded data at restart markers so each segment gets
  // its own bit reader and the DC predictors reset at the right places.
  const segments: { start: number; end: number }[] = [];
  let segStart = scanStart;
  let i = scanStart;
  while (i + 1 < bytes.length) {
    if (bytes[i] === 0xff && bytes[i + 1] >= 0xd0 && bytes[i + 1] <= 0xd7) {
      segments.push({ start: segStart, end: i });
      i += 2;
      segStart = i;
      continue;
    }
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      segments.push({ start: segStart, end: i });
      break;
    }
    if (bytes[i] === 0xff && bytes[i + 1] === 0x00) {
      i += 2;
      continue;
    }
    i++;
  }
  if (segments.length === 0) segments.push({ start: segStart, end: bytes.length });

  const hMax = Math.max(...components.map((c) => c.h));
  const vMax = Math.max(...components.map((c) => c.v));
  const mcuCols = Math.ceil(width / (8 * hMax));
  const mcuRows = Math.ceil(height / (8 * vMax));
  // Luminance is component 0 (Y). Decode it into its native plane, then
  // resample to the full image size (covers subsampled Y, which is rare).
  const yComp = components[0];
  const yWidth = Math.ceil((width * yComp.h) / hMax);
  const yHeight = Math.ceil((height * yComp.v) / vMax);
  const yPlane = new Float64Array(yWidth * yHeight);
  const dcPred = new Array<number>(components.length).fill(0);

  let segmentIndex = 0;
  let reader = new BitReader(bytes.subarray(segments[0].start, segments[0].end));
  let mcusSinceRestart = 0;

  const decodeBlock = (compIndex: number, block: Float64Array): boolean => {
    const comp = components[compIndex];
    const dcTable = dcTables[comp.dcTable];
    const acTable = acTables[comp.acTable];
    const quant = quantTables[comp.quantId];
    if (!dcTable || !acTable || !quant) return false;
    block.fill(0);
    const category = reader.decode(dcTable);
    if (category > 15) return false;
    const diff = receiveExtend(reader, category);
    dcPred[compIndex] += diff;
    block[0] = dcPred[compIndex] * quant[0];
    let k = 1;
    while (k < 64) {
      const symbol = reader.decode(acTable);
      const run = symbol >> 4;
      const size = symbol & 0x0f;
      if (size === 0) {
        if (run === 15) {
          k += 16;
          continue;
        }
        break; // EOB
      }
      k += run;
      if (k >= 64) return false;
      const value = receiveExtend(reader, size);
      block[ZIGZAG[k]] = value * quant[ZIGZAG[k]];
      k++;
    }
    return true;
  };

  // Inverse DCT into an 8x8 pixel block (values 0..255).
  const idctInto = (block: Float64Array, out: Float64Array, outOffset: number, outStride: number) => {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        let sum = 0;
        for (let v = 0; v < 8; v++) {
          for (let u = 0; u < 8; u++) {
            sum += CIDCT[u] * CIDCT[v] * block[v * 8 + u] * COS[y][v] * COS[x][u];
          }
        }
        const value = sum / 4 + 128;
        out[outOffset + y * outStride + x] = value < 0 ? 0 : value > 255 ? 255 : value;
      }
    }
  };

  const block = new Float64Array(64);
  const pixels = new Float64Array(64);
  for (let mcuRow = 0; mcuRow < mcuRows; mcuRow++) {
    for (let mcuCol = 0; mcuCol < mcuCols; mcuCol++) {
      for (let ci = 0; ci < components.length; ci++) {
        const comp = components[ci];
        for (let by = 0; by < comp.v; by++) {
          for (let bx = 0; bx < comp.h; bx++) {
            if (!decodeBlock(ci, block)) return null;
            if (ci !== 0) continue; // chroma is decoded only to advance the stream
            const blockX = (mcuCol * comp.h + bx) * 8;
            const blockY = (mcuRow * comp.v + by) * 8;
            idctInto(block, pixels, 0, 8);
            for (let y = 0; y < 8; y++) {
              const py = blockY + y;
              if (py >= yHeight) continue;
              for (let x = 0; x < 8; x++) {
                const px = blockX + x;
                if (px >= yWidth) continue;
                yPlane[py * yWidth + px] = pixels[y * 8 + x];
              }
            }
          }
        }
      }
      mcusSinceRestart++;
      if (restartInterval > 0 && mcusSinceRestart >= restartInterval) {
        mcusSinceRestart = 0;
        dcPred.fill(0);
        segmentIndex++;
        if (segmentIndex < segments.length) {
          reader = new BitReader(bytes.subarray(segments[segmentIndex].start, segments[segmentIndex].end));
        }
      }
    }
  }

  // Resample the Y plane to the full image size (nearest neighbour; Y is
  // full-resolution in practice, so this is usually a plain copy).
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(yHeight - 1, Math.floor((y * yHeight) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(yWidth - 1, Math.floor((x * yWidth) / width));
      gray[y * width + x] = yPlane[sy * yWidth + sx];
    }
  }
  return { width, height, gray };
}

// ---------------------------------------------------------------------------
// Sobel fracture-line screen
// ---------------------------------------------------------------------------

const SCREEN_MAX_DIM = 256;
const STRONG_EDGE = 60;

function downsampleGray(image: DecodedGrayImage): { width: number; height: number; gray: Float64Array } {
  const scale = Math.min(1, SCREEN_MAX_DIM / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const gray = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * image.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * image.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * image.width) / width));
      let sum = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          sum += image.gray[sy * image.width + sx];
          count++;
        }
      }
      gray[y * width + x] = count ? sum / count : 0;
    }
  }
  return { width, height, gray };
}

/** Run the fracture-line screen over a decoded grayscale image. */
export function screenFracture(image: DecodedGrayImage): FractureScreenResult {
  const { width, height, gray } = downsampleGray(image);
  let sum = 0;
  for (let i = 0; i < gray.length; i++) sum += gray[i];
  const mean = gray.length ? sum / gray.length : 0;
  let quality: FractureScreenQuality = "usable";
  if (image.width < 64 || image.height < 64) quality = "too_small";
  else if (mean < 25) quality = "too_dark";
  else if (mean > 235) quality = "too_bright";

  // Sobel gradient magnitude; strong edges are candidate fracture lines.
  const strong = new Uint8Array(width * height);
  let strongCount = 0;
  const mag = new Float64Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const p = (yy: number, xx: number) => gray[yy * width + xx];
      const gx =
        -p(y - 1, x - 1) - 2 * p(y, x - 1) - p(y + 1, x - 1) +
        p(y - 1, x + 1) + 2 * p(y, x + 1) + p(y + 1, x + 1);
      const gy =
        -p(y - 1, x - 1) - 2 * p(y - 1, x) - p(y - 1, x + 1) +
        p(y + 1, x - 1) + 2 * p(y + 1, x) + p(y + 1, x + 1);
      const m = Math.sqrt(gx * gx + gy * gy) / 4;
      mag[y * width + x] = m;
      if (m > STRONG_EDGE) {
        strong[y * width + x] = 1;
        strongCount++;
      }
    }
  }
  const edgeDensity = gray.length ? strongCount / gray.length : 0;
  if (quality === "usable" && edgeDensity < 0.002) quality = "low_contrast";

  // Dilate the strong-edge mask by one pixel first: a near-diagonal line
  // drifts off the exact 45-degree step every few pixels, and JPEG
  // artefacts break it into short segments. One-pixel dilation bridges
  // those gaps without merging scattered texture into long runs.
  const dilated = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!strong[y * width + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && nx < width && ny >= 0 && ny < height) dilated[ny * width + nx] = 1;
        }
      }
    }
  }
  const edge = dilated;

  // Longest run of strong-edge pixels in any of 4 directions. A fracture
  // line is long and thin; scattered bone texture makes short runs only.
  const directions = [[1, 0], [0, 1], [1, 1], [1, -1]];
  let longestRun = 0;
  let runBox: { x0: number; y0: number; x1: number; y1: number } | null = null;
  for (const [dx, dy] of directions) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!edge[y * width + x]) continue;
        // Only start a run where the previous pixel in this direction is
        // not strong, so each run is counted once.
        const px = x - dx;
        const py = y - dy;
        if (px >= 0 && px < width && py >= 0 && py < height && edge[py * width + px]) continue;
        let len = 0;
        let cx = x;
        let cy = y;
        while (cx >= 0 && cx < width && cy >= 0 && cy < height && edge[cy * width + cx]) {
          len++;
          cx += dx;
          cy += dy;
        }
        if (len > longestRun) {
          longestRun = len;
          runBox = { x0: x, y0: y, x1: cx - dx, y1: cy - dy };
        }
      }
    }
  }

  // Score: how long the longest line is relative to the image, blended
  // with how much of the image is strong edge. A clean bone has short
  // runs and low density; a visible crack has a long run.
  const runScore = Math.min(1, longestRun / (0.45 * Math.min(width, height)));
  const densityScore = Math.min(1, edgeDensity / 0.08);
  const screenScore = Math.round((0.7 * runScore + 0.3 * densityScore) * 1000) / 1000;
  let verdict: FractureScreenVerdict = "no_line_detected";
  if (quality !== "too_small" && screenScore >= 0.55) verdict = "line_detected";
  else if (quality !== "too_small" && screenScore >= 0.35) verdict = "possible_line";

  let boundingBox: FractureScreenResult["boundingBox"] = null;
  if (runBox && longestRun >= 4) {
    boundingBox = {
      x: Math.max(0, runBox.x0 / width),
      y: Math.max(0, runBox.y0 / height),
      width: Math.min(1, (runBox.x1 - runBox.x0 + 1) / width),
      height: Math.min(1, (runBox.y1 - runBox.y0 + 1) / height),
    };
    // A 1-pixel-wide line still needs a visible box: pad the thin axis.
    if (boundingBox.width < 0.02) boundingBox.width = Math.min(1 - boundingBox.x, 0.02);
    if (boundingBox.height < 0.02) boundingBox.height = Math.min(1 - boundingBox.y, 0.02);
  }
  return {
    verdict, screenScore, boundingBox, edgeDensity, longestRun,
    quality, width: image.width, height: image.height,
  };
}

// ---------------------------------------------------------------------------
// Report builder (OrthopaedicInferenceResult shape)
// ---------------------------------------------------------------------------

export function buildFractureAidReport(input: {
  imageSha256: string;
  createdAt: string;
  screen: FractureScreenResult;
  patientLabel?: string;
}): FractureAidReport {
  const { screen } = input;
  const label =
    screen.verdict === "line_detected"
      ? "Fracture line pattern detected by the automatic screen — clinician review required"
      : screen.verdict === "possible_line"
        ? "Possible fracture line — clinician review required"
        : "No fracture line detected by the automatic screen";
  const finding: FractureAidReport["findings"][number] = {
    task: "fracture_detection",
    label,
    confidence: screen.screenScore,
  };
  if (screen.boundingBox) finding.boundingBox = screen.boundingBox;
  return {
    status: screen.verdict === "no_line_detected" ? "completed" : "needs_review",
    modelId: FRACTURE_SCREEN_MODEL_ID,
    modelVersion: FRACTURE_SCREEN_MODEL_VERSION,
    imageSha256: input.imageSha256,
    createdAt: input.createdAt,
    findings: [finding],
    limitations: [
      "Automatic aid only — this is not a medical diagnosis and must be reviewed by a qualified clinician.",
      "The screen looks for long, thin, dark, high-contrast lines in the image. It cannot see hairline, undisplaced or occult fractures, and bone edges, implants, wires, labels and image artefacts can look like lines.",
      "The confidence value is a heuristic image-pattern score, not a diagnostic probability. No sensitivity or specificity has been measured for this screen.",
      "A negative screen does not prove there is no fracture. Clinical examination and the full X-ray still decide.",
      "Screened on the phone from the patient's own image. No image was sent to any server.",
    ],
    clinicianReviewRequired: true,
  };
}

/** Screen one JPEG's bytes end to end. Returns null when the bytes are not
 * a decodable baseline JPEG. */
export function screenJpegBytes(bytes: Uint8Array): FractureScreenResult | null {
  const decoded = decodeBaselineJpeg(bytes);
  if (!decoded) return null;
  return screenFracture(decoded);
}
