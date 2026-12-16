// Pure-JS baseline-JPEG luminance decoder (no dependencies).
// Extracted from the removed Orthopaedic Intelligence fracture screen:
// the patient PDF stamp detection still needs to read page pixels
// on-device to avoid re-stamping name/border/background.

export type DecodedGrayImage = {
  width: number;
  height: number;
  /** Luminance plane, one byte per pixel, row-major. */
  gray: Uint8Array;
};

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
