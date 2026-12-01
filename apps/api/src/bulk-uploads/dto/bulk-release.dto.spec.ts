import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { BulkReleaseDto } from './bulk-upload.dto';

const errorsOf = (body: unknown) => validateSync(plainToInstance(BulkReleaseDto, body), { whitelist: true, forbidNonWhitelisted: true });

describe('BulkReleaseDto', () => {
  it('takes an id with no RFC version nibble, as the seed and imported companies have (found live, 2026-12-01)', () => {
    expect(errorsOf({ subsidiaryId: '22222222-2222-2222-2222-222222220002', locationId: null })).toEqual([]);
    expect(errorsOf({ subsidiaryId: '22222222-2222-2222-2222-222222220002' })).toEqual([]);
  });

  it('lowercases an uppercase id and refuses another spelling', () => {
    const dto = plainToInstance(BulkReleaseDto, { subsidiaryId: 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11' });
    expect(dto.subsidiaryId).toBe('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
    expect(errorsOf({ subsidiaryId: '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}' })).not.toEqual([]);
    expect(errorsOf({ subsidiaryId: 'nope' })).not.toEqual([]);
    expect(errorsOf({})).not.toEqual([]);
  });
});
