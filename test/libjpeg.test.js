// Interoperability with libjpeg, the reference implementation everybody ships.
// The fixtures were written and decoded by libjpeg-turbo (tools/make_fixtures.py),
// so these tests compare against an independent decoder, not against ourselves.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, inspect, JpegError, UnsupportedJpegError } from '../src/index.js';
import { fixtures, progressive } from '../fixtures/libjpeg.js';

const b64 = (s) => Uint8Array.from(Buffer.from(s, 'base64'));

for (const f of fixtures) {
  test(`decodes libjpeg file ${f.name} to within rounding of libjpeg's own output`, () => {
    const out = decode(b64(f.jpeg));
    const ref = b64(f.pixels);
    assert.equal(out.width, f.width);
    assert.equal(out.height, f.height);
    assert.equal(out.channels, f.channels);
    let max = 0;
    let sum = 0;
    for (let i = 0; i < ref.length; i++) {
      const d = Math.abs(out.data[i] - ref[i]);
      sum += d;
      if (d > max) max = d;
    }
    // libjpeg uses a fixed point IDCT and colour conversion; we use float.
    // Anything wrong structurally (a bad table, a misplaced block, wrong
    // upsampling phase) shows up as differences of tens of levels.
    assert.ok(max <= 3, `max abs diff ${max}`);
    assert.ok(sum / ref.length < 0.15, `mean abs diff ${sum / ref.length}`);
  });
}

test('inspect lists the segments of a libjpeg file', () => {
  const restart = fixtures.find((f) => f.name.includes('restart'));
  const segs = inspect(b64(restart.jpeg));
  const names = segs.map((s) => s.marker);
  assert.equal(names[0], 'SOI');
  assert.equal(names.at(-1), 'EOI');
  assert.ok(names.includes('DRI'));
  const sof = segs.find((s) => s.marker === 'SOF0');
  assert.equal(sof.info.width, restart.width);
  assert.deepEqual(sof.info.components.map((c) => [c.h, c.v]), [[2, 2], [1, 1], [1, 1]]);
});

test('progressive JPEG is refused with UnsupportedJpegError, not garbage', () => {
  assert.throws(() => decode(b64(progressive)), (err) => err instanceof UnsupportedJpegError && /progressive/.test(err.message));
});

test('corrupt and truncated input fail loudly', () => {
  const good = b64(fixtures[0].jpeg);
  assert.throws(() => decode(new Uint8Array([1, 2, 3, 4])), JpegError);
  assert.throws(() => decode(good.slice(0, 120)), JpegError);
  // Truncated entropy data decodes (zeros are fed past the end, as libjpeg does)
  // only when the headers are intact; check that does not throw or hang.
  const sos = inspect(good).find((s) => s.marker === 'SOS');
  const cut = good.slice(0, sos.offset + 2 + sos.length + 40);
  const out = decode(cut);
  assert.equal(out.width, fixtures[0].width);
});

test('decompression bomb guard', () => {
  assert.throws(() => decode(b64(fixtures[0].jpeg), { maxPixels: 100 }), /maxPixels/);
});
