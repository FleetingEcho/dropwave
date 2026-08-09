/**
 * 极简 QR 编码器 —— 字节模式 + 纠错等级 M,版本 1..10。
 *
 * 为什么自己写:整个前端要被 rust-embed 打进单二进制离线运行,
 * 不能引 CDN,也不想为一张房间码二维码再加一个 npm 依赖。
 * 房间链接约 30–50 字节,版本 3–4 就够,10 版封顶留足余量。
 *
 * 参考 ISO/IEC 18004。只实现本场景需要的路径。
 */

export interface QrMatrix {
  /** 边长(模块数),不含静区 */
  size: number;
  /** 行优先,size*size 个模块,true = 深色 */
  modules: boolean[];
}

// ─────────────────────────── GF(256) ───────────────────────────

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a]! + LOG[b]!]!;
}

/** 生成多项式(次数 = 纠错码字数) */
function generatorPoly(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ gfMul(poly[j]!, EXP[i]!);
      next[j + 1] = next[j + 1]! ^ poly[j]!;
    }
    poly = next;
  }
  return poly;
}

function reedSolomon(data: number[], ecCount: number): number[] {
  const gen = generatorPoly(ecCount);
  const remainder = new Array<number>(ecCount).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0]!;
    remainder.shift();
    remainder.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i += 1) {
        remainder[i] = remainder[i]! ^ gfMul(gen[i + 1]!, factor);
      }
    }
  }
  return remainder;
}

// ─────────────────────────── 版本表(纠错等级 M) ───────────────────────────

interface BlockSpec {
  /** 每块纠错码字数 */
  ec: number;
  /** 组 1:块数 / 每块数据码字 */
  g1: number;
  d1: number;
  /** 组 2(可能为 0) */
  g2: number;
  d2: number;
}

const EC_M: readonly BlockSpec[] = [
  { ec: 10, g1: 1, d1: 16, g2: 0, d2: 0 }, // v1
  { ec: 16, g1: 1, d1: 28, g2: 0, d2: 0 },
  { ec: 26, g1: 1, d1: 44, g2: 0, d2: 0 },
  { ec: 18, g1: 2, d1: 32, g2: 0, d2: 0 },
  { ec: 24, g1: 2, d1: 43, g2: 0, d2: 0 },
  { ec: 16, g1: 4, d1: 27, g2: 0, d2: 0 },
  { ec: 18, g1: 4, d1: 31, g2: 0, d2: 0 },
  { ec: 22, g1: 2, d1: 38, g2: 2, d2: 39 },
  { ec: 22, g1: 3, d1: 36, g2: 2, d2: 37 },
  { ec: 26, g1: 4, d1: 43, g2: 1, d2: 44 }, // v10
];

/** 各版本对齐图形中心坐标 */
const ALIGN_CENTERS: readonly (readonly number[])[] = [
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
];

function specOf(version: number): BlockSpec {
  const spec = EC_M[version - 1];
  if (!spec) throw new Error(`不支持的 QR 版本:${version}`);
  return spec;
}

function dataCodewords(version: number): number {
  const s = specOf(version);
  return s.g1 * s.d1 + s.g2 * s.d2;
}

// ─────────────────────────── 位流 ───────────────────────────

class BitBuffer {
  bits: number[] = [];
  push(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i -= 1) this.bits.push((value >>> i) & 1);
  }
}

function charCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function chooseVersion(byteLength: number): number {
  for (let v = 1; v <= EC_M.length; v += 1) {
    const capacityBits = dataCodewords(v) * 8;
    if (4 + charCountBits(v) + byteLength * 8 <= capacityBits) return v;
  }
  throw new Error("内容超出二维码容量上限");
}

function buildCodewords(bytes: Uint8Array, version: number): number[] {
  const buf = new BitBuffer();
  buf.push(0b0100, 4); // 字节模式
  buf.push(bytes.length, charCountBits(version));
  for (const b of bytes) buf.push(b, 8);

  const capacityBits = dataCodewords(version) * 8;
  const terminator = Math.min(4, capacityBits - buf.bits.length);
  buf.push(0, terminator);
  while (buf.bits.length % 8 !== 0) buf.bits.push(0);

  const words: number[] = [];
  for (let i = 0; i < buf.bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | buf.bits[i + j]!;
    words.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let p = 0;
  while (words.length < dataCodewords(version)) {
    words.push(padBytes[p % 2]!);
    p += 1;
  }
  return words;
}

/** 分块 → 各自纠错 → 交织 */
function interleave(words: number[], version: number): number[] {
  const spec = specOf(version);
  const blocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1 + spec.g2; i += 1) {
    const size = i < spec.g1 ? spec.d1 : spec.d2;
    const block = words.slice(offset, offset + size);
    offset += size;
    blocks.push(block);
    ecBlocks.push(reedSolomon(block, spec.ec));
  }

  const out: number[] = [];
  const maxData = Math.max(spec.d1, spec.d2);
  for (let i = 0; i < maxData; i += 1) {
    for (const block of blocks) {
      const v = block[i];
      if (v !== undefined) out.push(v);
    }
  }
  for (let i = 0; i < spec.ec; i += 1) {
    for (const block of ecBlocks) out.push(block[i]!);
  }
  return out;
}

// ─────────────────────────── 矩阵 ───────────────────────────

type Cell = 0 | 1 | null;

function placeFunctionPatterns(grid: Cell[][], version: number): boolean[][] {
  const size = grid.length;
  const reserved: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const set = (r: number, c: number, v: Cell): void => {
    grid[r]![c] = v;
    reserved[r]![c] = true;
  };

  // 定位图形 + 分隔符
  const finder = (row: number, col: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = row + dr;
        const c = col + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inRing =
          (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
          (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6));
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        set(r, c, inRing || inCore ? 1 : 0);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // 定时图形
  for (let i = 8; i < size - 8; i += 1) {
    const v: Cell = i % 2 === 0 ? 1 : 0;
    set(6, i, v);
    set(i, 6, v);
  }

  // 对齐图形
  const centers = ALIGN_CENTERS[version - 1] ?? [];
  for (const r of centers) {
    for (const c of centers) {
      const nearFinder =
        (r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8);
      if (nearFinder) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const ring = Math.max(Math.abs(dr), Math.abs(dc));
          set(r + dr, c + dc, ring === 1 ? 0 : 1);
        }
      }
    }
  }

  // 固定深色模块
  set(size - 8, 8, 1);

  // 预留格式信息区
  for (let i = 0; i < 9; i += 1) {
    if (!reserved[8]![i]) set(8, i, 0);
    if (!reserved[i]![8]) set(i, 8, 0);
  }
  for (let i = 0; i < 8; i += 1) {
    if (!reserved[8]![size - 1 - i]) set(8, size - 1 - i, 0);
    if (!reserved[size - 1 - i]![8]) set(size - 1 - i, 8, 0);
  }

  // 版本信息区(v7+)
  if (version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        set(i, size - 11 + j, 0);
        set(size - 11 + j, i, 0);
      }
    }
  }

  return reserved;
}

function placeData(
  grid: Cell[][],
  reserved: boolean[][],
  codewords: number[],
): void {
  const size = grid.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  const nextBit = (): number => {
    if (bitIndex >= totalBits) return 0;
    const bit = (codewords[bitIndex >> 3]! >>> (7 - (bitIndex & 7))) & 1;
    bitIndex += 1;
    return bit;
  };

  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    const col = right <= 6 ? right - 1 : right; // 跳过第 6 列(垂直定时图形)
    for (let i = 0; i < size; i += 1) {
      const row = upward ? size - 1 - i : i;
      for (let k = 0; k < 2; k += 1) {
        const c = col - k;
        if (reserved[row]![c]) continue;
        grid[row]![c] = nextBit() as Cell;
      }
    }
    upward = !upward;
  }
}

const MASKS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyMask(
  grid: Cell[][],
  reserved: boolean[][],
  maskIndex: number,
): boolean[][] {
  const size = grid.length;
  const mask = MASKS[maskIndex]!;
  return Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => {
      const base = grid[r]![c] === 1;
      if (reserved[r]![c]) return base;
      return mask(r, c) ? !base : base;
    }),
  );
}

function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;

  // 规则 1:同色连续 ≥5
  const runScore = (line: boolean[]): number => {
    let total = 0;
    let run = 1;
    for (let i = 1; i < line.length; i += 1) {
      if (line[i] === line[i - 1]) {
        run += 1;
      } else {
        if (run >= 5) total += run - 2;
        run = 1;
      }
    }
    if (run >= 5) total += run - 2;
    return total;
  };
  for (let i = 0; i < size; i += 1) {
    score += runScore(m[i]!);
    score += runScore(m.map((row) => row[i]!));
  }

  // 规则 2:2x2 同色块
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = m[r]![c];
      if (v === m[r]![c + 1] && v === m[r + 1]![c] && v === m[r + 1]![c + 1]) {
        score += 3;
      }
    }
  }

  // 规则 3:类似定位图形的 1:1:3:1:1 序列
  const PATTERN = [true, false, true, true, true, false, true];
  const matchAt = (line: boolean[], i: number): boolean => {
    for (let k = 0; k < 7; k += 1) if (line[i + k] !== PATTERN[k]) return false;
    const before = line.slice(Math.max(0, i - 4), i);
    const after = line.slice(i + 7, i + 11);
    const quietBefore = before.length === 4 && before.every((v) => !v);
    const quietAfter = after.length === 4 && after.every((v) => !v);
    return quietBefore || quietAfter;
  };
  for (let i = 0; i < size; i += 1) {
    const row = m[i]!;
    const col = m.map((r) => r[i]!);
    for (let j = 0; j + 7 <= size; j += 1) {
      if (matchAt(row, j)) score += 40;
      if (matchAt(col, j)) score += 40;
    }
  }

  // 规则 4:深色比例偏离 50%
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark += 1;
  const ratio = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;

  return score;
}

function bchFormat(data: number): number {
  let d = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((d >>> i) & 1) d ^= 0x537 << (i - 10);
  }
  return ((data << 10) | d) ^ 0x5412;
}

function bchVersion(version: number): number {
  let d = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((d >>> i) & 1) d ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | d;
}

function writeFormat(m: boolean[][], maskIndex: number): void {
  const size = m.length;
  const bits = bchFormat((0b00 << 3) | maskIndex); // 00 = 纠错等级 M
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1;

  // 第一份:左上角环绕
  for (let i = 0; i <= 5; i += 1) m[i]![8] = bit(i);
  m[7]![8] = bit(6);
  m[8]![8] = bit(7);
  m[8]![7] = bit(8);
  for (let i = 9; i < 15; i += 1) m[8]![14 - i] = bit(i);

  // 第二份:右上 + 左下
  for (let i = 0; i < 8; i += 1) m[8]![size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i += 1) m[size - 15 + i]![8] = bit(i);
  m[size - 8]![8] = true; // 固定深色模块
}

function writeVersion(m: boolean[][], version: number): void {
  if (version < 7) return;
  const size = m.length;
  const bits = bchVersion(version);
  for (let i = 0; i < 18; i += 1) {
    const on = ((bits >>> i) & 1) === 1;
    const r = Math.floor(i / 3);
    const c = size - 11 + (i % 3);
    m[r]![c] = on;
    m[c]![r] = on;
  }
}

/** 编码文本为 QR 矩阵(纠错等级 M) */
export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = chooseVersion(bytes.length);
  const size = 17 + version * 4;

  const grid: Cell[][] = Array.from({ length: size }, () =>
    new Array<Cell>(size).fill(null),
  );
  const reserved = placeFunctionPatterns(grid, version);
  placeData(grid, reserved, interleave(buildCodewords(bytes, version), version));

  let best: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(grid, reserved, mask);
    writeFormat(candidate, mask);
    writeVersion(candidate, version);
    const score = penalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  const modules: boolean[] = [];
  for (const row of best!) for (const v of row) modules.push(v);
  return { size, modules };
}
