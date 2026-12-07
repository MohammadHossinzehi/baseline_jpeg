// 8x8 type II DCT and its inverse, as defined in ITU T.81 section A.3.3.
//
//   F(u,v) = 1/4 C(u) C(v) sum_x sum_y f(x,y) cos((2x+1)u pi/16) cos((2y+1)v pi/16)
//
// The 2D transform is separable, so it is computed as two passes of a 1D
// matrix product with a precomputed 8x8 basis. That is 2 * 8 * 64 = 1024
// multiplies per block instead of 4096 for the textbook quadruple loop, and
// unlike the scaled AAN factorisation it is exact to float rounding, which
// makes it easy to test against the definition.

const BASIS = (() => {
  // BASIS[u * 8 + x] = C(u)/2 * cos((2x+1) u pi / 16)
  const b = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    const c = u === 0 ? Math.SQRT1_2 : 1;
    for (let x = 0; x < 8; x++) {
      b[u * 8 + x] = (c / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return b;
})();

const tmp = new Float64Array(64);

/**
 * Forward DCT of a block of 64 samples in natural order (already level
 * shifted, so roughly in [-128, 127]). Writes 64 coefficients to `out`.
 */
export function fdct8x8(input, out = new Float64Array(64)) {
  // Rows: tmp[y][u] = sum_x f[y][x] * B[u][x]
  for (let y = 0; y < 8; y++) {
    const row = y * 8;
    for (let u = 0; u < 8; u++) {
      const bu = u * 8;
      let s = 0;
      for (let x = 0; x < 8; x++) s += input[row + x] * BASIS[bu + x];
      tmp[row + u] = s;
    }
  }
  // Columns: out[v][u] = sum_y tmp[y][u] * B[v][y]
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      const bv = v * 8;
      let s = 0;
      for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * BASIS[bv + y];
      out[v * 8 + u] = s;
    }
  }
  return out;
}

/** Inverse DCT: 64 coefficients in natural order to 64 samples (not level shifted). */
export function idct8x8(coef, out = new Float64Array(64)) {
  // Columns first: tmp[y][u] = sum_v F[v][u] * B[v][y]
  for (let u = 0; u < 8; u++) {
    for (let y = 0; y < 8; y++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += coef[v * 8 + u] * BASIS[v * 8 + y];
      tmp[y * 8 + u] = s;
    }
  }
  // Rows: out[y][x] = sum_u tmp[y][u] * B[u][x]
  for (let y = 0; y < 8; y++) {
    const row = y * 8;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += tmp[row + u] * BASIS[u * 8 + x];
      out[row + x] = s;
    }
  }
  return out;
}

/** Straight from the formula. Slow; used only as a test oracle. */
export function referenceDct(input) {
  const out = new Float64Array(64);
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      const cu = u === 0 ? Math.SQRT1_2 : 1;
      const cv = v === 0 ? Math.SQRT1_2 : 1;
      let s = 0;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          s += input[y * 8 + x]
            * Math.cos(((2 * x + 1) * u * Math.PI) / 16)
            * Math.cos(((2 * y + 1) * v * Math.PI) / 16);
        }
      }
      out[v * 8 + u] = 0.25 * cu * cv * s;
    }
  }
  return out;
}
