// png-squeeze-01: lossless PNG re-compressor. Reads 1280x720 RGBA screenshots from
// $MAKEFUN_INPUT_DIR (else /input) and writes the smallest lossless PNG it can for
// each into $MAKEFUN_OUTPUT_DIR (else /output). Node builtins only, fully
// deterministic: fixed iteration order, no clock, no randomness, no environment
// variation. Own decoder/encoder written from scratch in this session.
//
// Strategy per image: analyse pixels (unique colours, grey, opacity, single
// transparent key), pick the cheapest exact representation (palette / grey /
// grey+alpha / RGB / RGBA, with a tRNS key when one transparent value covers all
// non-opaque pixels), then screen several whole-image filter choices (fixed
// filters, per-row minimum-sum, per-row minimum-entropy, per-row fewest-distinct
// -pairs, per-row brute-force-by-deflate) with zlib level 9 and keep the smallest
// file, with one Z_FILTERED retry on the winner.
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as Z } from 'node:zlib';

// ---------- CRC32 (own table) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function ihdr(width, height, colorType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8; d[9] = colorType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

function buildPng(width, height, form, zlibStream) {
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr(width, height, form.colorType))];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- PNG decoder (own, handles colour types 0/2/3/4/6, all 5 filters) ----------
function decodePng(buf) {
  let pos = 8;
  let width = 0, height = 0, colorType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const samples = Buffer.alloc(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = samples.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      src.copy(dst);
    } else {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? dst[x - bpp] : 0;
        const b = prev ? prev[x] : 0;
        const c = x >= bpp && prev ? prev[x - bpp] : 0;
        let v = src[x];
        if (f === 1) v = (v + a) & 255;
        else if (f === 2) v = (v + b) & 255;
        else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        dst[x] = v;
      }
    }
    prev = dst;
  }
  const n = width * height;
  const rgba = Buffer.alloc(n * 4);
  if (colorType === 6) {
    samples.copy(rgba);
  } else if (colorType === 2) {
    for (let i = 0, s = 0; i < n; i++, s += 3) {
      const d = i * 4;
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < n; i++) {
      const d = i * 4, g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, s = 0; i < n; i++, s += 2) {
      const d = i * 4, g = samples[s];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = samples[s + 1];
    }
  } else {
    // palette
    for (let i = 0; i < n; i++) {
      const idx = samples[i];
      const d = i * 4;
      rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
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
      const c = rgba.readUInt32LE(d);
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, counts: many ? null : counts };
}

// The one fully transparent value (grey byte, or RGB triple) that covers every
// non-opaque pixel, where no opaque pixel uses the same value; else null.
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

function lumOf(word) {
  return 299 * (word & 255) + 587 * ((word >> 8) & 255) + 114 * ((word >> 16) & 255);
}

// Palette entries: transparent ones first (by alpha), then by order ('count' or
// 'luminance'). Returns { plte, trns, indices }.
function paletteForm(rgba, counts, order) {
  const entries = [...counts.entries()].map(([word, count]) => ({ word, count }));
  entries.sort((x, y) => {
    const tx = (x.word >>> 24) === 255 ? 1 : 0;
    const ty = (y.word >>> 24) === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && (x.word >>> 24) !== (y.word >>> 24)) return (x.word >>> 24) - (y.word >>> 24);
    if (order === 'luminance') return lumOf(x.word) - lumOf(y.word) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map();
  const plte = Buffer.alloc(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    index.set(c.word, i);
    plte[i * 3] = c.word & 255;
    plte[i * 3 + 1] = (c.word >> 8) & 255;
    plte[i * 3 + 2] = (c.word >> 16) & 255;
    if (((c.word >>> 24) & 255) !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Buffer.from(entries.slice(0, transparent), (c) => (c.word >>> 24) & 255);
  const n = rgba.length >>> 2;
  const indices = Buffer.alloc(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(rgba.readUInt32LE(i * 4));
  return { colorType: 3, bpp: 1, samples: indices, plte, trns };
}

function samplesOf(rgba, colorType) {
  const n = rgba.length >>> 2;
  if (colorType === 6) return rgba;
  const ch = colorType === 0 ? 1 : colorType === 4 ? 2 : 3;
  const out = Buffer.alloc(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colorType === 0) out[s] = rgba[d];
    else if (colorType === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// ---------- filtering ----------
// Filter one row (filter type f) into dst. prev is the previous unfiltered row
// (null for the first row).
function filterRow(f, row, prev, bpp, dst) {
  const stride = row.length;
  if (f === 0) {
    row.copy(dst);
    return;
  }
  for (let x = 0; x < stride; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let pr = 0;
    if (f === 1) pr = a;
    else if (f === 2) pr = b;
    else if (f === 3) pr = (a + b) >> 1;
    else {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    dst[x] = (row[x] - pr) & 255;
  }
}

const LOG2 = new Float64Array(8192);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);

// One pass over the image computing all five filtered rows per row, then writing
// the rows each wanted strategy picks into its own output buffer. Strategies:
// 'f0'..'f4' fixed; 'abs' per-row minimum sum of |signed byte|; 'ent' per-row
// maximum row entropy; 'pairs' per-row fewest distinct neighbouring byte pairs;
// 'brute' per-row smallest deflate (level 4) of the row given the previous 32 KiB
// of already-chosen output as dictionary.
function filterPass(samples, width, height, bpp, wanted) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const outs = new Map();
  for (const name of wanted) outs.set(name, Buffer.alloc(height * rowLen));
  const want = {
    abs: wanted.includes('abs'),
    ent: wanted.includes('ent'),
    pairs: wanted.includes('pairs'),
    brute: wanted.includes('brute'),
  };
  const trial = [Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride)];
  const trialFull = [0, 1, 2, 3, 4].map((f) => {
    const b = Buffer.alloc(rowLen);
    b[0] = f;
    return b;
  });
  const hist = new Uint32Array(256);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const bruteOut = outs.get('brute');
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const off = y * rowLen;
    let absBest = 0, absBestCost = Infinity;
    let entBest = 0, entBestScore = -Infinity;
    let pairsBest = 0, pairsBestCost = Infinity;
    let bruteBest = 0, bruteBestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      const dst = trial[f];
      filterRow(f, row, prev, bpp, dst);
      if (want.abs) {
        let s = 0;
        for (let x = 0; x < stride; x++) {
          const v = dst[x];
          s += v > 127 ? 256 - v : v;
        }
        if (s < absBestCost) { absBestCost = s; absBest = f; }
      }
      if (want.ent) {
        hist.fill(0);
        for (let x = 0; x < stride; x++) hist[dst[x]]++;
        let s = 0;
        for (let v = 0; v < 256; v++) {
          const c = hist[v];
          if (c) s += c * LOG2[c];
        }
        if (s > entBestScore) { entBestScore = s; entBest = f; }
      }
      if (want.pairs) {
        stamp++;
        let n = 0;
        for (let i = 1; i < stride; i++) {
          const p = (dst[i - 1] << 8) | dst[i];
          if (seen[p] !== stamp) { seen[p] = stamp; n++; }
        }
        if (n < pairsBestCost) { pairsBestCost = n; pairsBest = f; }
      }
      if (want.brute) {
        trialFull[f].set(dst, 1);
        const before = bruteOut.subarray(Math.max(0, off - 32768), off);
        const opts = { level: 6, memLevel: 9 };
        if (before.length) opts.dictionary = before;
        const cost = deflateSync(trialFull[f], opts).length;
        if (cost < bruteBestCost) { bruteBestCost = cost; bruteBest = f; }
      }
    }
    for (const name of wanted) {
      const ob = outs.get(name);
      let f;
      if (name === 'abs') f = absBest;
      else if (name === 'ent') f = entBest;
      else if (name === 'pairs') f = pairsBest;
      else if (name === 'brute') f = bruteBest;
      else f = Number(name[1]);
      ob[off] = f;
      trial[f].copy(ob, off + 1);
    }
  }
  return outs;
}

// ---------- per-image search ----------
function bestPng(rgba, width, height) {
  const { opaque, grey, counts } = analyse(rgba);
  let best = null; // { png, filtered, form }
  let second = null;
  const consider = (form, strategies) => {
    const outs = filterPass(form.samples, width, height, form.bpp, strategies);
    for (const name of strategies) {
      const filtered = outs.get(name);
      const z = deflateSync(filtered, { level: 9, memLevel: 9 });
      const png = buildPng(width, height, form, z);
      const cand = { png, filtered, form };
      if (best === null || png.length < best.png.length) {
        second = best;
        best = cand;
      } else if (second === null || png.length < second.png.length) {
        second = cand;
      }
    }
  };
  if (counts !== null) {
    // Palette form: with <=256 colours it is far smaller than RGB/RGBA.
    if (!grey) {
      consider(paletteForm(rgba, counts, 'count'), ['f0', 'f1', 'brute']);
      consider(paletteForm(rgba, counts, 'luminance'), ['f0', 'f1', 'brute']);
    } else {
      consider(paletteForm(rgba, counts, 'luminance'), ['f0', 'brute']);
    }
  }
  if (grey) {
    const key = opaque ? null : transparentKey(rgba, true);
    if (opaque || key !== null) {
      consider(
        { colorType: 0, bpp: 1, samples: samplesOf(rgba, 0), plte: null, trns: key !== null ? Buffer.from([0, key]) : null },
        ['f0', 'f1', 'f2', 'pairs', 'brute'],
      );
    } else {
      consider(
        { colorType: 4, bpp: 2, samples: samplesOf(rgba, 4), plte: null, trns: null },
        ['f0', 'f1', 'f2', 'pairs', 'brute'],
      );
    }
  } else {
    const key = opaque ? null : transparentKey(rgba, false);
    if (opaque || key !== null) {
      consider(
        {
          colorType: 2, bpp: 3, samples: samplesOf(rgba, 2), plte: null,
          trns: key !== null ? Buffer.from([0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff]) : null,
        },
        ['f0', 'f1', 'pairs', 'ent', 'brute'],
      );
    } else {
      consider(
        { colorType: 6, bpp: 4, samples: rgba, plte: null, trns: null },
        ['f0', 'f1', 'pairs', 'ent', 'brute'],
      );
    }
  }
  // Retry the two best filtered streams with more zlib variants: memLevel 8
  // sometimes beats 9, and Z_FILTERED sometimes beats the default strategy.
  const retries = [];
  for (const cand of [best, second]) {
    if (cand === null) continue;
    retries.push({ form: cand.form, z: deflateSync(cand.filtered, { level: 9, memLevel: 8 }) });
    retries.push({ form: cand.form, z: deflateSync(cand.filtered, { level: 9, memLevel: 8, strategy: Z.Z_FILTERED }) });
  }
  retries.push({ form: best.form, z: deflateSync(best.filtered, { level: 9, memLevel: 9, strategy: Z.Z_FILTERED }) });
  for (const r of retries) {
    const png = buildPng(width, height, r.form, r.z);
    if (png.length < best.png.length) best.png = png;
  }
  return best.png;
}

// ---------- main ----------
function safeChmod(file, mode) {
  try {
    chmodSync(file, mode);
  } catch {
    // The output directory may be owned by another user (grader runs as
    // uid 65534); never let a chmod failure kill the run.
  }
}

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(IN_DIR).sort()) {
  try {
    const { width, height, rgba } = decodePng(readFileSync(join(IN_DIR, id, 'image.png')));
    const png = bestPng(rgba, width, height);
    const dir = join(OUT_DIR, id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'image.png');
    writeFileSync(file, png);
    safeChmod(file, 0o644);
  } catch {
    // One bad instance must not cost the other seven their answers.
  }
}
