import { Header, StreamableFile } from '@nestjs/common';

/**
 * On a handler that answers a file: the body is the caller's own data and the
 * response carries no `Vary: Authorization`, so behind a caching intermediary
 * one tenant's file could otherwise be served to another.
 */
export const AnswersFile = () => Header('Cache-Control', 'no-store');

/**
 * A file to download, returned by its handler and never sent there: the scope
 * is confirmed once more before a byte leaves (`ScopeStandsInterceptor`), and
 * a refusal must not carry the file's own headers.
 */
export function fileAnswer(body: Buffer | string, type: string, filename: string): StreamableFile {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  return new StreamableFile(bytes, { type, disposition: `attachment; filename="${filename}"`, length: bytes.length });
}
