import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fdct8x8, idct8x8, referenceDct } from '../src/dct.js';
import { ZIGZAG, UNZIGZAG, STD_LUMA_QUANT, scaleQuantTable } from '../src/tables.js';
import { magnitudeCategory } from '../src/encoder.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

test('fast DCT matches the textbook formula', () => {
  const r = rng(1);
  for (let trial = 0; trial < 50; trial++) {
    const block = Float64Array.from({ length: 64 }, () => Math.floor(r() * 256) - 128);
    const fast = fdct8x8(block);
    const ref = referenceDct(block);
    for (let i = 0; i < 64; i++) assert.ok(Math.abs(fast[i] - ref[i]) < 1e-9, `coef ${i}`);
  }
});

test('IDCT inverts the DCT', () => {
  const r = rng(2);
  const block = Float64Array.from({ length: 64 }, () => r() * 255 - 128);
  const back = idct8x8(fdct8x8(block));
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(back[i] - block[i]) < 1e-9);
});

test('a flat block has only a DC term equal to 8x the level', () => {
  const coef = fdct8x8(new Float64Array(64).fill(10));
  assert.ok(Math.abs(coef[0] - 80) < 1e-9);
  for (let i = 1; i < 64; i++) assert.ok(Math.abs(coef[i]) < 1e-9);
});

test('DCT is orthonormal (Parseval: energy is preserved)', () => {
  const r = rng(3);
  const block = Float64Array.from({ length: 64 }, () => r() * 200 - 100);
  const coef = fdct8x8(block);
  const e1 = block.reduce((a, v) => a + v * v, 0);
  const e2 = coef.reduce((a, v) => a + v * v, 0);
  assert.ok(Math.abs(e1 - e2) / e1 < 1e-12);
});

test('zigzag is a permutation that walks anti diagonals', () => {
  assert.deepEqual([...ZIGZAG].sort((a, b) => a - b), [...Array(64).keys()]);
  assert.deepEqual([...ZIGZAG.slice(0, 10)], [0, 1, 8, 16, 9, 2, 3, 10, 17, 24]);
  assert.equal(ZIGZAG[63], 63);
  for (let i = 0; i < 64; i++) assert.equal(UNZIGZAG[ZIGZAG[i]], i);
  // Consecutive entries are always neighbours (8 connected).
  for (let k = 1; k < 64; k++) {
    const a = ZIGZAG[k - 1];
    const b = ZIGZAG[k];
    assert.ok(Math.abs((a % 8) - (b % 8)) <= 1 && Math.abs((a >> 3) - (b >> 3)) <= 1);
  }
});

test('IJG quality scaling', () => {
  assert.deepEqual([...scaleQuantTable(STD_LUMA_QUANT, 50)], [...STD_LUMA_QUANT]);
  assert.ok(scaleQuantTable(STD_LUMA_QUANT, 100).every((v) => v === 1));
  const q1 = scaleQuantTable(STD_LUMA_QUANT, 1);
  assert.ok(q1.every((v) => v <= 255) && q1.includes(255));
  // Higher quality never means a coarser step.
  for (let q = 2; q <= 100; q++) {
    const a = scaleQuantTable(STD_LUMA_QUANT, q - 1);
    const b = scaleQuantTable(STD_LUMA_QUANT, q);
    for (let i = 0; i < 64; i++) assert.ok(b[i] <= a[i]);
  }
  assert.equal(scaleQuantTable(STD_LUMA_QUANT, 75)[0], 8); // (16 * 50 + 50) / 100
});

test('magnitude categories', () => {
  const cases = [[0, 0], [1, 1], [-1, 1], [2, 2], [3, 2], [-3, 2], [4, 3], [255, 8], [-1024, 11], [2047, 11]];
  for (const [v, n] of cases) assert.equal(magnitudeCategory(v), n, `value ${v}`);
});
