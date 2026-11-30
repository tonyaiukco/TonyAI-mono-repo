import { BULK_UPLOAD_MAX_SIZE_BYTES, COMPANY_LOGO_MAX_BYTES, EVIDENCE_MAX_SIZE_BYTES, FUEL_UPLOAD_MAX_SIZE_BYTES } from '@tonyai/shared-types';

// Busboy refuses fileSize, fieldSize and parts at equality. Sentinels make
// the public ceilings inclusive; the services also enforce the file ceiling.
const limits = (fileBytes: number, fields: number, fieldBytes: number) => ({
  fileSize: fileBytes + 1, files: 1, fields, parts: fields + 2, fieldSize: fieldBytes + 1,
});
export const IMPORT_MULTIPART_LIMITS = limits(BULK_UPLOAD_MAX_SIZE_BYTES, 4, 16_384);
export const EVIDENCE_MULTIPART_LIMITS = limits(EVIDENCE_MAX_SIZE_BYTES, 4, 16_384);
export const SHARED_EVIDENCE_MULTIPART_LIMITS = limits(EVIDENCE_MAX_SIZE_BYTES, 2, 65_536);
/**
 * A fuel file (inc28-fuel-bulk C18): the workbook, its source, usage and
 * digest, and a tanker file's declarations — up to 1,000 deliveries of about
 * a hundred bytes of JSON each.
 */
export const FUEL_MULTIPART_LIMITS = limits(FUEL_UPLOAD_MAX_SIZE_BYTES, 4, 262_144);
/**
 * A company logo (Phase 3, item 08): the file alone. The transport takes twice
 * the logo's ceiling so a file a little over it reaches the service and is
 * refused in plain words (`company_logo_invalid`), not as multer's "File too
 * large"; the service enforces the 1 MiB itself.
 */
export const LOGO_MULTIPART_LIMITS = limits(COMPANY_LOGO_MAX_BYTES * 2, 1, 1_024);
