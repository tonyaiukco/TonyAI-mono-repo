import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { MoveTreeNodeDto, RetireTreeNodeDto } from './company-tree.dto';

const SEED = '22222222-2222-2222-2222-222222220001'; // not RFC 4122 conformant, like every seed id

async function errorsOf(cls: new () => object, plain: unknown): Promise<string[]> {
  const errors = await validate(plainToInstance(cls, plain) as object, { whitelist: true, forbidNonWhitelisted: true });
  return errors.map((e) => e.property);
}

describe('company tree DTOs', () => {
  it('accept the seed’s fixed ids: the id shape, not RFC 4122 version bits', async () => {
    expect(await errorsOf(MoveTreeNodeDto, { target: { kind: 'company', id: SEED }, newParentId: SEED.toUpperCase() })).toEqual([]);
    expect(await errorsOf(RetireTreeNodeDto, { target: { kind: 'location', id: SEED } })).toEqual([]);
  });

  it('refuse a malformed id, an unknown kind and a missing parent', async () => {
    expect(await errorsOf(MoveTreeNodeDto, { target: { kind: 'company', id: 'x' }, newParentId: SEED })).toEqual(['target']);
    expect(await errorsOf(MoveTreeNodeDto, { target: { kind: 'facility', id: SEED }, newParentId: SEED })).toEqual(['target']);
    expect(await errorsOf(MoveTreeNodeDto, { target: { kind: 'company', id: SEED } })).toEqual(['newParentId']);
  });
});
