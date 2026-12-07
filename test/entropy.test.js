import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEncodeTable, buildDecodeTable, buildOptimalTable, validateTable, encodedBitCount,
} from '../src/huffman.js';
import { ByteWriter, BitWriter, BitReader } from '../src/bitio.js';
import { STD_DC_LUMA, STD_AC_LUMA, STD_DC_CHROMA, STD_AC_CHROMA } from '../src/tables.js';
import { JpegError } from '../src/errors.js';

const codeString = (enc, sym) => enc.code[sym].toString(2).padStart(enc.size[sym], '0');

test('standard DC luminance codes match Table K.3', () => {
  const enc = buildEncodeTable(STD_DC_LUMA);
  const expected = ['00', '010', '011', '100', '101', '110', '1110', '11110', '111110', '1111110', '11111110', '111111110'];
  expected.forEach((c, cat) => assert.equal(codeString(enc, cat), c));
});

test('standard AC luminance spot checks from Table K.5', () => {
  const enc = buildEncodeTable(STD_AC_LUMA);
  assert.equal(codeString(enc, 0x00), '1010'); // EOB
  assert.equal(codeString(enc, 0x01), '00');
  assert.equal(codeString(enc, 0x02), '01');
  assert.equal(codeString(enc, 0x03), '100');
  assert.equal(codeString(enc, 0x11), '1100');
  assert.equal(codeString(enc, 0xf0), '11111111001'); // ZRL
  assert.equal(codeString(enc, 0xfa), '1111111111111110');
});

test('all four standard tables are complete prefix codes over the right symbols', () => {
  for (const t of [STD_DC_LUMA, STD_DC_CHROMA, STD_AC_LUMA, STD_AC_CHROMA]) validateTable(t);
  assert.equal(STD_AC_LUMA.vals.length, 162);
  assert.equal(STD_AC_CHROMA.vals.length, 162);
  // Every (run, size) pair with size 1..10, plus EOB and ZRL.
  const expected = new Set([0x00, 0xf0]);
  for (let r = 0; r < 16; r++) for (let s = 1; s <= 10; s++) expected.add((r << 4) | s);
  assert.deepEqual(new Set(STD_AC_LUMA.vals), expected);
  assert.deepEqual(new Set(STD_AC_CHROMA.vals), expected);
});

test('over subscribed tables are rejected', () => {
  assert.throws(() => validateTable({ bits: [3, ...Array(15).fill(0)], vals: [1, 2, 3] }), JpegError);
  assert.throws(() => validateTable({ bits: [1, ...Array(15).fill(0)], vals: [1, 2] }), JpegError);
});

function checkOptimal(freq) {
  const table = buildOptimalTable(freq);
  validateTable(table);
  const enc = buildEncodeTable(table);
  const used = [...freq.keys()].filter((s) => freq[s] > 0);
  assert.equal(table.vals.length, used.length, 'exactly the used symbols get codes');
  for (const s of used) {
    assert.ok(enc.size[s] >= 1 && enc.size[s] <= 16);
    assert.notEqual(enc.code[s], (1 << enc.size[s]) - 1, 'no all ones code');
  }
  for (const a of used) for (const b of used) {
    if (freq[a] > freq[b]) assert.ok(enc.size[a] <= enc.size[b], 'more frequent never longer');
  }
  return table;
}

test('optimal table for a skewed distribution beats the standard table', () => {
  const freq = new Array(256).fill(0);
  freq[0] = 500; freq[1] = 300; freq[2] = 120; freq[3] = 60; freq[4] = 15; freq[5] = 5;
  const table = checkOptimal(freq);
  assert.ok(encodedBitCount(freq, table) < encodedBitCount(freq, STD_DC_LUMA));
});

test('length limiting kicks in for Fibonacci frequencies (unbounded Huffman would need 25+ bits)', () => {
  const freq = new Array(256).fill(0);
  let a = 1, b = 1;
  for (let s = 0; s < 30; s++) { freq[s] = a; [a, b] = [b, a + b]; }
  checkOptimal(freq);
});

test('a single used symbol still gets a valid one bit code', () => {
  const freq = new Array(256).fill(0);
  freq[0x42] = 1000;
  const table = checkOptimal(freq);
  assert.deepEqual(table.vals, [0x42]);
});

test('optimal tables are close to the entropy bound', () => {
  let seed = 9;
  const r = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const freq = new Array(256).fill(0);
  for (let i = 0; i < 20000; i++) freq[Math.floor(-Math.log(r()) * 12) & 255]++;
  const table = checkOptimal(freq);
  const total = freq.reduce((x, y) => x + y, 0);
  const entropy = -freq.filter(Boolean).reduce((acc, f) => acc + f * Math.log2(f / total), 0);
  const bits = encodedBitCount(freq, table);
  assert.ok(bits >= entropy && bits < entropy + total * 0.05, `${bits} vs entropy ${entropy.toFixed(0)}`);
});

test('bit writer stuffs 0xFF bytes and pads with ones', () => {
  const out = new ByteWriter(4);
  const w = new BitWriter(out);
  w.write(0xff, 8);
  w.write(0b101, 3);
  w.flush();
  assert.deepEqual([...out.toUint8Array()], [0xff, 0x00, 0b10111111]);
});

test('bit reader round trips arbitrary codes through stuffing', () => {
  const tables = [STD_DC_LUMA, STD_AC_LUMA, STD_AC_CHROMA];
  const out = new ByteWriter(16);
  const w = new BitWriter(out);
  const syms = [];
  let seed = 3;
  for (let i = 0; i < 3000; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const t = tables[i % 3];
    const sym = t.vals[seed % t.vals.length];
    const enc = buildEncodeTable(t);
    w.write(enc.code[sym], enc.size[sym]);
    syms.push(sym);
  }
  w.flush();
  const bytes = out.toUint8Array();
  assert.ok(bytes.some((b, i) => b === 0xff && bytes[i + 1] === 0x00), 'test exercises stuffing');
  const r = new BitReader(bytes, 0);
  const dec = tables.map(buildDecodeTable);
  syms.forEach((s, i) => assert.equal(r.decode(dec[i % 3]), s));
});

test('receiveExtend maps one\'s complement magnitudes back to signed values', () => {
  for (const v of [-1023, -255, -2, -1, 1, 2, 7, 255, 1023]) {
    const n = Math.abs(v).toString(2).length;
    const out = new ByteWriter(4);
    const w = new BitWriter(out);
    w.write(v < 0 ? v + (1 << n) - 1 : v, n);
    w.flush();
    assert.equal(new BitReader(out.toUint8Array(), 0).receiveExtend(n), v);
  }
});

test('reader stops at a marker and feeds zeros', () => {
  const r = new BitReader(Uint8Array.from([0b10100000, 0xff, 0xd9]), 0);
  assert.equal(r.bits(8), 0b10100000);
  assert.equal(r.bits(8), 0);
  assert.equal(r.marker, 0xd9);
  assert.equal(r.endOfScan(), 1);
});
