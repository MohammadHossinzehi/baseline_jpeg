// Huffman tables as JPEG represents them: BITS[1..16] (how many codes of each
// length) plus HUFFVAL (symbols in order of increasing code length). Codes
// themselves are never stored; they are canonical and derived from BITS.

import { JpegError } from './errors.js';

/**
 * Check that a (bits, vals) pair describes a usable prefix code.
 * Throws JpegError on over subscription or a count mismatch.
 */
export function validateTable({ bits, vals }) {
  if (bits.length !== 16) throw new JpegError('Huffman BITS must have 16 entries');
  const total = bits.reduce((a, b) => a + b, 0);
  if (total !== vals.length) throw new JpegError(`Huffman table declares ${total} codes but has ${vals.length} values`);
  if (total > 256) throw new JpegError('Huffman table has more than 256 codes');
  // Kraft: sum 2^-len must not exceed 1. Work in units of 2^-16 to stay exact.
  let kraft = 0;
  for (let len = 1; len <= 16; len++) kraft += bits[len - 1] * (1 << (16 - len));
  if (kraft > 65536) throw new JpegError('Huffman table is over subscribed (not a prefix code)');
}

/**
 * Canonical code assignment (T.81 Annex C): codes of the same length are
 * consecutive integers, and moving to the next length appends a zero bit.
 * Returns { code, size } indexed by symbol, size 0 meaning "no code".
 */
export function buildEncodeTable(table) {
  validateTable(table);
  const code = new Int32Array(256);
  const size = new Int32Array(256);
  let next = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < table.bits[len - 1]; i++) {
      const sym = table.vals[k++];
      code[sym] = next++;
      size[sym] = len;
    }
    next <<= 1;
  }
  return { code, size };
}

/**
 * Decoder tables per Annex F.2.2.3: for each length, the smallest and largest
 * code of that length and where its symbols start in HUFFVAL.
 */
export function buildDecodeTable(table) {
  validateTable(table);
  const mincode = new Int32Array(17);
  const maxcode = new Int32Array(18).fill(-1);
  const valptr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    const n = table.bits[len - 1];
    if (n > 0) {
      valptr[len] = k;
      mincode[len] = code;
      code += n;
      k += n;
      maxcode[len] = code - 1;
    }
    code <<= 1;
  }
  maxcode[17] = 0x7fffffff; // sentinel so decode loops terminate
  return { mincode, maxcode, valptr, vals: Uint8Array.from(table.vals) };
}

/**
 * Build an optimal length limited table from symbol frequencies, following
 * T.81 Annex K.2 (the same procedure libjpeg uses for optimize_coding).
 *
 * Three details matter and are easy to get wrong:
 *  1. A reserved pseudo symbol 256 with frequency 1 is added so that no real
 *     symbol is given the all ones code, which JPEG forbids.
 *  2. Plain Huffman can produce codes longer than 16 bits; Adjust_BITS moves
 *     pairs of leaves up the tree until every length fits.
 *  3. The reserved code is removed from the longest length afterwards.
 *
 * @param {ArrayLike<number>} frequencies length 256
 * @returns {{bits:number[], vals:number[]}}
 */
export function buildOptimalTable(frequencies) {
  const freq = new Float64Array(257);
  for (let i = 0; i < 256; i++) freq[i] = frequencies[i] || 0;
  freq[256] = 1;
  const codesize = new Int32Array(257);
  const others = new Int32Array(257).fill(-1);

  for (;;) {
    // c1: least frequent; c2: next least. Ties go to the larger index, as in libjpeg.
    let c1 = -1;
    let v = Infinity;
    for (let i = 0; i <= 256; i++) {
      if (freq[i] > 0 && freq[i] <= v) { v = freq[i]; c1 = i; }
    }
    let c2 = -1;
    v = Infinity;
    for (let i = 0; i <= 256; i++) {
      if (freq[i] > 0 && freq[i] <= v && i !== c1) { v = freq[i]; c2 = i; }
    }
    if (c2 < 0) break;

    freq[c1] += freq[c2];
    freq[c2] = 0;
    codesize[c1]++;
    while (others[c1] >= 0) { c1 = others[c1]; codesize[c1]++; }
    others[c1] = c2;
    codesize[c2]++;
    while (others[c2] >= 0) { c2 = others[c2]; codesize[c2]++; }
  }

  const bits = new Int32Array(33);
  for (let i = 0; i <= 256; i++) {
    if (codesize[i]) {
      if (codesize[i] > 32) throw new JpegError('Huffman code length overflow');
      bits[codesize[i]]++;
    }
  }

  // Adjust_BITS: a leaf at depth i > 16 is paired with its sibling, the pair
  // goes up one level, and a shorter leaf at depth j is split to make room.
  for (let i = 32; i > 16; i--) {
    while (bits[i] > 0) {
      let j = i - 2;
      while (bits[j] === 0) j--;
      bits[i] -= 2;
      bits[i - 1]++;
      bits[j + 1] += 2;
      bits[j]--;
    }
  }
  // Drop the reserved symbol (it sits in the longest nonempty length).
  let i = 16;
  while (bits[i] === 0) i--;
  bits[i]--;

  const vals = [];
  for (let len = 1; len <= 32; len++) {
    for (let s = 0; s < 256; s++) if (codesize[s] === len) vals.push(s);
  }
  return { bits: Array.from(bits.slice(1, 17)), vals };
}

/** Total bits needed to code `frequencies` with `table`. Handy for tests and stats. */
export function encodedBitCount(frequencies, table) {
  const { size } = buildEncodeTable(table);
  let total = 0;
  for (let s = 0; s < 256; s++) {
    const f = frequencies[s] || 0;
    if (f === 0) continue;
    if (size[s] === 0) throw new JpegError(`symbol ${s} has no code`);
    total += f * size[s];
  }
  return total;
}
