import { BULK_FILE_MAX_SIZE_BYTES, BULK_UPLOAD_MAX_SIZE_BYTES, COMPANY_LOGO_MAX_BYTES, EVIDENCE_MAX_SIZE_BYTES } from '@tonyai/shared-types';

// Busboy refuses fileSize, fieldSize and parts at equality. Sentinels make
// the public ceilings inclusive; the services also enforce the file ceiling.
const limits = (fileBytes: number, fields: number, fieldBytes: number) => ({
  fileSize: fileBytes + 1, files: 1, fields, parts: fields + 2, fieldSize: fieldBytes + 1,
});
export const IMPORT_MULTIPART_LIMITS = limits(BULK_UPLOAD_MAX_SIZE_BYTES, 4, 16_384);
export const EVIDENCE_MULTIPART_LIMITS = limits(EVIDENCE_MAX_SIZE_BYTES, 4, 16_384);
export const SHARED_EVIDENCE_MULTIPART_LIMITS = limits(EVIDENCE_MAX_SIZE_BYTES, 2, 65_536);
/**
 * A company logo (Phase 3, item 08): the file alone. The transport takes twice
 * the logo's ceiling so a file a little over it reaches the service and is
 * refused in plain words (`company_logo_invalid`), not as multer's "File too
 * large"; the service enforces the 1 MiB itself.
 */
export const LOGO_MULTIPART_LIMITS = limits(COMPANY_LOGO_MAX_BYTES * 2, 1, 1_024);
/**
 * A bulk upload's file (phase3 design D9): the file and its category, sheet
 * and header row. The transport takes the file a little over its limit (the
 * body cap's margin, `runtime-http.ts`), so a file just over it reaches the
 * reader and is refused with its own code (`bulk_file_too_large`); the reader
 * enforces `BULK_FILE_MAX_SIZE_BYTES` itself.
 */
export const BULK_FILE_MULTIPART_LIMITS = limits(BULK_FILE_MAX_SIZE_BYTES + 32_768, 3, 64);
