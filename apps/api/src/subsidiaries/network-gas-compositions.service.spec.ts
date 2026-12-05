import { ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { can, USER_ROLES, type UserRole } from '@tonyai/shared-types';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import type { CalculationsService } from '../calculations/calculations.service';
import { ResourceNotFoundError } from '../common/api-error';
import type { PrismaService } from '../prisma/prisma.service';
import { makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin, actorStub } from '../../test/helpers';
import { PutNetworkGasCompositionDto } from './dto/put-network-gas-composition.dto';
import { NetworkGasCompositionsService } from './network-gas-compositions.service';

/**
 * calc-engine-v2-1-conformance, task 3.3: a company's network gas composition
 * (specification v2.1 §2.4), DB-free. A super_admin writes and withdraws it for
 * a granted company; every other role is refused; a company outside the
 * caller's scope answers as unknown; every mutation writes one audit row.
 */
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

describe('NetworkGasCompositionsService — who writes', () => {
  it.each(USER_ROLES.filter((role) => !can(role, 'network_gas_composition.write')))(
    'refuses a %s as forbidden, and writes nothing',
    async (role) => {
      const { service, prisma, audit } = build();
      await expect(service.put(userOf(role), 'sub-1', 2025, VALUES)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.remove(userOf(role), 'sub-1', 2025)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.subsidiary.findFirst).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('holds the write power with the super_admin alone (the masterkey is refused: v2.1 names the super_admin only)', () => {
    expect(USER_ROLES.filter((role) => can(role, 'network_gas_composition.write'))).toEqual(['super_admin']);
  });

  it('lets a super_admin write a granted company\'s year, with one audit row naming the company, the year and both values', async () => {
    const { service, audit, store, prisma } = build();
    const user = makeSuperAdmin();
    const dto = await service.put(user, 'sub-1', 2025, VALUES);
    expect(dto).toMatchObject({ subsidiaryId: 'sub-1', reportingYear: 2025, ...VALUES, updatedBy: user.id });
    expect(store.get('sub-1|2025')).toMatchObject({ organisationId: 'org-1', createdBy: user.id });
    expect(audit.record).toHaveBeenCalledTimes(1);
    // The company is locked in the organisation, and the year on its advisory key, before the row is read.
    expect(String(prisma.$queryRaw.mock.calls[0][0])).toContain('FOR KEY SHARE');
    expect(prisma.$executeRaw.mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock(')]),
    );
    expect(audit.record).toHaveBeenCalledWith(user, {
      action: 'create', entity: 'network_gas_composition', entityId: 'composition-new',
      diff: { subsidiaryId: 'sub-1', reportingYear: 2025, before: null, after: VALUES },
    }, expect.anything());
  });

  it('replaces a year, the audit row holding the values before and after', async () => {
    const { service, audit, store } = build();
    store.set('sub-1|2025', ROW({ densityKgPerSm3: 0.73068, methaneShare: 0.92 }));
    await service.put(makeSuperAdmin(), 'sub-1', 2025, VALUES);
    expect(store.get('sub-1|2025')).toMatchObject(VALUES);
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'update', diff: { subsidiaryId: 'sub-1', reportingYear: 2025, before: { densityKgPerSm3: 0.73068, methaneShare: 0.92 }, after: VALUES },
    }), expect.anything());
  });

  it('withdraws a year with one audit row, and a year with nothing stored is a no-op', async () => {
    const { service, audit, store } = build();
    store.set('sub-1|2025', ROW());
    await service.remove(makeSuperAdmin(), 'sub-1', 2025);
    expect(store.has('sub-1|2025')).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'delete', entityId: 'composition-1', diff: { subsidiaryId: 'sub-1', reportingYear: 2025, before: VALUES, after: null },
    }), expect.anything());
    await service.remove(makeSuperAdmin(), 'sub-1', 2025);
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('answers a company the super_admin is not granted as unknown, without asking the database', async () => {
    const { service, prisma, audit } = build();
    await expect(service.put(makeSuperAdmin(), 'sub-3', 2025, VALUES)).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(service.remove(makeSuperAdmin(), 'another-org-company', 2025)).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect(prisma.subsidiary.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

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

describe('PutNetworkGasCompositionDto', () => {
  const errors = (body: Record<string, unknown>) =>
    validateSync(plainToInstance(PutNetworkGasCompositionDto, body)).map((e) => e.property);

  it('accepts a density above zero and a share above zero and at most 1', () => {
    expect(errors(VALUES)).toEqual([]);
    expect(errors({ densityKgPerSm3: 0.75, methaneShare: 1 })).toEqual([]);
  });

  it.each([
    ['a share written as a percentage', { densityKgPerSm3: 0.75, methaneShare: 92 }, 'methaneShare'],
    ['a zero density', { densityKgPerSm3: 0, methaneShare: 0.96 }, 'densityKgPerSm3'],
    ['a zero share', { densityKgPerSm3: 0.75, methaneShare: 0 }, 'methaneShare'],
    ['a NaN density', { densityKgPerSm3: Number.NaN, methaneShare: 0.96 }, 'densityKgPerSm3'],
    ['an infinite density', { densityKgPerSm3: Number.POSITIVE_INFINITY, methaneShare: 0.96 }, 'densityKgPerSm3'],
    ['a density as text', { densityKgPerSm3: '0.75', methaneShare: 0.96 }, 'densityKgPerSm3'],
  ])('refuses %s', (_case, body, field) => {
    expect(errors(body)).toEqual([field]);
  });
});

// security-rls review P3-4: two first writes of one year race.
describe('NetworkGasCompositionsService — a race on a first write', () => {
  it('replaces the row the other write created, instead of answering 500', async () => {
    const { Prisma } = await import('@tonyai/db');
    const { service, prisma, store, audit } = build();
    prisma.networkGasComposition.create.mockImplementationOnce(async () => {
      store.set('sub-1|2025', ROW({ id: 'composition-other', densityKgPerSm3: 0.73068, methaneShare: 0.92 }));
      throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
    });
    const dto = await service.put(makeSuperAdmin(), 'sub-1', 2025, VALUES);
    expect(dto).toMatchObject(VALUES);
    expect(store.get('sub-1|2025')).toMatchObject({ id: 'composition-other', ...VALUES });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'update', diff: expect.objectContaining({ before: { densityKgPerSm3: 0.73068, methaneShare: 0.92 } }),
    }), expect.anything());
  });
});

// Review of 3547cd7e: a company moved to another organisation since the caller's grants were read.
describe('NetworkGasCompositionsService — a company that moved organisation', () => {
  it('answers it as unknown to a read and a write, and writes nothing', async () => {
    const { service, movedTo, store, audit } = build();
    movedTo.set('sub-1', 'org-2');
    await expect(service.list(makeAuditor(), 'sub-1')).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(service.put(makeSuperAdmin(), 'sub-1', 2025, VALUES)).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect(store.size).toBe(0);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses a write whose company moves between the read and the lock', async () => {
    const { service, prisma, store } = build();
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 'sub-1', organisationId: 'org-2' }]);
    await expect(service.put(makeSuperAdmin(), 'sub-1', 2025, VALUES)).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect(store.size).toBe(0);
  });
});

// Review of 75f16994: a role or grant withdrawn while the request waited.
describe('NetworkGasCompositionsService — the actor as it stands at the write', () => {
  it.each([
    ['a role withdrawn', { role: 'standard_user', subsidiaryAccess: [{ subsidiaryId: 'sub-1' }] }, ForbiddenException],
    ['the company\'s grant withdrawn', { role: 'super_admin', subsidiaryAccess: [{ subsidiaryId: 'sub-2' }] }, ResourceNotFoundError],
  ] as const)('refuses a write after %s, and writes nothing', async (_case, now, refusal) => {
    const { service, prisma, store, audit } = build();
    prisma.profile.findUnique.mockImplementation(actorStub({
      organisationId: 'org-1', disabledAt: null, organisation: { offboardedAt: null }, ...now,
    } as never));
    await expect(service.put(makeSuperAdmin(), 'sub-1', 2025, VALUES)).rejects.toBeInstanceOf(refusal);
    store.set('sub-1|2025', ROW());
    await expect(service.remove(makeSuperAdmin(), 'sub-1', 2025)).rejects.toBeInstanceOf(refusal);
    expect(store.get('sub-1|2025')).toMatchObject(VALUES);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
