#!/usr/bin/env node
// Command line front end: encode, decode, info, bench.

import { readFileSync, writeFileSync } from 'node:fs';
import { encode, decode, inspect, readPnm, writePnm, psnr, ssim } from '../src/index.js';

const USAGE = `usage:
  jpeg encode <in.ppm|in.pgm> <out.jpg> [--quality N] [--subsampling 4:4:4|4:2:2|4:2:0|4:4:0]
                                          [--optimize] [--restart N] [--gray] [--progressive-scans] [--comment TEXT]
  jpeg decode <in.jpg> <out.ppm|out.pgm>
  jpeg info   <in.jpg>
  jpeg bench  <in.ppm|in.pgm> [--subsampling S] [--optimize]

--progressive-scans writes one scan per component (non interleaved sequential),
which is still baseline; it is NOT progressive JPEG.`;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const boolean = ['optimize', 'gray', 'progressive-scans', 'help'].includes(key);
      flags[key] = boolean ? true : argv[++i];
    } else pos.push(a);
  }
  return { pos, flags };
}

function encodeOptions(flags) {
  return {
    quality: flags.quality !== undefined ? Number(flags.quality) : 75,
    subsampling: flags.subsampling ?? '4:2:0',
    optimizeHuffman: Boolean(flags.optimize),
    restartInterval: flags.restart !== undefined ? Number(flags.restart) : 0,
    grayscale: flags.gray ? true : undefined,
    interleaved: !flags['progressive-scans'],
    comment: flags.comment,
  };
}

function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const [cmd, input, output] = pos;
  if (!cmd || flags.help) { console.log(USAGE); return cmd ? 0 : 1; }

  if (cmd === 'encode') {
    if (!input || !output) throw new Error('encode needs an input and an output path');
    const img = readPnm(readFileSync(input));
    const t0 = performance.now();
    const { bytes, stats } = encode(img, encodeOptions(flags));
    const ms = performance.now() - t0;
    writeFileSync(output, bytes);
    console.log(`${output}: ${stats.width}x${stats.height} ${stats.subsampling}, ${bytes.length} bytes, ${stats.bitsPerPixel.toFixed(3)} bpp, ${ms.toFixed(1)} ms`);
    return 0;
  }
  if (cmd === 'decode') {
    if (!input || !output) throw new Error('decode needs an input and an output path');
    const t0 = performance.now();
    const img = decode(readFileSync(input));
    const ms = performance.now() - t0;
    writeFileSync(output, writePnm(img));
    console.log(`${output}: ${img.width}x${img.height} ${img.info.subsampling}, ${img.info.scans} scan(s), ${ms.toFixed(1)} ms`);
    return 0;
  }
  if (cmd === 'info') {
    if (!input) throw new Error('info needs an input path');
    for (const s of inspect(readFileSync(input))) {
      const extra = s.info ? ` ${JSON.stringify(s.info)}` : '';
      const ent = s.entropyBytes !== undefined ? ` + ${s.entropyBytes} bytes entropy coded data` : '';
      console.log(`${String(s.offset).padStart(8)}  ${s.marker.padEnd(5)} len=${s.length}${ent}${extra}`);
    }
    return 0;
  }
  if (cmd === 'bench') {
    if (!input) throw new Error('bench needs an input path');
    const img = readPnm(readFileSync(input));
    const base = { ...encodeOptions(flags), grayscale: undefined };
    console.log('quality    bytes      bpp   PSNR dB    SSIM');
    for (const q of [10, 25, 50, 75, 85, 90, 95, 100]) {
      const { bytes } = encode(img, { ...base, quality: q });
      const back = decode(bytes);
      const p = psnr(img, back);
      console.log(`${String(q).padStart(7)} ${String(bytes.length).padStart(8)} ${((bytes.length * 8) / (img.width * img.height)).toFixed(3).padStart(8)} ${p.toFixed(2).padStart(9)} ${ssim(img, back).toFixed(4).padStart(7)}`);
    }
    return 0;
  }
  console.error(USAGE);
  return 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
}
