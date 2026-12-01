import { deflateSync } from 'node:zlib';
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

/** A baseline JPEG's structure: SOI, APP0, SOF0 (1x1), SOS, scan data, EOI. */
export function jpegOf(scanBytes = 64): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00]),
    Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00]),
    Buffer.alloc(scanBytes, 0x2a),
    Buffer.from([0xff, 0xd9]),
  ]);
}
