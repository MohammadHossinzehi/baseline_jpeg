// Netpbm binary PGM (P5) and PPM (P6) I/O, the simplest lossless interchange
// format there is, so the CLI needs no image library.

export function readPnm(bytes) {
  const d = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let pos = 0;
  const token = () => {
    for (;;) {
      while (pos < d.length && /\s/.test(String.fromCharCode(d[pos]))) pos++;
      if (d[pos] === 0x23) { while (pos < d.length && d[pos] !== 0x0a) pos++; continue; } // # comment
      break;
    }
    const start = pos;
    while (pos < d.length && !/\s/.test(String.fromCharCode(d[pos]))) pos++;
    return String.fromCharCode(...d.subarray(start, pos));
  };
  const magic = token();
  if (magic !== 'P5' && magic !== 'P6') throw new Error(`unsupported PNM type "${magic}" (need binary P5 or P6)`);
  const width = Number(token());
  const height = Number(token());
  const maxval = Number(token());
  if (!(width > 0 && height > 0)) throw new Error('bad PNM dimensions');
  if (maxval !== 255) throw new Error('only 8 bit PNM (maxval 255) is supported');
  pos++; // exactly one whitespace byte before the raster
  const channels = magic === 'P6' ? 3 : 1;
  const n = width * height * channels;
  if (pos + n > d.length) throw new Error('PNM raster is truncated');
  return { width, height, channels, data: d.slice(pos, pos + n) };
}

export function writePnm({ width, height, channels, data }) {
  const header = new TextEncoder().encode(`${channels === 1 ? 'P5' : 'P6'}\n${width} ${height}\n255\n`);
  const out = new Uint8Array(header.length + width * height * channels);
  out.set(header);
  out.set(data.subarray(0, width * height * channels), header.length);
  return out;
}
