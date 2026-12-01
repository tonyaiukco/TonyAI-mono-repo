import { deflateSync } from 'node:zlib';
import { encode as encodeJpeg } from 'jpeg-js';
import { crc32 } from '../src/subsidiaries/company-logo-file';

/**
 * Whole logo images for the logo specs (Phase 3, item 08): the check reads the
 * structure, so a fixture is a real file, never a signature and padding.
 */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A real RGBA PNG of `width` x `height`, optionally Adam7-interlaced; `extraRaw` more inflated bytes than its header implies. */
export function pngSized(width: number, height: number, { interlaced = false, extraRaw = 0 } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[12] = interlaced ? 1 : 0;
  const passes = interlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
      .map(([x0, y0, dx, dy]) => [Math.max(0, Math.ceil((width - x0!) / dx!)), Math.max(0, Math.ceil((height - y0!) / dy!))])
    : [[width, height]];
  const raw = Buffer.concat([
    ...passes.filter(([w, h]) => w! > 0 && h! > 0).flatMap(([w, h]) => Array.from({ length: h! }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(w! * 4, 0x7f)]))),
    Buffer.alloc(extraRaw),
  ]);
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A `width` x `height` palette PNG of 8-bit indices: `entries` palette colours, every pixel index `index`; `plte` false omits the palette, `plteBytes` overrides its length. */
export function pngPalette(width: number, height: number, { entries = 4, index = 0, plte = true, plteBytes, depth = 8, interlaced = false }: {
  entries?: number; index?: number; plte?: boolean; plteBytes?: number; depth?: number; interlaced?: boolean;
} = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = 3;
  ihdr[12] = interlaced ? 1 : 0;
  const perByte = 8 / depth;
  const rowOf = (w: number) => {
    const row = Buffer.alloc(1 + Math.ceil(w / perByte));
    for (let x = 0; x < w; x += 1) row[1 + Math.floor(x / perByte)]! |= index << (8 - depth * ((x % perByte) + 1));
    return row;
  };
  const passes = interlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
      .map(([x0, y0, dx, dy]) => [Math.max(0, Math.ceil((width - x0!) / dx!)), Math.max(0, Math.ceil((height - y0!) / dy!))])
    : [[width, height]];
  const raw = Buffer.concat(passes.filter(([w, h]) => w! > 0 && h! > 0).flatMap(([w, h]) => Array.from({ length: h! }, () => rowOf(w!))));
  return Buffer.concat([
    SIGNATURE, chunk('IHDR', ihdr),
    ...(plte ? [chunk('PLTE', Buffer.alloc(plteBytes ?? entries * 3, 0x40))] : []),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * An 8-bit palette PNG whose rows use every filter type in turn (None, Sub,
 * Up, Average, Paeth), its pixel indices `indexAt(x, y)`, with `entries`
 * palette colours. The filtered bytes are what a reader unfilters back.
 */
export function pngPaletteFiltered(width: number, height: number, entries: number, indexAt: (x: number, y: number) => number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 3;
  const lines = Array.from({ length: height }, (_, y) => Uint8Array.from({ length: width }, (_, x) => indexAt(x, y) & 0xff));
  const rows = lines.map((line, y) => {
    const prev = y > 0 ? lines[y - 1]! : new Uint8Array(width);
    const filter = y % 5;
    const out = Buffer.alloc(width + 1);
    out[0] = filter;
    for (let i = 0; i < width; i += 1) {
      const left = i > 0 ? line[i - 1]! : 0;
      const up = prev[i]!;
      const upLeft = i > 0 ? prev[i - 1]! : 0;
      const p = left + up - upLeft;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left : Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter]!;
      out[i + 1] = (line[i]! - predictor) & 0xff;
    }
    return out;
  });
  return Buffer.concat([
    SIGNATURE, chunk('IHDR', ihdr), chunk('PLTE', Buffer.alloc(entries * 3, 0x40)),
    chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A PNG whose first chunk is an empty "IHDR", then the file ends: malformed, never readable. */
export function pngShortHeader(): Buffer {
  return Buffer.concat([SIGNATURE, chunk('IHDR', Buffer.alloc(0)), chunk('IEND', Buffer.alloc(0))]);
}

/** A PNG whole by its chunks and CRCs whose IDAT is not zlib data: undecodable. */
export function pngWithBrokenData(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', Buffer.from('this is not deflate data')), chunk('IEND', Buffer.alloc(0))]);
}

/** A 1x1 RGBA PNG, made exactly `size` bytes long by a text chunk when given. */
export function pngOf(size?: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const parts = [SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, 16, 185, 129, 255])))];
  const iend = chunk('IEND', Buffer.alloc(0));
  const bare = parts.reduce((n, b) => n + b.length, 0) + iend.length;
  if (size !== undefined) {
    const text = size - bare - 12;
    if (text < 8) throw new Error(`a PNG fixture cannot be ${size} bytes`);
    parts.push(chunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.alloc(text - 8, 0x61)])));
  }
  return Buffer.concat([...parts, iend]);
}

/** A real baseline JPEG (`size` x `size` pixels, or `width` x `height`), as an encoder writes it — 4:4:4, three components. */
export function jpegOf(size = 8, height = size): Buffer {
  const data = Buffer.alloc(size * height * 4, 0x80);
  return Buffer.from(encodeJpeg({ data, width: size, height }, 80).data);
}

/** A JPEG's marker structure alone — SOI, APP0, SOF0 (1x1), SOS, filler, EOI —
 *  with no quantisation or Huffman table: whole by its shape, undecodable. */
export function jpegShapeOnly(): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00]),
    Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00]),
    Buffer.alloc(64, 0x2a),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** The JPEG with its first segment of `marker` (e.g. 0xc0, the frame header) cut out. */
export function withoutJpegSegment(jpeg: Buffer, marker: number): Buffer {
  for (let at = 2; at + 4 <= jpeg.length;) {
    const length = jpeg.readUInt16BE(at + 2);
    if (jpeg[at + 1] === marker) return Buffer.concat([jpeg.subarray(0, at), jpeg.subarray(at + 2 + length)]);
    if (jpeg[at + 1] === 0xda) break;
    at += 2 + length;
  }
  throw new Error(`no segment 0x${marker.toString(16)} before the scan`);
}

/** A PNG whose sides are given in its header (the pixels stay 1x1: never decoded). */
export function pngClaiming(width: number, height: number): Buffer {
  const png = Buffer.from(pngOf());
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  const crc = crc32(png.subarray(12, 29));
  png.writeUInt32BE(crc, 29);
  return png;
}
