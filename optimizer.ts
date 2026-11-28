import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib';
import { deflateOptimal } from './deflate.ts';

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export function decodePng(bytes: Uint8Array): DecodedPng {
  if (bytes.length < PNG_SIGNATURE.length) {
    throw new Error('Input is too short to be a PNG');
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];
  let ended = false;

  while (at < bytes.length) {
    if (ended) throw new Error('Unexpected bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`CRC mismatch in ${type} chunk`);
    }
    at += 12 + len;

    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      const depth = data[8];
      colourType = data[9];
      if (depth !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('Unsupported IHDR parameters');
      }
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      ended = true;
    }
  }

  if (!ended || colourType === -1 || idatChunks.length === 0) {
    throw new Error('Incomplete PNG stream');
  }

  const bpp = CHANNELS[colourType];
  if (bpp === undefined) throw new Error(`Unsupported colourType ${colourType}`);

  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) {
    throw new Error(`Unexpected inflated size ${raw.length} !== ${expected}`);
  }

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error(`Invalid filter type ${ft}`);
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3 && palette !== null) {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }

  return { width, height, rgba };
}

function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function buildPng(
  width: number,
  height: number,
  colourType: number,
  idatData: Uint8Array,
  plteData: Uint8Array | null = null,
  trnsData: Uint8Array | null = null,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;

  const chunks: Uint8Array[] = [buildChunk('IHDR', ihdr)];
  if (plteData !== null) chunks.push(buildChunk('PLTE', plteData));
  if (trnsData !== null) chunks.push(buildChunk('tRNS', trnsData));
  chunks.push(buildChunk('IDAT', idatData));
  chunks.push(buildChunk('IEND', new Uint8Array(0)));

  let total = PNG_SIGNATURE.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < bpp; i++) out[i] = cur[i];
    for (let i = bpp; i < n; i++) out[i] = cur[i] - cur[i - bpp];
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    if (prev === null) {
      for (let i = 0; i < bpp; i++) out[i] = cur[i];
      for (let i = bpp; i < n; i++) out[i] = cur[i] - (cur[i - bpp] >> 1);
    } else {
      for (let i = 0; i < bpp; i++) out[i] = cur[i] - (prev[i] >> 1);
      for (let i = bpp; i < n; i++) out[i] = cur[i] - ((cur[i - bpp] + prev[i]) >> 1);
    }
  } else {
    if (prev === null) {
      for (let i = 0; i < bpp; i++) out[i] = cur[i];
      for (let i = bpp; i < n; i++) out[i] = cur[i] - cur[i - bpp];
    } else {
      for (let i = 0; i < bpp; i++) out[i] = cur[i] - prev[i];
      for (let i = bpp; i < n; i++) out[i] = cur[i] - paeth(cur[i - bpp], prev[i], prev[i - bpp]);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

type FilterMode = 0 | 1 | 2 | 3 | 4 | 'minsum' | 'entropy' | 'bigrams';

const N_LOG2_CACHE = new Float64Array(5125);
for (let i = 1; i < N_LOG2_CACHE.length; i++) {
  N_LOG2_CACHE[i] = i * Math.log2(i);
}

function rowEntropyScore(row: Uint8Array, hist: Int32Array): number {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) {
    hist[row[i]]++;
  }
  let sum = 0;
  for (let b = 0; b < 256; b++) {
    const c = hist[b];
    if (c > 0) sum += N_LOG2_CACHE[c];
  }
  return -sum;
}

function rowBigramScore(row: Uint8Array, seen: Int32Array, stamp: number): number {
  let distinct = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      distinct++;
    }
  }
  return distinct;
}

function applyFilter(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  mode: FilterMode,
  hist: Int32Array,
  bigramSeen: Int32Array,
  stampRef: { value: number },
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof mode === 'number') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const dst = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      raw[y * (stride + 1)] = mode;
      filterRow(mode, cur, prev, bpp, dst);
    }
    return raw;
  }

  const trials = [
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
  ];
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestScore = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      let score: number;
      if (mode === 'minsum') {
        score = signedSum(trials[t]);
      } else if (mode === 'entropy') {
        score = rowEntropyScore(trials[t], hist);
      } else {
        stampRef.value++;
        score = rowBigramScore(trials[t], bigramSeen, stampRef.value);
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(trials[bestType], y * (stride + 1) + 1);
  }
  return raw;
}

interface ColorRepresentation {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function buildPaletteRep(
  rgba: Uint8Array,
  n: number,
  entries: [number, number][],
): ColorRepresentation {
  const indexMap = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  const fullTrns = new Uint8Array(entries.length);
  let lastNonOpaque = -1;
  for (let idx = 0; idx < entries.length; idx++) {
    const key = entries[idx][0];
    indexMap.set(key, idx);
    plte[idx * 3] = (key >>> 24) & 0xff;
    plte[idx * 3 + 1] = (key >>> 16) & 0xff;
    plte[idx * 3 + 2] = (key >>> 8) & 0xff;
    const alpha = key & 0xff;
    fullTrns[idx] = alpha;
    if (alpha !== 255) lastNonOpaque = idx;
  }
  const trns = lastNonOpaque >= 0 ? fullTrns.subarray(0, lastNonOpaque + 1) : null;
  const samples = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const key = ((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0;
    samples[i] = indexMap.get(key)!;
  }
  return { colourType: 3, bpp: 1, samples, plte, trns };
}

function buildRepresentations(rgba: Uint8Array, width: number, height: number): ColorRepresentation[] {
  const n = width * height;
  let isOpaque = true;
  let isGray = true;
  let hasBinaryAlphaOnly = true;
  let transRgbKey = -1;
  let singleTransColor = true;
  const colorCounts = new Map<number, number>();
  let tooManyColors = false;

  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) {
      isOpaque = false;
      if (a !== 0) {
        hasBinaryAlphaOnly = false;
        singleTransColor = false;
      } else if (singleTransColor) {
        const rgb = (r << 16) | (g << 8) | b;
        if (transRgbKey === -1) transRgbKey = rgb;
        else if (transRgbKey !== rgb) singleTransColor = false;
      }
    }
    if (r !== g || g !== b) isGray = false;
    if (!tooManyColors) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prev = colorCounts.get(key);
      if (prev !== undefined) {
        colorCounts.set(key, prev + 1);
      } else if (colorCounts.size < 256) {
        colorCounts.set(key, 1);
      } else {
        tooManyColors = true;
      }
    }
  }

  let canUseSingleTrns = !isOpaque && hasBinaryAlphaOnly && singleTransColor && transRgbKey !== -1;
  if (canUseSingleTrns) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] === 255) {
        const rgb = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
        if (rgb === transRgbKey) {
          canUseSingleTrns = false;
          break;
        }
      }
    }
  }

  const reps: ColorRepresentation[] = [];

  if (!tooManyColors) {
    const byFreq = Array.from(colorCounts.entries()).sort((a, b) => {
      const ta = (a[0] & 0xff) === 255 ? 1 : 0;
      const tb = (b[0] & 0xff) === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && (a[0] & 0xff) !== (b[0] & 0xff)) return (a[0] & 0xff) - (b[0] & 0xff);
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0] - b[0];
    });
    reps.push(buildPaletteRep(rgba, n, byFreq));

    const byLuma = Array.from(colorCounts.entries()).sort((a, b) => {
      const ka = a[0];
      const kb = b[0];
      const ta = (ka & 0xff) === 255 ? 1 : 0;
      const tb = (kb & 0xff) === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && (ka & 0xff) !== (kb & 0xff)) return (ka & 0xff) - (kb & 0xff);
      const la = ((ka >>> 24) & 0xff) * 299 + ((ka >>> 16) & 0xff) * 587 + ((ka >>> 8) & 0xff) * 114;
      const lb = ((kb >>> 24) & 0xff) * 299 + ((kb >>> 16) & 0xff) * 587 + ((kb >>> 8) & 0xff) * 114;
      if (la !== lb) return la - lb;
      return ka - kb;
    });
    reps.push(buildPaletteRep(rgba, n, byLuma));
  }

  if (isGray && (isOpaque || canUseSingleTrns)) {
    const samples = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) samples[i] = rgba[p];
    const trns = canUseSingleTrns ? Uint8Array.of(0, transRgbKey & 0xff) : null;
    reps.push({ colourType: 0, bpp: 1, samples, plte: null, trns });
  } else if (isGray) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0, p = 0, s = 0; i < n; i++, p += 4, s += 2) {
      samples[s] = rgba[p];
      samples[s + 1] = rgba[p + 3];
    }
    reps.push({ colourType: 4, bpp: 2, samples, plte: null, trns: null });
  } else if (isOpaque || canUseSingleTrns) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, p = 0, s = 0; i < n; i++, p += 4, s += 3) {
      samples[s] = rgba[p];
      samples[s + 1] = rgba[p + 1];
      samples[s + 2] = rgba[p + 2];
    }
    const trns = canUseSingleTrns
      ? Uint8Array.of(0, (transRgbKey >>> 16) & 0xff, 0, (transRgbKey >>> 8) & 0xff, 0, transRgbKey & 0xff)
      : null;
    reps.push({ colourType: 2, bpp: 3, samples, plte: null, trns });
  } else {
    reps.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
  }

  return reps;
}

export function optimizePng(inputBytes: Uint8Array): Uint8Array {
  const { width, height, rgba } = decodePng(inputBytes);
  const reps = buildRepresentations(rgba, width, height);
  const filterModes: FilterMode[] = [0, 1, 2, 3, 4, 'minsum', 'entropy', 'bigrams'];
  const strategies = [
    zlibConstants.Z_DEFAULT_STRATEGY,
    zlibConstants.Z_FILTERED,
    zlibConstants.Z_RLE,
  ];

  const hist = new Int32Array(256);
  const bigramSeen = new Int32Array(65536);
  const stampRef = { value: 0 };

  interface ScreenedCandidate {
    rep: ColorRepresentation;
    raw: Uint8Array;
    screenBytes: number;
    order: number;
  }

  const screened: ScreenedCandidate[] = [];
  let order = 0;

  for (const rep of reps) {
    const screenLevel = rep.bpp === 1 ? 5 : 4;
    for (const mode of filterModes) {
      const raw = applyFilter(rep.samples, width, height, rep.bpp, mode, hist, bigramSeen, stampRef);
      const fastDefault = deflateSync(raw, {
        level: screenLevel,
        memLevel: 8,
        windowBits: 15,
        strategy: zlibConstants.Z_DEFAULT_STRATEGY,
      });
      const fastRle = deflateSync(raw, {
        level: screenLevel,
        memLevel: 8,
        windowBits: 15,
        strategy: zlibConstants.Z_RLE,
      });
      let bestFast = Math.min(fastDefault.length, fastRle.length);
      if (rep.bpp === 1) {
        const fastFiltered = deflateSync(raw, {
          level: screenLevel,
          memLevel: 8,
          windowBits: 15,
          strategy: zlibConstants.Z_FILTERED,
        });
        if (fastFiltered.length < bestFast) bestFast = fastFiltered.length;
      }
      const overhead = (rep.plte ? 12 + rep.plte.length : 0) + (rep.trns ? 12 + rep.trns.length : 0);
      screened.push({ rep, raw, screenBytes: bestFast + overhead, order: order++ });
    }
  }

  screened.sort((a, b) => (a.screenBytes !== b.screenBytes ? a.screenBytes - b.screenBytes : a.order - b.order));

  // Run deterministic brute-force per-row filtering on the winning representation
  const topRep = screened[0].rep;
  const bruteStride = width * topRep.bpp;
  const bruteRaw = new Uint8Array(height * (bruteStride + 1));
  const bruteTrials = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(bruteStride + 1);
    r[0] = t;
    return r;
  });
  for (let y = 0; y < height; y++) {
    const cur = topRep.samples.subarray(y * bruteStride, (y + 1) * bruteStride);
    const prev = y === 0 ? null : topRep.samples.subarray((y - 1) * bruteStride, y * bruteStride);
    const at = y * (bruteStride + 1);
    const before = bruteRaw.subarray(Math.max(0, at - 16384), at);
    let bestType = 0;
    let bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, topRep.bpp, bruteTrials[t].subarray(1));
      const len = deflateSync(
        bruteTrials[t],
        before.length === 0 ? { level: 3, memLevel: 8 } : { level: 3, memLevel: 8, dictionary: before },
      ).length;
      if (len < bestLen) {
        bestLen = len;
        bestType = t;
      }
    }
    bruteRaw.set(bruteTrials[bestType], at);
  }

  const refineList = screened.slice(0, Math.min(4, screened.length));
  refineList.push({ rep: topRep, raw: bruteRaw, screenBytes: 0, order: order++ });

  let bestPng: Uint8Array | null = null;
  let bestRep: ColorRepresentation | null = null;
  let bestRaw: Uint8Array | null = null;

  for (let i = 0; i < refineList.length; i++) {
    const { rep, raw } = refineList[i];
    for (const strategy of strategies) {
      const compressed = deflateSync(raw, {
        level: 9,
        memLevel: 9,
        windowBits: 15,
        strategy,
      });
      const candidate = buildPng(width, height, rep.colourType, compressed, rep.plte, rep.trns);
      if (bestPng === null || candidate.length < bestPng.length) {
        bestPng = candidate;
        bestRep = rep;
        bestRaw = raw;
      }
    }
  }

  if (bestRep !== null && bestRaw !== null) {
    const optStream = deflateOptimal(bestRaw);
    const optCandidate = buildPng(width, height, bestRep.colourType, optStream, bestRep.plte, bestRep.trns);
    if (bestPng === null || optCandidate.length < bestPng.length) {
      bestPng = optCandidate;
    }
  }

  return bestPng!;
}
