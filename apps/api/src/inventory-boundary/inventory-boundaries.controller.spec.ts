import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';
import { ParseUuidParamPipe } from '../common/parse-uuid-param.pipe';
import { BoundaryWriterGuard, DeclarationWriterGuard } from './boundary-writer.guard';
import { InventoryBoundariesController } from './inventory-boundaries.controller';

/** Historical reads and retired writes keep their established URLs. */
const routes = [
  ['list', RequestMethod.GET, '/', undefined, []],
  ['get', RequestMethod.GET, ':id', undefined, ['id']],
  ['create', RequestMethod.POST, '/', undefined, []],
  ['putSubsidiary', RequestMethod.PUT, ':id/subsidiaries/:subsidiaryId', undefined, []],
  ['deleteSubsidiary', RequestMethod.DELETE, ':id/subsidiaries/:subsidiaryId', undefined, []],
  ['confirm', RequestMethod.POST, ':id/confirm', undefined, []],
  ['remove', RequestMethod.DELETE, ':id', undefined, []],
] as const;

describe('InventoryBoundariesController', () => {
  it('serves /inventory-boundaries', () => {
    expect(Reflect.getMetadata(PATH_METADATA, InventoryBoundariesController)).toBe('inventory-boundaries');
  });

  it.each(routes)('%s: method, path, status and uuid-piped ids', (name, method, path, status, ids) => {
    const handler = InventoryBoundariesController.prototype[name];
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(method);
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(path);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(status);
    const args = Object.values(
      (Reflect.getMetadata(ROUTE_ARGS_METADATA, InventoryBoundariesController, name) ?? {}) as Record<string, { data?: unknown; pipes: unknown[] }>,
    );
    const params = args.filter((a) => typeof a.data === 'string' && (ids as readonly string[]).includes(a.data));
    expect(params.map((p) => p.data).sort()).toEqual([...ids].sort());
    for (const p of params) expect(p.pipes).toContain(ParseUuidParamPipe);
  });

  it('refuses a write before its body is validated: the writer first, then the declaration\'s list sizes (security-rls P1)', () => {
    const guards = (name: keyof InventoryBoundariesController) =>
      (Reflect.getMetadata(GUARDS_METADATA, InventoryBoundariesController.prototype[name]) ?? []) as unknown[];
    expect(guards('list')).toEqual([]);
    expect(guards('get')).toEqual([]);
    // The version lifecycle is the masterkey's; a company's declaration also a
    // super_admin's for its own companies (inc26-group-tree, D7).
    for (const name of ['create', 'confirm', 'remove'] as const) expect(guards(name), name).toEqual([BoundaryWriterGuard]);
    expect(guards('deleteSubsidiary')).toEqual([DeclarationWriterGuard]);
    expect(guards('putSubsidiary')).toEqual([DeclarationWriterGuard]);
  });
});
