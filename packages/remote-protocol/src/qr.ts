/**
 * Self-contained ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level L, Versions 1–12).
 *
 * Generates scannable SVG QR codes locally in memory so pairing URLs and `#pk=<publicKey>` fragments
 * are never sent to any external QR rendering service.
 */
import { utf8Encode } from './base64url.ts';

// Version 1..12 EC-L table: [totalCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCwGroup1, numBlocksGroup2, dataCwGroup2]
const VERSION_L_SPECS: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [0, 0, 0, 0, 0, 0],
  [26, 7, 1, 19, 0, 0],     // V1: 17 bytes
  [44, 10, 1, 34, 0, 0],    // V2: 32 bytes
  [70, 15, 1, 55, 0, 0],    // V3: 53 bytes
  [100, 20, 1, 80, 0, 0],   // V4: 78 bytes
  [134, 26, 1, 108, 0, 0],  // V5: 106 bytes
  [172, 18, 2, 68, 0, 0],   // V6: 134 bytes
  [196, 20, 2, 78, 0, 0],   // V7: 154 bytes
  [242, 24, 2, 97, 0, 0],   // V8: 192 bytes
  [292, 30, 2, 116, 0, 0],  // V9: 230 bytes
  [346, 18, 2, 68, 2, 69],  // V10: 271 bytes
  [404, 20, 4, 81, 0, 0],   // V11: 321 bytes
  [466, 24, 2, 92, 2, 93],  // V12: 367 bytes
];

const ALIGNMENT_POSITIONS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
];

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j]!, root) ^ (j + 1 < degree ? result[j + 1]! : 0);
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ result[0]!;
    result.copyWithin(0, 1);
    result[divisor.length - 1] = 0;
    for (let j = 0; j < divisor.length; j++) {
      result[j] = result[j]! ^ gfMul(divisor[j]!, factor);
    }
  }
  return result;
}

export interface QrMatrix {
  readonly size: number;
  get(row: number, col: number): boolean;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const payload = utf8Encode(text);
  let version = 0;
  for (let v = 1; v <= 12; v++) {
    const spec = VERSION_L_SPECS[v]!;
    const dataCw = spec[2] * spec[3] + spec[4] * spec[5];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + payload.length * 8 <= dataCw * 8) {
      version = v;
      break;
    }
  }
  if (version === 0) throw new Error('QR payload exceeds supported length (367 bytes)');

  const spec = VERSION_L_SPECS[version]!;
  const [, ecCw, g1Blocks, g1Data, g2Blocks, g2Data] = spec;
  const totalDataCw = g1Blocks * g1Data + g2Blocks * g2Data;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Mode 0100 (Byte)
  pushBits(0b0100, 4);
  pushBits(payload.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < payload.length; i++) pushBits(payload[i]!, 8);
  const capacityBits = totalDataCw * 8;
  pushBits(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(totalDataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!;
    dataWords[byteIdx++] = b;
  }
  let padToggle = true;
  while (byteIdx < totalDataCw) {
    dataWords[byteIdx++] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }

  // Split into RS blocks and interleave
  const divisor = rsDivisor(ecCw);
  const blocks: Array<{ data: Uint8Array; ec: Uint8Array }> = [];
  let cursor = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const slice = dataWords.subarray(cursor, cursor + g1Data);
    cursor += g1Data;
    blocks.push({ data: slice, ec: rsRemainder(slice, divisor) });
  }
  for (let i = 0; i < g2Blocks; i++) {
    const slice = dataWords.subarray(cursor, cursor + g2Data);
    cursor += g2Data;
    blocks.push({ data: slice, ec: rsRemainder(slice, divisor) });
  }

  const allCodewords: number[] = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of blocks) {
      if (i < blk.data.length) allCodewords.push(blk.data[i]!);
    }
  }
  for (let i = 0; i < ecCw; i++) {
    for (const blk of blocks) allCodewords.push(blk.ec[i]!);
  }

  const size = version * 4 + 17;
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const setFunc = (r: number, c: number, dark: boolean) => {
    modules[r * size + c] = dark ? 1 : 0;
    isFunc[r * size + c] = 1;
  };

  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  const align = ALIGNMENT_POSITIONS[version]!;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      const cr = align[i]!;
      const cc = align[j]!;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format bits + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const verBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((verBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // Place data bits upward/downward zigzag
  let bitIdx = 0;
  const totalBits = allCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!isFunc[r * size + c] && bitIdx < totalBits) {
          const cw = allCodewords[bitIdx >>> 3]!;
          modules[r * size + c] = ((cw >>> (7 - (bitIdx & 7))) & 1);
          bitIdx++;
        }
      }
    }
  }

  const writeFormatBits = (grid: Uint8Array, mask: number) => {
    // EC Level L format indicator = 01
    const data = (0b01 << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits15 = ((data << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((bits15 >>> i) & 1);

    for (let i = 0; i <= 5; i++) grid[i * size + 8] = bit(i);
    grid[7 * size + 8] = bit(6);
    grid[8 * size + 8] = bit(7);
    grid[8 * size + 7] = bit(8);
    for (let i = 9; i < 15; i++) grid[8 * size + (14 - i)] = bit(i);

    for (let i = 0; i < 8; i++) grid[8 * size + (size - 1 - i)] = bit(i);
    for (let i = 8; i < 15; i++) grid[(size - 15 + i) * size + 8] = bit(i);
    grid[(size - 8) * size + 8] = 1;
  };

  const maskFn = (mask: number, r: number, c: number): boolean => {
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
  };

  const penalty = (grid: Uint8Array): number => {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let runColor = grid[r * size]!;
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        const cur = grid[r * size + c]!;
        if (cur === runColor) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else {
          runColor = cur;
          runLen = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let runColor = grid[c]!;
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        const cur = grid[r * size + c]!;
        if (cur === runColor) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else {
          runColor = cur;
          runLen = 1;
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r * size + c]!;
        if (v === grid[r * size + c + 1] && v === grid[(r + 1) * size + c] && v === grid[(r + 1) * size + c + 1]) {
          score += 3;
        }
      }
    }
    return score;
  };

  let bestGrid = modules;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(modules);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r * size + c] && maskFn(mask, r, c)) {
          candidate[r * size + c] = candidate[r * size + c]! ^ 1;
        }
      }
    }
    writeFormatBits(candidate, mask);
    const p = penalty(candidate);
    if (p < bestScore) {
      bestScore = p;
      bestGrid = candidate;
    }
  }

  return {
    size,
    get: (row, col) => Boolean(bestGrid[row * size + col]),
  };
}

export function renderQrSvg(text: string, margin = 2): string {
  const qr = encodeQrMatrix(text);
  const viewSize = qr.size + margin * 2;
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.get(r, c)) parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img"><rect width="100%" height="100%" fill="#ffffff"/><path d="${parts.join('')}" fill="#0f172a"/></svg>`;
}
