/** Thrown for malformed or unsupported JPEG data. `offset` points at the byte that caused it when known. */
export class JpegError extends Error {
  constructor(message, offset) {
    super(offset === undefined ? message : `${message} (at byte ${offset})`);
    this.name = 'JpegError';
    this.offset = offset;
  }
}

/** A valid JPEG that uses a feature this codec deliberately does not implement (progressive, lossless, arithmetic, 12 bit). */
export class UnsupportedJpegError extends JpegError {
  constructor(message, offset) {
    super(message, offset);
    this.name = 'UnsupportedJpegError';
  }
}
