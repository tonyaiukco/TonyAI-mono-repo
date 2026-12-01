import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';
import { BULK_FILE_MAX_SIZE_BYTES } from '@tonyai/shared-types';
import { BULK_FILE_MULTIPART_LIMITS } from '../common/multipart-limits';
import { routeGroup } from '../common/runtime-limits';
import { BulkMappingsController, BulkUploadsController } from './bulk-uploads.controller';

/**
 * The bulk upload's routes as Nest registers them, and the runtime group each
 * falls in: only the file step spends the import quota; values and preview
 * read; the send writes.
 */
function routes(controller: new (...args: never[]) => unknown) {
  const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
  return Object.getOwnPropertyNames(controller.prototype)
    .filter((name) => name !== 'constructor')
    .map((name) => {
      const handler = (controller.prototype as Record<string, unknown>)[name] as object;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
      return `${method} /${base}${path === '/' ? '' : `/${path}`}`;
    })
    .sort();
}

describe('the bulk upload routes', () => {
  it('registers the draft, its steps and the saved mappings', () => {
    expect(routes(BulkUploadsController)).toEqual(
      [
        'GET /bulk-uploads',
        'POST /bulk-uploads',
        'GET /bulk-uploads/:id',
        'PATCH /bulk-uploads/:id',
        'DELETE /bulk-uploads/:id',
        'GET /bulk-uploads/:id/file',
        'GET /bulk-uploads/:id/columns',
        'POST /bulk-uploads/:id/values',
        'POST /bulk-uploads/:id/preview',
        'POST /bulk-uploads/:id/send',
        'POST /bulk-uploads/:id/packages',
        'POST /bulk-uploads/:id/release',
      ].sort(),
    );
    expect(routes(BulkMappingsController)).toEqual(['DELETE /bulk-mappings/:id', 'GET /bulk-mappings', 'PATCH /bulk-mappings/:id']);
  });

  it('spends the import quota on the file step alone', () => {
    expect(routeGroup('POST', '/api/v1/bulk-uploads')).toBe('IMPORT');
    expect(routeGroup('POST', '/api/v1/bulk-uploads/5f0e1c1a-0000-4000-8000-000000000001/values')).toBe('READ');
    expect(routeGroup('POST', '/api/v1/bulk-uploads/5f0e1c1a-0000-4000-8000-000000000001/preview')).toBe('READ');
    expect(routeGroup('POST', '/api/v1/bulk-uploads/5f0e1c1a-0000-4000-8000-000000000001/send')).toBe('WRITE');
    // Forming packages writes records: the write group, as the send.
    expect(routeGroup('POST', '/api/v1/bulk-uploads/5f0e1c1a-0000-4000-8000-000000000001/packages')).toBe('WRITE');
    expect(routeGroup('POST', '/api/v1/bulk-uploads/5f0e1c1a-0000-4000-8000-000000000001/release')).toBe('WRITE');
    expect(routeGroup('PATCH', '/api/v1/bulk-mappings/5f0e1c1a-0000-4000-8000-000000000001')).toBe('WRITE');
  });

  it('lets a file a little over the limit reach the reader, which refuses it with its own code', () => {
    expect(BULK_FILE_MULTIPART_LIMITS.fileSize).toBeGreaterThan(BULK_FILE_MAX_SIZE_BYTES + 1);
    expect(BULK_FILE_MULTIPART_LIMITS.files).toBe(1);
  });
});
