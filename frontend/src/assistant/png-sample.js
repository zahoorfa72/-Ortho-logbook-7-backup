// 1.7.8: Android face-vitals snapshot sampling.
// Installed APK #110 native PreviewView is black (SurfaceView in RN
// modal) and build #111 was never run, so the visible preview is now
// expo-camera CameraView (already in the installed APK) and pulse /
// detection data comes from small snapshot PNGs decoded here in JS.
// Frames are processed in memory only — nothing is stored anywhere.
// Pure JS (no native dep) so it ships by OTA and is guard-testable.

// ---- base64 ----
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64REV = {};
for (let i = 0; i < B64.length; i++) B64REV[B64[i]] = i;
export function base64ToBytes(b64) {
  const clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, "");
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64REV[clean[i]], b = B64REV[clean[i + 1]];
    const c = clean[i + 2] === "=" ? 0 : B64REV[clean[i + 2]];
    const d = clean[i + 3] === "=" ? 0 : B64REV[clean[i + 3]];
    out.push((a << 2) | (b >> 4));
    if (clean[i + 2] !== "=") out.push(((b & 15) << 4) | (c >> 2));
    if (clean[i + 3] !== "=") out.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(out);
}

// ---- DEFLATE inflate (RFC 1951) ----
class BitReader {
  constructor(bytes, pos) { this.b = bytes; this.pos = pos; this.bit = 0; }
  bits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.b[this.pos];
      if (byte === undefined) throw new Error("inflate: truncated");
      v |= ((byte >> this.bit) & 1) << i;
      if (++this.bit === 8) { this.bit = 0; this.pos++; }
    }
    return v;
  }
  align() { if (this.bit) { this.bit = 0; this.pos++; } }
}
function huffman(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const table = new Map();
  lengths.forEach((len, sym) => {
    if (len) table.set(len + ":" + nextCode[len]++, sym);
  });
  return { table, maxBits };
}
function decodeSymbol(reader, huff) {
  let code = 0;
  for (let len = 1; len <= huff.maxBits; len++) {
    code = (code << 1) | reader.bits(1);
    const sym = huff.table.get(len + ":" + code);
    if (sym !== undefined) return sym;
  }
  throw new Error("inflate: bad code");
}
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
export function inflate(bytes, startPos = 0) {
  const reader = new BitReader(bytes, startPos);
  const out = [];
  for (;;) {
    const bfinal = reader.bits(1);
    const btype = reader.bits(2);
    if (btype === 0) {
      reader.align();
      const len = bytes[reader.pos] | (bytes[reader.pos + 1] << 8);
      reader.pos += 4; // LEN + NLEN
      for (let i = 0; i < len; i++) out.push(bytes[reader.pos++]);
    } else {
      let litHuff, distHuff;
      if (btype === 1) {
        const lit = [...Array(144).fill(8), ...Array(112).fill(9),
                     ...Array(24).fill(7), ...Array(8).fill(8)];
        litHuff = huffman(lit);
        distHuff = huffman(Array(32).fill(5));
      } else if (btype === 2) {
        const hlit = reader.bits(5) + 257;
        const hdist = reader.bits(5) + 1;
        const hclen = reader.bits(4) + 4;
        const order = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
        const codeLens = Array(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLens[order[i]] = reader.bits(3);
        const codeHuff = huffman(codeLens);
        const lengths = [];
        while (lengths.length < hlit + hdist) {
          const sym = decodeSymbol(reader, codeHuff);
          if (sym < 16) lengths.push(sym);
          else if (sym === 16) {
            const prev = lengths[lengths.length - 1];
            const rep = 3 + reader.bits(2);
            for (let i = 0; i < rep; i++) lengths.push(prev);
          } else if (sym === 17) {
            const rep = 3 + reader.bits(3);
            for (let i = 0; i < rep; i++) lengths.push(0);
          } else {
            const rep = 11 + reader.bits(7);
            for (let i = 0; i < rep; i++) lengths.push(0);
          }
        }
        litHuff = huffman(lengths.slice(0, hlit));
        distHuff = huffman(lengths.slice(hlit));
      } else throw new Error("inflate: bad btype");
      for (;;) {
        const sym = decodeSymbol(reader, litHuff);
        if (sym < 256) out.push(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          const length = LEN_BASE[li] + reader.bits(LEN_EXTRA[li]);
          const dsym = decodeSymbol(reader, distHuff);
          const dist = DIST_BASE[dsym] + reader.bits(DIST_EXTRA[dsym]);
          let from = out.length - dist;
          if (from < 0) throw new Error("inflate: bad distance");
          for (let i = 0; i < length; i++) out.push(out[from++]);
        }
      }
    }
    if (bfinal) break;
  }
  return new Uint8Array(out);
}

// ---- PNG decode (8/16-bit, non-interlaced; Android Bitmap PNG) ----
export function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error("not png");
  let pos = 8, width = 0, height = 0, bitDepth = 8, colorType = 6, interlace = 0;
  let palette = null;
  const idat = [];
  const u32 = (p) => (bytes[p] * 16777216) + (bytes[p + 1] << 16) + (bytes[p + 2] << 8) + bytes[p + 3];
  while (pos < bytes.length) {
    const len = u32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = pos + 8;
    if (type === "IHDR") {
      width = u32(data); height = u32(data + 4);
      bitDepth = bytes[data + 8]; colorType = bytes[data + 9];
      interlace = bytes[data + 12];
    } else if (type === "PLTE") palette = bytes.slice(data, data + len);
    else if (type === "IDAT") idat.push(bytes.slice(data, data + len));
    else if (type === "IEND") break;
    pos = data + len + 4; // skip CRC
  }
  if (!width || !height) throw new Error("png: no IHDR");
  if (interlace) throw new Error("png: interlaced unsupported");
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error("png: bit depth " + bitDepth);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error("png: color type " + colorType);
  const zlib = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let zp = 0;
  for (const c of idat) { zlib.set(c, zp); zp += c.length; }
  // zlib header 2 bytes, then raw DEFLATE; adler32 trailer ignored.
  const raw = inflate(zlib, 2);
  const bytesPerPixel = channels * (bitDepth / 8);
  const rowBytes = width * bytesPerPixel;
  const px = new Uint8Array(width * height * 4);
  let rp = 0;
  const prevRow = new Uint8Array(rowBytes);
  const curRow = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    for (let i = 0; i < rowBytes; i++) {
      const v = raw[rp++];
      const a = i >= bytesPerPixel ? curRow[i - bytesPerPixel] : 0;
      const b = prevRow[i];
      const c = i >= bytesPerPixel ? prevRow[i - bytesPerPixel] : 0;
      let recon;
      if (filter === 0) recon = v;
      else if (filter === 1) recon = v + a;
      else if (filter === 2) recon = v + b;
      else if (filter === 3) recon = v + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        recon = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new Error("png: filter " + filter);
      curRow[i] = recon & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const si = x * bytesPerPixel, di = (y * width + x) * 4;
      const step = bitDepth / 8;
      if (colorType === 6) { px[di] = curRow[si]; px[di + 1] = curRow[si + step]; px[di + 2] = curRow[si + 2 * step]; px[di + 3] = curRow[si + 3 * step]; }
      else if (colorType === 2) { px[di] = curRow[si]; px[di + 1] = curRow[si + step]; px[di + 2] = curRow[si + 2 * step]; px[di + 3] = 255; }
      else if (colorType === 0) { px[di] = px[di + 1] = px[di + 2] = curRow[si]; px[di + 3] = 255; }
      else if (colorType === 4) { px[di] = px[di + 1] = px[di + 2] = curRow[si]; px[di + 3] = curRow[si + step]; }
      else if (colorType === 3) {
        const pi = curRow[si] * 3;
        px[di] = palette ? palette[pi] : 0;
        px[di + 1] = palette ? palette[pi + 1] : 0;
        px[di + 2] = palette ? palette[pi + 2] : 0;
        px[di + 3] = 255;
      }
    }
    prevRow.set(curRow);
  }
  return { width, height, rgba: px };
}

// ---- sample from decoded snapshot (mirrors web canvas pipeline) ----
// mirror=true for front camera so faceCx matches the mirrored preview.
export function sampleFromRgba(img, prev, mirror) {
  const { width: w, height: h, rgba } = img;
  const at = (nx, ny) => {
    const x = Math.min(w - 1, Math.max(0, Math.floor((mirror ? 1 - nx : nx) * w)));
    const y = Math.min(h - 1, Math.max(0, Math.floor(ny * h)));
    const i = (y * w + x) * 4;
    return [rgba[i], rgba[i + 1], rgba[i + 2]];
  };
  const zone = (x0, x1, y0, y1) => {
    let g = 0, bright = 0, dark = 0, n = 0;
    for (let ny = y0; ny < y1; ny += 0.02) for (let nx = x0; nx < x1; nx += 0.02) {
      const [r, gg, b] = at(nx, ny);
      const br = (r + gg + b) / 3;
      g += gg; bright += br; if (br < 70) dark++; n++;
    }
    return { green: g / n, brightness: bright / n, darkRatio: dark / n };
  };
  const forehead = zone(0.35, 0.65, 0.15, 0.37);
  const eyes = zone(0.30, 0.70, 0.40, 0.52);
  const mouth = zone(0.40, 0.60, 0.70, 0.82);
  const brow = zone(0.325, 0.675, 0.33, 0.42);
  const cur = [forehead.brightness, eyes.brightness, mouth.brightness];
  const motion = prev
    ? Math.abs(cur[0] - prev[0]) + Math.abs(cur[1] - prev[1]) + Math.abs(cur[2] - prev[2])
    : 0;
  let sx = 0, sy = 0, sn = 0, minX = 1, maxX = 0, minY = 1, maxY = 0, ovalSkin = 0, ovalN = 0;
  for (let ny = 0.04; ny < 0.97; ny += 0.02) for (let nx = 0.03; nx < 0.98; nx += 0.02) {
    const [r, g, b] = at(nx, ny);
    const skin = r > 60 && r > g && g >= b - 12 && r - b > 18 && r - g > 8 && r < 252;
    const dxo = (nx - 0.5) / 0.21, dyo = (ny - 0.5) / 0.43;
    if (dxo * dxo + dyo * dyo <= 1) { ovalN++; if (skin) ovalSkin++; }
    if (skin) {
      sx += nx; sy += ny; sn++;
      if (nx < minX) minX = nx; if (nx > maxX) maxX = nx;
      if (ny < minY) minY = ny; if (ny > maxY) maxY = ny;
    }
  }
  const hasFace = sn >= 25;
  return {
    sample: {
      green: forehead.green, brightness: forehead.brightness, motion,
      eyeDark: eyes.darkRatio, mouthDark: mouth.darkRatio, browDark: brow.darkRatio,
      faceCx: hasFace ? sx / sn : -1,
      faceCy: hasFace ? sy / sn : -1,
      faceW: hasFace ? maxX - minX : 0,
      faceH: hasFace ? maxY - minY : 0,
      skinRatio: ovalN ? ovalSkin / ovalN : 0,
      eyeOpen: -1, mouthOpen: -1, landmark: false,
    },
    prev: cur,
  };
}
export function sampleFromPngBase64(b64, prev, mirror) {
  return sampleFromRgba(decodePng(base64ToBytes(b64)), prev, mirror);
}
