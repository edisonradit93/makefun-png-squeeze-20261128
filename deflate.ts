// Deterministic Zopfli-style optimal-parsing DEFLATE (RFC 1950 + RFC 1951) in pure TypeScript.

const LENGTH_BASE = Uint16Array.from([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LENGTH_EXTRA = Uint8Array.from([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);

const DIST_BASE = Uint16Array.from([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = Uint8Array.from([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

const CL_ORDER = Uint8Array.from([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

const LEN_TO_SYM = new Uint8Array(259);
const LEN_TO_EXTRA = new Uint8Array(259);
for (let sym = 0; sym < LENGTH_BASE.length; sym++) {
  const base = LENGTH_BASE[sym];
  const extra = LENGTH_EXTRA[sym];
  const next = sym + 1 < LENGTH_BASE.length ? LENGTH_BASE[sym + 1] : 259;
  for (let l = base; l < next; l++) {
    LEN_TO_SYM[l] = sym;
    LEN_TO_EXTRA[l] = extra;
  }
}

const DIST_TO_SYM = new Uint8Array(32769);
const DIST_TO_EXTRA = new Uint8Array(32769);
for (let sym = 0; sym < DIST_BASE.length; sym++) {
  const base = DIST_BASE[sym];
  const extra = DIST_EXTRA[sym];
  const next = sym + 1 < DIST_BASE.length ? DIST_BASE[sym + 1] : 32769;
  for (let d = base; d < next; d++) {
    DIST_TO_SYM[d] = sym;
    DIST_TO_EXTRA[d] = extra;
  }
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function reverseBits(val: number, len: number): number {
  let res = 0;
  for (let i = 0; i < len; i++) {
    res = (res << 1) | (val & 1);
    val >>>= 1;
  }
  return res;
}

/**
 * Length-limited Huffman code lengths via boundary package-merge (exact, deterministic).
 */
function huffmanLengths(freqs: Int32Array, numSyms: number, maxBits: number): Uint8Array {
  const lengths = new Uint8Array(numSyms);
  const syms: number[] = [];
  for (let i = 0; i < numSyms; i++) {
    if (freqs[i] > 0) syms.push(i);
  }
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  if (syms.length === 2) {
    lengths[syms[0]] = 1;
    lengths[syms[1]] = 1;
    return lengths;
  }

  // Sort symbols by (freq asc, sym asc)
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const n = syms.length;
  const effectiveMax = Math.min(maxBits, n - 1);

  interface Node {
    weight: number;
    leafIdx: number; // >= 0 if leaf, -1 if package
    left: Node | null;
    right: Node | null;
  }
  const baseLeaves: Node[] = new Array(n);
  for (let i = 0; i < n; i++) {
    baseLeaves[i] = { weight: freqs[syms[i]], leafIdx: i, left: null, right: null };
  }
  let cur: Node[] = baseLeaves;
  for (let b = 1; b < effectiveMax; b++) {
    const next: Node[] = [];
    let li = 0;
    let pi = 0;
    const pLen = cur.length & ~1;
    while (li < n || pi < pLen) {
      const pkgWeight = pi < pLen ? cur[pi].weight + cur[pi + 1].weight : Infinity;
      if (li < n && baseLeaves[li].weight <= pkgWeight) {
        next.push(baseLeaves[li++]);
      } else {
        const left = cur[pi++];
        const right = cur[pi++];
        next.push({ weight: left.weight + right.weight, leafIdx: -1, left, right });
      }
    }
    cur = next;
  }

  const stack: Node[] = [];
  const take = 2 * n - 2;
  for (let i = 0; i < take; i++) stack.push(cur[i]);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.leafIdx >= 0) {
      lengths[syms[node.leafIdx]]++;
    } else {
      stack.push(node.left!, node.right!);
    }
  }
  return lengths;
}

function buildCanonicalCodes(lengths: Uint8Array, numSyms: number): Uint16Array {
  const blCount = new Int32Array(16);
  for (let i = 0; i < numSyms; i++) {
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(numSyms);
  for (let i = 0; i < numSyms; i++) {
    const len = lengths[i];
    if (len !== 0) {
      codes[i] = reverseBits(nextCode[len]++, len);
    }
  }
  return codes;
}

class BitWriter {
  buf: Uint8Array;
  bytePos = 0;
  bitBuf = 0;
  bitCount = 0;

  constructor(initialCap: number) {
    this.buf = new Uint8Array(Math.max(1024, initialCap));
  }

  private ensure(extra: number): void {
    if (this.bytePos + extra <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.bytePos + extra));
    next.set(this.buf.subarray(0, this.bytePos));
    this.buf = next;
  }

  writeBits(val: number, len: number): void {
    this.bitBuf |= (val & ((1 << len) - 1)) << this.bitCount;
    this.bitCount += len;
    if (this.bitCount >= 8) {
      this.ensure(8);
      while (this.bitCount >= 8) {
        this.buf[this.bytePos++] = this.bitBuf & 0xff;
        this.bitBuf >>>= 8;
        this.bitCount -= 8;
      }
    }
  }

  alignToByte(): void {
    if (this.bitCount > 0) {
      this.ensure(1);
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
  }

  writeBytes(src: Uint8Array, start: number, end: number): void {
    this.alignToByte();
    const len = end - start;
    this.ensure(len);
    this.buf.set(src.subarray(start, end), this.bytePos);
    this.bytePos += len;
  }

  writeUint16LE(v: number): void {
    this.ensure(2);
    this.buf[this.bytePos++] = v & 0xff;
    this.buf[this.bytePos++] = (v >>> 8) & 0xff;
  }

  writeUint32BE(v: number): void {
    this.alignToByte();
    this.ensure(4);
    this.buf[this.bytePos++] = (v >>> 24) & 0xff;
    this.buf[this.bytePos++] = (v >>> 16) & 0xff;
    this.buf[this.bytePos++] = (v >>> 8) & 0xff;
    this.buf[this.bytePos++] = v & 0xff;
  }

  finish(): Uint8Array {
    this.alignToByte();
    return this.buf.subarray(0, this.bytePos);
  }
}

interface LZ77Block {
  litlens: Uint16Array;
  dists: Uint16Array;
  count: number;
}

function encodeCodeLengths(
  litLengths: Uint8Array,
  hlit: number,
  distLengths: Uint8Array,
  hdist: number,
): { rleSyms: Uint8Array; rleExtra: Uint8Array; rleCount: number; clFreqs: Int32Array } {
  const total = hlit + hdist;
  const combined = new Uint8Array(total);
  combined.set(litLengths.subarray(0, hlit), 0);
  combined.set(distLengths.subarray(0, hdist), hlit);

  const rleSyms = new Uint8Array(total);
  const rleExtra = new Uint8Array(total);
  const clFreqs = new Int32Array(19);
  let rleCount = 0;

  for (let i = 0; i < total; ) {
    const val = combined[i];
    let run = 1;
    while (i + run < total && combined[i + run] === val) run++;
    if (val === 0) {
      while (run >= 11) {
        const take = Math.min(138, run);
        rleSyms[rleCount] = 18;
        rleExtra[rleCount] = take - 11;
        clFreqs[18]++;
        rleCount++;
        run -= take;
        i += take;
      }
      while (run >= 3) {
        const take = Math.min(10, run);
        rleSyms[rleCount] = 17;
        rleExtra[rleCount] = take - 3;
        clFreqs[17]++;
        rleCount++;
        run -= take;
        i += take;
      }
      while (run > 0) {
        rleSyms[rleCount] = 0;
        clFreqs[0]++;
        rleCount++;
        run--;
        i++;
      }
    } else {
      rleSyms[rleCount] = val;
      clFreqs[val]++;
      rleCount++;
      run--;
      i++;
      while (run >= 3) {
        const take = Math.min(6, run);
        rleSyms[rleCount] = 16;
        rleExtra[rleCount] = take - 3;
        clFreqs[16]++;
        rleCount++;
        run -= take;
        i += take;
      }
      while (run > 0) {
        rleSyms[rleCount] = val;
        clFreqs[val]++;
        rleCount++;
        run--;
        i++;
      }
    }
  }

  return { rleSyms, rleExtra, rleCount, clFreqs };
}

function buildDynamicTrees(block: LZ77Block): {
  litLengths: Uint8Array;
  distLengths: Uint8Array;
  hlit: number;
  hdist: number;
  hclen: number;
  clLengths: Uint8Array;
  rleSyms: Uint8Array;
  rleExtra: Uint8Array;
  rleCount: number;
  bitSize: number;
} {
  const litFreqs = new Int32Array(286);
  const distFreqs = new Int32Array(30);
  litFreqs[256] = 1;

  for (let i = 0; i < block.count; i++) {
    const ll = block.litlens[i];
    const d = block.dists[i];
    if (d === 0) {
      litFreqs[ll]++;
    } else {
      litFreqs[257 + LEN_TO_SYM[ll]]++;
      distFreqs[DIST_TO_SYM[d]]++;
    }
  }

  const litLengths = huffmanLengths(litFreqs, 286, 15);
  const distLengths = huffmanLengths(distFreqs, 30, 15);

  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;

  const { rleSyms, rleExtra, rleCount, clFreqs } = encodeCodeLengths(litLengths, hlit, distLengths, hdist);
  const clLengths = huffmanLengths(clFreqs, 19, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;

  let bitSize = 3 + 5 + 5 + 4 + hclen * 3;
  for (let i = 0; i < rleCount; i++) {
    const s = rleSyms[i];
    bitSize += clLengths[s];
    if (s === 16) bitSize += 2;
    else if (s === 17) bitSize += 3;
    else if (s === 18) bitSize += 7;
  }

  for (let i = 0; i < 286; i++) {
    if (litFreqs[i] > 0) {
      const extra = i >= 257 ? LENGTH_EXTRA[i - 257] : 0;
      bitSize += litFreqs[i] * (litLengths[i] + extra);
    }
  }
  for (let i = 0; i < 30; i++) {
    if (distFreqs[i] > 0) {
      bitSize += distFreqs[i] * (distLengths[i] + DIST_EXTRA[i]);
    }
  }

  return { litLengths, distLengths, hlit, hdist, hclen, clLengths, rleSyms, rleExtra, rleCount, bitSize };
}

function writeDynamicBlock(writer: BitWriter, block: LZ77Block, isFinal: boolean): void {
  const trees = buildDynamicTrees(block);
  writer.writeBits(isFinal ? 1 : 0, 1);
  writer.writeBits(2, 2);
  writer.writeBits(trees.hlit - 257, 5);
  writer.writeBits(trees.hdist - 1, 5);
  writer.writeBits(trees.hclen - 4, 4);

  for (let i = 0; i < trees.hclen; i++) {
    writer.writeBits(trees.clLengths[CL_ORDER[i]], 3);
  }

  const clCodes = buildCanonicalCodes(trees.clLengths, 19);
  for (let i = 0; i < trees.rleCount; i++) {
    const s = trees.rleSyms[i];
    writer.writeBits(clCodes[s], trees.clLengths[s]);
    if (s === 16) writer.writeBits(trees.rleExtra[i], 2);
    else if (s === 17) writer.writeBits(trees.rleExtra[i], 3);
    else if (s === 18) writer.writeBits(trees.rleExtra[i], 7);
  }

  const litCodes = buildCanonicalCodes(trees.litLengths, 286);
  const distCodes = buildCanonicalCodes(trees.distLengths, 30);

  for (let i = 0; i < block.count; i++) {
    const ll = block.litlens[i];
    const d = block.dists[i];
    if (d === 0) {
      writer.writeBits(litCodes[ll], trees.litLengths[ll]);
    } else {
      const lSym = LEN_TO_SYM[ll];
      const lCodeIdx = 257 + lSym;
      writer.writeBits(litCodes[lCodeIdx], trees.litLengths[lCodeIdx]);
      const lExtra = LENGTH_EXTRA[lSym];
      if (lExtra > 0) writer.writeBits(ll - LENGTH_BASE[lSym], lExtra);

      const dSym = DIST_TO_SYM[d];
      writer.writeBits(distCodes[dSym], trees.distLengths[dSym]);
      const dExtra = DIST_EXTRA[dSym];
      if (dExtra > 0) writer.writeBits(d - DIST_BASE[dSym], dExtra);
    }
  }
  writer.writeBits(litCodes[256], trees.litLengths[256]);
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;

function optimalParseBlock(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  iterations: number,
  maxChain: number,
): LZ77Block {
  const L = blockEnd - blockStart;
  const ctxStart = Math.max(0, blockStart - WINDOW_SIZE);

  // Hash chains over [ctxStart, blockEnd)
  const head = new Int32Array(HASH_SIZE);
  head.fill(-1);
  const prev = new Int32Array(WINDOW_SIZE);
  prev.fill(-1);

  // Pre-seed context window
  for (let i = ctxStart; i < blockStart && i + 2 < blockEnd; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
    prev[i & WINDOW_MASK] = head[h];
    head[h] = i;
  }

  // Precompute RLE run lengths for fast identical-byte runs
  const rleLen = new Uint16Array(L);
  if (L > 0) {
    rleLen[L - 1] = 1;
    for (let i = L - 2; i >= 0; i--) {
      if (data[blockStart + i] === data[blockStart + i + 1]) {
        const next = rleLen[i + 1] + 1;
        rleLen[i] = next > 258 ? 258 : next;
      } else {
        rleLen[i] = 1;
      }
    }
  }

  // Store best matches per position on pass 0? Even better: pre-find up to K match candidates per position!
  // At most ~12 match length milestones per position -> flat arrays for zero GC and super fast DP iterations!
  const maxCandsPerPos = 12;
  const candCount = new Uint8Array(L);
  const candLen = new Uint16Array(L * maxCandsPerPos);
  const candDist = new Uint16Array(L * maxCandsPerPos);

  for (let rel = 0; rel < L; rel++) {
    const pos = blockStart + rel;
    if (pos + 2 >= blockEnd) continue;

    const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
    let cur = head[h];
    prev[pos & WINDOW_MASK] = cur;
    head[h] = pos;

    let bestLen = 2;
    let cCount = 0;
    const baseIdx = rel * maxCandsPerPos;
    const maxAllowed = Math.min(258, blockEnd - pos);

    // Fast RLE check with previous byte
    if (pos > 0 && data[pos] === data[pos - 1]) {
      const run = Math.min(maxAllowed, rleLen[rel]);
      if (run >= 3) {
        candLen[baseIdx] = run;
        candDist[baseIdx] = 1;
        cCount = 1;
        bestLen = run;
      }
    }

    if (bestLen < maxAllowed) {
      let chain = maxChain;
      const limit = Math.max(0, pos - WINDOW_SIZE);
      const b0 = data[pos];
      const b1 = data[pos + 1];
      while (cur >= limit && chain-- > 0) {
        if (data[cur + bestLen] === data[pos + bestLen] && data[cur] === b0 && data[cur + 1] === b1) {
          let mlen = 2;
          while (mlen < maxAllowed && data[cur + mlen] === data[pos + mlen]) mlen++;
          if (mlen > bestLen) {
            bestLen = mlen;
            if (cCount < maxCandsPerPos) {
              candLen[baseIdx + cCount] = mlen;
              candDist[baseIdx + cCount] = pos - cur;
              cCount++;
            } else {
              candLen[baseIdx + maxCandsPerPos - 1] = mlen;
              candDist[baseIdx + maxCandsPerPos - 1] = pos - cur;
            }
            if (mlen === maxAllowed) break;
          }
        }
        cur = prev[cur & WINDOW_MASK];
      }
    }
    candCount[rel] = cCount;
  }

  // Initial bit-cost model from actual block byte frequencies
  const byteFreq = new Int32Array(256);
  for (let i = 0; i < L; i++) byteFreq[data[blockStart + i]]++;
  const logL = Math.log2(Math.max(1, L));
  const litCost = new Float64Array(256);
  for (let s = 0; s < 256; s++) {
    const c = byteFreq[s];
    litCost[s] = c > 0 ? Math.min(13, Math.max(1, logL - Math.log2(c))) : 13;
  }
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    lenCost[l] = 7.0 + LEN_TO_EXTRA[l];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    distCost[d] = 5.0 + DIST_TO_EXTRA[d];
  }

  const dpCost = new Float64Array(L + 1);
  const dpLen = new Uint16Array(L + 1);
  const dpDist = new Uint16Array(L + 1);

  let bestBlock: LZ77Block | null = null;
  let bestBitSize = Infinity;

  for (let iter = 0; iter < iterations; iter++) {
    dpCost.fill(1e18);
    dpCost[0] = 0;

    for (let i = 0; i < L; i++) {
      const c0 = dpCost[i];
      const litNext = c0 + litCost[data[blockStart + i]];
      if (litNext < dpCost[i + 1]) {
        dpCost[i + 1] = litNext;
        dpLen[i + 1] = 1;
        dpDist[i + 1] = 0;
      }

      const cc = candCount[i];
      if (cc > 0) {
        const baseIdx = i * maxCandsPerPos;
        let prevLen = 2;
        for (let k = 0; k < cc; k++) {
          const mlen = candLen[baseIdx + k];
          const mdist = candDist[baseIdx + k];
          const dc = c0 + distCost[mdist];
          // Evaluate key lengths in (prevLen, mlen]: always evaluate mlen, and lengths <= 32
          const startL = prevLen + 1;
          if (mlen <= 32) {
            for (let l = startL; l <= mlen; l++) {
              const nc = dc + lenCost[l];
              if (nc < dpCost[i + l]) {
                dpCost[i + l] = nc;
                dpLen[i + l] = l;
                dpDist[i + l] = mdist;
              }
            }
          } else {
            const cap = Math.max(startL, 32);
            for (let l = startL; l < cap; l++) {
              const nc = dc + lenCost[l];
              if (nc < dpCost[i + l]) {
                dpCost[i + l] = nc;
                dpLen[i + l] = l;
                dpDist[i + l] = mdist;
              }
            }
            const nc = dc + lenCost[mlen];
            if (nc < dpCost[i + mlen]) {
              dpCost[i + mlen] = nc;
              dpLen[i + mlen] = mlen;
              dpDist[i + mlen] = mdist;
            }
          }
          prevLen = mlen;
        }
      }
    }

    // Backtrack
    let count = 0;
    for (let pos = L; pos > 0; ) {
      count++;
      pos -= dpLen[pos];
    }
    const litlens = new Uint16Array(count);
    const dists = new Uint16Array(count);
    let idx = count - 1;
    for (let pos = L; pos > 0; ) {
      const len = dpLen[pos];
      const dist = dpDist[pos];
      if (dist === 0) {
        litlens[idx] = data[blockStart + pos - 1];
        dists[idx] = 0;
      } else {
        litlens[idx] = len;
        dists[idx] = dist;
      }
      idx--;
      pos -= len;
    }

    const block: LZ77Block = { litlens, dists, count };
    const trees = buildDynamicTrees(block);
    if (trees.bitSize < bestBitSize) {
      bestBitSize = trees.bitSize;
      bestBlock = block;
    }

    if (iter + 1 < iterations) {
      for (let s = 0; s < 256; s++) {
        litCost[s] = trees.litLengths[s] > 0 ? trees.litLengths[s] : 15;
      }
      for (let l = 3; l <= 258; l++) {
        const sym = LEN_TO_SYM[l];
        const bLen = trees.litLengths[257 + sym];
        lenCost[l] = (bLen > 0 ? bLen : 15) + LENGTH_EXTRA[sym];
      }
      for (let d = 1; d <= 32768; d++) {
        const sym = DIST_TO_SYM[d];
        const bLen = trees.distLengths[sym];
        distCost[d] = (bLen > 0 ? bLen : 15) + DIST_EXTRA[sym];
      }
    }
  }

  return bestBlock!;
}

/**
 * Deterministic block splitter: splits `raw` into blocks of ~64KB–128KB aligned to natural transitions
 * (or fixed 65536-byte blocks for large buffers, which keeps DP fast and cache-friendly).
 */
function estimateEntropyBits(litFreqs: Int32Array, distFreqs: Int32Array): number {
  let litTotal = 0;
  let litNonZero = 0;
  for (let i = 0; i < 286; i++) {
    const c = litFreqs[i];
    if (c > 0) {
      litTotal += c;
      litNonZero++;
    }
  }
  let distTotal = 0;
  let distNonZero = 0;
  for (let i = 0; i < 30; i++) {
    const c = distFreqs[i];
    if (c > 0) {
      distTotal += c;
      distNonZero++;
    }
  }
  let bits = 120 + (litNonZero + distNonZero) * 4.5;
  if (litTotal > 0) {
    const logTotal = Math.log2(litTotal);
    for (let i = 0; i < 286; i++) {
      const c = litFreqs[i];
      if (c > 0) bits += c * (logTotal - Math.log2(c));
    }
  }
  if (distTotal > 0) {
    const logTotal = Math.log2(distTotal);
    for (let i = 0; i < 30; i++) {
      const c = distFreqs[i];
      if (c > 0) bits += c * (logTotal - Math.log2(c));
    }
  }
  return bits;
}

function findSplitPoints(block: LZ77Block, l: number, r: number, outRanges: [number, number][]): void {
  const m = r - l;
  if (m < 3072) {
    outRanges.push([l, r]);
    return;
  }

  const totalLit = new Int32Array(286);
  const totalDist = new Int32Array(30);
  totalLit[256] = 1;
  for (let i = l; i < r; i++) {
    const d = block.dists[i];
    if (d === 0) {
      totalLit[block.litlens[i]]++;
    } else {
      totalLit[257 + LEN_TO_SYM[block.litlens[i]]]++;
      totalDist[DIST_TO_SYM[d]]++;
    }
  }

  const wholeCost = estimateEntropyBits(totalLit, totalDist);
  const leftLit = new Int32Array(286);
  const leftDist = new Int32Array(30);
  leftLit[256] = 1;
  const rightLit = new Int32Array(totalLit);
  const rightDist = new Int32Array(totalDist);

  const numSteps = 24;
  const step = Math.floor(m / numSteps);
  let nextCheck = l + step;
  let bestMid = -1;
  let bestCost = wholeCost - 180;

  for (let i = l; i < r - 1024; i++) {
    const d = block.dists[i];
    if (d === 0) {
      const s = block.litlens[i];
      leftLit[s]++;
      rightLit[s]--;
    } else {
      const ls = 257 + LEN_TO_SYM[block.litlens[i]];
      const ds = DIST_TO_SYM[d];
      leftLit[ls]++;
      rightLit[ls]--;
      leftDist[ds]++;
      rightDist[ds]--;
    }
    if (i + 1 === nextCheck && i + 1 - l >= 1024) {
      const c = estimateEntropyBits(leftLit, leftDist) + estimateEntropyBits(rightLit, rightDist);
      if (c < bestCost) {
        bestCost = c;
        bestMid = i + 1;
      }
      nextCheck += step;
    }
  }

  if (bestMid !== -1) {
    findSplitPoints(block, l, bestMid, outRanges);
    findSplitPoints(block, bestMid, r, outRanges);
  } else {
    outRanges.push([l, r]);
  }
}

export function deflateOptimal(raw: Uint8Array): Uint8Array {
  const writer = new BitWriter(raw.length >> 1);
  // Zlib header: CMF=0x78 (32K window, deflate), FLG=0xDA (FLEVEL=3, FCHECK makes (0x78*256+0xDA)%31 === 0)
  writer.writeBits(0x78, 8);
  writer.writeBits(0xda, 8);

  const chunkSize = 524288;
  const numChunks = Math.max(1, Math.ceil(raw.length / chunkSize));
  const iterations = raw.length <= 1_100_000 ? 6 : 4;
  const maxChain = raw.length <= 1_100_000 ? 64 : 40;

  const subBlocks: LZ77Block[] = [];
  for (let b = 0; b < numChunks; b++) {
    const start = b * chunkSize;
    const end = Math.min(raw.length, start + chunkSize);
    const lz = optimalParseBlock(raw, start, end, iterations, maxChain);
    const ranges: [number, number][] = [];
    findSplitPoints(lz, 0, lz.count, ranges);
    for (const [rl, rr] of ranges) {
      subBlocks.push({
        litlens: lz.litlens.subarray(rl, rr),
        dists: lz.dists.subarray(rl, rr),
        count: rr - rl,
      });
    }
  }

  for (let i = 0; i < subBlocks.length; i++) {
    writeDynamicBlock(writer, subBlocks[i], i === subBlocks.length - 1);
  }

  writer.writeUint32BE(adler32(raw));
  return writer.finish();
}
