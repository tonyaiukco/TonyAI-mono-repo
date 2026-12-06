import type { AuditService } from '../audit/audit.service';
import { ForbiddenException } from '@nestjs/common';
import { type UserRole } from '@tonyai/shared-types';
import { describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import type { CalculationsService } from '../calculations/calculations.service';
import { ResourceNotFoundError } from '../common/api-error';
import type { PrismaService } from '../prisma/prisma.service';
import { makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin, actorStub } from '../../test/helpers';
import { NetworkGasCompositionsService } from './network-gas-compositions.service';

const ROW = (over: Record<string, unknown> = {}) => ({
  id: 'composition-1', organisationId: 'org-1', subsidiaryId: 'sub-1', reportingYear: 2025, densityKgPerSm3: 0.75,
  methaneShare: 0.96, createdBy: 'user-super-admin', updatedBy: 'user-super-admin',
  createdAt: new Date('2026-11-29T10:00:00.000Z'), updatedAt: new Date('2026-11-29T10:00:00.000Z'), ...over,
});

function build() {
  const store = new Map<string, ReturnType<typeof ROW>>();
  const composition = {
    findMany: vi.fn(async () => [...store.values()]),
    findUnique: vi.fn(async (args: { where: { subsidiaryId_reportingYear: { subsidiaryId: string; reportingYear: number } } }) => {
      const { subsidiaryId, reportingYear } = args.where.subsidiaryId_reportingYear;
      return store.get(`${subsidiaryId}|${reportingYear}`) ?? null;
    }),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      const row = ROW({ ...args.data, id: 'composition-new' });
      store.set(`${row.subsidiaryId}|${row.reportingYear}`, row);
      return row;
    }),
    update: vi.fn(async (args: { where: { subsidiaryId_reportingYear: { subsidiaryId: string; reportingYear: number } }; data: Record<string, unknown> }) => {
      const { subsidiaryId, reportingYear } = args.where.subsidiaryId_reportingYear;
      const row = { ...store.get(`${subsidiaryId}|${reportingYear}`)!, ...args.data };
      store.set(`${subsidiaryId}|${reportingYear}`, row as ReturnType<typeof ROW>);
      return row;
    }),
    delete: vi.fn(async (args: { where: { subsidiaryId_reportingYear: { subsidiaryId: string; reportingYear: number } } }) => {
      const { subsidiaryId, reportingYear } = args.where.subsidiaryId_reportingYear;
      store.delete(`${subsidiaryId}|${reportingYear}`);
    }),
  };
  // Every company is org-1's, unless a test moves one (`movedTo`).
  const movedTo = new Map<string, string>();
  const orgOf = (id: string) => movedTo.get(id) ?? 'org-1';
  const prisma = {
    networkGasComposition: composition,
    subsidiary: {
      findFirst: vi.fn(async (args: { where: { id: string; organisationId: string } }) =>
        orgOf(args.where.id) === args.where.organisationId ? { id: args.where.id, organisationId: orgOf(args.where.id), geographyCode: 'TR' } : null),
    },
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)),
    // lockCompanyInOrganisation's FOR KEY SHARE read: the company and its organisation.
    $queryRaw: vi.fn(async (_strings: unknown, ...values: unknown[]) => [{ id: values[0] as string, organisationId: orgOf(values[0] as string) }]),
    // The organisation's admin lock and the composition's advisory lock.
    $executeRaw: vi.fn(async (..._args: unknown[]) => 1),
    // lockAndReadActor's re-read of the actor: the super_admin as it stands now.
    profile: {
      findUnique: vi.fn(actorStub({
        role: 'super_admin', organisationId: 'org-1', disabledAt: null, organisation: { offboardedAt: null },
        subsidiaryAccess: [{ subsidiaryId: 'sub-1' }, { subsidiaryId: 'sub-2' }],
      })),
    },
  };
  const audit = { record: vi.fn(async () => undefined) };
  const calculations = {
    networkGasDefaults: vi.fn(async () => [{ reportingYear: 2025, densityKgPerSm3: 0.7409, methaneShare: 0.92, edition: 'E' }]),
  };
  const service = new NetworkGasCompositionsService(
    prisma as unknown as PrismaService, calculations as unknown as CalculationsService, audit as unknown as AuditService,
  );
  return { service, prisma, audit, store, calculations, movedTo };
}

const userOf = (role: UserRole): RequestUser =>
  ({ masterkey: makeMasterkey, super_admin: makeSuperAdmin, standard_user: makeStandardUser, auditor: makeAuditor })[role]();
const VALUES = { densityKgPerSm3: 0.75, methaneShare: 0.96 };

describe('NetworkGasCompositionsService — who reads', () => {
  it('refuses a standard user as forbidden, before its scope is asked', async () => {
    const { service, prisma } = build();
    await expect(service.list(makeStandardUser(), 'sub-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.subsidiary.findFirst).not.toHaveBeenCalled();
  });

  it.each(['masterkey', 'auditor', 'super_admin'] as const)('lets a %s read a company in its scope, with the defaults beside', async (role) => {
    const { service, store, calculations } = build();
    store.set('sub-1|2025', ROW());
    const result = await service.list(userOf(role), 'sub-1');
    expect(result.compositions).toEqual([expect.objectContaining({ reportingYear: 2025, ...VALUES })]);
    expect(result.defaults).toEqual([expect.objectContaining({ reportingYear: 2025, densityKgPerSm3: 0.7409, methaneShare: 0.92 })]);
    expect(calculations.networkGasDefaults).toHaveBeenCalledWith('TR', expect.arrayContaining([2025]));
  });

  it('answers a company outside the reader\'s scope as unknown', async () => {
    const { service } = build();
    await expect(service.list(makeSuperAdmin(), 'sub-3')).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(service.list(makeAuditor(), 'another-org-company')).rejects.toBeInstanceOf(ResourceNotFoundError);
  });
});
