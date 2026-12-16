// Minimal pure-JS QR encoder (byte mode, error-correction level M,
// versions 1-5). The app has no QR-generation or SVG library and the
// department QR payloads are short opaque codes, so a small encoder in
// code avoids a new native dependency and an APK rebuild for QR display.
// Returns a square boolean matrix (true = dark module), without quiet zone.

// version -> [ecc codewords per block, number of blocks, alignment centres, remainder bits]
const VERSIONS: Record<number, [number, number, number[], number]> = {
  1: [10, 1, [], 0],
  2: [16, 1, [6, 18], 7],
  3: [26, 1, [6, 22], 7],
  4: [18, 2, [6, 26], 7],
  5: [24, 2, [6, 30], 7],
};

// Galois field tables for Reed-Solomon (primitive polynomial 0x11d).
const EXP = new Array<number>(512).fill(0);
const LOG = new Array<number>(256).fill(0);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
}
function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= gfMul(poly[j], EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly.reverse();
}

function rsRemainder(data: number[], degree: number): number[] {
  const gen = rsGenerator(degree);
  const result = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    for (let i = 0; i < degree; i += 1) {
      result[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return result;
}

function totalCodewords(version: number): number {
  // Data modules / 8 for versions 1-5.
  return [0, 26, 44, 70, 100, 134][version];
}

function dataCodewords(version: number): number {
  const [eccPerBlock, blocks] = VERSIONS[version];
  return totalCodewords(version) - eccPerBlock * blocks;
}

export function qrMatrix(text: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text));
  let version = 0;
  for (let v = 1; v <= 5; v += 1) {
    if (4 + 8 + bytes.length * 8 <= dataCodewords(v) * 8) { version = v; break; }
  }
  if (!version) throw new Error("QR text too long");

  // Bit stream: byte mode, 8-bit length, data, terminator, padding.
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, 8);
  bytes.forEach((b) => push(b, 8));
  const capacity = dataCodewords(version) * 8;
  push(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  }
  for (let pad = 0xec; data.length < dataCodewords(version); pad ^= 0xec ^ 0x11) {
    data.push(pad);
  }

  // Split into blocks, compute ECC, interleave.
  const [eccPerBlock, blockCount, alignment, remainderBits] = VERSIONS[version];
  const shortBlock = Math.floor(data.length / blockCount);
  const blocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < blockCount; i += 1) {
    const size = shortBlock + (i >= blockCount - (data.length % blockCount) && data.length % blockCount !== 0 ? 1 : 0);
    const block = data.slice(offset, offset + size);
    offset += size;
    blocks.push(block);
    eccBlocks.push(rsRemainder(block, eccPerBlock));
  }
  const finalBits: number[] = [];
  const maxBlock = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < maxBlock; i += 1) {
    blocks.forEach((block) => { if (i < block.length) pushFinal(finalBits, block[i]); });
  }
  for (let i = 0; i < eccPerBlock; i += 1) {
    eccBlocks.forEach((block) => pushFinal(finalBits, block[i]));
  }
  for (let i = 0; i < remainderBits; i += 1) finalBits.push(0);

  return drawMatrix(version, finalBits, alignment);
}

function pushFinal(bits: number[], byte: number) {
  for (let i = 7; i >= 0; i -= 1) bits.push((byte >>> i) & 1);
}

const MASK: number = 2; // fixed mask; format information declares it, any mask is valid

function maskBit(row: number, col: number): boolean {
  switch (MASK) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    default: return false;
  }
}

function drawMatrix(version: number, dataBits: number[], alignment: number[]): boolean[][] {
  const size = version * 4 + 17;
  const modules: (boolean | null)[][] = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null));
  const set = (row: number, col: number, dark: boolean) => {
    if (row >= 0 && row < size && col >= 0 && col < size) modules[row][col] = dark;
  };

  // Finder patterns with separators.
  const finder = (top: number, left: number) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const dark = (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
          (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        set(top + r, left + c, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // Alignment patterns.
  for (const row of alignment) {
    for (const col of alignment) {
      if (modules[row][col] !== null) continue;
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) {
          set(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
        }
      }
    }
  }

  // Timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    if (modules[6][i] === null) modules[6][i] = i % 2 === 0;
    if (modules[i][6] === null) modules[i][6] = i % 2 === 0;
  }

  // Reserve format information areas and the dark module.
  for (let i = 0; i < 9; i += 1) {
    if (modules[8][i] === null) modules[8][i] = false;
    if (modules[i][8] === null) modules[i][8] = false;
  }
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = false;
    modules[size - 1 - i][8] = false;
  }
  modules[size - 8][8] = true;

  // Place data bits in the standard zigzag, applying the mask.
  let bitIndex = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i += 1) {
      const row = upward ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (modules[row][c] !== null) continue;
        let dark = bitIndex < dataBits.length ? dataBits[bitIndex] === 1 : false;
        bitIndex += 1;
        if (maskBit(row, c)) dark = !dark;
        modules[row][c] = dark;
      }
    }
    upward = !upward;
  }

  // Format information: ECC level M indicator bits are 00.
  const formatData = (0b00 << 3) | MASK;
  let remainder = formatData;
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ (((remainder >>> 9) & 1) * 0x537);
  }
  const formatBits = ((formatData << 10) | (remainder & 0x3ff)) ^ 0x5412;
  const bit = (i: number) => ((formatBits >>> i) & 1) === 1;
  // First copy around the top-left finder.
  const firstCopy: [number, number][] = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  firstCopy.forEach(([row, col], i) => { modules[row][col] = bit(14 - i); });
  // Second copy split along the other finders.
  for (let i = 0; i < 7; i += 1) modules[size - 1 - i][8] = bit(14 - i);
  for (let i = 0; i < 8; i += 1) modules[8][size - 8 + i] = bit(7 - i);
  modules[size - 8][8] = true;

  return modules.map((row) => row.map((cell) => cell === true));
}
