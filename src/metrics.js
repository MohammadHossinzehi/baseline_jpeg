// Image quality metrics for comparing an original with a decoded result.

function check(a, b) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('images differ in size');
  if (a.channels !== b.channels) throw new Error('images differ in channel count');
}

/** Mean squared error over all samples. */
export function mse(a, b) {
  check(a, b);
  const n = a.width * a.height * a.channels;
  let s = 0;
  for (let i = 0; i < n; i++) { const d = a.data[i] - b.data[i]; s += d * d; }
  return s / n;
}

/** Peak signal to noise ratio in dB (Infinity for identical images). */
export function psnr(a, b) {
  const e = mse(a, b);
  return e === 0 ? Infinity : 10 * Math.log10((255 * 255) / e);
}

/** Largest absolute per sample difference. */
export function maxAbsDiff(a, b) {
  check(a, b);
  let m = 0;
  const n = a.width * a.height * a.channels;
  for (let i = 0; i < n; i++) { const d = Math.abs(a.data[i] - b.data[i]); if (d > m) m = d; }
  return m;
}

function luma(img) {
  const n = img.width * img.height;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * img.channels;
    out[i] = img.channels >= 3 ? 0.299 * img.data[p] + 0.587 * img.data[p + 1] + 0.114 * img.data[p + 2] : img.data[p];
  }
  return out;
}

/**
 * Mean SSIM on luma (Wang et al. 2004) over 8x8 windows with stride 4,
 * the variant used by libjpeg-turbo's tjbench and many codec comparisons.
 * Returns 1 for identical images.
 */
export function ssim(a, b) {
  check(a, b);
  const { width: w, height: h } = a;
  const x = luma(a);
  const y = luma(b);
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const win = Math.min(8, w, h);
  let total = 0;
  let count = 0;
  for (let oy = 0; oy + win <= h; oy += 4) {
    for (let ox = 0; ox + win <= w; ox += 4) {
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let j = 0; j < win; j++) {
        for (let i = 0; i < win; i++) {
          const p = (oy + j) * w + ox + i;
          sx += x[p]; sy += y[p];
          sxx += x[p] * x[p]; syy += y[p] * y[p]; sxy += x[p] * y[p];
        }
      }
      const n = win * win;
      const mx = sx / n, my = sy / n;
      const vx = sxx / n - mx * mx, vy = syy / n - my * my, cxy = sxy / n - mx * my;
      total += ((2 * mx * my + C1) * (2 * cxy + C2)) / ((mx * mx + my * my + C1) * (vx + vy + C2));
      count++;
    }
  }
  return count ? total / count : 1;
}
