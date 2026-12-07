// Colour conversion (JFIF / ITU T.871 full range BT.601) and chroma resampling.

const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

/** RGB(A) interleaved pixels to three float planes Y, Cb, Cr. */
export function rgbToYcc(data, width, height, channels) {
  const n = width * height;
  const Y = new Float32Array(n);
  const Cb = new Float32Array(n);
  const Cr = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += channels) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    Cb[i] = -0.168735892 * r - 0.331264108 * g + 0.5 * b + 128;
    Cr[i] = 0.5 * r - 0.418687589 * g - 0.081312411 * b + 128;
  }
  return [Y, Cb, Cr];
}

/** Y, Cb, Cr sample values (any numeric type) to one RGB byte triple, written at out[o]. */
export function yccToRgbInto(y, cb, cr, out, o) {
  const db = cb - 128;
  const dr = cr - 128;
  out[o] = clamp8(Math.round(y + 1.402 * dr));
  out[o + 1] = clamp8(Math.round(y - 0.344136286 * db - 0.714136286 * dr));
  out[o + 2] = clamp8(Math.round(y + 1.772 * db));
}

/** Plain RGB to luma, for grayscale encodes of colour input. */
export function rgbToGray(data, width, height, channels) {
  const n = width * height;
  const out = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += channels) {
    out[i] = channels >= 3 ? 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2] : data[p];
  }
  return out;
}

/**
 * Copy a width x height plane into a larger padW x padH plane, replicating
 * the last column and row. Edge replication (rather than zero fill) keeps the
 * padding blocks smooth so they cost almost nothing to code and do not ring
 * into the visible area.
 */
export function padPlane(src, width, height, padW, padH) {
  const out = new Float32Array(padW * padH);
  for (let y = 0; y < padH; y++) {
    const sy = Math.min(y, height - 1) * width;
    const row = y * padW;
    for (let x = 0; x < padW; x++) out[row + x] = src[sy + Math.min(x, width - 1)];
  }
  return out;
}

/** Box filter downsample by integer factors fx, fy. Input dims must be multiples of the factors. */
export function downsample(src, width, height, fx, fy) {
  if (fx === 1 && fy === 1) return src;
  const w = width / fx;
  const h = height / fy;
  const out = new Float32Array(w * h);
  const inv = 1 / (fx * fy);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = 0; dy < fy; dy++) {
        const row = (y * fy + dy) * width + x * fx;
        for (let dx = 0; dx < fx; dx++) s += src[row + dx];
      }
      out[y * w + x] = s * inv;
    }
  }
  return out;
}

/**
 * Upsample a decoded component plane to full resolution.
 *
 * For the two common cases, 2x horizontal (4:2:2) and 2x both ways (4:2:0),
 * this uses the "fancy" triangle filter from libjpeg (jdsample.c): each
 * output sample is 3/4 of the nearest input sample plus 1/4 of the next
 * nearest, with libjpeg's alternating rounding bias. It treats chroma samples
 * as centred between luma samples, which is what the JFIF spec says, and it
 * is why this decoder agrees with libjpeg to within a level or two instead of
 * showing blocky chroma edges. Any other ratio falls back to replication.
 *
 * @param {Uint8Array} src plane with stride srcStride
 * @param {number} cw valid component width, ch valid component height
 * @returns {Uint8Array} plane of outW x outH
 */
export function upsample(src, srcStride, cw, ch, fx, fy, outW, outH) {
  const out = new Uint8Array(outW * outH);
  if (fx === 1 && fy === 1) {
    for (let y = 0; y < outH; y++) out.set(src.subarray(y * srcStride, y * srcStride + outW), y * outW);
    return out;
  }
  if (fx === 2 && fy === 1) {
    const row = new Uint8Array(cw * 2);
    for (let y = 0; y < outH; y++) {
      fancyRowH2(src, y * srcStride, cw, row);
      out.set(row.subarray(0, outW), y * outW);
    }
    return out;
  }
  if (fx === 2 && fy === 2) {
    const sums = new Int32Array(cw);
    const row = new Uint8Array(cw * 2);
    for (let y = 0; y < outH; y++) {
      const iy = y >> 1;
      // Upper output row of a pair leans on the row above, lower on the row below.
      const ny = y & 1 ? Math.min(iy + 1, ch - 1) : Math.max(iy - 1, 0);
      const a = iy * srcStride;
      const b = ny * srcStride;
      for (let x = 0; x < cw; x++) sums[x] = 3 * src[a + x] + src[b + x];
      fancyRowH2V2(sums, cw, row);
      out.set(row.subarray(0, outW), y * outW);
    }
    return out;
  }
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(Math.floor(y / fy), ch - 1) * srcStride;
    for (let x = 0; x < outW; x++) out[y * outW + x] = src[sy + Math.min(Math.floor(x / fx), cw - 1)];
  }
  return out;
}

function fancyRowH2(src, off, w, out) {
  if (w === 1) { out[0] = out[1] = src[off]; return; }
  out[0] = src[off];
  out[1] = (src[off] * 3 + src[off + 1] + 2) >> 2;
  for (let x = 1; x < w - 1; x++) {
    const v = src[off + x] * 3;
    out[2 * x] = (v + src[off + x - 1] + 1) >> 2;
    out[2 * x + 1] = (v + src[off + x + 1] + 2) >> 2;
  }
  const l = w - 1;
  out[2 * l] = (src[off + l] * 3 + src[off + l - 1] + 1) >> 2;
  out[2 * l + 1] = src[off + l];
}

function fancyRowH2V2(sums, w, out) {
  if (w === 1) { out[0] = out[1] = (sums[0] * 4 + 8) >> 4; return; }
  out[0] = (sums[0] * 4 + 8) >> 4;
  out[1] = (sums[0] * 3 + sums[1] + 7) >> 4;
  for (let x = 1; x < w - 1; x++) {
    const v = sums[x] * 3;
    out[2 * x] = (v + sums[x - 1] + 8) >> 4;
    out[2 * x + 1] = (v + sums[x + 1] + 7) >> 4;
  }
  const l = w - 1;
  out[2 * l] = (sums[l] * 3 + sums[l - 1] + 8) >> 4;
  out[2 * l + 1] = (sums[l] * 4 + 7) >> 4;
}
