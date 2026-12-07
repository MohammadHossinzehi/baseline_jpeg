import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode, inspect, psnr, ssim, maxAbsDiff, JpegError } from '../src/index.js';

/** Deterministic test card: gradients, a sharp checkerboard and mild noise. */
function card(width, height, channels = 3, seed = 1) {
  let s = seed;
  const noise = () => { s = (s * 16807) % 2147483647; return (s / 2147483647 - 0.5) * 8; };
  const data = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * channels;
      const vals = [
        128 + 100 * Math.sin(x / 6) * Math.cos(y / 9),
        (255 * x) / Math.max(1, width - 1),
        ((x >> 3) + (y >> 3)) % 2 ? 210 : 45,
      ];
      for (let c = 0; c < channels; c++) {
        const v = channels === 1 ? (vals[0] + vals[2]) / 2 : vals[c] ?? 255;
        data[p + c] = Math.max(0, Math.min(255, Math.round(v + noise())));
      }
    }
  }
  return { width, height, channels, data };
}

const pixelsEqual = (a, b) => a.width === b.width && a.height === b.height && a.data.every((v, i) => v === b.data[i]);

test('round trip quality is high at q90 and degrades gracefully', () => {
  const img = card(64, 48);
  const results = [10, 50, 90].map((quality) => {
    const { bytes } = encode(img, { quality, subsampling: '4:4:4' });
    const out = decode(bytes);
    return { quality, size: bytes.length, psnr: psnr(img, out), ssim: ssim(img, out) };
  });
  assert.ok(results[2].psnr > 34, `q90 PSNR ${results[2].psnr}`);
  assert.ok(results[2].ssim > 0.95);
  assert.ok(results[0].psnr > 22);
  assert.ok(results[0].size < results[1].size && results[1].size < results[2].size, 'size grows with quality');
  assert.ok(results[0].psnr < results[1].psnr && results[1].psnr < results[2].psnr, 'fidelity grows with quality');
});

test('every subsampling mode decodes to the right shape with sane fidelity', () => {
  const img = card(40, 30);
  for (const subsampling of ['4:4:4', '4:2:2', '4:2:0', '4:4:0']) {
    const { bytes } = encode(img, { quality: 85, subsampling });
    const out = decode(bytes);
    assert.equal(out.info.subsampling, subsampling);
    assert.equal(out.width, 40);
    assert.equal(out.height, 30);
    assert.ok(psnr(img, out) > 25, `${subsampling}: ${psnr(img, out)}`);
  }
});

test('awkward sizes: 1x1, primes, a single row and a single column', () => {
  for (const [w, h] of [[1, 1], [7, 13], [17, 9], [33, 1], [1, 33], [16, 16], [15, 17]]) {
    for (const subsampling of ['4:4:4', '4:2:0']) {
      const img = card(w, h);
      const out = decode(encode(img, { quality: 95, subsampling }).bytes);
      assert.equal(out.width, w);
      assert.equal(out.height, h);
      assert.equal(out.data.length, w * h * 3);
      assert.ok(maxAbsDiff(img, out) < 90, `${w}x${h} ${subsampling}`);
    }
  }
});

test('grayscale input produces a one component file', () => {
  const img = card(30, 20, 1);
  const { bytes, stats } = encode(img, { quality: 90 });
  assert.equal(stats.components, 1);
  const out = decode(bytes);
  assert.equal(out.channels, 1);
  assert.ok(psnr(img, out) > 35);
});

test('RGBA input ignores alpha', () => {
  const rgb = card(20, 20, 3);
  const rgba = { ...rgb, channels: 4, data: new Uint8Array(20 * 20 * 4) };
  for (let i = 0; i < 400; i++) {
    rgba.data.set(rgb.data.subarray(i * 3, i * 3 + 3), i * 4);
    rgba.data[i * 4 + 3] = i % 256;
  }
  assert.deepEqual(encode(rgba).bytes, encode(rgb).bytes);
});

// The next three tests are the strongest ones in the suite: each feature only
// changes how coefficients are entropy coded, never which coefficients are
// coded, so decoded pixels must be bit for bit identical.

test('optimised Huffman tables shrink the file without changing a single pixel', () => {
  const img = card(96, 64);
  for (const subsampling of ['4:4:4', '4:2:0']) {
    const plain = encode(img, { quality: 80, subsampling });
    const opt = encode(img, { quality: 80, subsampling, optimizeHuffman: true });
    assert.ok(opt.bytes.length < plain.bytes.length, `${opt.bytes.length} < ${plain.bytes.length}`);
    assert.ok(pixelsEqual(decode(plain.bytes), decode(opt.bytes)));
  }
});

test('restart intervals add markers but leave pixels identical', () => {
  const img = card(80, 56);
  const ref = decode(encode(img, { quality: 70 }).bytes);
  for (const restartInterval of [1, 2, 3, 7, 100]) {
    const { bytes } = encode(img, { quality: 70, restartInterval, optimizeHuffman: restartInterval === 3 });
    const out = decode(bytes);
    assert.equal(out.info.restartInterval, restartInterval);
    assert.ok(pixelsEqual(ref, out), `interval ${restartInterval}`);
  }
  // 5x4 MCUs at 4:2:0 with interval 1 means 19 RST markers, cycling RST0..RST7.
  const { bytes } = encode(img, { quality: 70, restartInterval: 1 });
  let rst = 0;
  for (let i = 0; i + 1 < bytes.length; i++) if (bytes[i] === 0xff && bytes[i + 1] >= 0xd0 && bytes[i + 1] <= 0xd7) rst++;
  assert.equal(rst, 19);
});

test('non interleaved scans (one per component) decode identically', () => {
  const img = card(50, 34);
  for (const subsampling of ['4:4:4', '4:2:2', '4:2:0']) {
    const a = decode(encode(img, { quality: 75, subsampling }).bytes);
    const enc = encode(img, { quality: 75, subsampling, interleaved: false, restartInterval: 4 });
    const b = decode(enc.bytes);
    assert.equal(b.info.scans, 3);
    assert.ok(pixelsEqual(a, b), subsampling);
  }
});

test('encoding is deterministic', () => {
  const img = card(33, 21);
  assert.deepEqual(encode(img, { optimizeHuffman: true }).bytes, encode(img, { optimizeHuffman: true }).bytes);
});

test('re-encoding a decoded image at the same settings is nearly idempotent', () => {
  const img = card(64, 64);
  const once = decode(encode(img, { quality: 75, subsampling: '4:4:4' }).bytes);
  const twice = decode(encode(once, { quality: 75, subsampling: '4:4:4' }).bytes);
  assert.ok(psnr(once, twice) > 40, `generation loss ${psnr(once, twice)}`);
});

test('extreme content at quality 100 stays within baseline coefficient limits', () => {
  const w = 16;
  const data = new Uint8Array(w * w * 3);
  for (let i = 0; i < w * w; i++) data.fill(((i % w) + (i >> 4)) % 2 ? 255 : 0, i * 3, i * 3 + 3);
  const img = { width: w, height: w, channels: 3, data };
  const out = decode(encode(img, { quality: 100, subsampling: '4:4:4' }).bytes);
  assert.ok(psnr(img, out) > 30);
});

test('custom quantisation tables and comments are written and read back', () => {
  const flat = new Array(64).fill(4);
  const { bytes } = encode(card(16, 16), { quantTables: { luma: flat, chroma: flat }, comment: 'hello jpeg' });
  const segs = inspect(bytes);
  assert.deepEqual(segs.map((s) => s.marker), ['SOI', 'APP0', 'COM', 'DQT', 'SOF0', 'DHT', 'SOS', 'EOI']);
  assert.equal(segs.find((s) => s.marker === 'COM').info.text, 'hello jpeg');
  assert.deepEqual(decode(bytes).info.comments, ['hello jpeg']);
  assert.throws(() => encode(card(8, 8), { quantTables: { luma: new Array(64).fill(0) } }), JpegError);
});

test('invalid encoder input is rejected with a clear error', () => {
  assert.throws(() => encode({ width: 0, height: 4, data: new Uint8Array(0) }), /dimensions/);
  assert.throws(() => encode(card(4, 4), { subsampling: '3:1:1' }), /subsampling/);
  assert.throws(() => encode({ width: 4, height: 4, channels: 3, data: new Uint8Array(10) }), /shorter/);
});
