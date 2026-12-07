// Sequential Huffman JPEG decoder (SOF0 baseline and SOF1 extended, 8 bit).
//
// Handles everything a sequential file may legally do: any sampling factors
// up to 4x4, interleaved and non interleaved scans (including components spread
// over several scans), restart intervals, 8 and 16 bit quantisation tables,
// tables redefined between scans, fill bytes, JFIF and Adobe (RGB vs YCbCr) colour transforms.
// Progressive, lossless, hierarchical and arithmetic coded files are rejected
// with UnsupportedJpegError instead of producing garbage.

import { BitReader } from './bitio.js';
import { idct8x8 } from './dct.js';
import { JpegError, UnsupportedJpegError } from './errors.js';
import { buildDecodeTable } from './huffman.js';
import { upsample, yccToRgbInto } from './color.js';
import { ZIGZAG, M, markerName } from './tables.js';

function u16(d, o) {
  if (o + 1 >= d.length) throw new JpegError('unexpected end of data', o);
  return (d[o] << 8) | d[o + 1];
}

/**
 * Parse the marker structure without decoding pixels.
 * @returns {Array<{marker:string, code:number, offset:number, length:number, info?:object}>}
 */
export function inspect(bytes) {
  const d = toBytes(bytes);
  if (d[0] !== 0xff || d[1] !== M.SOI) throw new JpegError('not a JPEG file (missing SOI)', 0);
  const segs = [{ marker: 'SOI', code: M.SOI, offset: 0, length: 0 }];
  let pos = 2;
  while (pos < d.length) {
    const { code, at } = nextMarker(d, pos);
    if (code === null) break;
    if (code === M.EOI) { segs.push({ marker: 'EOI', code, offset: at, length: 0 }); break; }
    if (code >= 0xd0 && code <= 0xd7) { pos = at + 2; continue; }
    const len = u16(d, at + 2);
    const body = d.subarray(at + 4, at + 2 + len);
    const seg = { marker: markerName(code), code, offset: at, length: len };
    if (code === M.SOF0 || code === M.SOF1 || code === M.SOF2 || code === M.SOF3) seg.info = parseSof(body, code);
    else if (code === M.DQT) seg.info = parseDqt(body).map((t) => ({ id: t.id, precision: t.precision, first: t.table[0] }));
    else if (code === M.DHT) seg.info = parseDht(body).map((t) => ({ class: t.tc ? 'AC' : 'DC', id: t.th, codes: t.vals.length }));
    else if (code === M.DRI) seg.info = { interval: u16(body, 0) };
    else if (code === M.COM) seg.info = { text: new TextDecoder().decode(body) };
    else if (code === M.APP0 && body[0] === 0x4a && body[1] === 0x46) seg.info = { jfif: `${body[5]}.${String(body[6]).padStart(2, '0')}` };
    segs.push(seg);
    pos = at + 2 + len;
    if (code === M.SOS) {
      // Skip entropy coded data without decoding it.
      pos = skipEntropy(d, pos);
      seg.entropyBytes = pos - (at + 2 + len);
    }
  }
  return segs;
}

function skipEntropy(d, pos) {
  while (pos + 1 < d.length) {
    if (d[pos] === 0xff) {
      const m = d[pos + 1];
      if (m !== 0x00 && m !== 0xff && !(m >= 0xd0 && m <= 0xd7)) return pos;
    }
    pos++;
  }
  return d.length;
}

function toBytes(b) {
  if (b instanceof Uint8Array) return b;
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  throw new TypeError('expected Uint8Array or ArrayBuffer');
}

/** Find the next marker at or after pos, skipping fill bytes. */
function nextMarker(d, pos) {
  while (pos < d.length && d[pos] !== 0xff) pos++; // tolerate junk between segments
  while (pos + 1 < d.length && d[pos + 1] === 0xff) pos++;
  if (pos + 1 >= d.length) return { code: null, at: pos };
  return { code: d[pos + 1], at: pos };
}

function parseSof(body, code) {
  const precision = body[0];
  const height = (body[1] << 8) | body[2];
  const width = (body[3] << 8) | body[4];
  const n = body[5];
  const components = [];
  for (let i = 0; i < n; i++) {
    const o = 6 + i * 3;
    components.push({ id: body[o], h: body[o + 1] >> 4, v: body[o + 1] & 15, tq: body[o + 2] });
  }
  return { precision, width, height, components, process: markerName(code) };
}

function parseDqt(body) {
  const tables = [];
  let o = 0;
  while (o < body.length) {
    const precision = body[o] >> 4;
    const id = body[o] & 15;
    o++;
    const table = new Int32Array(64);
    for (let k = 0; k < 64; k++) {
      table[ZIGZAG[k]] = precision ? (body[o] << 8) | body[o + 1] : body[o];
      o += precision ? 2 : 1;
    }
    if (o > body.length) throw new JpegError('truncated DQT segment');
    tables.push({ id, precision: precision ? 16 : 8, table });
  }
  return tables;
}

function parseDht(body) {
  const tables = [];
  let o = 0;
  while (o < body.length) {
    const tc = body[o] >> 4;
    const th = body[o] & 15;
    const bits = Array.from(body.subarray(o + 1, o + 17));
    const n = bits.reduce((a, b) => a + b, 0);
    const vals = Array.from(body.subarray(o + 17, o + 17 + n));
    if (bits.length < 16 || vals.length < n) throw new JpegError('truncated DHT segment');
    tables.push({ tc, th, bits, vals });
    o += 17 + n;
  }
  return tables;
}

/**
 * Decode a JPEG.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @param {{maxPixels?:number}} [opts] guard against decompression bombs (default 100 megapixels)
 * @returns {{width:number,height:number,channels:1|3,data:Uint8Array,info:object}}
 */
export function decode(bytes, opts = {}) {
  const { maxPixels = 100e6 } = opts;
  const d = toBytes(bytes);
  if (d.length < 4 || d[0] !== 0xff || d[1] !== M.SOI) throw new JpegError('not a JPEG file (missing SOI)', 0);

  const qt = [];
  const dcT = [];
  const acT = [];
  let frame = null;
  let restartInterval = 0;
  let adobe = null;
  let jfif = false;
  let scans = 0;
  const comments = [];

  let pos = 2;
  for (;;) {
    const { code, at } = nextMarker(d, pos);
    if (code === null) {
      if (frame && scans > 0) break; // tolerate a missing EOI, like most decoders
      throw new JpegError('unexpected end of data before EOI', at);
    }
    if (code === M.EOI) break;
    if (code >= 0xd0 && code <= 0xd7) { pos = at + 2; continue; } // stray RST
    const len = u16(d, at + 2);
    if (len < 2 || at + 2 + len > d.length) throw new JpegError(`truncated ${markerName(code)} segment`, at);
    const body = d.subarray(at + 4, at + 2 + len);
    pos = at + 2 + len;

    switch (code) {
      case M.DQT:
        for (const t of parseDqt(body)) qt[t.id] = t.table;
        break;
      case M.DHT:
        for (const t of parseDht(body)) (t.tc ? acT : dcT)[t.th] = buildDecodeTable(t);
        break;
      case M.DRI:
        restartInterval = u16(body, 0);
        break;
      case M.SOF0:
      case M.SOF1: {
        if (frame) throw new JpegError('multiple frames are not supported', at);
        frame = setupFrame(parseSof(body, code), maxPixels, at);
        break;
      }
      case M.SOS: {
        if (!frame) throw new JpegError('SOS before SOF', at);
        pos = decodeScan(d, pos, body, frame, dcT, acT, restartInterval);
        scans++;
        break;
      }
      case M.APP0:
        if (body[0] === 0x4a && body[1] === 0x46 && body[2] === 0x49 && body[3] === 0x46) jfif = true;
        break;
      case M.APP14:
        if (String.fromCharCode(...body.subarray(0, 5)) === 'Adobe') adobe = { transform: body[11] };
        break;
      case M.COM:
        comments.push(new TextDecoder().decode(body));
        break;
      default:
        if (code >= 0xc0 && code <= 0xcf && code !== M.DHT && code !== 0xc8 && code !== 0xcc) {
          const kind = { 0xc2: 'progressive', 0xc3: 'lossless', 0xc6: 'progressive (differential)', 0xc7: 'lossless (differential)' }[code]
            ?? (code >= 0xc9 ? 'arithmetic coded' : 'hierarchical');
          throw new UnsupportedJpegError(`${markerName(code)} ${kind} JPEG is not supported; only sequential Huffman (SOF0/SOF1)`, at);
        }
        if (code === 0xcc) throw new UnsupportedJpegError('arithmetic coding (DAC) is not supported', at);
        // Other APPn and unknown segments are skipped.
    }
  }
  if (!frame) throw new JpegError('no frame header (SOF) found');
  if (scans === 0) throw new JpegError('no scan data found');

  const out = assemble(frame, qt, adobe, jfif);
  out.info.restartInterval = restartInterval;
  out.info.scans = scans;
  out.info.comments = comments;
  return out;
}

function setupFrame(sof, maxPixels, at) {
  if (sof.precision !== 8) throw new UnsupportedJpegError(`${sof.precision} bit samples are not supported`, at);
  if (sof.width === 0 || sof.height === 0) throw new UnsupportedJpegError('DNL defined height is not supported', at);
  if (sof.width * sof.height > maxPixels) throw new JpegError(`image of ${sof.width}x${sof.height} exceeds maxPixels`, at);
  const comps = sof.components;
  if (comps.length !== 1 && comps.length !== 3) {
    throw new UnsupportedJpegError(`${comps.length} component images are not supported`, at);
  }
  for (const c of comps) {
    if (c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4) throw new JpegError('invalid sampling factor', at);
  }
  const hmax = Math.max(...comps.map((c) => c.h));
  const vmax = Math.max(...comps.map((c) => c.v));
  const mcusX = Math.ceil(sof.width / (8 * hmax));
  const mcusY = Math.ceil(sof.height / (8 * vmax));
  for (const c of comps) {
    c.bw = mcusX * c.h; // blocks per row, padded to whole MCUs
    c.bh = mcusY * c.v;
    c.cw = Math.ceil((sof.width * c.h) / hmax); // true component size
    c.ch = Math.ceil((sof.height * c.v) / vmax);
    c.coef = new Int16Array(c.bw * c.bh * 64); // natural order, quantised
  }
  return { ...sof, hmax, vmax, mcusX, mcusY };
}

function decodeScan(d, pos, body, frame, dcT, acT, restartInterval) {
  const ns = body[0];
  const scan = [];
  for (let i = 0; i < ns; i++) {
    const id = body[1 + i * 2];
    const tables = body[2 + i * 2];
    const comp = frame.components.find((c) => c.id === id);
    if (!comp) throw new JpegError(`scan references unknown component ${id}`, pos);
    const dc = dcT[tables >> 4];
    const ac = acT[tables & 15];
    if (!dc || !ac) throw new JpegError(`scan uses an undefined Huffman table for component ${id}`, pos);
    scan.push({ comp, dc, ac });
  }
  const ss = body[1 + ns * 2];
  const se = body[2 + ns * 2];
  if (ss !== 0 || se !== 63) throw new UnsupportedJpegError('spectral selection is only valid in progressive mode', pos);

  const r = new BitReader(d, pos);
  const pred = new Int32Array(ns);
  let rst = 0;
  let mcu = 0;
  const beforeMcu = () => {
    if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) {
      r.restart(rst);
      rst = (rst + 1) & 7;
      pred.fill(0);
    }
    mcu++;
  };

  if (ns === 1) {
    const { comp, dc, ac } = scan[0];
    const cols = Math.ceil(comp.cw / 8);
    const rows = Math.ceil(comp.ch / 8);
    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < cols; bx++) {
        beforeMcu();
        decodeBlock(r, dc, ac, comp.coef, (by * comp.bw + bx) * 64, pred, 0);
      }
    }
  } else {
    for (let my = 0; my < frame.mcusY; my++) {
      for (let mx = 0; mx < frame.mcusX; mx++) {
        beforeMcu();
        for (let s = 0; s < ns; s++) {
          const { comp, dc, ac } = scan[s];
          for (let v = 0; v < comp.v; v++) {
            for (let h = 0; h < comp.h; h++) {
              const off = ((my * comp.v + v) * comp.bw + mx * comp.h + h) * 64;
              decodeBlock(r, dc, ac, comp.coef, off, pred, s);
            }
          }
        }
      }
    }
  }
  return r.endOfScan();
}

function decodeBlock(r, dcTable, acTable, coef, off, pred, s) {
  const t = r.decode(dcTable);
  if (t > 11) throw new JpegError('invalid DC category', r.pos);
  pred[s] += r.receiveExtend(t);
  coef[off] = pred[s];
  let k = 1;
  while (k < 64) {
    const rs = r.decode(acTable);
    const run = rs >> 4;
    const size = rs & 15;
    if (size === 0) {
      if (run === 15) { k += 16; continue; } // ZRL
      break; // EOB
    }
    k += run;
    if (k > 63) throw new JpegError('AC coefficient index out of range (corrupt data)', r.pos);
    coef[off + ZIGZAG[k]] = r.receiveExtend(size);
    k++;
  }
}

/** Dequantise, inverse transform, upsample and colour convert. */
function assemble(frame, qt, adobe, jfif) {
  const { width, height, components: comps, hmax, vmax } = frame;
  const block = new Float64Array(64);
  const pix = new Float64Array(64);
  const planes = comps.map((c) => {
    const q = qt[c.tq];
    if (!q) throw new JpegError(`quantisation table ${c.tq} was never defined`);
    const stride = c.bw * 8;
    const plane = new Uint8Array(stride * c.bh * 8);
    for (let by = 0; by < c.bh; by++) {
      for (let bx = 0; bx < c.bw; bx++) {
        const off = (by * c.bw + bx) * 64;
        for (let i = 0; i < 64; i++) block[i] = c.coef[off + i] * q[i];
        idct8x8(block, pix);
        for (let y = 0; y < 8; y++) {
          const row = (by * 8 + y) * stride + bx * 8;
          for (let x = 0; x < 8; x++) {
            const v = Math.round(pix[y * 8 + x] + 128);
            plane[row + x] = v < 0 ? 0 : v > 255 ? 255 : v;
          }
        }
      }
    }
    return upsample(plane, stride, c.cw, c.ch, hmax / c.h, vmax / c.v, width, height);
  });

  const n = width * height;
  const info = {
    process: frame.process,
    components: comps.map(({ id, h, v, tq }) => ({ id, h, v, tq })),
    subsampling: describeSubsampling(comps),
    jfif,
    adobe,
  };

  if (comps.length === 1) return { width, height, channels: 1, data: planes[0], info };

  // Colour transform: JFIF implies YCbCr. An Adobe APP14 marker says it
  // explicitly (0 = stored as RGB, 1 = YCbCr).
  const transform = adobe ? adobe.transform : 1;
  const data = new Uint8Array(n * 3);
  if (transform === 0 && !jfif) {
    for (let i = 0; i < n; i++) { data[i * 3] = planes[0][i]; data[i * 3 + 1] = planes[1][i]; data[i * 3 + 2] = planes[2][i]; }
  } else {
    for (let i = 0; i < n; i++) yccToRgbInto(planes[0][i], planes[1][i], planes[2][i], data, i * 3);
  }
  return { width, height, channels: 3, data, info };
}

function describeSubsampling(comps) {
  if (comps.length === 1) return 'gray';
  const [y, ...rest] = comps;
  if (rest.some((c) => c.h !== 1 || c.v !== 1)) return comps.map((c) => `${c.h}x${c.v}`).join(',');
  const key = `${y.h}x${y.v}`;
  return { '1x1': '4:4:4', '2x1': '4:2:2', '2x2': '4:2:0', '1x2': '4:4:0', '4x1': '4:1:1' }[key] ?? comps.map((c) => `${c.h}x${c.v}`).join(',');
}
