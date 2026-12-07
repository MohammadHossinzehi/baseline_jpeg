// Bit level I/O for entropy coded segments.
//
// Inside a scan, any 0xFF data byte must be followed by a stuffed 0x00 so a
// decoder can tell it apart from a marker. Writers stuff, readers unstuff, and
// a reader that runs into a real marker stops consuming input and returns zero
// bits from then on (the same convention libjpeg uses), leaving the marker for
// the caller to handle.

import { JpegError } from './errors.js';

export class ByteWriter {
  constructor(initial = 1 << 16) {
    this.buf = new Uint8Array(initial);
    this.length = 0;
  }

  ensure(n) {
    if (this.length + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.length + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  byte(b) { this.ensure(1); this.buf[this.length++] = b & 0xff; }
  u16(v) { this.byte(v >> 8); this.byte(v); }
  bytes(arr) { this.ensure(arr.length); this.buf.set(arr, this.length); this.length += arr.length; }
  marker(code) { this.byte(0xff); this.byte(code); }

  /** Write a marker segment: marker, 2 byte length (which counts itself), payload. */
  segment(code, payload) {
    if (payload.length + 2 > 0xffff) throw new JpegError('segment too long');
    this.marker(code);
    this.u16(payload.length + 2);
    this.bytes(payload);
  }

  toUint8Array() { return this.buf.slice(0, this.length); }
}

export class BitWriter {
  /** @param {ByteWriter} out */
  constructor(out) {
    this.out = out;
    this.acc = 0; // pending bits, right aligned
    this.n = 0; // number of pending bits (always < 8 between calls)
  }

  /** Append the low `n` bits of `value`, most significant first. n <= 16. */
  write(value, n) {
    if (n === 0) return;
    this.acc = (this.acc << n) | (value & ((1 << n) - 1));
    this.n += n;
    while (this.n >= 8) {
      const b = (this.acc >> (this.n - 8)) & 0xff;
      this.out.byte(b);
      if (b === 0xff) this.out.byte(0x00);
      this.n -= 8;
    }
    this.acc &= (1 << this.n) - 1;
  }

  /** Pad the final partial byte with 1 bits (T.81 F.1.2.3) so it cannot look like a marker prefix. */
  flush() {
    if (this.n > 0) this.write((1 << (8 - this.n)) - 1, 8 - this.n);
  }
}

export class BitReader {
  /**
   * @param {Uint8Array} data whole file
   * @param {number} pos offset of the first entropy coded byte
   */
  constructor(data, pos) {
    this.data = data;
    this.pos = pos;
    this.cur = 0;
    this.n = 0;
    this.marker = null; // marker code hit inside the scan, if any
  }

  nextByte() {
    if (this.marker !== null) return 0;
    const d = this.data;
    if (this.pos >= d.length) { this.marker = -1; return 0; }
    const b = d[this.pos];
    if (b !== 0xff) { this.pos++; return b; }
    let next = d[this.pos + 1];
    if (next === 0x00) { this.pos += 2; return 0xff; }
    // Fill bytes (runs of 0xFF) may precede a marker.
    while (next === 0xff) { this.pos++; next = d[this.pos + 1]; }
    this.marker = next === undefined ? -1 : next;
    return 0;
  }

  bit() {
    if (this.n === 0) { this.cur = this.nextByte(); this.n = 8; }
    this.n--;
    return (this.cur >> this.n) & 1;
  }

  bits(k) {
    let v = 0;
    for (let i = 0; i < k; i++) v = (v << 1) | this.bit();
    return v;
  }

  /** Decode one symbol with a table from buildDecodeTable (T.81 F.2.2.3, procedure DECODE). */
  decode(t) {
    let code = this.bit();
    let len = 1;
    while (code > t.maxcode[len]) {
      code = (code << 1) | this.bit();
      len++;
      if (len > 16) throw new JpegError('invalid Huffman code in scan', this.pos);
    }
    return t.vals[t.valptr[len] + code - t.mincode[len]];
  }

  /** RECEIVE + EXTEND (F.2.2.1): read `s` bits and map them to a signed value. */
  receiveExtend(s) {
    if (s === 0) return 0;
    const v = this.bits(s);
    return v < 1 << (s - 1) ? v - (1 << s) + 1 : v;
  }

  /**
   * Consume the expected RSTn marker at a restart boundary, discarding the
   * padding bits before it. Resyncs by scanning forward if the stream has junk.
   */
  restart(expected) {
    this.n = 0;
    if (this.marker === null) {
      // Padding fit exactly in whole bytes: the marker is just ahead.
      while (this.pos + 1 < this.data.length && !(this.data[this.pos] === 0xff && this.data[this.pos + 1] !== 0x00 && this.data[this.pos + 1] !== 0xff)) this.pos++;
      if (this.pos + 1 >= this.data.length) throw new JpegError('missing restart marker', this.pos);
      while (this.data[this.pos + 1] === 0xff) this.pos++;
      this.marker = this.data[this.pos + 1];
    }
    if (this.marker !== 0xd0 + expected) {
      throw new JpegError(`expected RST${expected}, found marker 0x${(this.marker & 0xff).toString(16)}`, this.pos);
    }
    this.pos += 2;
    this.marker = null;
  }

  /** Offset of the marker that ends this scan, for the segment parser to resume at. */
  endOfScan() {
    if (this.marker === null) {
      while (this.pos + 1 < this.data.length) {
        if (this.data[this.pos] === 0xff) {
          const m = this.data[this.pos + 1];
          if (m !== 0x00 && m !== 0xff && !(m >= 0xd0 && m <= 0xd7)) break;
        }
        this.pos++;
      }
    }
    return this.pos;
  }
}
