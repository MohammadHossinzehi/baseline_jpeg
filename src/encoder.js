// Baseline sequential JPEG encoder (T.81 SOF0, Huffman coded, 8 bit).

import { ByteWriter, BitWriter } from './bitio.js';
import { fdct8x8 } from './dct.js';
import { JpegError } from './errors.js';
import { buildEncodeTable, buildOptimalTable } from './huffman.js';
import { rgbToYcc, rgbToGray, padPlane, downsample } from './color.js';
import {
  ZIGZAG, M, STD_LUMA_QUANT, STD_CHROMA_QUANT, scaleQuantTable,
  STD_DC_LUMA, STD_AC_LUMA, STD_DC_CHROMA, STD_AC_CHROMA,
} from './tables.js';

const SUBSAMPLING = {
  '4:4:4': [1, 1],
  '4:2:2': [2, 1],
  '4:2:0': [2, 2],
  '4:4:0': [1, 2],
};

/** Number of bits needed for |v| (the JPEG "category" or SSSS). */
export function magnitudeCategory(v) {
  let a = v < 0 ? -v : v;
  let n = 0;
  while (a) { n++; a >>= 1; }
  return n;
}

/** Bits that follow a Huffman category: v itself, or v - 1 in one's complement form for negatives. */
function magnitudeBits(v, n) {
  return v < 0 ? v + (1 << n) - 1 : v;
}

/**
 * Encode an image.
 *
 * @param {{width:number,height:number,data:Uint8Array|Uint8ClampedArray,channels?:number}} image
 *   interleaved samples; channels 1 (gray), 3 (RGB) or 4 (RGBA, alpha ignored).
 * @param {object} [opts]
 * @param {number} [opts.quality=75] IJG quality 1..100
 * @param {'4:4:4'|'4:2:2'|'4:2:0'|'4:4:0'} [opts.subsampling='4:2:0'] chroma subsampling
 * @param {boolean} [opts.optimizeHuffman=false] two pass encode with per image optimal tables
 * @param {number} [opts.restartInterval=0] MCUs between RST markers (0 = none)
 * @param {boolean} [opts.grayscale] force a single component (luma) file
 * @param {boolean} [opts.interleaved=true] false writes one scan per component
 * @param {string} [opts.comment] optional COM segment text
 * @param {{luma?:ArrayLike<number>,chroma?:ArrayLike<number>}} [opts.quantTables] custom 64 entry tables in natural order (override quality)
 * @returns {{bytes:Uint8Array, stats:object}}
 */
export function encode(image, opts = {}) {
  const {
    quality = 75,
    subsampling = '4:2:0',
    optimizeHuffman = false,
    restartInterval = 0,
    interleaved = true,
    comment,
    quantTables,
  } = opts;
  const { width, height, data } = image;
  const channels = image.channels ?? Math.round(data.length / (width * height));
  if (!(width >= 1 && height >= 1 && width <= 65535 && height <= 65535)) {
    throw new JpegError(`image dimensions must be 1..65535, got ${width}x${height}`);
  }
  if (![1, 3, 4].includes(channels)) throw new JpegError(`unsupported channel count ${channels}`);
  if (data.length < width * height * channels) throw new JpegError('pixel buffer is shorter than width * height * channels');
  if (!Number.isInteger(restartInterval) || restartInterval < 0 || restartInterval > 65535) {
    throw new JpegError('restartInterval must be an integer in 0..65535');
  }
  const gray = opts.grayscale ?? channels === 1;
  const sub = SUBSAMPLING[subsampling];
  if (!sub) throw new JpegError(`unknown subsampling "${subsampling}"`);

  // Quantisation tables, natural order.
  const qLuma = quantTables?.luma ? checkQuant(quantTables.luma) : scaleQuantTable(STD_LUMA_QUANT, quality);
  const qChroma = quantTables?.chroma ? checkQuant(quantTables.chroma) : scaleQuantTable(STD_CHROMA_QUANT, quality);

  // Component layout. Sampling factors are relative: luma gets the larger ones.
  const comps = gray
    ? [{ id: 1, h: 1, v: 1, tq: 0, td: 0, ta: 0 }]
    : [
      { id: 1, h: sub[0], v: sub[1], tq: 0, td: 0, ta: 0 },
      { id: 2, h: 1, v: 1, tq: 1, td: 1, ta: 1 },
      { id: 3, h: 1, v: 1, tq: 1, td: 1, ta: 1 },
    ];
  const hmax = Math.max(...comps.map((c) => c.h));
  const vmax = Math.max(...comps.map((c) => c.v));
  const mcusX = Math.ceil(width / (8 * hmax));
  const mcusY = Math.ceil(height / (8 * vmax));
  const padW = mcusX * 8 * hmax;
  const padH = mcusY * 8 * vmax;

  // Colour transform, pad to whole MCUs, downsample chroma.
  const planes = gray ? [rgbToGray(data, width, height, channels)] : channels === 1
    ? (() => { const g = rgbToGray(data, width, height, 1); return [g, new Float32Array(g.length).fill(128), new Float32Array(g.length).fill(128)]; })()
    : rgbToYcc(data, width, height, channels);

  const quant = [qLuma, qChroma];
  const recip = quant.map((q) => Float64Array.from(q, (x) => 1 / x));
  const block = new Float64Array(64);
  const freq = new Float64Array(64);

  for (let ci = 0; ci < comps.length; ci++) {
    const c = comps[ci];
    const fx = hmax / c.h;
    const fy = vmax / c.v;
    const full = padPlane(planes[ci], width, height, padW, padH);
    const plane = downsample(full, padW, padH, fx, fy);
    c.planeW = padW / fx;
    c.bw = c.planeW / 8; // blocks per row, padded to whole MCUs
    c.bh = padH / fy / 8;
    // Blocks a non interleaved scan covers: just enough for the component's own size.
    c.cw = Math.ceil((width * c.h) / hmax);
    c.chh = Math.ceil((height * c.v) / vmax);
    c.coef = new Int16Array(c.bw * c.bh * 64);
    const q = recip[c.tq];
    for (let by = 0; by < c.bh; by++) {
      for (let bx = 0; bx < c.bw; bx++) {
        for (let y = 0; y < 8; y++) {
          const src = (by * 8 + y) * c.planeW + bx * 8;
          for (let x = 0; x < 8; x++) block[y * 8 + x] = plane[src + x] - 128;
        }
        fdct8x8(block, freq);
        const base = (by * c.bw + bx) * 64;
        for (let k = 0; k < 64; k++) {
          // Store in zigzag order: that is the order the entropy coder consumes.
          // Baseline AC values must fit in 10 magnitude bits; only quality 100
          // on extreme content can reach the limit, so clamp rather than fail.
          const v = Math.round(freq[ZIGZAG[k]] * q[ZIGZAG[k]]);
          c.coef[base + k] = k === 0 ? v : Math.max(-1023, Math.min(1023, v));
        }
      }
    }
  }

  // Scans: one interleaved scan, or one per component.
  const scans = interleaved && comps.length > 1 ? [comps] : comps.map((c) => [c]);

  // Huffman tables: standard Annex K ones, or optimal ones from a statistics pass.
  let dcTables = gray ? [STD_DC_LUMA] : [STD_DC_LUMA, STD_DC_CHROMA];
  let acTables = gray ? [STD_AC_LUMA] : [STD_AC_LUMA, STD_AC_CHROMA];
  if (optimizeHuffman) {
    const dcFreq = dcTables.map(() => new Float64Array(256));
    const acFreq = acTables.map(() => new Float64Array(256));
    const counter = {
      dc(c, sym) { dcFreq[c.td][sym]++; },
      ac(c, sym) { acFreq[c.ta][sym]++; },
      bits() {},
      restart() {},
    };
    for (const scan of scans) codeScan(scan, mcusX, mcusY, restartInterval, counter);
    dcTables = dcFreq.map(buildOptimalTable);
    acTables = acFreq.map(buildOptimalTable);
  }

  // Write the file.
  const out = new ByteWriter(Math.max(1024, (width * height) >> 1));
  out.marker(M.SOI);
  out.segment(M.APP0, [0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]); // "JFIF\0" v1.01, aspect 1:1, no thumbnail
  if (comment) out.segment(M.COM, new TextEncoder().encode(comment));

  const dqt = [];
  quant.slice(0, gray ? 1 : 2).forEach((q, id) => {
    dqt.push(id);
    for (let k = 0; k < 64; k++) dqt.push(q[ZIGZAG[k]]);
  });
  out.segment(M.DQT, dqt);

  const sof = [8, height >> 8, height & 255, width >> 8, width & 255, comps.length];
  for (const c of comps) sof.push(c.id, (c.h << 4) | c.v, c.tq);
  out.segment(M.SOF0, sof);

  const dht = [];
  const pushTable = (tc, th, t) => { dht.push((tc << 4) | th, ...t.bits, ...t.vals); };
  dcTables.forEach((t, i) => pushTable(0, i, t));
  acTables.forEach((t, i) => pushTable(1, i, t));
  out.segment(M.DHT, dht);

  if (restartInterval > 0) out.segment(M.DRI, [restartInterval >> 8, restartInterval & 255]);

  const dcEnc = dcTables.map(buildEncodeTable);
  const acEnc = acTables.map(buildEncodeTable);
  const bw = new BitWriter(out);
  const emit = (enc, sym) => {
    if (enc.size[sym] === 0) throw new JpegError(`Huffman table has no code for symbol 0x${sym.toString(16)}`);
    bw.write(enc.code[sym], enc.size[sym]);
  };
  const writer = {
    dc(c, sym) { emit(dcEnc[c.td], sym); },
    ac(c, sym) { emit(acEnc[c.ta], sym); },
    bits(v, n) { bw.write(v, n); },
    restart(m) { bw.flush(); out.marker(M.RST0 + m); },
  };
  for (const scan of scans) {
    const sos = [scan.length];
    for (const c of scan) sos.push(c.id, (c.td << 4) | c.ta);
    sos.push(0, 63, 0); // Ss, Se, Ah/Al: fixed for sequential mode
    out.segment(M.SOS, sos);
    codeScan(scan, mcusX, mcusY, restartInterval, writer);
    bw.flush();
  }
  out.marker(M.EOI);

  const bytes = out.toUint8Array();
  return {
    bytes,
    stats: {
      width, height,
      components: comps.length,
      subsampling: gray ? 'gray' : subsampling,
      mcus: mcusX * mcusY,
      bytes: bytes.length,
      bitsPerPixel: (bytes.length * 8) / (width * height),
      quantTables: quant.slice(0, gray ? 1 : 2).map((q) => Array.from(q)),
      huffman: { dc: dcTables, ac: acTables, optimized: optimizeHuffman },
    },
  };
}

function checkQuant(q) {
  if (q.length !== 64) throw new JpegError('quantisation tables need 64 entries');
  const t = Int32Array.from(q);
  if (t.some((v) => !(v >= 1 && v <= 255))) throw new JpegError('quantisation entries must be in 1..255 for baseline');
  return t;
}

/**
 * Walk the blocks of one scan in coding order and hand symbols to `sink`.
 * Used twice when optimising: once to count, once to write, so both passes
 * see exactly the same symbol stream (including DC predictor resets).
 */
function codeScan(scan, mcusX, mcusY, restartInterval, sink) {
  const pred = new Int32Array(scan.length);
  let mcu = 0;
  let rst = 0;
  const total = scan.length === 1
    ? Math.ceil(scan[0].cw / 8) * Math.ceil(scan[0].chh / 8)
    : mcusX * mcusY;

  const beforeMcu = () => {
    if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) {
      sink.restart(rst);
      rst = (rst + 1) & 7;
      pred.fill(0);
    }
    mcu++;
  };

  if (scan.length === 1) {
    // Non interleaved: one block per MCU, covering only the component's own extent.
    const c = scan[0];
    const cols = Math.ceil(c.cw / 8);
    const rows = Math.ceil(c.chh / 8);
    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < cols; bx++) {
        beforeMcu();
        codeBlock(c, (by * c.bw + bx) * 64, pred, 0, sink);
      }
    }
  } else {
    for (let my = 0; my < mcusY; my++) {
      for (let mx = 0; mx < mcusX; mx++) {
        beforeMcu();
        for (let s = 0; s < scan.length; s++) {
          const c = scan[s];
          for (let v = 0; v < c.v; v++) {
            for (let h = 0; h < c.h; h++) {
              const by = my * c.v + v;
              const bx = mx * c.h + h;
              codeBlock(c, (by * c.bw + bx) * 64, pred, s, sink);
            }
          }
        }
      }
    }
  }
  if (mcu !== total) throw new Error('internal: MCU count mismatch');
}

function codeBlock(c, base, pred, s, sink) {
  const coef = c.coef;
  const diff = coef[base] - pred[s];
  pred[s] = coef[base];
  const dcCat = magnitudeCategory(diff);
  if (dcCat > 11) throw new JpegError('DC difference out of baseline range');
  sink.dc(c, dcCat);
  sink.bits(magnitudeBits(diff, dcCat), dcCat);

  let run = 0;
  for (let k = 1; k < 64; k++) {
    const v = coef[base + k];
    if (v === 0) { run++; continue; }
    while (run > 15) { sink.ac(c, 0xf0); run -= 16; } // ZRL: sixteen zeros
    const cat = magnitudeCategory(v);
    if (cat > 10) throw new JpegError('AC coefficient out of baseline range');
    sink.ac(c, (run << 4) | cat);
    sink.bits(magnitudeBits(v, cat), cat);
    run = 0;
  }
  if (run > 0) sink.ac(c, 0x00); // EOB
}
