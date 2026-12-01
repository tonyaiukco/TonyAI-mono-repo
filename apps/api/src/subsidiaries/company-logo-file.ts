import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { decode as decodeJpeg } from 'jpeg-js';
import { COMPANY_LOGO_MAX_BYTES, COMPANY_LOGO_MAX_PIXELS, type CompanyLogoMimeType } from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';
import { sanitiseCallerText } from '../common/caller-text';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FILE_NAME_MAX_CODE_POINTS = 255;
const EXTENSION: Record<CompanyLogoMimeType, string> = { 'image/png': '.png', 'image/jpeg': '.jpg' };

export interface CheckedLogo {
  mimeType: CompanyLogoMimeType;
  /** The caller's file name, made storable (`sanitiseCallerText`). */
  fileName: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
}

/** 400 `company_logo_invalid`: one plain sentence for every refusal of the file. */
export function companyLogoInvalid(): BadRequestException {
  return new BadRequestException(
    errorBody('company_logo_invalid', 'Choose a PNG or JPEG image of at most 1 MB and 4 megapixels as the logo.'),
  );
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as PNG chunks carry it (ISO 3309). */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The pixel budget: each side at least one, at most `COMPANY_LOGO_MAX_PIXELS` in all. */
const withinBudget = (width: number, height: number) => width > 0 && height > 0 && width * height <= COMPANY_LOGO_MAX_PIXELS;

/** Bits per pixel by colour type, for the bit depths the PNG standard allows it. */
const PNG_BITS: Record<number, { channels: number; depths: readonly number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};
/** Adam7's seven passes: x start, y start, x step, y step. */
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;

/**
 * A whole, decodable PNG, read without a decoder library (review P1: the one
 * used before inflated an interlaced image with no bound):
 * - the signature, then a chain of chunks each within the file and with a
 *   correct CRC — IHDR first and well formed (a colour type and bit depth the
 *   standard allows, within the pixel budget); at most one PLTE, never in a
 *   grey image, of whole three-byte entries no more than the bit depth can
 *   index, and before the data of a palette image; at least one IDAT; and
 *   IEND as the last bytes;
 * - the image data inflated to EXACTLY the size its header implies (each pass
 *   of an interlaced image counted), never a byte more — the inflate stops at
 *   that bound — and every scanline's filter type one of the five; in a
 *   palette image, every pixel's index within the palette (fourth review, P2).
 * Every read is bounds-checked: a malformed file is refused, never an error.
 */
function isWholePng(bytes: Buffer): boolean {
  if (bytes.length < PNG_SIGNATURE.length + 12 || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  let at = PNG_SIGNATURE.length;
  let header: { width: number; height: number; depth: number; bits: number; interlaced: boolean; palette: boolean; grey: boolean } | null = null;
  let entries = 0;
  const data: Buffer[] = [];
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return false;
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== bytes.readUInt32BE(at + 8 + length)) return false;
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (header === null) {
      // Type and length first: only then are its fields read.
      if (type !== 'IHDR' || length !== 13) return false;
      const width = body.readUInt32BE(0);
      const height = body.readUInt32BE(4);
      const [depth, colour, compression, filter, interlace] = [body[8]!, body[9]!, body[10]!, body[11]!, body[12]!];
      const kind = PNG_BITS[colour];
      if (!kind || !kind.depths.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) return false;
      if (!withinBudget(width, height)) return false;
      header = { width, height, depth, bits: depth * kind.channels, interlaced: interlace === 1, palette: colour === 3, grey: colour === 0 || colour === 4 };
    } else if (type === 'IHDR') {
      return false;
    } else if (type === 'PLTE') {
      // One, of whole entries, no more than 256 nor than the bit depth indexes; never in a grey image.
      if (entries > 0 || data.length > 0 || header.grey || length === 0 || length % 3 !== 0) return false;
      entries = length / 3;
      if (entries > 256 || (header.palette && entries > 2 ** header.depth)) return false;
    } else if (type === 'IDAT') {
      if (header.palette && entries === 0) return false;
      data.push(body);
    } else if (type === 'IEND') {
      return length === 0 && data.length > 0 && end === bytes.length
        && scanlinesWhole(header, Buffer.concat(data), header.palette ? entries : null);
    }
    at = end;
  }
  return false;
}

/** The image data inflated to exactly its expected size, every scanline's filter type 0 to 4. */
function scanlinesWhole(
  h: { width: number; height: number; depth: number; bits: number; interlaced: boolean },
  compressed: Buffer,
  paletteEntries: number | null,
): boolean {
  const passes = h.interlaced
    ? ADAM7.map(([x0, y0, dx, dy]) => [Math.max(0, Math.ceil((h.width - x0) / dx)), Math.max(0, Math.ceil((h.height - y0) / dy))] as const)
    : [[h.width, h.height] as const];
  const rows = passes.filter(([w, rowsOf]) => w > 0 && rowsOf > 0).map(([w, rowsOf]) => ({ width: w, rowBytes: 1 + Math.ceil((w * h.bits) / 8), rows: rowsOf }));
  const expected = rows.reduce((sum, p) => sum + p.rowBytes * p.rows, 0);
  let raw: Buffer;
  try {
    raw = inflateSync(compressed, { maxOutputLength: expected });
  } catch {
    return false; // Not zlib data, or more than the header allows.
  }
  if (raw.length !== expected) return false;
  let at = 0;
  for (const pass of rows) {
    // A palette image's pixels are unfiltered row by row to read each index.
    let previous = new Uint8Array(pass.rowBytes - 1);
    for (let r = 0; r < pass.rows; r += 1, at += pass.rowBytes) {
      const filter = raw[at]!;
      if (filter > 4) return false;
      if (paletteEntries === null) continue;
      const line = unfilter(filter, raw.subarray(at + 1, at + pass.rowBytes), previous);
      if (!indicesWithin(line, pass.width, h.depth, paletteEntries)) return false;
      previous = line;
    }
  }
  return true;
}

/** One scanline unfiltered (PNG §9; a palette pixel is at most one byte, so the filter unit is one byte). */
function unfilter(filter: number, filtered: Uint8Array, previous: Uint8Array): Uint8Array {
  const line = Uint8Array.from(filtered);
  for (let i = 0; i < line.length; i += 1) {
    const left = i > 0 ? line[i - 1]! : 0;
    const up = previous[i]!;
    const upLeft = i > 0 ? previous[i - 1]! : 0;
    let add = 0;
    if (filter === 1) add = left;
    else if (filter === 2) add = up;
    else if (filter === 3) add = (left + up) >> 1;
    else if (filter === 4) {
      const p = left + up - upLeft;
      const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
      add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
    }
    line[i] = (line[i]! + add) & 0xff;
  }
  return line;
}

/** Whether each of a palette row's `width` pixel indices (packed `depth` bits each, high bits first) names an entry. */
function indicesWithin(line: Uint8Array, width: number, depth: number, entries: number): boolean {
  const perByte = 8 / depth;
  const mask = (1 << depth) - 1;
  for (let x = 0; x < width; x += 1) {
    const byte = line[Math.floor(x / perByte)]!;
    const index = (byte >> (8 - depth * ((x % perByte) + 1))) & mask;
    if (index >= entries) return false;
  }
  return true;
}

/** JPEG markers that open a frame (SOF0–SOF15 but DHT, JPG and DAC). */
const isFrameMarker = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/**
 * A whole JPEG: SOI, then marker segments each within the file up to the scan
 * — a frame header among them (a non-zero width and height) — and EOI as the
 * last two bytes. A truncated file fails.
 */
function isWholeJpeg(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false;
  let at = 2;
  let frame = false;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return false;
    let marker = bytes[at + 1]!;
    while (marker === 0xff && at + 2 < bytes.length) { at += 1; marker = bytes[at + 1]!; }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) return false;
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return false;
    if (isFrameMarker(marker)) {
      // Height at +5, width at +7: within the pixel budget before any decode.
      if (length < 8 || !withinBudget(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5))) return false;
      frame = true;
    }
    // The scan's entropy-coded data runs to EOI, already checked above.
    if (marker === 0xda) return frame && at + 2 + length <= bytes.length - 2;
    at += 2 + length;
  }
  return false;
}

/**
 * The type is read from the BYTES, never from the declared type or the name
 * (supabase-storage): a whole, decodable PNG or JPEG (reviews P2: a file that
 * only begins like one, or is whole in shape but undecodable, could replace a
 * good logo), within the pixel budget, nothing else — an SVG, which can carry
 * script, is refused whatever it is called. Any error reading the bytes is a
 * refusal, never a 500 (review P2).
 */
function sniff(bytes: Buffer): CompanyLogoMimeType | null {
  try {
    if (isWholePng(bytes)) return 'image/png';
    if (isWholeJpeg(bytes)) {
      // Its frame header was held to the pixel budget; the decoder's own bounds
      // match it. Measured: a 4:4:4 three-component image at the budget needs
      // about 77 MB of the decoder's accounting, four components somewhat more —
      // so 128, a bound the pixel budget keeps (fourth review, P2).
      const image = decodeJpeg(bytes, {
        useTArray: true, tolerantDecoding: false,
        maxResolutionInMP: COMPANY_LOGO_MAX_PIXELS / 1_000_000 + 0.01, maxMemoryUsageInMB: 128,
      });
      return image.width > 0 && image.height > 0 ? 'image/jpeg' : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Refuse a logo that is missing, empty, over 1 MiB, not a PNG or JPEG by its
 * bytes, or declared as another type; otherwise what to store about it.
 */
export function checkCompanyLogo(file: Express.Multer.File | undefined): CheckedLogo {
  const bytes = file?.buffer;
  if (!file || !bytes || bytes.length === 0 || bytes.length > COMPANY_LOGO_MAX_BYTES || file.size > COMPANY_LOGO_MAX_BYTES) {
    throw companyLogoInvalid();
  }
  const mimeType = sniff(bytes);
  if (!mimeType || file.mimetype !== mimeType) throw companyLogoInvalid();
  const name = sanitiseCallerText(file.originalname, FILE_NAME_MAX_CODE_POINTS).trim();
  return {
    mimeType,
    fileName: name.length > 0 ? name : `logo${EXTENSION[mimeType]}`,
    extension: EXTENSION[mimeType],
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
