// PNG squeeze: rewrite each 1280x720 RGBA screenshot as the smallest lossless PNG.
// Node 22, standard library only. Deterministic: same input bytes -> same output bytes.
// Usage (harness): node /bot/main.ts  (reads /input/<id>/image.png, writes /output/<id>/image.png)
// Local practice: MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG assembly ----------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode (to RGBA) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`chunk ${type}`);
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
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
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS (no alpha channel).
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter the samples; `choice` is a fixed filter (0..4), 'minsum' or 'pairs'.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- DEFLATE (v2: optimal parse, zopfli-class) ----------
// Greedy parse seeds the cost model; one optimal (shortest-path) parse with
// per-length best-distance match finding (sublen), run shortcut, and
// length-limited Huffman costs refined from the greedy token statistics.
// Deterministic: no clock, no randomness, fixed iteration order.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;

function lenSymbol(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// Length-limited Huffman code lengths from frequencies (heap tree, depths
// capped at maxBits, Kraft fixed exactly). Returns null if no valid limited
// code can be built (caller falls back to fixed Huffman).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let nz = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) nz++;
  if (nz === 0) return lengths;
  const heap = [];
  const push = (f, s) => {
    heap.push([f, s]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] < heap[i][0] || (heap[p][0] === heap[i][0] && heap[p][1] <= heap[i][1])) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l][0] < heap[m][0] || (heap[l][0] === heap[m][0] && heap[l][1] < heap[m][1]))) m = l;
        if (r < heap.length && (heap[r][0] < heap[m][0] || (heap[r][0] === heap[m][0] && heap[r][1] < heap[m][1]))) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  const parent = new Int32Array(2 * n);
  const nodeFreq = new Float64Array(2 * n);
  let next = n;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { nodeFreq[i] = freq[i]; push(freq[i], i); }
  const target = 1 << maxBits;
  let kraft = 0;
  if (nz === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    kraft = 1 << (maxBits - 1);
  } else {
    while (heap.length > 1) {
      const a = pop(), b = pop();
      const id = next++;
      nodeFreq[id] = a[0] + b[0];
      parent[a[1]] = id; parent[b[1]] = id;
      push(nodeFreq[id], id);
    }
    const root = heap[0][1];
    for (let i = 0; i < n; i++) {
      if (freq[i] === 0) continue;
      let d = 0, id = i;
      while (id !== root) { id = parent[id]; d++; }
      const len = Math.min(d, maxBits);
      lengths[i] = len;
      kraft += 1 << (maxBits - len);
    }
  }
  while (kraft > target) {
    let bestSym = -1, bestFreq = Infinity;
    for (let i = 0; i < n; i++) {
      if (freq[i] > 0 && lengths[i] < maxBits && freq[i] < bestFreq) { bestFreq = freq[i]; bestSym = i; }
    }
    if (bestSym < 0) return null;
    kraft -= 1 << (maxBits - lengths[bestSym] - 1);
    lengths[bestSym]++;
  }
  if (kraft < target) {
    let deficit = target - kraft;
    const spares = [];
    for (let i = 0; i < n; i++) if (freq[i] === 0) spares.push(i);
    let si = 0;
    for (let p = maxBits - 1; p >= 0 && deficit > 0; p--) {
      if (deficit >= (1 << p)) {
        if (si >= spares.length) return null;
        lengths[spares[si++]] = maxBits - p;
        deficit -= 1 << p;
      }
    }
    if (deficit !== 0) return null;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) { codes[i] = nextCode[len]; nextCode[len]++; }
  }
  const rev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    let c = codes[i], r = 0;
    for (let b = 0; b < len; b++) { r = (r << 1) | (c & 1); c >>= 1; }
    rev[i] = r;
  }
  return rev;
}

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  write(code, len) {
    this.bitbuf |= code << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitcnt = 0; }
  }
  result() { return this.buf.subarray(0, this.pos); }
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 64;
const WINDOW = 32768;

function runLengths(data) {
  const n = data.length;
  const run = new Uint32Array(n + 1);
  run[n] = 0;
  for (let i = n - 1; i >= 0; i--) run[i] = data[i] === data[i + 1] ? run[i + 1] + 1 : 1;
  return run;
}

const RANGE_MAX = [];
for (let s = 0; s < 29; s++) {
  const nextBase = s + 1 < 29 ? LEN_BASE[s + 1] : 259;
  RANGE_MAX.push(Math.min(nextBase - 1, 258));
}

function optimalParse2(data, litCost, lenCost, distCost, run) {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lenCostByLen = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const sym = lenSymbol(len);
    lenCostByLen[len] = lenCost[sym] + LEN_EXT[sym - 257];
  }
  const distCostByDist = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const ds = distSymbol(d);
    distCostByDist[d] = distCost[ds] + DIST_EXT[ds];
  }
  // Breakpoints: the match-length segments at this position. Segment j covers
  // lengths [bpCp[j], bpCp[j+1]-1] (last one to bestLen) at distance bpDist[j].
  // Relaxing only segment starts, length 3, bestLen and the range-max lengths
  // is exactly the set the old O(bestLen) scan relaxed, without the scan.
  const bpCp = new Int32Array(256);
  const bpDist = new Int32Array(256);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 0x9e3779b1) >>> (32 - HASH_BITS);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (i + 2 < n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (ci === Infinity) continue;
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 1; choiceDist[i + 1] = 0; }
    if (i + 2 >= n) continue;
    const maxLen = Math.min(258, n - i);
    let bestLen = 0;
    let bpCount = 0;
    if (i > 0 && data[i - 1] === data[i] && run[i] >= 3) {
      bestLen = Math.min(run[i], maxLen);
      bpCp[0] = 1; bpDist[0] = 1; bpCount = 1;
    }
    if (bestLen < maxLen) {
      let cand = prev[i];
      let walked = 0;
      while (cand >= 0 && walked < MAX_CHAIN) {
        const dist = i - cand;
        if (dist > WINDOW) break;
        walked++;
        if (bestLen > 0 && (bestLen >= maxLen || data[cand + bestLen] !== data[i + bestLen])) {
          cand = prev[cand];
          continue;
        }
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          if (bpCount < 256) { bpCp[bpCount] = bestLen + 1; bpDist[bpCount] = dist; bpCount++; }
          bestLen = len;
          if (len >= maxLen) break;
        }
        if (bestLen >= 128 && walked >= 8) break;
        if (bestLen >= 64 && walked >= 24) break;
        if (bestLen >= 32 && walked >= 64) break;
        cand = prev[cand];
      }
    }
    if (bestLen < 3) continue;
    // Inline relax: cost[i+len] = ci + lenCostByLen[len] + distCostByDist[d].
    // Length 3 uses the distance of the segment containing 3 (the last
    // segment starting at or before 3; the first improvement may be < 3 long).
    let len = 3;
    let d = bpDist[0];
    for (let j = 1; j < bpCount && bpCp[j] <= 3; j++) d = bpDist[j];
    let c = ci + lenCostByLen[len] + distCostByDist[d];
    let at = i + len;
    if (c < cost[at]) { cost[at] = c; choiceLen[at] = len; choiceDist[at] = d; }
    // Every segment start >= 4 (a length where the recorded distance changes).
    for (let j = 0; j < bpCount; j++) {
      len = bpCp[j];
      if (len < 4) continue;
      d = bpDist[j];
      c = ci + lenCostByLen[len] + distCostByDist[d];
      at = i + len;
      if (c < cost[at]) { cost[at] = c; choiceLen[at] = len; choiceDist[at] = d; }
    }
    // Every range-max length <= bestLen, with its segment's distance.
    let r = 0;
    for (let j = 0; j < bpCount; j++) {
      const segHi = j + 1 < bpCount ? bpCp[j + 1] - 1 : bestLen;
      while (r < RANGE_MAX.length && RANGE_MAX[r] < bpCp[j]) r++;
      while (r < RANGE_MAX.length && RANGE_MAX[r] <= segHi) {
        len = RANGE_MAX[r];
        if (len >= 3) {
          d = bpDist[j];
          c = ci + lenCostByLen[len] + distCostByDist[d];
          at = i + len;
          if (c < cost[at]) { cost[at] = c; choiceLen[at] = len; choiceDist[at] = d; }
        }
        r++;
      }
    }
    // bestLen itself, at the last segment's distance.
    len = bestLen;
    d = bpDist[bpCount - 1];
    c = ci + lenCostByLen[len] + distCostByDist[d];
    at = i + len;
    if (c < cost[at]) { cost[at] = c; choiceLen[at] = len; choiceDist[at] = d; }
  }
  const toks = [];
  let i = n;
  while (i > 0) {
    const len = choiceLen[i];
    if (len === 1) { toks.push({ lit: data[i - 1] }); i -= 1; }
    else { toks.push({ len, dist: choiceDist[i] }); i -= len; }
  }
  toks.reverse();
  return toks;
}

function greedyParse(data, run) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 0x9e3779b1) >>> (32 - HASH_BITS);
  const longestAt = (i) => {
    const maxLen = Math.min(258, n - i);
    let bestLen = 0, bestDist = 0;
    if (i > 0 && data[i - 1] === data[i] && run[i] >= 3) { bestLen = Math.min(run[i], maxLen); bestDist = 1; }
    if (bestLen < maxLen) {
      let cand = prev[i];
      let walked = 0;
      while (cand >= 0 && walked < 64) {
        const dist = i - cand;
        if (dist > WINDOW) break;
        walked++;
        if (bestLen > 0 && (bestLen >= maxLen || data[cand + bestLen] !== data[i + bestLen])) { cand = prev[cand]; continue; }
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) { bestLen = len; bestDist = dist; if (len >= maxLen) break; }
        if (bestLen >= 32 && walked >= 16) break;
        cand = prev[cand];
      }
    }
    return { len: bestLen, dist: bestDist };
  };
  const toks = [];
  let i = 0;
  while (i < n) {
    if (i + 2 < n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (i + 2 >= n) { toks.push({ lit: data[i] }); i++; continue; }
    const m1 = longestAt(i);
    if (m1.len >= 3) {
      let take = true;
      if (i + 3 < n) {
        const h2 = hashAt(i + 1);
        const maxLen = Math.min(258, n - (i + 1));
        let bestLen = 0, bestDist = 0;
        if (data[i] === data[i + 1] && run[i + 1] >= 3) { bestLen = Math.min(run[i + 1], maxLen); bestDist = 1; }
        if (bestLen < maxLen) {
          let cand = head[h2];
          let walked = 0;
          while (cand >= 0 && walked < 32) {
            const dist = (i + 1) - cand;
            if (dist > WINDOW) break;
            walked++;
            if (bestLen > 0 && (bestLen >= maxLen || data[cand + bestLen] !== data[i + 1 + bestLen])) { cand = prev[cand]; continue; }
            let len = 0;
            while (len < maxLen && data[cand + len] === data[i + 1 + len]) len++;
            if (len > bestLen) { bestLen = len; bestDist = dist; if (len >= maxLen) break; }
            cand = prev[cand];
          }
        }
        if (bestLen > m1.len) take = false;
      }
      if (take) {
        toks.push({ len: m1.len, dist: m1.dist });
        for (let j = i + 1; j < i + m1.len && j + 2 < n; j++) {
          const h = hashAt(j);
          prev[j] = head[h];
          head[h] = j;
        }
        i += m1.len;
        continue;
      }
    }
    toks.push({ lit: data[i] });
    i++;
  }
  return toks;
}

function statsFromTokens(toks) {
  const lf = new Int32Array(286);
  const df = new Int32Array(30);
  for (const t of toks) {
    if (t.lit !== undefined) lf[t.lit]++;
    else { lf[lenSymbol(t.len)]++; df[distSymbol(t.dist)]++; }
  }
  lf[256] = 1;
  let anyDist = false;
  for (let s = 0; s < 30; s++) if (df[s] > 0) { anyDist = true; break; }
  if (!anyDist) df[0] = 1;
  return { lf, df };
}

function costsFromStats(lf, df) {
  const ll = buildLengths(lf, 15);
  const dl = buildLengths(df, 15);
  if (ll === null || dl === null) return null;
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(288);
  const distCost = new Float64Array(30);
  for (let s = 0; s < 288; s++) {
    const c = ll[s] > 0 ? ll[s] : FIXED_LITLEN[s];
    litCost[s] = c;
    lenCost[s] = c;
  }
  for (let s = 0; s < 30; s++) distCost[s] = dl[s] > 0 ? dl[s] : 5;
  return { litCost, lenCost, distCost };
}

function deflateOptimal2(data, iterations) {
  const run = runLengths(data);
  const toks0 = greedyParse(data, run);
  const st0 = statsFromTokens(toks0);
  let costs = costsFromStats(st0.lf, st0.df);
  if (costs === null) {
    costs = {
      litCost: Float64Array.from(FIXED_LITLEN),
      lenCost: Float64Array.from(FIXED_LITLEN),
      distCost: new Float64Array(30).fill(5),
    };
  }
  let bestZlib = null;
  let bestBytes = Infinity;
  for (let it = 0; it < iterations; it++) {
    const t2 = optimalParse2(data, costs.litCost, costs.lenCost, costs.distCost, run);
    const z = emitZlib(data, t2);
    if (z.length < bestBytes) { bestBytes = z.length; bestZlib = z; }
    const st = statsFromTokens(t2);
    const c2 = costsFromStats(st.lf, st.df);
    if (c2 === null) break;
    costs = c2;
  }
  return { zlib: bestZlib, bytes: bestBytes };
}

const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT_CODE = canonicalCodes(FIXED_LITLEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);
const BLOCK_INPUT = 262144;

function emitFixedBlock(w, block, last) {
  w.write(last, 1);
  w.write(1, 2);
  for (const t of block) {
    if (t.lit !== undefined) w.write(FIXED_LIT_CODE[t.lit], FIXED_LITLEN[t.lit]);
    else {
      const sym = lenSymbol(t.len);
      w.write(FIXED_LIT_CODE[sym], FIXED_LITLEN[sym]);
      if (LEN_EXT[sym - 257] > 0) w.write(t.len - LEN_BASE[sym - 257], LEN_EXT[sym - 257]);
      const ds = distSymbol(t.dist);
      w.write(FIXED_DIST_CODE[ds], 5);
      if (DIST_EXT[ds] > 0) w.write(t.dist - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  w.write(FIXED_LIT_CODE[256], FIXED_LITLEN[256]);
}

function emitZlib(data, toks) {
  const blocks = [];
  let cur = [], curIn = 0;
  for (const t of toks) {
    const inLen = t.lit !== undefined ? 1 : t.len;
    if (cur.length > 0 && curIn + inLen > BLOCK_INPUT) { blocks.push(cur); cur = []; curIn = 0; }
    cur.push(t);
    curIn += inLen;
  }
  if (cur.length > 0) blocks.push(cur);
  const w = new BitWriter(data.length * 2 + 65536);
  w.buf[w.pos++] = 0x78; w.buf[w.pos++] = 0xda;
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi];
    const last = bi === blocks.length - 1 ? 1 : 0;
    const lf = new Int32Array(286);
    const df = new Int32Array(30);
    for (const t of block) {
      if (t.lit !== undefined) lf[t.lit]++;
      else { lf[lenSymbol(t.len)]++; df[distSymbol(t.dist)]++; }
    }
    lf[256] = 1;
    let anyDist = false;
    for (let s = 0; s < 30; s++) if (df[s] > 0) { anyDist = true; break; }
    if (!anyDist) df[0] = 1;
    const ll = buildLengths(lf, 15);
    const dl = buildLengths(df, 15);
    if (ll === null || dl === null) { emitFixedBlock(w, block, last); continue; }
    let hlit = 286;
    while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
    const litCode = canonicalCodes(ll);
    const distCode = canonicalCodes(dl);
    const allLens = new Int32Array(hlit + hdist);
    for (let i = 0; i < hlit; i++) allLens[i] = ll[i];
    for (let i = 0; i < hdist; i++) allLens[hlit + i] = dl[i];
    const clSyms = [], clExtra = [];
    let idx = 0;
    while (idx < allLens.length) {
      const v = allLens[idx];
      let run = 1;
      while (idx + run < allLens.length && allLens[idx + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const take = Math.min(r, 138); clSyms.push(18); clExtra.push(take - 11); r -= take; }
        if (r >= 3) { clSyms.push(17); clExtra.push(r - 3); r = 0; }
        while (r > 0) { clSyms.push(0); clExtra.push(0); r--; }
      } else {
        clSyms.push(v); clExtra.push(0);
        let r = run - 1;
        while (r >= 3) { const take = Math.min(r, 6); clSyms.push(16); clExtra.push(take - 3); r -= take; }
        while (r > 0) { clSyms.push(v); clExtra.push(0); r--; }
      }
      idx += run;
    }
    const clf = new Int32Array(19);
    for (const s of clSyms) clf[s]++;
    const clLen = buildLengths(clf, 7);
    if (clLen === null) { emitFixedBlock(w, block, last); continue; }
    const clCode = canonicalCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.write(last, 1);
    w.write(2, 2);
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < clSyms.length; k++) {
      const s = clSyms[k];
      w.write(clCode[s], clLen[s]);
      if (s === 16) w.write(clExtra[k], 2);
      else if (s === 17) w.write(clExtra[k], 3);
      else if (s === 18) w.write(clExtra[k], 7);
    }
    for (const t of block) {
      if (t.lit !== undefined) w.write(litCode[t.lit], ll[t.lit]);
      else {
        const sym = lenSymbol(t.len);
        w.write(litCode[sym], ll[sym]);
        if (LEN_EXT[sym - 257] > 0) w.write(t.len - LEN_BASE[sym - 257], LEN_EXT[sym - 257]);
        const ds = distSymbol(t.dist);
        w.write(distCode[ds], dl[ds]);
        if (DIST_EXT[ds] > 0) w.write(t.dist - DIST_BASE[ds], DIST_EXT[ds]);
      }
    }
    w.write(litCode[256], ll[256]);
  }
  w.align();
  const ad = adler32(data);
  w.buf[w.pos++] = (ad >>> 24) & 0xff;
  w.buf[w.pos++] = (ad >>> 16) & 0xff;
  w.buf[w.pos++] = (ad >>> 8) & 0xff;
  w.buf[w.pos++] = ad & 0xff;
  return w.result();
}

// Compresses the filtered stream with the optimal parser (1 DP pass after a
// greedy seed). Falls back to zlib level 9 if that is ever smaller.
function compressFiltered(data) {
  return deflateOptimal2(data, 1).zlib;
}

// ---------- encode one image ----------
function encodePng(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    // Work-budgeted trials: fixed 0 plus the per-row adaptive 'pairs' (which
    // already picks among all five filters per row). Fixed 1/2/4 and 'minsum'
    // never won on the practice set; each trial costs a zlib-9 pass.
    const choices = [0, 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 9, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, zlib, bytes };
    }
  }
  const opt = deflateOptimal2(best.data, 1);
  const zlib = opt.zlib.length < best.zlib.length ? opt.zlib : best.zlib;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: ${image.width}x${image.height}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
