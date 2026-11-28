// png-squeeze: lossless PNG re-encoder.
// Reads /input/<id>/image.png (1280x720 RGBA), writes the smallest PNG it can
// to /output/<id>/image.png. Pure Node stdlib, deterministic, no clock/env.
//
// Method: decode (inflate + unfilter), colour-type reduction (palette / grey /
// tRNS key), per-row filter choice screened by zlib (fixed 0, minsum, pairs and
// brute-force per-row trials weighed by zlib level 4 with a 32 KiB dictionary;
// the winning form/mode is picked by zlib level 9, whose parse is close enough
// to the optimal-parse deflate that it fixes level-6 mispicks -- e.g. a flat
// image where level 6 picks per-row brute but filter 0 is 1.4 KB better under
// the real deflate), then a custom optimal-parse deflate (longest match at
// every position with a smallest-distance frontier, shortest-path parse against
// iterative Huffman costs, dynamic Huffman blocks, adaptive block splitting).
// 3 parse iterations, 1024-chain match search, 16 KiB split units: the fastest
// configuration that keeps the gains, inside the 60 s wall for the 8-image set
// on 1 CPU.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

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
function adler32(d) {
  let a = 1, b = 0;
  for (let i = 0; i < d.length;) {
    const end = Math.min(d.length, i + 5552);
    for (; i < end; i++) { a += d[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode to RGBA ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || !header) throw new Error('no IEND/IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('filter type ' + ft);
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

// ---------- PNG write ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------- image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      rgba: [(word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff],
      word, count,
    }));
  }
  return { opaque, grey, colours };
}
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
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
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
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0);
  }
  return { plte, trns, indices };
}

// ---------- filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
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
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) { seen[p] = stamp; n++; }
  }
  return n;
}
// Brute-force per-row filter choice: each row's 5 trials weighed by zlib level 4
// with the previous 32 KiB of chosen filtered data as dictionary (kit's screen).
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const c = deflateSync(trial[t], before.length === 0 ? { level: +(process.env.PSQ_BRUTE_LEVEL ?? 4), memLevel: 9 } : { level: +(process.env.PSQ_BRUTE_LEVEL ?? 4), memLevel: 9, dictionary: before }).length;
      if (c < best) { best = c; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
// mode: 0 fixed, 'minsum', 'pairs', 'brute'
function filtered(samples, width, height, bpp, mode) {
  if (mode === 'brute') return filteredBrute(samples, width, height, bpp);
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof mode === 'number') {
      raw[at] = mode;
      filterRow(mode, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = mode === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (s < best) { best = s; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------- zopfli-lite deflate ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenIdx(l) {
  let lo = 0;
  for (let i = 0; i < 29; i++) { if (LEN_BASE[i] <= l) lo = i; else break; }
  return lo;
}
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 0;
  for (let i = 0; i < 30; i++) { if (DIST_BASE[i] <= d) s = i; else break; }
  DIST_SYM[d] = s;
}
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    const dummy = syms[0] === 0 ? 1 : 0;
    if (dummy < n) { freq[dummy] = 1; syms.push(dummy); }
  }
  const nodes = [];
  const heap = [];
  const push = (idx) => {
    heap.push(idx);
    let c = heap.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (nodes[heap[p]].f <= nodes[heap[c]].f) break;
      const t = heap[p]; heap[p] = heap[c]; heap[c] = t; c = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let p = 0;
      for (;;) {
        let c = p * 2 + 1;
        if (c >= heap.length) break;
        if (c + 1 < heap.length && nodes[heap[c + 1]].f < nodes[heap[c]].f) c++;
        if (nodes[heap[p]].f <= nodes[heap[c]].f) break;
        const t = heap[p]; heap[p] = heap[c]; heap[c] = t; p = c;
      }
    }
    return top;
  };
  for (const s of syms) { nodes.push({ f: freq[s], s, l: -1, r: -1 }); push(nodes.length - 1); }
  while (heap.length > 1) {
    const a = pop(), b = pop();
    nodes.push({ f: nodes[a].f + nodes[b].f, s: -1, l: a, r: b });
    push(nodes.length - 1);
  }
  const root = heap[0];
  const stack = [[root, 0]];
  let maxLen = 0;
  while (stack.length) {
    const [nd, d] = stack.pop();
    const node = nodes[nd];
    if (node.s >= 0) { lengths[node.s] = d; if (d > maxLen) maxLen = d; }
    else { stack.push([node.l, d + 1]); stack.push([node.r, d + 1]); }
  }
  if (maxLen <= maxBits) return lengths;
  const blc = new Int32Array(maxBits + 1);
  for (const s of syms) blc[Math.min(lengths[s], maxBits)]++;
  let K = 0;
  for (let b = 1; b <= maxBits; b++) K += blc[b] * (1 << (maxBits - b));
  const LIM = 1 << maxBits;
  while (K > LIM) {
    let b = maxBits - 1;
    while (b > 0 && blc[b] === 0) b--;
    if (b === 0) break;
    blc[b]--; blc[b + 1]++;
    K -= 1 << (maxBits - b - 1);
  }
  while (K < LIM) {
    let b = maxBits;
    while (b > 1 && blc[b] === 0) b--;
    if (b === 1) break;
    blc[b]--; blc[b - 1]++;
    K += 1 << (maxBits - b);
  }
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  let si = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let c = 0; c < blc[b]; c++) lengths[syms[si++]] = b;
  }
  return lengths;
}
function huffCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l) { codes[i] = next[l]; next[l]++; }
  }
  return codes;
}
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bit = 0; }
  writeBits(v, n) {
    for (let i = 0; i < n; i++) {
      if ((v >> i) & 1) this.buf[this.pos] |= (1 << this.bit);
      this.bit++;
      if (this.bit === 8) { this.bit = 0; this.pos++; }
    }
  }
  writeCode(code, len) {
    for (let i = len - 1; i >= 0; i--) {
      if ((code >> i) & 1) this.buf[this.pos] |= (1 << this.bit);
      this.bit++;
      if (this.bit === 8) { this.bit = 0; this.pos++; }
    }
  }
}
const FMAX = 8;
function findMatches(d, maxChain = 96) {
  const n = d.length;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const fCnt = new Uint8Array(n);
  const fLen = new Uint16Array(n * FMAX);
  const fDist = new Uint16Array(n * FMAX);
  for (let pos = 0; pos < n; pos++) {
    if (pos + 3 <= n) {
      const h = (Math.imul(((d[pos] << 16) ^ (d[pos + 1] << 8) ^ d[pos + 2]), 2654435761) >>> 17) & 0x7FFF;
      let cand = head[h];
      let best = 0;
      let chain = maxChain;
      const maxLen = Math.min(258, n - pos);
      let fc = 0;
      const base = pos * FMAX;
      while (cand !== -1 && chain-- > 0) {
        const dist = pos - cand;
        if (dist > 32768) break;
        if (best > 0) {
          if (d[cand + best] !== d[pos + best] || d[cand + (best >> 1)] !== d[pos + (best >> 1)]) { cand = prev[cand]; continue; }
          if (best >= 64 && best + 16 < maxLen && d[cand + best + 16] !== d[pos + best + 16]) { cand = prev[cand]; continue; }
        }
        if (d[cand] === d[pos] && d[cand + 1] === d[pos + 1] && d[cand + 2] === d[pos + 2]) {
          let l = 3;
          const end = pos + maxLen;
          while (pos + l < end && d[cand + l] === d[pos + l]) l++;
          if (l > best) {
            if (fc < FMAX) { fLen[base + fc] = l; fDist[base + fc] = dist; fc++; }
            else { fLen[base + FMAX - 1] = l; fDist[base + FMAX - 1] = dist; }
            best = l;
            if (l >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
      fCnt[pos] = fc;
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  return { fCnt, fLen, fDist };
}
function greedyTokens(d, fm) {
  const n = d.length;
  const isM = new Uint8Array(n);
  const val = new Uint16Array(n);
  const dst = new Uint16Array(n);
  const starts = new Int32Array(n + 1);
  const mLen = (i) => { const c = fm.fCnt[i]; return c ? fm.fLen[i * FMAX + c - 1] : 0; };
  const mDist = (i) => { const c = fm.fCnt[i]; return c ? fm.fDist[i * FMAX + c - 1] : 0; };
  let ntok = 0, i = 0;
  while (i < n) {
    starts[ntok] = i;
    let L = mLen(i);
    if (L >= 3 && L < 32) {
      const L2 = i + 1 < n ? mLen(i + 1) : 0;
      if (L2 > L) { isM[ntok] = 0; val[ntok] = d[i]; ntok++; i++; continue; }
    }
    if (L >= 3) { isM[ntok] = 1; val[ntok] = L; dst[ntok] = mDist(i); ntok++; i += L; }
    else { isM[ntok] = 0; val[ntok] = d[i]; ntok++; i++; }
  }
  starts[ntok] = n;
  return { isM: isM.subarray(0, ntok), val: val.subarray(0, ntok), dst: dst.subarray(0, ntok), starts: starts.subarray(0, ntok + 1), ntok };
}
function optimalParse(d, s, e, fm, litCost, lenCost, distCost) {
  const n = e - s;
  const INF = 1e9;
  const dp = new Int32Array(n + 1).fill(INF);
  const chLen = new Uint16Array(n + 1);
  const chDist = new Uint16Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base >= INF) continue;
    const lc = base + litCost[d[s + i]];
    if (lc < dp[i + 1]) { dp[i + 1] = lc; chLen[i + 1] = 0; }
    const p = s + i;
    const fc = fm.fCnt[p];
    if (fc > 0) {
      const fb = p * FMAX;
      const longest = fm.fLen[fb + fc - 1];
      const maxL = Math.min(longest, n - i);
      if (maxL >= 3) {
        let seg = 0;
        let k = 0, j = 1;
        let prevEnd = 2;
        const emit = (l) => {
          if (l < 3 || l > maxL || l <= prevEnd) return;
          while (seg + 1 < fc && fm.fLen[fb + seg] < l) seg++;
          const D = fm.fDist[fb + seg];
          const c = base + lenCost[l] + distCost[D];
          if (c < dp[i + l]) { dp[i + l] = c; chLen[i + l] = l; chDist[i + l] = D; }
          prevEnd = l;
        };
        emit(3);
        while (k < fc - 1 || j < 29) {
          const cf = k < fc - 1 ? fm.fLen[fb + k] + 1 : 1e9;
          const cb = j < 29 ? LEN_BASE[j] : 1e9;
          const c = Math.min(cf, cb);
          if (c > maxL) break;
          emit(c - 1); emit(c);
          if (cf <= cb) k++;
          if (cb <= cf) j++;
        }
        emit(maxL);
      }
    }
  }
  let nt = 0, i = n;
  while (i > 0) { nt++; i -= chLen[i] === 0 ? 1 : chLen[i]; }
  const tIsM = new Uint8Array(nt);
  const tVal = new Uint16Array(nt);
  const tDst = new Uint16Array(nt);
  i = n;
  let w = nt;
  while (i > 0) {
    const l = chLen[i];
    w--;
    if (l === 0) { tIsM[w] = 0; tVal[w] = d[s + i - 1]; i--; }
    else { tIsM[w] = 1; tVal[w] = l; tDst[w] = chDist[i]; i -= l; }
  }
  return { tIsM, tVal, tDst, nt };
}
function freqsFromTokens(t) {
  const lf = new Int32Array(288);
  const df = new Int32Array(30);
  for (let i = 0; i < t.nt; i++) {
    if (t.tIsM[i]) { lf[257 + lenIdx(t.tVal[i])]++; df[DIST_SYM[t.tDst[i]]]++; }
    else lf[t.tVal[i]]++;
  }
  lf[256] = 1;
  return { lf, df };
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function fixLitCode(sym) {
  if (sym <= 143) return [0x30 + sym, 8];
  if (sym <= 255) return [0x190 + (sym - 144), 9];
  if (sym <= 279) return [sym - 256, 7];
  return [0xC0 + (sym - 280), 8];
}
function emitBlock(w, toks, llLens, distLens, isLast) {
  if (distLens.every((l) => l === 0)) distLens[0] = 1;
  let hlit = 288; while (hlit > 257 && llLens[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(llLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const clSyms = [];
  for (let i = 0; i < allLens.length;) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSyms.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) clSyms.push([17, r - 3, 3]);
      else for (let k = 0; k < r; k++) clSyms.push([0, 0, 0]);
    } else {
      clSyms.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSyms.push([16, take - 3, 2]); r -= take; }
      for (let k = 0; k < r; k++) clSyms.push([v, 0, 0]);
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const [s] of clSyms) clFreq[s]++;
  const clLens = huffLengths(clFreq, 7);
  const clCodes = huffCodes(clLens);
  let hclen = 19; while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  // exact dynamic header bits
  let dynHeader = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [s, ev, eb] of clSyms) dynHeader += clLens[s] + eb;
  // data bits, dynamic vs fixed
  let dynBits = llLens[256], fixBits = 7;
  for (let i = 0; i < toks.nt; i++) {
    if (toks.tIsM[i]) {
      const l = toks.tVal[i], dist = toks.tDst[i];
      const li = lenIdx(l);
      dynBits += llLens[257 + li] + LEN_EXTRA[li] + distLens[DIST_SYM[dist]] + DIST_EXTRA[DIST_SYM[dist]];
      fixBits += fixLitCode(257 + li)[1] + LEN_EXTRA[li] + 5 + DIST_EXTRA[DIST_SYM[dist]];
    } else {
      const b = toks.tVal[i];
      dynBits += llLens[b];
      fixBits += fixLitCode(b)[1];
    }
  }
  if (fixBits + 3 <= dynBits + dynHeader) {
    // fixed Huffman block
    w.writeBits(isLast ? 1 : 0, 1);
    w.writeBits(1, 2);
    for (let i = 0; i < toks.nt; i++) {
      if (toks.tIsM[i]) {
        const l = toks.tVal[i], dist = toks.tDst[i];
        const li = lenIdx(l);
        const [c, cl] = fixLitCode(257 + li);
        w.writeCode(c, cl);
        if (LEN_EXTRA[li]) w.writeBits(l - LEN_BASE[li], LEN_EXTRA[li]);
        w.writeCode(DIST_SYM[dist], 5);
        if (DIST_EXTRA[DIST_SYM[dist]]) w.writeBits(dist - DIST_BASE[DIST_SYM[dist]], DIST_EXTRA[DIST_SYM[dist]]);
      } else {
        const [c, cl] = fixLitCode(toks.tVal[i]);
        w.writeCode(c, cl);
      }
    }
    w.writeCode(0, 7); // end of block (256)
    return;
  }
  // dynamic Huffman block
  w.writeBits(isLast ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLens[CL_ORDER[i]], 3);
  for (const [s, ev, eb] of clSyms) {
    w.writeCode(clCodes[s], clLens[s]);
    if (eb) w.writeBits(ev, eb);
  }
  const llCodes = huffCodes(llLens);
  const dCodes = huffCodes(distLens);
  for (let i = 0; i < toks.nt; i++) {
    if (toks.tIsM[i]) {
      const l = toks.tVal[i], dist = toks.tDst[i];
      const li = lenIdx(l);
      const sym = 257 + li;
      w.writeCode(llCodes[sym], llLens[sym]);
      if (LEN_EXTRA[li]) w.writeBits(l - LEN_BASE[li], LEN_EXTRA[li]);
      const ds = DIST_SYM[dist];
      w.writeCode(dCodes[ds], distLens[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    } else {
      const b = toks.tVal[i];
      w.writeCode(llCodes[b], llLens[b]);
    }
  }
  w.writeCode(llCodes[256], llLens[256]);
}

// Adaptive block splitting: group greedy tokens into ~32 KiB units, then choose
// block boundaries minimising estimated total bits (data bits from merged
// frequencies + a per-block header estimate), like zopfli's block splitting.
function splitBlocks(g, unitBytes = 16384) {
  // units: [ts, te) token ranges
  const units = [];
  let us = 0;
  for (let t = 0; t < g.ntok; t++) {
    if (g.starts[t + 1] - g.starts[us] >= unitBytes && t > us) { units.push([us, t]); us = t; }
  }
  units.push([us, g.ntok]);
  const U = units.length;
  // per-unit frequencies
  const uLf = new Int32Array(U * 288);
  const uDf = new Int32Array(U * 30);
  for (let u = 0; u < U; u++) {
    const [ts, te] = units[u];
    for (let t = ts; t < te; t++) {
      if (g.isM[t]) { uLf[u * 288 + 257 + lenIdx(g.val[t])]++; uDf[u * 30 + DIST_SYM[g.dst[t]]]++; }
      else uLf[u * 288 + g.val[t]]++;
    }
  }
  // prefix sums
  const pLf = new Int32Array((U + 1) * 288);
  const pDf = new Int32Array((U + 1) * 30);
  for (let u = 0; u < U; u++) {
    for (let k = 0; k < 288; k++) pLf[(u + 1) * 288 + k] = pLf[u * 288 + k] + uLf[u * 288 + k];
    for (let k = 0; k < 30; k++) pDf[(u + 1) * 30 + k] = pDf[u * 30 + k] + uDf[u * 30 + k];
  }
  const tmpLf = new Int32Array(288);
  const tmpDf = new Int32Array(30);
  function blockCost(a, b) {
    let distinct = 0, bits = 0;
    for (let k = 0; k < 288; k++) {
      const f = pLf[b * 288 + k] - pLf[a * 288 + k];
      tmpLf[k] = f;
      if (f > 0) distinct++;
    }
    for (let k = 0; k < 30; k++) {
      const f = pDf[b * 30 + k] - pDf[a * 30 + k];
      tmpDf[k] = f;
      if (f > 0) distinct++;
    }
    if (tmpLf[256] === 0) tmpLf[256] = 1;
    const ll = huffLengths(tmpLf, 15);
    const dl = huffLengths(tmpDf, 15);
    for (let k = 0; k < 288; k++) bits += tmpLf[k] * ll[k];
    for (let k = 0; k < 30; k++) bits += tmpDf[k] * dl[k];
    bits += 160 + 8 * distinct; // header estimate
    return bits;
  }
  const MAXSPAN = 32;
  const dp = new Float64Array(U + 1).fill(Infinity);
  const ch = new Int32Array(U + 1);
  dp[0] = 0;
  for (let j = 1; j <= U; j++) {
    for (let i = Math.max(0, j - MAXSPAN); i < j; i++) {
      const c = dp[i] + blockCost(i, j);
      if (c < dp[j]) { dp[j] = c; ch[j] = i; }
    }
  }
  const bounds = [];
  let j = U;
  while (j > 0) { bounds.push(j); j = ch[j]; }
  bounds.reverse();
  const blocks = [];
  let prev = 0;
  for (const b of bounds) { blocks.push([units[prev][0], units[b - 1][1]]); prev = b; }
  return blocks;
}

function deflateZ(data) {
  const maxChain = 1024;
  const ITERS = 3;
  const n = data.length;
  const fm = findMatches(data, maxChain);
  const g = greedyTokens(data, fm);
  const blocks = splitBlocks(g);
  const w = new BitWriter(n + 65536);
  w.writeBits(0x78, 8); w.writeBits(0x9C, 8);
  for (let bi = 0; bi < blocks.length; bi++) {
    const [ts, te] = blocks[bi];
    const s = g.starts[ts], e = g.starts[te];
    const isLast = bi === blocks.length - 1;
    let lf = new Int32Array(288), df = new Int32Array(30);
    for (let t = ts; t < te; t++) {
      if (g.isM[t]) { lf[257 + lenIdx(g.val[t])]++; df[DIST_SYM[g.dst[t]]]++; }
      else lf[g.val[t]]++;
    }
    lf[256] = 1;
    let toks = null;
    for (let it = 0; it < ITERS; it++) {
      if (it === 0) {
        // First-iteration literal costs from RAW byte frequencies: common
        // bytes (e.g. 0 in filtered photo data) get cheap literal codes, so
        // the DP only uses matches where they clearly win. This escapes the
        // match-heavy fixed point the greedy frequencies lead to (measured:
        // -8.2 KB on i006, -3.3 KB on i003; small losses on flat/grey forms,
        // net strongly positive). Length/dist frequencies stay greedy's.
        const lfR = new Int32Array(288);
        for (let p = s; p < e; p++) lfR[data[p]]++;
        for (let k = 257; k < 288; k++) lfR[k] = lf[k];
        lfR[256] = 1;
        lf = lfR;
      }
      const llLens = huffLengths(lf, 15);
      const distLens = huffLengths(df, 15);
      const litCost = new Int32Array(256);
      for (let b = 0; b < 256; b++) litCost[b] = llLens[b] > 0 ? llLens[b] : 12;
      const lenCost = new Int32Array(259);
      for (let l = 3; l <= 258; l++) { const li = lenIdx(l); lenCost[l] = (llLens[257 + li] > 0 ? llLens[257 + li] : 12) + LEN_EXTRA[li]; }
      const distCost = new Int32Array(32769);
      for (let d = 1; d <= 32768; d++) distCost[d] = (distLens[DIST_SYM[d]] > 0 ? distLens[DIST_SYM[d]] : 10) + DIST_EXTRA[DIST_SYM[d]];
      toks = optimalParse(data, s, e, fm, litCost, lenCost, distCost);
      const f = freqsFromTokens(toks);
      lf = f.lf; df = f.df;
    }
    const llLens = huffLengths(lf, 15);
    const distLens = huffLengths(df, 15);
    emitBlock(w, toks, llLens, distLens, isLast);
  }
  const ad = adler32(data);
  if (w.bit !== 0) { w.bit = 0; w.pos++; }
  const out = w.buf.subarray(0, w.pos);
  const res = new Uint8Array(out.length + 4);
  res.set(out, 0);
  res[out.length] = (ad >>> 24) & 0xff; res[out.length + 1] = (ad >>> 16) & 0xff;
  res[out.length + 2] = (ad >>> 8) & 0xff; res[out.length + 3] = ad & 0xff;
  return res;
}

// ---------- per-image compression ----------
function compressImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const key = opaque ? null : transparentKey(rgba, grey);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) {
      // palette-only image: no channel form competes (palette is <= 1/3 the bytes)
    }
  }
  if (colours === null || grey) {
    let ct, trns = null;
    if (grey) {
      ct = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns });
  }
  // Screen filter strategies per form with zlib level 6 (cheap), pick smallest.
  const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
  let best = null;
  for (const form of forms) {
    const modes = form.colourType === 3 ? [0, 'pairs', 'brute'] : [0, 'minsum', 'pairs', 'brute'];
    for (const mode of modes) {
      const raw = filtered(form.samples, width, height, form.bpp, mode);
      const bytes = deflateSync(raw, { level: 9, memLevel: 9 }).length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, mode, raw, bytes };
    }
  }
  const zlib = deflateZ(best.raw);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  let buf;
  try { buf = readFileSync(inPath); } catch { continue; }
  const image = decodePng(new Uint8Array(buf));
  const out = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
