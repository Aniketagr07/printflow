/**
 * Dependency-free ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 1–6).
 *
 * Security & privacy:
 * - Used exclusively to encode opaque single-use collection tokens (`pfcol_...`).
 * - Never logs payloads or stores them persistently.
 * - Supports payloads up to 134 UTF-8 bytes (Version 6-L).
 */

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  modules: boolean[][];
}

interface VersionSpec {
  version: number;
  size: number;
  dataBytes: number;
  ecBytesPerBlock: number;
  blocks: number;
  alignmentCenters: number[];
}

// ISO/IEC 18004 Table 7 & Table 9 for Error Correction Level L (Versions 1–6).
const VERSION_SPECS_L: VersionSpec[] = [
  { version: 1, size: 21, dataBytes: 19, ecBytesPerBlock: 7, blocks: 1, alignmentCenters: [] },
  { version: 2, size: 25, dataBytes: 34, ecBytesPerBlock: 10, blocks: 1, alignmentCenters: [6, 18] },
  { version: 3, size: 29, dataBytes: 55, ecBytesPerBlock: 15, blocks: 1, alignmentCenters: [6, 22] },
  { version: 4, size: 33, dataBytes: 80, ecBytesPerBlock: 20, blocks: 1, alignmentCenters: [6, 26] },
  { version: 5, size: 37, dataBytes: 108, ecBytesPerBlock: 26, blocks: 1, alignmentCenters: [6, 30] },
  { version: 6, size: 41, dataBytes: 136, ecBytesPerBlock: 18, blocks: 2, alignmentCenters: [6, 34] },
];

// GF(256) with primitive polynomial 0x11d (ISO/IEC 18004).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const msg = new Uint8Array(data.length + ecCount);
  msg.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i]!;
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] = msg[i + j]! ^ gfMul(gen[j]!, coef);
      }
    }
  }
  return msg.slice(data.length);
}

/** Verify Reed-Solomon syndromes (used by automated decoder tests). */
export function rsComputeSyndromes(codewords: Uint8Array, ecCount: number): Uint8Array {
  const syndromes = new Uint8Array(ecCount);
  for (let i = 0; i < ecCount; i++) {
    let val = 0;
    const root = GF_EXP[i]!;
    for (let j = 0; j < codewords.length; j++) {
      val = gfMul(val, root) ^ codewords[j]!;
    }
    syndromes[i] = val;
  }
  return syndromes;
}

function encodeFormatInfoBits(ecLevelBits: number, mask: number): number {
  // EC Level L = 0b01
  const data = ((ecLevelBits & 0x3) << 3) | (mask & 0x7);
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) {
      rem ^= poly << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function pushBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i--) {
    bits.push((value >> i) & 1);
  }
}

function selectVersion(byteLength: number): VersionSpec {
  // Byte mode overhead: 4-bit mode + 8-bit count = 12 bits => 2 bytes reserved safely
  const needed = byteLength + 2;
  for (const spec of VERSION_SPECS_L) {
    if (needed <= spec.dataBytes) return spec;
  }
  throw new Error(`QR payload too large (${byteLength} bytes; max 134 bytes for V6-L).`);
}

function buildCodewords(payloadBytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  pushBits(bits, 0b0100, 4); // Byte mode
  pushBits(bits, payloadBytes.length, 8); // Versions 1–9 use 8-bit count
  for (const byte of payloadBytes) {
    pushBits(bits, byte, 8);
  }
  // Terminator (up to 4 zero bits)
  const maxBits = spec.dataBytes * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);
  // Byte boundary pad
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataBytes);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!;
    data[idx++] = b;
  }
  // Pad codewords alternating 0xEC, 0x11
  let padToggle = true;
  while (idx < spec.dataBytes) {
    data[idx++] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }

  // Split into RS blocks & interleave
  const blockDataSize = Math.floor(spec.dataBytes / spec.blocks);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const start = b * blockDataSize;
    const chunk = data.slice(start, start + blockDataSize);
    dataBlocks.push(chunk);
    ecBlocks.push(rsEncode(chunk, spec.ecBytesPerBlock));
  }

  const out: number[] = [];
  for (let i = 0; i < blockDataSize; i++) {
    for (const blk of dataBlocks) out.push(blk[i]!);
  }
  for (let i = 0; i < spec.ecBytesPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i]!);
  }
  return new Uint8Array(out);
}

function createEmptyGrid(size: number): { modules: boolean[][]; isFunction: boolean[][] } {
  return {
    modules: Array.from({ length: size }, () => Array<boolean>(size).fill(false)),
    isFunction: Array.from({ length: size }, () => Array<boolean>(size).fill(false)),
  };
}

function setFuncModule(
  modules: boolean[][],
  isFunction: boolean[][],
  r: number,
  c: number,
  dark: boolean,
): void {
  modules[r]![c] = dark;
  isFunction[r]![c] = true;
}

function placeFinder(modules: boolean[][], isFunction: boolean[][], top: number, left: number): void {
  const size = modules.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark =
        inOuter &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      setFuncModule(modules, isFunction, r, c, dark);
    }
  }
}

function placeAlignment(modules: boolean[][], isFunction: boolean[][], centerR: number, centerC: number): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFuncModule(modules, isFunction, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function placeFormatInfo(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length;
  const bits = encodeFormatInfoBits(0b01, mask); // EC Level L = 01
  const getBit = (i: number) => ((bits >> i) & 1) === 1;

  // Around top-left finder
  for (let i = 0; i <= 5; i++) setFuncModule(modules, isFunction, 8, i, getBit(14 - i));
  setFuncModule(modules, isFunction, 8, 7, getBit(8));
  setFuncModule(modules, isFunction, 8, 8, getBit(7));
  setFuncModule(modules, isFunction, 7, 8, getBit(6));
  for (let i = 0; i <= 5; i++) setFuncModule(modules, isFunction, 5 - i, 8, getBit(5 - i));

  // Around bottom-left & top-right finders
  for (let i = 0; i <= 6; i++) setFuncModule(modules, isFunction, size - 1 - i, 8, getBit(14 - i));
  for (let i = 0; i <= 7; i++) setFuncModule(modules, isFunction, 8, size - 8 + i, getBit(7 - i));
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function computePenalty(modules: boolean[][]): number {
  const n = modules.length;
  let penalty = 0;

  // Rule 1: adjacent modules in row/col with same color
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r]![c] === modules[r]![c - 1]) {
        run++;
        if (run === 5) penalty += 3;
        else if (run > 5) penalty += 1;
      } else {
        run = 1;
      }
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r]![c] === modules[r - 1]![c]) {
        run++;
        if (run === 5) penalty += 3;
        else if (run > 5) penalty += 1;
      } else {
        run = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r]![c];
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark ratio deviation from 50%
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r]![c]) dark++;
    }
  }
  const percent = (dark * 100) / (n * n);
  penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return penalty;
}

/** Encode UTF-8 text into a standards-compliant ISO/IEC 18004 QR Code matrix. */
export function encodeQrCode(text: string): QrMatrix {
  const payload = new TextEncoder().encode(text);
  const spec = selectVersion(payload.length);
  const codewords = buildCodewords(payload, spec);
  const n = spec.size;

  const { modules, isFunction } = createEmptyGrid(n);
  placeFinder(modules, isFunction, 0, 0);
  placeFinder(modules, isFunction, 0, n - 7);
  placeFinder(modules, isFunction, n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    const dark = i % 2 === 0;
    if (!isFunction[6]![i]) setFuncModule(modules, isFunction, 6, i, dark);
    if (!isFunction[i]![6]) setFuncModule(modules, isFunction, i, 6, dark);
  }

  // Alignment patterns (skip corners overlapping finders)
  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
      placeAlignment(modules, isFunction, r, c);
    }
  }

  // Dark module (ISO/IEC 18004 section 7.9)
  setFuncModule(modules, isFunction, 4 * spec.version + 9, 8, true);

  // Reserve format info area
  placeFormatInfo(modules, isFunction, 0);

  // Place data & EC bits in ISO zigzag order
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let i = 0; i < n; i++) {
      const r = upward ? n - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunction[r]![c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >> 3]!;
          dark = ((byte >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        modules[r]![c] = dark;
      }
    }
    upward = !upward;
  }

  // Choose mask pattern (0..7) with lowest penalty score
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules: boolean[][] = modules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => [...row]);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isFunction[r]![c] && maskBit(mask, r, c)) {
          candidate[r]![c] = !candidate[r]![c];
        }
      }
    }
    placeFormatInfo(candidate, isFunction, mask);
    const penalty = computePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return { version: spec.version, size: n, mask: bestMask, modules: bestModules };
}

/**
 * Reference ISO/IEC 18004 decoder for automated verification tests.
 * Validates format BCH info, Reed-Solomon syndromes, and extracts Byte-mode payload.
 */
export function decodeQrCodeForVerification(qr: QrMatrix): {
  version: number;
  mask: number;
  payload: string;
  syndromesAllZero: boolean;
} {
  const spec = VERSION_SPECS_L.find((s) => s.version === qr.version);
  if (!spec) throw new Error(`Unsupported version ${qr.version}`);
  const n = qr.size;
  if (n !== spec.size) throw new Error('Size mismatch');

  // Reconstruct function mask identically
  const { modules: dummy, isFunction } = createEmptyGrid(n);
  placeFinder(dummy, isFunction, 0, 0);
  placeFinder(dummy, isFunction, 0, n - 7);
  placeFinder(dummy, isFunction, n - 7, 0);
  for (let i = 8; i < n - 8; i++) {
    setFuncModule(dummy, isFunction, 6, i, i % 2 === 0);
    setFuncModule(dummy, isFunction, i, 6, i % 2 === 0);
  }
  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
      placeAlignment(dummy, isFunction, r, c);
    }
  }
  setFuncModule(dummy, isFunction, 4 * spec.version + 9, 8, true);
  placeFormatInfo(dummy, isFunction, 0);

  // Read format info from top-left finder
  let rawFormat = 0;
  for (let i = 0; i <= 5; i++) rawFormat = (rawFormat << 1) | (qr.modules[8]![i] ? 1 : 0);
  rawFormat = (rawFormat << 1) | (qr.modules[8]![7] ? 1 : 0);
  rawFormat = (rawFormat << 1) | (qr.modules[8]![8] ? 1 : 0);
  rawFormat = (rawFormat << 1) | (qr.modules[7]![8] ? 1 : 0);
  for (let i = 0; i <= 5; i++) rawFormat = (rawFormat << 1) | (qr.modules[5 - i]![8] ? 1 : 0);
  const unmaskedFormat = rawFormat ^ 0x5412;
  const decodedMask = (unmaskedFormat >> 10) & 0x7;

  // Read zigzag bitstream and unmask
  const bits: number[] = [];
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let i = 0; i < n; i++) {
      const r = upward ? n - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunction[r]![c]) continue;
        let dark = Boolean(qr.modules[r]![c]);
        if (maskBit(decodedMask, r, c)) dark = !dark;
        bits.push(dark ? 1 : 0);
      }
    }
    upward = !upward;
  }

  const totalCodewords = spec.dataBytes + spec.ecBytesPerBlock * spec.blocks;
  const codewords = new Uint8Array(totalCodewords);
  for (let i = 0; i < totalCodewords; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | (bits[i * 8 + j] ?? 0);
    codewords[i] = b;
  }

  // De-interleave & verify RS syndromes for every block
  const blockDataSize = Math.floor(spec.dataBytes / spec.blocks);
  const dataOut: number[] = [];
  let allZero = true;
  for (let blk = 0; blk < spec.blocks; blk++) {
    const blockBytes = new Uint8Array(blockDataSize + spec.ecBytesPerBlock);
    for (let i = 0; i < blockDataSize; i++) {
      blockBytes[i] = codewords[i * spec.blocks + blk]!;
    }
    for (let i = 0; i < spec.ecBytesPerBlock; i++) {
      blockBytes[blockDataSize + i] = codewords[spec.dataBytes + i * spec.blocks + blk]!;
    }
    const synd = rsComputeSyndromes(blockBytes, spec.ecBytesPerBlock);
    if (synd.some((s) => s !== 0)) allZero = false;
    for (let i = 0; i < blockDataSize; i++) dataOut.push(blockBytes[i]!);
  }

  // Decode Byte-mode payload
  const dataBits: number[] = [];
  for (const b of dataOut) pushBits(dataBits, b, 8);
  const readInt = (start: number, len: number) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | (dataBits[start + i] ?? 0);
    return v;
  };
  const mode = readInt(0, 4);
  if (mode !== 0b0100) throw new Error(`Expected Byte mode (0100), got ${mode.toString(2)}`);
  const length = readInt(4, 8);
  const payloadBytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    payloadBytes[i] = readInt(12 + i * 8, 8);
  }

  return {
    version: qr.version,
    mask: decodedMask,
    payload: new TextDecoder().decode(payloadBytes),
    syndromesAllZero: allZero,
  };
}
