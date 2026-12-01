import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { decode as decodeJpeg } from 'jpeg-js';
import { PNG } from 'pngjs';
import { COMPANY_LOGO_MAX_BYTES, type CompanyLogoMimeType } from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';
import { sanitiseCallerText } from '../common/caller-text';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FILE_NAME_MAX_CODE_POINTS = 255;
/** A logo's largest side, read from its header before any pixel is decoded:
 *  a 1 MiB file can declare an image that would take gigabytes to decode. */
export const COMPANY_LOGO_MAX_SIDE = 4096;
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
    errorBody('company_logo_invalid', 'Choose a PNG or JPEG image of at most 1 MB as the logo.'),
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

/**
 * A whole PNG: the signature, then a chain of chunks each within the file and
 * with a correct CRC — IHDR first (a non-zero width and height), at least one
 * IDAT, and IEND as the last bytes. A truncated or padded file fails.
 */
function isWholePng(bytes: Buffer): boolean {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  let at = PNG_SIGNATURE.length;
  let first = true;
  let idat = false;
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return false;
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== bytes.readUInt32BE(at + 8 + length)) return false;
    if (first) {
      const width = bytes.readUInt32BE(at + 8);
      const height = bytes.readUInt32BE(at + 12);
      if (type !== 'IHDR' || length !== 13 || !sideOk(width) || !sideOk(height)) return false;
      first = false;
    }
    if (type === 'IDAT') idat = true;
    if (type === 'IEND') return length === 0 && idat && end === bytes.length;
    at = end;
  }
  return false;
}

const sideOk = (side: number) => side > 0 && side <= COMPANY_LOGO_MAX_SIDE;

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
      if (length < 8 || !sideOk(bytes.readUInt16BE(at + 5)) || !sideOk(bytes.readUInt16BE(at + 7))) return false;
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
 * (supabase-storage): a whole PNG or a whole JPEG by their structure (review
 * P2: a file that only begins like one, truncated or padded, could replace a
 * good logo), nothing else — an SVG, which can carry script, is refused
 * whatever it is called.
 */
function sniff(bytes: Buffer): CompanyLogoMimeType | null {
  if (isWholePng(bytes)) return decodes(() => PNG.sync.read(bytes)) ? 'image/png' : null;
  if (isWholeJpeg(bytes)) {
    return decodes(() => decodeJpeg(bytes, { useTArray: true, tolerantDecoding: false, maxResolutionInMP: 17, maxMemoryUsageInMB: 128 }))
      ? 'image/jpeg' : null;
  }
  return null;
}

/**
 * Whether the image decodes to pixels (review P2): a file whose structure is
 * whole can still lack what a decoder needs (a JPEG with no quantisation
 * table, a PNG whose compressed data is broken), and must not replace a good
 * logo. Its sides were bounded from its header first.
 */
function decodes(decode: () => { width: number; height: number }): boolean {
  try {
    const image = decode();
    return image.width > 0 && image.height > 0;
  } catch {
    return false;
  }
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
