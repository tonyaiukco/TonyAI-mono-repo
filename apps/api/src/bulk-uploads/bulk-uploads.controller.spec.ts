import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { BULK_FILE_MAX_SIZE_BYTES } from '@tonyai/shared-types';
import { BULK_FILE_MULTIPART_LIMITS } from '../common/multipart-limits';
import { routeGroup } from '../common/runtime-limits';
import { BulkMappingsController, BulkUploadsController } from './bulk-uploads.controller';
import { BulkRecentUploadsQueryDto } from './dto/bulk-upload.dto';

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
        'GET /bulk-uploads/:id/summary',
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

  it('pages the caller\'s open uploads with open=true, and refuses a cursor or limit without it (owner review 2, P2)', async () => {
    const findMany = vi.fn(async (_args: { take: number }) => [] as unknown[]);
    const prisma = { importBatch: { findMany }, profile: { findMany: vi.fn() }, bulkRow: { groupBy: vi.fn() } };
    const controller = new BulkUploadsController({} as never, {} as never, prisma as never);
    const user = { id: '22222222-2222-4222-8222-222222222222', organisationId: '11111111-1111-4111-8111-111111111111', role: 'standard_user' } as never;
    const query = async (q: Record<string, string>) => {
      const dto = plainToInstance(BulkRecentUploadsQueryDto, q);
      const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
      return { dto, errors };
    };
    // The default call: the recent list and the open uploads' cursor.
    const plain = await query({ category: 'Mobile Combustion' });
    expect(plain.errors).toEqual([]);
    expect(await controller.recent(user, plain.dto)).toEqual({ items: [], openNextCursor: null });
    // open=true: a CursorPage of the open uploads, at the requested size (+1 read to prove more).
    findMany.mockClear();
    const paged = await query({ category: 'Mobile Combustion', open: 'true', limit: '7' });
    expect(paged.errors).toEqual([]);
    expect(await controller.recent(user, paged.dto)).toEqual({ items: [], limit: 7, nextCursor: null });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]![0]).toMatchObject({ take: 8 });
    // A cursor or a limit without open=true is not silently ignored.
    for (const q of [{ limit: '5' }, { cursor: 'abc' }] as Record<string, string>[]) {
      const { dto, errors } = await query({ category: 'Mobile Combustion', ...q });
      expect(errors).toEqual([]);
      await expect(controller.recent(user, dto)).rejects.toEqual(expect.objectContaining({ response: expect.objectContaining({ code: 'validation_failed' }) }));
    }
    // Only the literal `true`; limits within [1, 100]; a cursor not empty.
    for (const q of [{ open: 'false' }, { open: '1' }, { open: 'true', limit: '0' }, { open: 'true', limit: '101' }, { open: 'true', limit: '1.5' }, { open: 'true', cursor: '' }] as Record<string, string>[]) {
      expect((await query({ category: 'Mobile Combustion', ...q })).errors).not.toEqual([]);
    }
  });
});
