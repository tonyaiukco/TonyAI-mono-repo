import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { COMPANY_LOGO_MAX_BYTES, type CompanyLogoMimeType } from '@tonyai/shared-types';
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
    errorBody('company_logo_invalid', 'Choose a PNG or JPEG image of at most 1 MB as the logo.'),
  );
}

/**
 * The type is read from the BYTES, never from the declared type or the name
 * (supabase-storage): a PNG signature or a JPEG SOI marker, nothing else — an
 * SVG, which can carry script, is refused whatever it is called.
 */
function sniff(bytes: Buffer): CompanyLogoMimeType | null {
  if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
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
