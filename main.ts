import * as fs from 'node:fs';
import * as path from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_OUTPUT = 4 * 1024 * 1024;
const LARGE_FILTERED_SIZE = 1200000;
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const result = Buffer.allocUnsafe(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4, 4, 'ascii');
  result.set(data, 8);
  result.writeUInt32BE(crc32(result.subarray(4, data.length + 8)), data.length + 8);
  return result;
}

function writePNG(width, height, form, compressed) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = form.type;
  const parts = [SIGNATURE, chunk('IHDR', header)];
  if (form.palette) parts.push(chunk('PLTE', form.palette));
  if (form.transparency) parts.push(chunk('tRNS', form.transparency));
  parts.push(chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePNG(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error('Invalid PNG signature');
  let width = 0, height = 0, type = -1, palette, transparency;
  let ended = false, sawHeader = false;
  const idat = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error('Truncated PNG chunk');
    const name = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) {
      throw new Error('Invalid PNG CRC');
    }
    if (name === 'IHDR') {
      if (sawHeader || length !== 13) throw new Error('Invalid IHDR');
      sawHeader = true;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      type = data[9];
      if (!width || !height || data[8] !== 8 || data[10] || data[11] || data[12]) throw new Error('Unsupported PNG format');
    } else if (name === 'PLTE') palette = data;
    else if (name === 'tRNS') transparency = data;
    else if (name === 'IDAT') idat.push(data);
    else if (name === 'IEND') { ended = true; break; }
    offset = end;
  }
  const bpp = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[type];
  if (!sawHeader || !ended || !bpp || !idat.length) throw new Error('Incomplete or unsupported PNG');
  const stride = width * bpp;
  const expected = height * (stride + 1);
  if (!Number.isSafeInteger(expected) || expected > 256 * 1024 * 1024) throw new Error('PNG too large');
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (raw.length !== expected) throw new Error('Invalid scanline length');
  const samples = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1), row = y * stride;
    const filter = raw[src];
    if (filter > 4) throw new Error('Invalid PNG filter');
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? samples[row + x - bpp] : 0;
      const b = y ? samples[row + x - stride] : 0;
      const c = y && x >= bpp ? samples[row + x - stride - bpp] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = (a + b) >>> 1;
      else if (filter === 4) predictor = paeth(a, b, c);
      samples[row + x] = (raw[src + 1 + x] + predictor) & 255;
    }
  }
  if (type === 3 && (!palette || palette.length % 3 || !palette.length || palette.length > 768)) throw new Error('Invalid palette');
  const greyKey = type === 0 && transparency && transparency.length === 2 ? transparency.readUInt16BE(0) : -1;
  const rgbKey = type === 2 && transparency && transparency.length === 6
    ? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)] : null;
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0, s = 0; p < rgba.length; p += 4, s += bpp) {
    let r, g, b, a = 255;
    if (type === 0 || type === 4) {
      r = g = b = samples[s];
      a = type === 4 ? samples[s + 1] : r === greyKey ? 0 : 255;
    } else if (type === 3) {
      const index = samples[s], base = index * 3;
      if (base + 2 >= palette.length) throw new Error('Invalid palette index');
      r = palette[base]; g = palette[base + 1]; b = palette[base + 2];
      a = transparency && index < transparency.length ? transparency[index] : 255;
    } else {
      r = samples[s]; g = samples[s + 1]; b = samples[s + 2];
      a = type === 6 ? samples[s + 3] : rgbKey && r === rgbKey[0] && g === rgbKey[1] && b === rgbKey[2] ? 0 : 255;
    }
    rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b; rgba[p + 3] = a;
  }
  return { width, height, rgba };
}

function pixelKey(rgba, p) {
  return ((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0;
}

function analyse(rgba) {
  let opaque = true, grey = true, palettePossible = true;
  let transparentRGB = -1, binarySingle = true;
  const colours = new Map();
  // Only the cardinality zero/one/many matters for transparent colours.
  // Stop retaining that set at two entries to keep memory bounded.
  const transparentColours = new Set();
  for (let p = 0; p < rgba.length; p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2], a = rgba[p + 3];
    if (r !== g || r !== b) grey = false;
    const key = pixelKey(rgba, p);
    if (a !== 255) {
      opaque = false;
      if (transparentColours.size < 2) transparentColours.add(key);
      const rgb = key >>> 8;
      if (a !== 0 || (transparentRGB !== -1 && transparentRGB !== rgb)) binarySingle = false;
      if (transparentRGB === -1) transparentRGB = rgb;
    }
    if (palettePossible) {
      const entry = colours.get(key);
      if (entry) entry.count++;
      else if (colours.size === 256) { palettePossible = false; colours.clear(); }
      else colours.set(key, { key, r, g, b, a, count: 1 });
    }
  }
  // A tRNS key also makes any opaque pixel of that RGB transparent.
  // Reject that representation when such a collision exists.
  if (!opaque && binarySingle) {
    for (let p = 0; p < rgba.length; p += 4) {
      if (rgba[p + 3] === 255 && (pixelKey(rgba, p) >>> 8) === transparentRGB) {
        binarySingle = false;
        break;
      }
    }
  }
  return { opaque, grey, palettePossible, colours, transparentColours, transparentRGB, binarySingle };
}

function* formsFor(image) {
  const { rgba, width, height } = image;
  const info = analyse(rgba);
  const pixels = width * height;
  if (info.palettePossible) {
    const entries = [...info.colours.values()];
    for (let order = 0; order < 2; order++) {
      const sorted = entries.slice().sort((a, b) => {
        const group = Number(a.a === 255) - Number(b.a === 255);
        if (group) return group;
        if (order === 0) {
          if (a.a !== 255 && a.a !== b.a) return a.a - b.a;
          return b.count - a.count || a.key - b.key;
        }
        const luminance = (299 * a.r + 587 * a.g + 114 * a.b) - (299 * b.r + 587 * b.g + 114 * b.b);
        return luminance || a.a - b.a || a.key - b.key;
      });
      const palette = Buffer.allocUnsafe(sorted.length * 3);
      const indices = new Map();
      let lastTransparent = -1;
      for (let i = 0; i < sorted.length; i++) {
        const e = sorted[i];
        palette[i * 3] = e.r; palette[i * 3 + 1] = e.g; palette[i * 3 + 2] = e.b;
        indices.set(e.key, i);
        if (e.a !== 255) lastTransparent = i;
      }
      const transparency = lastTransparent < 0 ? undefined : Buffer.from(sorted.slice(0, lastTransparent + 1).map(e => e.a));
      const samples = Buffer.allocUnsafe(pixels);
      for (let i = 0; i < pixels; i++) samples[i] = indices.get(pixelKey(rgba, i * 4));
      yield { type: 3, bpp: 1, samples, palette, transparency };
    }
  }
  if (info.grey && (info.opaque || info.binarySingle)) {
    const samples = Buffer.allocUnsafe(pixels);
    for (let i = 0; i < pixels; i++) samples[i] = rgba[i * 4];
    let transparency;
    if (!info.opaque) {
      transparency = Buffer.alloc(2);
      transparency.writeUInt16BE(info.transparentRGB & 255);
    }
    yield { type: 0, bpp: 1, samples, transparency };
  }
  if (info.grey) {
    const samples = Buffer.allocUnsafe(pixels * 2);
    for (let i = 0; i < pixels; i++) { samples[i * 2] = rgba[i * 4]; samples[i * 2 + 1] = rgba[i * 4 + 3]; }
    yield { type: 4, bpp: 2, samples };
  }
  if (info.opaque || info.binarySingle) {
    const samples = Buffer.allocUnsafe(pixels * 3);
    for (let i = 0; i < pixels; i++) {
      samples[i * 3] = rgba[i * 4]; samples[i * 3 + 1] = rgba[i * 4 + 1]; samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    let transparency;
    if (!info.opaque) {
      transparency = Buffer.alloc(6);
      transparency.writeUInt16BE(info.transparentRGB >>> 16, 0);
      transparency.writeUInt16BE((info.transparentRGB >>> 8) & 255, 2);
      transparency.writeUInt16BE(info.transparentRGB & 255, 4);
    }
    yield { type: 2, bpp: 3, samples, transparency };
  }
  yield { type: 6, bpp: 4, samples: rgba };
}

function filteredCandidates(samples, width, height, bpp, onlyPaeth = false) {
  const stride = width * bpp, size = height * (stride + 1);
  const large = size > LARGE_FILTERED_SIZE;
  const choices = onlyPaeth ? [4] : large
    ? [0, 1, 2, 3, 4, 'minsum', 'pairs']
    : [0, 1, 2, 3, 4, 'minsum', 'entropy', 'pairs'];
  if (!onlyPaeth && !large) choices.push('brute');
  const outputs = choices.map(() => Buffer.allocUnsafe(size));
  const before = onlyPaeth ? null : outputs[choices.indexOf('brute')];
  const trialRow = before ? Buffer.allocUnsafe(stride + 1) : null;
  const needAdaptive = !onlyPaeth;
  const rowBuffers = Array.from({ length: 5 }, () => Buffer.allocUnsafe(stride));
  const histograms = needAdaptive ? Array.from({ length: 5 }, () => new Uint32Array(256)) : null;
  const entropyTable = needAdaptive ? new Float64Array(stride + 1) : null;
  const pairMarks = needAdaptive ? new Uint32Array(65536) : null;
  let pairStamp = 0;
  if (needAdaptive) for (let i = 1; i <= stride; i++) entropyTable[i] = -i * Math.log2(i);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const sums = [0, 0, 0, 0, 0];
    if (needAdaptive) for (const histogram of histograms) histogram.fill(0);
    for (let x = 0; x < stride; x++) {
      const value = samples[row + x];
      const a = x >= bpp ? samples[row + x - bpp] : 0;
      const b = y ? samples[row + x - stride] : 0;
      const c = y && x >= bpp ? samples[row + x - stride - bpp] : 0;
      if (onlyPaeth) { rowBuffers[4][x] = (value - paeth(a, b, c)) & 255; continue; }
      rowBuffers[0][x] = value;
      rowBuffers[1][x] = (value - a) & 255;
      rowBuffers[2][x] = (value - b) & 255;
      rowBuffers[3][x] = (value - ((a + b) >>> 1)) & 255;
      rowBuffers[4][x] = (value - paeth(a, b, c)) & 255;
      for (let f = 0; f < 5; f++) {
        const v = rowBuffers[f][x];
        sums[f] += v < 128 ? v : 256 - v;
        histograms[f][v]++;
      }
    }
    let minsum = 0, entropy = 0, pairs = 0;
    if (needAdaptive) {
      let bestEntropy = Infinity, bestPairs = Infinity;
      for (let f = 0; f < 5; f++) {
        if (sums[f] < sums[minsum]) minsum = f;
        let score = 0;
        for (let v = 0; v < 256; v++) score += entropyTable[histograms[f][v]];
        if (score < bestEntropy) { bestEntropy = score; entropy = f; }
        const stamp = ++pairStamp;
        let distinctPairs = 0;
        const filtered = rowBuffers[f];
        for (let x = 1; x < stride; x++) {
          const pair = (filtered[x - 1] << 8) | filtered[x];
          if (pairMarks[pair] !== stamp) {
            pairMarks[pair] = stamp;
            distinctPairs++;
          }
        }
        if (distinctPairs < bestPairs) { bestPairs = distinctPairs; pairs = f; }
      }
    }
    const dest = y * (stride + 1);
    let brute = 0;
    if (before) {
      const dictionary = y ? before.subarray(Math.max(0, dest - 32768), dest) : undefined;
      let bestCost = Infinity;
      for (let t = 0; t < 5; t++) {
        trialRow[0] = t;
        trialRow.set(rowBuffers[t], 1);
        const cost = deflateSync(trialRow, { level: 9, memLevel: 9, ...(dictionary ? { dictionary } : {}) }).length;
        if (cost < bestCost) { bestCost = cost; brute = t; }
      }
    }
    for (let i = 0; i < choices.length; i++) {
      const choice = choices[i];
      const f = choice === 'minsum' ? minsum : choice === 'entropy' ? entropy : choice === 'pairs' ? pairs : choice === 'brute' ? brute : choice;
      outputs[i][dest] = f;
      outputs[i].set(rowBuffers[f], dest + 1);
    }
  }
  return outputs;
}

function compress(image) {
  let best;
  for (const form of formsFor(image)) {
    const candidates = filteredCandidates(form.samples, image.width, image.height, form.bpp);
    const large = candidates[0].length > LARGE_FILTERED_SIZE;
    // Fixed ordering and strict comparison give deterministic tie breaking.
    const weighed = large
      ? candidates.map((filtered, index) => ({ filtered, index, size: deflateSync(filtered, { level: 6, memLevel: 8 }).length }))
        .sort((a, b) => a.size - b.size || a.index - b.index).slice(0, 2)
        .map(({ filtered, index }) => ({ filtered, index, compressed: deflateSync(filtered, { level: 9, memLevel: 9 }) }))
      : candidates.map((filtered, index) => ({ filtered, index, compressed: deflateSync(filtered, { level: 9, memLevel: 9 }) }));
    weighed.sort((a, b) => a.index - b.index);
    for (const { compressed } of weighed) {
      const overhead = 57 + (form.palette ? form.palette.length + 12 : 0) + (form.transparency ? form.transparency.length + 12 : 0);
      if (!best || compressed.length + overhead < best.length) best = writePNG(image.width, image.height, form, compressed);
    }
  }
  if (!best || best.length > MAX_OUTPUT) throw new Error('Compressed PNG exceeds output limit');
  return best;
}

function fallback(image) {
  const form = { type: 6, bpp: 4, samples: image.rgba };
  const rows = filteredCandidates(image.rgba, image.width, image.height, 4, true)[0];
  const result = writePNG(image.width, image.height, form, deflateSync(rows, { level: 9, memLevel: 9 }));
  if (result.length > MAX_OUTPUT) throw new Error('Fallback PNG exceeds output limit');
  return result;
}

const inputDirectory = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDirectory = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = fs.readdirSync(inputDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
for (const id of ids) {
  let source, image, result;
  try {
    source = fs.readFileSync(path.join(inputDirectory, id, 'image.png'));
    image = decodePNG(source);
    result = compress(image);
  } catch (error) {
    // Retry decoding if the first attempt did not reach the decoded image.
    // Malformed or unreadable files cannot be replaced with an invented image.
    try {
      if (!image) image = decodePNG(source ?? fs.readFileSync(path.join(inputDirectory, id, 'image.png')));
      result = fallback(image);
    } catch (fallbackError) {
      console.error(`Unable to losslessly process ${id}: ${String(fallbackError)}`);
      process.exitCode = 1;
      continue;
    }
  }
  const directory = path.join(outputDirectory, id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'image.png'), result);
}
