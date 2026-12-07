# baseline_jpeg

A complete baseline JPEG encoder and decoder written from scratch in plain JavaScript, with no dependencies, cross checked byte for byte against libjpeg in both directions.

JPEG is the most widely deployed image format in the world, and most developers treat it as a black box. This project opens the box: colour conversion, chroma subsampling, the 8x8 DCT, quantisation, zigzag ordering, run length coding, canonical Huffman codes, optimal length limited Huffman tables, byte stuffing, restart markers and the marker segment format, all in about 1,500 commented lines that follow ITU T.81 section by section.

It is not a toy. Files it writes open in every viewer and decode in libjpeg to within one or two levels of what this decoder produces, files written by libjpeg decode here just as closely, and at the same quality setting its output is within half a percent of libjpeg's file size.

## What it does

**Encoder** (`encode`)

* RGB, RGBA (alpha ignored) and grayscale input
* IJG quality scaling (the same 1 to 100 "quality" libjpeg, Pillow and GIMP use) or your own quantisation tables
* Chroma subsampling 4:4:4, 4:2:2, 4:2:0 and 4:4:0, with edge replicated padding to whole MCUs
* Standard Annex K Huffman tables in one pass, or per image optimal tables in two passes (Annex K.2, including the 16 bit length limit and the reserved all ones code)
* Restart intervals (`DRI` plus `RST0` to `RST7`)
* Interleaved scans, or one scan per component
* JFIF `APP0` header and optional `COM` comment

**Decoder** (`decode`)

* Baseline (`SOF0`) and extended sequential (`SOF1`) Huffman files with 8 bit samples
* Any sampling factors from 1 to 4, interleaved and non interleaved scans, components split across several scans
* Restart markers, fill bytes, 8 and 16 bit quantisation tables, tables redefined between scans
* libjpeg style "fancy" triangle upsampling for 4:2:2 and 4:2:0 so chroma edges match libjpeg instead of looking blocky
* JFIF and Adobe `APP14` colour transform detection (YCbCr vs stored RGB)
* A `maxPixels` guard against decompression bombs
* Progressive, lossless, hierarchical, arithmetic coded and 12 bit files are rejected with a clear `UnsupportedJpegError` rather than decoded into garbage

**Tooling**

* `inspect` walks the marker structure without decoding pixels
* PSNR, SSIM, MSE and max abs difference metrics
* A command line tool for PPM/PGM to JPEG, JPEG to PPM/PGM, segment dumps and quality sweeps
* A browser playground that shows the original, the decoded image and an amplified error map live as you drag the quality slider

## Quick start

Requires Node 18 or newer. There is nothing to install.

```bash
git clone https://github.com/MohammadHossinzehi/baseline_jpeg.git
cd baseline_jpeg
npm test
```

### Command line

The CLI reads and writes binary PPM (colour) and PGM (gray), which any image tool can produce (`magick photo.png photo.ppm`, or Pillow, or GIMP).

```bash
node bin/jpeg.js encode photo.ppm photo.jpg --quality 80 --subsampling 4:2:0 --optimize
node bin/jpeg.js encode photo.ppm photo_rst.jpg --restart 4 --progressive-scans
node bin/jpeg.js decode photo.jpg roundtrip.ppm
node bin/jpeg.js info photo.jpg
node bin/jpeg.js bench photo.ppm --subsampling 4:4:4 --optimize
```

`--progressive-scans` writes one sequential scan per component; the name is a nod to what it looks like in a hex dump, the file is still baseline.

Sample `info` output:

```
       0  SOI   len=0
       2  APP0  len=16 {"jfif":"1.01"}
      20  DQT   len=132 [{"id":0,"precision":8,"first":3},{"id":1,"precision":8,"first":3}]
     154  SOF0  len=17 {"precision":8,"width":512,"height":512,"components":[...]}
     173  DHT   len=190 [{"class":"DC","id":0,"codes":10},{"class":"DC","id":1,"codes":10},...]
     365  SOS   len=12 + 111280 bytes entropy coded data
  111659  EOI   len=0
```

### Library

```js
import { encode, decode, psnr } from './src/index.js';

const image = { width, height, channels: 3, data: rgbBytes }; // interleaved Uint8Array
const { bytes, stats } = encode(image, { quality: 85, subsampling: '4:2:0', optimizeHuffman: true });
const back = decode(bytes); // { width, height, channels, data, info }
console.log(stats.bitsPerPixel, psnr(image, back));
```

### Playground

```bash
npm run demo           # serves the repo on http://localhost:8080
# then open http://localhost:8080/demo/
```

Load any image or use the built in test card. Every byte on that page goes through this encoder and this decoder; the browser's own JPEG codec is never touched.

## How it compares to libjpeg

512x512 synthetic test card (gradients, hard edges, noise), 4:2:0, optimised Huffman tables, libjpeg-turbo via Pillow 12 on the same input:

| quality | baseline_jpeg bytes | libjpeg bytes | difference |
|--:|--:|--:|--:|
| 50 | 38,770 | 38,866 | 0.25% smaller |
| 75 | 60,848 | 61,047 | 0.33% smaller |
| 90 | 111,661 | 112,301 | 0.57% smaller |

PSNR against the original is the same to two decimal places (21.44 dB at q90 4:2:0 and 31.63 vs 31.61 dB at q90 4:4:4 on this deliberately hard image). The small size edge comes from the float DCT, which rounds coefficients slightly differently from libjpeg's fixed point one; it is not a cleverer algorithm. On this machine the encoder does a 512x512 image in about 100 ms and the decoder in about 60 ms, which is fine for a readable implementation and slow next to SIMD libjpeg-turbo.

## Design notes

**Two pass encoding with a shared symbol walker.** The encoder quantises every block once, then walks the scan with a `sink` object. For optimised tables the first walk counts symbols and the second writes them. Because both passes run the exact same code (including DC predictor resets at restart boundaries) the statistics can never drift from what is actually written, which is the classic bug in hand written two pass encoders.

**Optimal Huffman tables, done the way the standard says.** `buildOptimalTable` follows Annex K.2 rather than a textbook heap. It adds a reserved symbol so no real code is all ones (a JPEG requirement because of marker detection), then runs `Adjust_BITS` to pull any code longer than 16 bits back up the tree. The Fibonacci frequency test forces a 25+ bit unconstrained tree to prove the limiter works.

**Exact DCT instead of a fast one.** The transform is a separable matrix product with a precomputed basis: 1,024 multiplies per block instead of 4,096 for the formula, yet exact to float rounding. It is tested against the textbook quadruple sum and for Parseval energy preservation. A scaled AAN butterfly would be faster but would hide the maths this project is meant to show.

**Matching libjpeg where it matters.** The upsampler reproduces libjpeg's triangle filter, including its alternating rounding bias, because the JFIF spec places chroma samples between luma samples and naive pixel replication shifts colour edges by half a pixel. With that in place, the remaining differences against libjpeg are rounding in its fixed point IDCT and colour tables: maximum 3 levels, mean under 0.05.

**Non interleaved scans are their own geometry.** In a single component scan the MCU is one block and the block grid covers only the component's own size, not the padded MCU grid. Getting this wrong works for most images and breaks for widths that are not multiples of 16. The encoder can emit such scans precisely so the decoder path is exercised.

**Failure is explicit.** Malformed input raises `JpegError` with a byte offset; valid but unimplemented features raise `UnsupportedJpegError`. Truncated entropy data is fed zeros past the end, the same recovery libjpeg uses, so a partially downloaded file still produces an image instead of an exception.

## Testing

`npm test` runs 41 tests on the built in `node:test` runner with no dependencies:

* **Transform:** DCT vs the formula, inversion, Parseval, zigzag structure, quality scaling monotonicity, magnitude categories.
* **Entropy coding:** standard table codes checked against tables K.3 and K.5, Kraft inequality and no all ones code for optimal tables, the 16 bit length limit, near entropy efficiency, byte stuffing, sign extension, marker handling in the bit reader.
* **Codec invariants:** optimised Huffman tables, restart intervals and non interleaved scans only change how coefficients are entropy coded, so the tests require decoded pixels to be bit for bit identical with and without each feature. This catches almost any entropy coding bug.
* **Round trips:** quality monotonicity in size and PSNR, every subsampling mode, sizes like 1x1, 7x13, 33x1 and 1x33, grayscale, RGBA, determinism, generation loss, quality 100 edge cases.
* **libjpeg interop:** five JPEGs written by libjpeg-turbo, decoded here and compared against libjpeg's own decode (fixtures in `fixtures/libjpeg.js`, regenerated by `tools/make_fixtures.py`), plus progressive rejection, truncation and bomb guard tests.

For a deeper check, `tools/crosscheck.py` (needs Python with Pillow and NumPy) runs 44 comparisons in both directions: files from this encoder decoded by libjpeg, and files from libjpeg decoded here, over several sizes, subsampling modes, restart intervals and optimised tables.

```bash
pip install pillow numpy
python3 tools/crosscheck.py
```

## Layout

```
src/
  tables.js    zigzag order, Annex K quantisation and Huffman tables, IJG quality scaling
  dct.js       separable 8x8 DCT and IDCT, plus the reference formula
  huffman.js   canonical codes, decoder tables, optimal length limited tables
  bitio.js     byte writer, bit writer with stuffing, bit reader with marker handling
  color.js     YCbCr conversion, padding, downsampling, libjpeg style upsampling
  encoder.js   encode()
  decoder.js   decode(), inspect()
  metrics.js   PSNR, SSIM, MSE
  ppm.js       PPM/PGM reader and writer
bin/jpeg.js    command line tool
demo/          browser playground
test/          node:test suites
fixtures/      libjpeg generated test data
tools/         libjpeg cross check and fixture generator (Python)
```

## Not implemented (on purpose)

Progressive and arithmetic coding, 12 bit and lossless modes, CMYK, EXIF orientation and ICC profiles. Each is a well defined extension on top of the pieces here; progressive decoding in particular reuses the same Huffman and IDCT stages with spectral selection and successive approximation on top.

## License

MIT
