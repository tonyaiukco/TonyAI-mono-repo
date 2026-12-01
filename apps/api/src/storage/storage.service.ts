import { Injectable, InternalServerErrorException, PayloadTooLargeException, type Logger } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { errorBody } from '../common/api-error';

/**
 * A row names an object Storage does not hold — bytes lost, or a database
 * restored ahead of its files. Not an HttpException: each caller says what is
 * missing in its own words, and reports it, because it is an integrity
 * incident rather than a bad request.
 */
export class StorageObjectMissingError extends Error {
  constructor(
    readonly bucket: string,
    readonly path: string,
  ) {
    super(`Storage holds no object ${bucket}/${path}`);
    this.name = 'StorageObjectMissingError';
  }
}

/**
 * Storage refused an object for its size although the API's own check passed
 * it: the bucket's `file_size_limit` is narrower than the product's, a fault
 * of the deployment (phase3-follow-ups-group-a, D5). Not an HttpException: a
 * caller that took the user's file answers 413 and logs it; any other caller
 * (a document the server made) lets it surface as a 500.
 */
export class StorageObjectTooLargeError extends Error {
  constructor(readonly bucket: string) {
    super(`Storage refused an object for its size in bucket ${bucket}`);
    this.name = 'StorageObjectTooLargeError';
  }
}

/**
 * Storage's size refusal, as measured on the local stack (supabase-js 2.108's
 * storage-js, a private bucket with a 1 KiB `file_size_limit`, a 4 KiB upload):
 * a `StorageApiError` with `status` 400, `statusCode` "413" (a string, from the
 * body) and the message "The object exceeded the maximum allowed size". Keyed on
 * `statusCode` alone, as `isNotFound` is, never on the message.
 */
function isTooLarge(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === '413';
}

/**
 * For a caller that stores the user's own file (the bulk upload, evidence, a
 * company's logo): a size refusal becomes `payload_too_large` (413), logged
 * once as a fault of the deployment naming the bucket — never the file's name
 * or key; anything else is returned as it was, to be thrown again.
 */
export function uploadRefusal(error: unknown, logger: Pick<Logger, 'error'>): unknown {
  if (!(error instanceof StorageObjectTooLargeError)) return error;
  logger.error(`Storage bucket ${error.bucket} refused a file the API admitted: its file_size_limit is narrower than the product's`);
  return new PayloadTooLargeException(errorBody('payload_too_large', 'The file store refused this file for its size.'));
}

/** Storage answers a missing object with HTTP 400 and `statusCode: "404"` in the body (measured, storage-js 2.x). */
function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === '404';
}

/**
 * Thin wrapper over Supabase Storage using the SERVICE-ROLE key. All object
 * access flows through here (never the browser): the API validates tenant access
 * + file type/size first, then reads/writes the private bucket on the user's
 * behalf. Buckets stay private; downloads are short-lived signed URLs.
 */
@Injectable()
export class StorageService {
  private readonly client: SupabaseClient;

  constructor() {
    const url = process.env.SUPABASE_URL;
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceRole) {
      throw new Error(
        'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for storage',
      );
    }
    this.client = createClient(url, serviceRole, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }

  async upload(
    bucket: string,
    path: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    const { error } = await this.client.storage
      .from(bucket)
      // Never overwrite: every key carries a fresh uuid, so an existing object
      // here is a bug, and replacing its bytes would change evidence a row
      // (and its sha256) already describes. Storage answers 409.
      .upload(path, body, { contentType, upsert: false });
    if (isTooLarge(error)) throw new StorageObjectTooLargeError(bucket);
    if (error) {
      throw new InternalServerErrorException(
        `Failed to store file: ${error.message}`,
      );
    }
  }

  /** Create a short-lived signed download URL for a private object. */
  async createSignedUrl(
    bucket: string,
    path: string,
    expiresIn: number,
    /** Filename the browser should save under. Object keys are sanitised to
     *  ASCII and prefixed with a uuid, so without this a download of
     *  "Şubat-Faturası.pdf" landed as "<uuid>-_ubat-Fatura_.pdf". */
    downloadAs?: string,
  ): Promise<string> {
    const { data, error } = await this.client.storage.from(bucket).createSignedUrl(path, expiresIn);
    if (isNotFound(error)) throw new StorageObjectMissingError(bucket, path);
    if (error || !data) {
      throw new InternalServerErrorException(
        `Failed to sign file URL: ${error?.message ?? 'unknown error'}`,
      );
    }
    return downloadAs ? withDownloadName(data.signedUrl, downloadAs) : data.signedUrl;
  }

  /**
   * The object's bytes — for verifying them against a stored hash or reading
   * them on the server, never for serving them. `signal` aborts the download.
   */
  async download(bucket: string, path: string, signal?: AbortSignal): Promise<Buffer> {
    const { data, error } = await this.client.storage.from(bucket).download(path, undefined, signal ? { signal } : undefined);
    if (isNotFound(error)) throw new StorageObjectMissingError(bucket, path);
    if (error || !data) {
      throw new InternalServerErrorException(
        `Failed to read file: ${error?.message ?? 'unknown error'}`,
      );
    }
    return Buffer.from(await data.arrayBuffer());
  }

  /**
   * Remove one or more objects. Idempotent: a missing object is not an error,
   * so a retried removal (`StorageIntentsService`) succeeds.
   */
  async remove(bucket: string, paths: string[]): Promise<void> {
    const { error } = await this.client.storage.from(bucket).remove(paths);
    if (error) {
      throw new InternalServerErrorException(
        `Failed to remove file: ${error.message}`,
      );
    }
  }
}

/**
 * A signed URL that downloads under `name`, the name encoded once. storage-js
 * (2.108.2) encodes its own `download` option twice — `URLSearchParams`, then
 * `encodeURI` over the whole URL — so "Şubat.pdf" came back as
 * `%25C5%259Eubat.pdf` in the Content-Disposition and the browser saved
 * "%C5%9Eubat.pdf" (measured on the local Storage, pre-pilot defects).
 * Appended here instead, Storage answers `filename*=UTF-8''%C5%9Eubat.pdf`,
 * which browsers save as "Şubat.pdf".
 */
export function withDownloadName(signedUrl: string, name: string): string {
  const url = new URL(signedUrl);
  url.searchParams.set('download', name);
  return url.toString();
}
