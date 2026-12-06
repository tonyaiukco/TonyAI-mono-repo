import type { StorageIntentsService } from '../storage/storage-intents.service';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { Subsidiary } from '@tonyai/db';
import { SubsidiariesService } from './subsidiaries.service';

const intents = { enqueueDeletes: vi.fn(), runNow: vi.fn() };
import { PrismaService } from '../prisma/prisma.service';
import {
  createPrismaMock,
  stubRead,
  makeLocation,
  makeSubsidiary,
  makeAuditor,
  makeMasterkey,
  makeStandardUser,
  makeSuperAdmin,
  type PrismaMock,
} from '../../test/helpers';

import { AuditService } from '../audit/audit.service';
import { LocationsService, TrustedParent } from '../locations/locations.service';
import type { AccessAdminService } from '../auth/access-admin.service';
import type { CalculationsService } from '../calculations/calculations.service';

/** The factor library's coverage (inc26-group-tree, D10): UK and TR priced. */
const calculations = {
  coverage: vi.fn(async () => ({
    entries: [
      { geographyCode: 'TR', reportingYear: 2026, statuses: ['authoritative'] },
      { geographyCode: 'UK', reportingYear: 2026, statuses: ['authoritative'] },
    ],
  })),
};
/** The only writer of grants: a child company's creator is granted it (D5). */
const accessAdmin = {
  lockChildCompanyCreator: vi.fn(async () => undefined),
  grantChildCompanyCreator: vi.fn(async () => undefined),
};

/**
 * Audit writes go through the shared AuditService. A single shared spy lets the
 * specs assert WHAT was audited; the row shape it stamps (actor role +
 * organisation) is covered by audit.service.spec.ts.
 */
const audit = { record: vi.fn() };
const auditMock = () => audit as unknown as AuditService;

/**
 * Await a call that must be refused and hand back its message. A plain
 * `.catch(e => e)` types as "error OR the success value", and a guard that
 * stopped throwing would then be asserted against an object with no `message`
 * at all — green by accident.
 */
async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('expected this call to be refused, but it succeeded');
}

/**
 * Give the subsidiary a real set of record statuses, and let each of the guard's
 * three count queries filter it the way Postgres would.
 *
 * The first cut handed each query a fixed number instead, keyed off the shape of
 * its `where`. That decoupled the buckets from each other, and it cost a real
 * mutation: folding `submitted` back in with `approved` — the exact bug this
 * grading exists to fix — left the suite green, because the obliging mock never
 * let one record be seen by two queries. It has to be one set, filtered.
 */
/**
 * The guard asks `location.count` twice with different filters — all of them,
 * and only the ones holding activity records. A single `mockResolvedValue`
 * answers both, which made a subsidiary with two plain locations look like a
 * subsidiary with two locations full of records. Route by the filter, the way
 * `countRecords` does for statuses.
 */
function countLocations(
  prisma: PrismaMock,
  { total = 0, holdingForeign = 0 }: { total?: number; holdingForeign?: number },
): void {
  // Routes on the FILTER's contents, not merely on the key being present. The
  // earlier version answered any `activityRecords` clause the same way, so
  // narrowing the query from "records of another subsidiary" to "records of
  // this one" — which is the whole meaning of the tier — was invisible.
  const impl = async ({ where }: any) => {
    if (!where.activityRecords) return total;
    return where.activityRecords.some?.subsidiaryId?.not ? holdingForeign : 0;
  };
  prisma.location.count.mockImplementation(impl);
  prisma.txClient.location.count.mockImplementation(impl);
}

/** Versions declaring the subsidiary: frozen (`frozenAt` set) and open. */
function countBoundaryVersions(prisma: PrismaMock, { frozen = 0, open = 0 }: { frozen?: number; open?: number }): void {
  const impl = async ({ where }: any) => (where.boundary.frozenAt === null ? open : frozen);
  prisma.inventoryBoundarySubsidiary.count.mockImplementation(impl);
  prisma.txClient.inventoryBoundarySubsidiary.count.mockImplementation(impl);
}

function countRecords(prisma: PrismaMock, statuses: string[], reportedElsewhere = 0): void {
  // Both clients: `summary()` counts on the default one and the delete guard
  // counts on the transaction's, and a test that means "the database contains
  // these records" should not have to know which path it is exercising. Reads
  // are client-agnostic; mutations are not, and those are asserted per-client.
  const impl = async ({ where }: any) => {
    // Records of other companies naming this one as their reporting entity
    // (inc26-central-reporter-onboarding, C6).
    if (where.reportedBySubsidiaryId !== undefined) return reportedElsewhere;
    const f = where.status;
    return statuses.filter((s) => (f.in ? f.in.includes(s) : !f.notIn.includes(s)))
      .length;
  };
  prisma.activityRecord.count.mockImplementation(impl);
  prisma.txClient.activityRecord.count.mockImplementation(impl);
}

describe('SubsidiariesService', () => {
  let prisma: PrismaMock;
  let service: SubsidiariesService;
  /**
   * The shared location writer, mocked. The real one lives in
   * `LocationsService` so a location created during a subsidiary create writes
   * the SAME audit row as one added later; that shape is pinned by
   * `locations.service.spec.ts`, and what belongs here is that this service
   * calls it once per location, inside the transaction, with the new id.
   */
  let locations: {
    writeLocationForTrustedParent: ReturnType<typeof vi.fn>;
    deleteLocationForTrustedParent: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {

    audit.record.mockClear();
    prisma = createPrismaMock();
    // Direct instantiation with the mock — the service only depends on the
    // narrow PrismaService surface, so no Nest container / DB is needed.
    locations = {
      writeLocationForTrustedParent: vi.fn(),
      deleteLocationForTrustedParent: vi.fn(),
    };
    calculations.coverage.mockClear();
    accessAdmin.lockChildCompanyCreator.mockReset().mockResolvedValue(undefined);
    accessAdmin.grantChildCompanyCreator.mockReset().mockResolvedValue(undefined);
    service = new SubsidiariesService(
      prisma as unknown as PrismaService,
      auditMock(),
      locations as unknown as LocationsService,
      accessAdmin as unknown as AccessAdminService,
      calculations as unknown as CalculationsService,
      intents as unknown as StorageIntentsService,
    );
  });

  describe('list — tenant isolation', () => {
    it('queries only the caller\'s accessible subsidiary ids', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] });
      const rows = [
        makeSubsidiary({ id: 'sub-1' }),
        makeSubsidiary({ id: 'sub-2' }),
      ];
      prisma.subsidiary.findMany.mockResolvedValue(rows);

      const result = await service.list(user);

      expect(prisma.subsidiary.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.subsidiary.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['sub-1', 'sub-2'] }, organisationId: 'org-1' },
        orderBy: { createdAt: 'asc' },
      });
      expect(result).toHaveLength(2);
      expect(result.map((s) => s.id)).toEqual(['sub-1', 'sub-2']);
    });

    it('returns an empty list when the user has no accessible subsidiaries', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: [] });
      prisma.subsidiary.findMany.mockResolvedValue([]);

      const result = await service.list(user);

      expect(prisma.subsidiary.findMany).toHaveBeenCalledWith({
        where: { id: { in: [] }, organisationId: 'org-1' },
        orderBy: { createdAt: 'asc' },
      });
      expect(result).toEqual([]);
    });

    it('serialises Date fields to ISO strings in the DTO', async () => {
      const user = makeMasterkey();
      const created = new Date('2026-02-03T04:05:06.000Z');
      prisma.subsidiary.findMany.mockResolvedValue([
        makeSubsidiary({ id: 'sub-1', createdAt: created, updatedAt: created }),
      ]);

      const [dto] = await service.list(user);

      expect(dto.createdAt).toBe('2026-02-03T04:05:06.000Z');
      expect(dto.updatedAt).toBe('2026-02-03T04:05:06.000Z');
    });

    it('keeps a retired company (history) and states when it was retired — null while active (phase3-round2 PR2)', async () => {
      const user = makeMasterkey({ accessibleSubsidiaryIds: ['sub-1', 'sub-r'] });
      prisma.subsidiary.findMany.mockResolvedValue([
        makeSubsidiary({ id: 'sub-1' }),
        makeSubsidiary({ id: 'sub-r', retiredAt: new Date('2026-12-01T08:00:00.000Z'), retiredBy: 'u-mk' }),
      ]);

      const rows = await service.list(user);

      // No retirement filter: the pickers drop a retired company by `retiredAt`.
      expect(prisma.subsidiary.findMany.mock.calls[0][0].where).not.toHaveProperty('retiredAt');
      expect(rows.map((r) => [r.id, r.retiredAt])).toEqual([['sub-1', null], ['sub-r', '2026-12-01T08:00:00.000Z']]);
      expect(rows[1]).not.toHaveProperty('retiredBy');
    });
  });

  describe('get — tenant isolation', () => {
    it('returns the subsidiary when the id is within the access set', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] });
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));

      const dto = await service.get(user, 'sub-1');

      expect(dto.id).toBe('sub-1');
      expect(prisma.subsidiary.findUnique).toHaveBeenCalledWith({ where: { id: 'sub-1' } });
    });

    it('confines a scoped super_admin to its granted companies — an ungranted one of its organisation is NotFound, unread', async () => {
      const user = makeSuperAdmin();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      expect((await service.get(user, 'sub-1')).id).toBe('sub-1');
      prisma.subsidiary.findUnique.mockClear();
      await expect(service.get(user, 'sub-3')).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.subsidiary.findUnique).not.toHaveBeenCalled();
    });

    it('throws NotFound for an id OUTSIDE the access set without ever hitting the DB', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'] });

      await expect(service.get(user, 'sub-99')).rejects.toBeInstanceOf(NotFoundException);
      // Critical: tenant check short-circuits before any DB lookup so a
      // cross-tenant id cannot be probed via row existence.
      expect(prisma.subsidiary.findUnique).not.toHaveBeenCalled();
    });

    it('answers a retired company with its retiredAt — its detail stays readable (phase3-round2 PR2)', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-r'] });
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-r', retiredAt: new Date('2026-12-01T08:00:00.000Z') }));
      await expect(service.get(user, 'sub-r')).resolves.toMatchObject({ id: 'sub-r', retiredAt: '2026-12-01T08:00:00.000Z' });
    });

    it('throws NotFound when the id is accessible but the row was deleted', async () => {
      const user = makeMasterkey({ accessibleSubsidiaryIds: ['sub-1'] });
      prisma.subsidiary.findUnique.mockResolvedValue(null);

      await expect(service.get(user, 'sub-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('create — RBAC + audit', () => {
    const dto = { legalName: 'New Co', tradingName: 'New', sector: 'Energy', geographyCode: 'UK' as const };

    it('throws Forbidden for a non-masterkey and writes no data', async () => {
      const user = makeStandardUser();

      await expect(service.create(user, dto)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it.each([
      // inc26-group-tree: a super_admin creates child companies only, so a
      // `company` (the default type) is refused before anything is read.
      ['a scoped super_admin', makeSuperAdmin(), 'A super_admin creates child companies only, under a company it is granted'],
      ['an auditor', makeAuditor(), 'Only a masterkey may modify subsidiaries'],
    ])('refuses %s with 403 (company.write is the masterkey\'s) — nothing written or audited', async (_who, user, sentence) => {
      const e = await service.create(user, dto).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect((e as Error).message).toBe(sentence);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('throws Forbidden when a masterkey has no organisation context', async () => {
      const user = makeMasterkey({ organisationId: null });

      await expect(service.create(user, dto)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
    });

    it('creates and writes an audit log for masterkey', async () => {
      const user = makeMasterkey();
      const created = makeSubsidiary({ id: 'sub-new', legalName: 'New Co' });
      prisma.txClient.subsidiary.create.mockResolvedValue(created);
            const result = await service.create(user, dto);

      expect(result.id).toBe('sub-new');
      expect(prisma.txClient.subsidiary.create).toHaveBeenCalledTimes(1);
      // One row for the subsidiary. With locations it is one MORE per location
      // — see the SUB-3 tests below; never a single batched row, or a
      // location's history would depend on how it was created.
      expect(audit.record).toHaveBeenCalledTimes(1);
      // The actor is the first argument now; the entry describes the change.
      expect(audit.record.mock.calls[0][0]).toMatchObject({ id: user.id });
      const auditArg = audit.record.mock.calls[0][1];
      expect(auditArg).toMatchObject({
        action: 'create',
        entity: 'subsidiary',
        entityId: 'sub-new',
      });
      expect(auditArg.diff).toHaveProperty('after');
    });

    it('creates its locations in the SAME transaction, one audit row each', async () => {
      // Round-1 SUB-3. Atomic on purpose: a subsidiary's locations are its
      // reporting borders, and a partial set is a completeness denominator
      // that is quietly wrong rather than obviously missing.
      const user = makeMasterkey();
      prisma.txClient.subsidiary.create.mockResolvedValue(makeSubsidiary({ id: 'sub-new' }));

      await service.create(user, {
        legalName: 'New Co',
        tradingName: 'New', sector: 'Energy',
        geographyCode: 'UK',
        locations: [
          { name: 'Istanbul HQ', geographyCode: 'TR', locationType: 'office' },
          { name: 'Leeds Depot', geographyCode: 'UK', address: 'Holbeck', locationType: 'warehouse' },
        ],
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(locations.writeLocationForTrustedParent).toHaveBeenCalledTimes(2);
      // On the TRANSACTION's client. `$transaction` being called once proves
      // nothing here — the subsidiary's own create opens it regardless — so
      // writing the locations on `this.prisma` instead passed until the mock
      // started handing out a distinct object.
      for (const call of locations.writeLocationForTrustedParent.mock.calls) {
        expect(call[0]).toBe(prisma.txClient);
      }
      expect(audit.record.mock.calls[0][2]).toBe(prisma.txClient);
      // The parent id is the one this transaction just minted — it cannot come
      // from the caller, and it is not yet in `accessibleSubsidiaryIds`, which
      // is why this path cannot go through `LocationsService.create`.
      // The parent arrives as a TrustedParent token, not a raw id — a third
      // caller cannot obtain one without adding a factory, which is the point.
      for (const call of locations.writeLocationForTrustedParent.mock.calls) {
        expect(call[2]).toBeInstanceOf(TrustedParent);
        expect(call[2].subsidiaryId).toBe('sub-new');
      }
      expect(locations.writeLocationForTrustedParent.mock.calls[0][3]).toMatchObject({
        name: 'Istanbul HQ',
      });
    });

    it('writes nothing at all when a location fails', async () => {
      // The whole point of one transaction. Asserted through the mock's
      // rejection rather than a real rollback, but the shape is what matters:
      // the failure must propagate out of `create`, not be swallowed into a
      // subsidiary with a missing location.
      const user = makeMasterkey();
      prisma.txClient.subsidiary.create.mockResolvedValue(makeSubsidiary({ id: 'sub-new' }));
      locations.writeLocationForTrustedParent.mockRejectedValueOnce(
        new Error('location insert failed'),
      );

      await expect(
        service.create(user, {
          legalName: 'New Co',
          tradingName: 'New', sector: 'Energy',
          geographyCode: 'UK',
          locations: [{ name: 'Istanbul HQ', geographyCode: 'TR', locationType: 'office' }],
        }),
      ).rejects.toThrow(/location insert failed/);
    });

    it('is unchanged when no locations are supplied', async () => {
      // Optional at this layer deliberately: the create FORM requires one, but
      // making it mandatory in the contract would break every existing caller,
      // and a holding entity with no distinct site is a real thing.
      const user = makeMasterkey();
      prisma.txClient.subsidiary.create.mockResolvedValue(makeSubsidiary({ id: 'sub-new' }));

      await service.create(user, { legalName: 'New Co', tradingName: 'New', sector: 'Energy', geographyCode: 'UK' });

      expect(locations.writeLocationForTrustedParent).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledTimes(1);
    });

    it('applies documented defaults (active status — Phase 3, item 08 — scopes [1,2]) for optional fields', async () => {
      const user = makeMasterkey();
      prisma.txClient.subsidiary.create.mockResolvedValue(makeSubsidiary({ id: 'sub-new' }));
            await service.create(user, dto);

      const createArg = prisma.txClient.subsidiary.create.mock.calls[0][0];
      expect(createArg.data.reportingStatus).toBe('active');
      expect(createArg.data.includedScopes).toEqual([1, 2]);
      expect(createArg.data.organisationId).toBe(user.organisationId);
    });
  });

  describe('a company name is registered once in an organisation (Phase 3, item 06)', () => {
    const stored = [
      { id: 'sub-1', legalName: 'Ahlatcı Metal Rafineri A.Ş.', tradingName: 'Metal' },
      { id: 'sub-x', legalName: 'Gizli Holding A.Ş.', tradingName: null },
    ];
    const lockOrder = () => Math.min(
      ...[...prisma.$executeRaw.mock.invocationCallOrder, ...prisma.txClient.$executeRaw.mock.invocationCallOrder],
    );

    it('refuses the legal name of another company, in its long form, naming the stored company — after the lock, nothing created', async () => {
      prisma.txClient.subsidiary.findMany.mockResolvedValue(stored);
      const e = await service.create(makeMasterkey(), { sector: 'Energy', legalName: 'AHLATCI METAL RAFİNERİ ANONİM ŞİRKETİ', tradingName: 'Example', geographyCode: 'TR' as const })
        .catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ConflictException);
      expect((e as ConflictException).getResponse()).toMatchObject({
        code: 'company_already_registered', params: { name: 'Ahlatcı Metal Rafineri A.Ş.' },
      });
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
      // Read in the organisation only, sector groups aside, under the administrative lock.
      expect(prisma.txClient.subsidiary.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { organisationId: 'org-1', nodeType: { not: 'sector_group' } },
      }));
      expect(lockOrder()).toBeLessThan(prisma.txClient.subsidiary.findMany.mock.invocationCallOrder[0]!);
    });

    it('refuses a short name equal to another company\'s short name in another case', async () => {
      prisma.txClient.subsidiary.findMany.mockResolvedValue(stored);
      const e = await service.create(makeMasterkey(), { sector: 'Energy', legalName: 'Başka Şirket A.Ş.', tradingName: 'METAL', geographyCode: 'TR' as const })
        .catch((err: unknown) => err);
      expect((e as ConflictException).getResponse()).toMatchObject({ code: 'company_already_registered' });
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
    });

    it('creates a company whose name only contains another\'s, and one holding a legal and a short name', async () => {
      prisma.txClient.subsidiary.findMany.mockResolvedValue(stored);
      prisma.txClient.subsidiary.create.mockResolvedValue(makeSubsidiary({ id: 'sub-new' }));
      await service.create(makeMasterkey(), { sector: 'Energy', legalName: 'Ahlatcı Metal A.Ş.', tradingName: 'Metal Kimya', geographyCode: 'TR' as const });
      expect(prisma.txClient.subsidiary.create).toHaveBeenCalledTimes(1);
    });

    it('never names a company the caller may not read: a super_admin hears the name it sent', async () => {
      prisma.txClient.subsidiary.findMany.mockResolvedValue(stored);
      prisma.txClient.subsidiary.findFirst.mockResolvedValue({ id: 'sub-1', nodeType: 'company', control: 'controlled', geographyCode: 'TR' });
      const user = makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-1'] });
      const e = await service.create(user, { tradingName: 'Example', sector: 'Energy', legalName: 'gizli holding AŞ', nodeType: 'child_company', parentId: 'sub-1', geographyCode: 'TR' as const })
        .catch((err: unknown) => err);
      expect((e as ConflictException).getResponse()).toMatchObject({ code: 'company_already_registered', params: { name: 'gizli holding AŞ' } });
      expect(JSON.stringify((e as ConflictException).getResponse())).not.toContain('Gizli Holding');
    });

    it('refuses a rename to another company\'s name; the company itself is never compared with itself', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-2', legalName: 'Enerya Konya', tradingName: null }));
      prisma.txClient.subsidiary.findMany.mockResolvedValue(stored);
      const e = await service.update(makeMasterkey(), 'sub-2', { legalName: 'Ahlatcı Metal Rafineri AŞ' }).catch((err: unknown) => err);
      expect((e as ConflictException).getResponse()).toMatchObject({ code: 'company_already_registered' });
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { organisationId: 'org-1', nodeType: { not: 'sector_group' }, id: { not: 'sub-2' } },
      }));
    });

    it('a stored duplicate edited without renaming: the change is stored, no name is checked', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-2', legalName: 'Metal', tradingName: null }));
      prisma.txClient.subsidiary.findMany.mockResolvedValue([{ id: 'sub-3', legalName: 'METAL', tradingName: null }]);
      prisma.txClient.subsidiary.update.mockResolvedValue(makeSubsidiary({ id: 'sub-2', legalName: 'Metal', naceCode: '24.41' }));
      await service.update(makeMasterkey(), 'sub-2', { legalName: 'Metal', naceCode: '24.41' });
      expect(prisma.txClient.subsidiary.update).toHaveBeenCalledTimes(1);
      expect(prisma.txClient.subsidiary.findMany).not.toHaveBeenCalled();
    });
  });

  describe('update — RBAC + audit', () => {
    it('throws Forbidden for a non-masterkey and mutates nothing', async () => {
      const user = makeStandardUser();

      await expect(
        service.update(user, 'sub-1', { legalName: 'Renamed' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it.each([
      ['a scoped super_admin, even in its granted company', makeSuperAdmin()],
      ['an auditor', makeAuditor()],
    ])('refuses %s with 403 before reading the company', async (_who, user) => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      const e = await service.update(user, 'sub-1', { legalName: 'Renamed' }).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect((e as Error).message).toBe('Only a masterkey may modify subsidiaries');
      expect(prisma.subsidiary.findUnique).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses to update a subsidiary outside the access set WITHOUT querying it', async () => {
      // Regression guard for the cross-tenant write hole: update used to check
      // the ROLE only and then findUnique by id, so a masterkey of one
      // organisation could edit another's subsidiary. The "never queried"
      // assertion is what distinguishes the fix from the old code — a
      // not-found id alone would 404 either way.
      const user = makeMasterkey();

      await expect(
        service.update(user, 'sub-of-another-org', { legalName: 'Hijacked' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.subsidiary.findUnique).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('throws NotFound when an in-scope row has since been deleted', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(null);

      await expect(
        service.update(user, 'sub-1', { legalName: 'Renamed' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
    });

    it('updates and audits with before/after diff for masterkey', async () => {
      const user = makeMasterkey();
      const before = makeSubsidiary({ id: 'sub-1', legalName: 'Old' });
      const after = makeSubsidiary({ id: 'sub-1', legalName: 'New' });
      prisma.subsidiary.findUnique.mockResolvedValue(before);
      prisma.txClient.subsidiary.update.mockResolvedValue(after);
            const result = await service.update(user, 'sub-1', { legalName: 'New' });

      expect(result.legalName).toBe('New');
      expect(prisma.txClient.subsidiary.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: { legalName: 'New' },
      });
      const auditArg = audit.record.mock.calls[0][1];
      expect(auditArg.action).toBe('update');
      expect(auditArg.diff).toHaveProperty('before');
      expect(auditArg.diff).toHaveProperty('after');
    });

    it('refuses location granularity for a subsidiary with no locations', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.location.count.mockResolvedValue(0);

      // Allowing it would make the denominator `0 × 12 = 0`, and "0 of 0
      // covered" is vacuously complete — a subsidiary holding no data at all
      // would turn green on the screen whose job is to show missing data.
      await expect(
        service.update(user, 'sub-1', { trackingGranularity: 'location' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      // Pinned at the real throw site (qa-auditor P2: THROWERS builds its own body).
      await expect(service.update(user, 'sub-1', { trackingGranularity: 'location' })).rejects.toMatchObject({
        response: { code: 'subsidiary_location_required' },
      });
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
    });

    it('allows location granularity once a location exists', async () => {
      const user = makeMasterkey();
      const before = makeSubsidiary({ id: 'sub-1' });
      prisma.subsidiary.findUnique.mockResolvedValue(before);
      prisma.location.count.mockResolvedValue(2);
      prisma.txClient.subsidiary.update.mockResolvedValue(
        makeSubsidiary({ id: 'sub-1', trackingGranularity: 'location' } as Partial<Subsidiary>),
      );

      const result = await service.update(user, 'sub-1', {
        trackingGranularity: 'location',
      });

      expect(result.trackingGranularity).toBe('location');
      expect(prisma.txClient.subsidiary.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: { trackingGranularity: 'location' },
      });
      // The count must be SCOPED. Asserting only its return value let
      // `count({})` through, where another tenant's locations would unlock
      // `location` mode for a subsidiary that owns none.
      expect(prisma.location.count).toHaveBeenCalledWith({
        where: { subsidiaryId: 'sub-1' },
      });
    });

    it('refuses location granularity at CREATE without inline locations', async () => {
      const user = makeMasterkey();

      // The same invariant on the other write path. Stating it here as pure
      // input validation is what let `UpdateSubsidiaryInput` stay derived and
      // the DTO key-parity guard stay unmodified.
      await expect(
        service.create(user, {
          legalName: 'No Sites Ltd.',
          tradingName: 'New', sector: 'Energy',
          geographyCode: 'UK',
          trackingGranularity: 'location',
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
    });

    it('accepts location granularity at CREATE when locations come with it', async () => {
      const user = makeMasterkey();
      prisma.txClient.subsidiary.create.mockResolvedValue(
        makeSubsidiary({ id: 'sub-new', trackingGranularity: 'location' } as Partial<Subsidiary>),
      );

      const created = await service.create(user, {
        legalName: 'Two Sites Ltd.',
        tradingName: 'New', sector: 'Energy',
        geographyCode: 'UK',
        trackingGranularity: 'location',
        locations: [{ name: 'Site A', geographyCode: 'UK', locationType: 'office' }],
      } as never);

      expect(created.trackingGranularity).toBe('location');
      // No DB read for the check: the locations are in the request.
      expect(prisma.location.count).not.toHaveBeenCalled();
    });

    it('never counts locations when switching BACK to subsidiary granularity', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(
        makeSubsidiary({ id: 'sub-1', trackingGranularity: 'location' } as Partial<Subsidiary>),
      );
      prisma.txClient.subsidiary.update.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));

      await service.update(user, 'sub-1', { trackingGranularity: 'subsidiary' });

      // The guard is one-directional on purpose: a subsidiary can always be
      // taken back off the invoice rule, including one whose locations were
      // since removed. Gating that too would strand it.
      expect(prisma.location.count).not.toHaveBeenCalled();
    });

    it.each(['sector', 'tradingName'])('rejects a missing or blank %s on root creation', async (field) => {
      for (const value of [undefined, null, '', '  ']) {
        const input = { legalName: 'Holding', tradingName: 'Hold', sector: 'Energy', geographyCode: 'TR', [field]: value };
        await expect(service.create(makeMasterkey(), input)).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(prisma.txClient.subsidiary.create).not.toHaveBeenCalled();
    });

    it.each(['sector', 'tradingName', 'legalName'])('rejects invalid %s edits before writing', async (field) => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1', nodeType: 'holding' }));
      for (const value of [null, '', '  ']) {
        await expect(service.update(makeMasterkey(), 'sub-1', { [field]: value })).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(prisma.txClient.subsidiary.update).not.toHaveBeenCalled();
    });

    it('allows a sector group to clear its optional fields without restating its type', async () => {
      const group = makeSubsidiary({ id: 'sub-1', nodeType: 'sector_group' });
      prisma.subsidiary.findUnique.mockResolvedValue(group);
      prisma.txClient.subsidiary.update.mockResolvedValue(group);
      await service.update(makeMasterkey(), group.id, { tradingName: null, sector: null } as never);
      expect(prisma.txClient.subsidiary.update.mock.calls[0][0].data).toMatchObject({ tradingName: null, sector: null });
    });

    it('completes a legacy holding and clears its optional NACE on the same row', async () => {
      const before = makeSubsidiary({ id: 'sub-1', nodeType: 'holding', parentId: null, sector: null, naceCode: '12.34' });
      const changes = { sector: 'Energy', naceCode: null };
      prisma.subsidiary.findUnique.mockResolvedValue(before);
      prisma.txClient.subsidiary.update.mockResolvedValue({ ...before, ...changes });

      const result = await service.update(makeMasterkey(), before.id, changes);

      expect(prisma.txClient.subsidiary.update.mock.calls[0][0].data).toEqual(changes);
      expect(result).toMatchObject({ id: before.id, parentId: null, geographyCode: before.geographyCode, ...changes });
    });

    it('a geography change touches ONLY the subsidiary — no record is recalculated', async () => {
      // The UI warns before this change, and the warning tells the user that
      // committed figures do not move. That promise rests entirely on this:
      // `geographyCode` is read at record-WRITE time and frozen into the
      // calculation snapshot, so updating the subsidiary must not reach into
      // activity_records at all. If it ever did, the warning would be a lie and
      // historic emissions would silently change.
      const user = makeMasterkey();
      const before = makeSubsidiary({ id: 'sub-1', geographyCode: 'UK' });
      const after = makeSubsidiary({ id: 'sub-1', geographyCode: 'TR' });
      prisma.subsidiary.findUnique.mockResolvedValue(before);
      prisma.txClient.subsidiary.update.mockResolvedValue(after);

      const result = await service.update(user, 'sub-1', { geographyCode: 'TR' });

      // Assert the PAYLOAD, not just the returned row: the row comes from the
      // mocked resolution, so dropping `geographyCode` from the update data
      // left this green (found by mutation).
      expect(prisma.txClient.subsidiary.update.mock.calls[0][0].data).toEqual({
        geographyCode: 'TR',
      });
      expect(result.geographyCode).toBe('TR');
      expect(prisma.activityRecord.update).not.toHaveBeenCalled();
      expect(prisma.activityRecord.updateMany).not.toHaveBeenCalled();
      expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();

      // The change is reconstructible from the audit trail on its own.
      const diff = audit.record.mock.calls[0][1].diff as {
        before: { geographyCode: string };
        after: { geographyCode: string };
      };
      expect(diff.before.geographyCode).toBe('UK');
      expect(diff.after.geographyCode).toBe('TR');
    });

    it('mutates and audits in ONE transaction', async () => {
      // Reverting this to a bare update plus a two-argument audit call passed
      // the entire unit suite: the existing test reads `calls[0][1]` and never
      // looks at the client. Create and delete were transactional and update
      // was not — one of three verbs able to lose its trail.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.txClient.subsidiary.update.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));

      await service.update(user, 'sub-1', { sector: 'Energy' });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(audit.record.mock.calls[0][2]).toBe(prisma.txClient);
    });

    it('only includes explicitly-provided fields in the update payload', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.txClient.subsidiary.update.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
            await service.update(user, 'sub-1', { reportingStatus: 'active' });

      const updateArg = prisma.txClient.subsidiary.update.mock.calls[0][0];
      expect(updateArg.data).toEqual({ reportingStatus: 'active' });
    });
  });

  describe('contact fields (round-1 UAT SUB-2)', () => {
    it('round-trips through create, and lands in the audit diff', async () => {
      // Deliberate, not incidental: `create`/`update`/`delete` embed the whole
      // DTO in `diff`, so contact details become permanent, uncorrectable rows
      // in an append-only log. Excluded here would mean "contact changed" is
      // unauditable, which is worse — but it IS a choice, so it is pinned.
      const user = makeMasterkey();
      const created = makeSubsidiary({
        id: 'sub-new',
        designatedPerson: 'Aylin Demir',
        contactEmail: 'aylin.demir@example.com',
        contactPhone: '+90 555 000 0001',
      });
      prisma.txClient.subsidiary.create.mockResolvedValue(created);

      const dto = await service.create(user, {
        legalName: 'New Co',
        tradingName: 'New', sector: 'Energy',
        geographyCode: 'UK',
        contactEmail: 'aylin.demir@example.com',
        contactPhone: '+90 555 000 0001',
      });

      expect(prisma.txClient.subsidiary.create.mock.calls[0][0].data).toMatchObject({
        contactEmail: 'aylin.demir@example.com',
        contactPhone: '+90 555 000 0001',
      });
      expect(dto.contactEmail).toBe('aylin.demir@example.com');
      expect(dto.contactPhone).toBe('+90 555 000 0001');
      const diff = audit.record.mock.calls[0][1].diff as {
        after: { contactEmail: string; contactPhone: string };
      };
      expect(diff.after.contactEmail).toBe('aylin.demir@example.com');
      expect(diff.after.contactPhone).toBe('+90 555 000 0001');
    });

    it('defaults both to null when omitted, never undefined', async () => {
      // `undefined` would serialise the key away entirely, so a client could
      // not tell "no contact recorded" from "this API version has no such
      // field". Every other optional column on this entity answers `null`.
      const user = makeMasterkey();
      prisma.txClient.subsidiary.create.mockResolvedValue(makeSubsidiary({ id: 'sub-new' }));

      const dto = await service.create(user, { legalName: 'New Co', tradingName: 'New', sector: 'Energy', geographyCode: 'UK' });

      expect(prisma.txClient.subsidiary.create.mock.calls[0][0].data).toMatchObject({
        contactEmail: null,
        contactPhone: null,
      });
      expect(dto.contactEmail).toBeNull();
      expect(dto.contactPhone).toBeNull();
    });

    it('can be cleared, and clearing is distinguishable from not touching', async () => {
      // The `!== undefined` discipline is what makes this possible: an explicit
      // `null` clears the field, an absent key leaves it alone. A truthiness
      // check here would make a contact impossible to remove once set.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.txClient.subsidiary.update.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));

      await service.update(user, 'sub-1', { contactEmail: null });

      expect(prisma.txClient.subsidiary.update.mock.calls[0][0].data).toEqual({
        contactEmail: null,
      });
    });
  });

  describe('central reporting blockers (inc26-central-reporter-onboarding, task 4.6)', () => {
    const reportersOf = (prisma: PrismaMock, n: number) => {
      const impl = async ({ where }: any) => (where?.kind === 'assigned' ? n : 0);
      prisma.userSubsidiaryAccess.count.mockImplementation(impl);
      prisma.txClient.userSubsidiaryAccess.count.mockImplementation(impl);
    };

    it("refuses the delete of a company other companies' records name as their reporting company, and words it in the 409", async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, [], 40);
      const e = await service.remove(makeMasterkey(), 'sub-1').catch((err: unknown) => err);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/40 record\(s\) of other companies naming it as their reporting company/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it("no longer refuses the delete of a central reporter's main company (phase3: the grant needs no main company)", async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      reportersOf(prisma, 1);
      prisma.txClient.subsidiary.delete.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      await service.remove(makeMasterkey(), 'sub-1');
      expect(prisma.txClient.subsidiary.delete).toHaveBeenCalledTimes(1);
      expect(prisma.txClient.userSubsidiaryAccess.count).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ kind: 'assigned' }) }),
      );
    });

    it("an organisation-wide reader's panel names the reported records, and adds them to none of the company's own counts", async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, [], 40);
      reportersOf(prisma, 1);
      const s = await service.summary(makeMasterkey(), 'sub-1');
      expect(s.blockerCounts).toEqual([{ kind: 'reportedRecords', count: 40 }]);
      expect(s).toMatchObject({ terminalRecords: 0, reviewRecords: 0, openRecords: 0 });
      expect(s).not.toHaveProperty('reportedRecords');
      expect(s).not.toHaveProperty('centralReporters');
    });

    it("a company-scoped reader's panel is unchanged by another company's forty records, and is not told of them", async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, [], 40);
      reportersOf(prisma, 1);
      const s = await service.summary(makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-1'] }), 'sub-1');
      expect(s.blockerCounts).toEqual([]);
      expect(s.hasBlockingDependents).toBe(false);
      expect(prisma.txClient.activityRecord.count.mock.calls.some(([a]) => a.where.reportedBySubsidiaryId !== undefined)).toBe(false);
    });
  });

  describe('fuel blockers (inc28-fuel-bulk: their keys RESTRICT the delete)', () => {
    const fuel = (prisma: PrismaMock, counts: { rows?: number; bulkRows?: number; batches?: number; accounts?: number }) => {
      for (const db of [prisma, prisma.txClient]) {
        db.fuelRow.count.mockResolvedValue(counts.rows ?? 0);
        db.bulkRow.count.mockResolvedValue(counts.bulkRows ?? 0);
        db.fuelBatch.count.mockResolvedValue(counts.batches ?? 0);
        db.fuelAccount.count.mockResolvedValue(counts.accounts ?? 0);
      }
    };

    it('keeps a company that holds fuel rows, which are never deleted: a 409, not the foreign key\'s 500', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      fuel(prisma, { rows: 25, batches: 2, accounts: 1 });
      const e = await service.remove(makeMasterkey(), 'sub-1').catch((err: unknown) => err);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/25 row\(s\) of uploaded fuel files belong to this subsidiary/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('keeps a company that only a bulk upload\'s rows name (skipped or staged, no package): a 409, not the foreign key\'s 500 (phase3 D9)', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      fuel(prisma, { bulkRows: 3 });
      const e = await service.remove(makeMasterkey(), 'sub-1').catch((err: unknown) => err);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/3 row\(s\) of uploaded fuel files belong to this subsidiary/);
      expect(prisma.txClient.bulkRow.count).toHaveBeenCalledWith({ where: { subsidiaryId: 'sub-1' } });
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('refuses the delete of a company that reported a fuel batch for another, its records gone (fifth review of WP9 PR B, P2)', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      fuel(prisma, {});
      // Only a withdrawn batch of another company names it as its reporting company.
      for (const db of [prisma, prisma.txClient]) {
        db.fuelBatch.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.reportedBySubsidiaryId !== undefined ? 1 : 0));
      }
      const e = await service.remove(makeMasterkey(), 'sub-1').catch((err: unknown) => err);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/1 record\(s\) of other companies/);
      expect(prisma.txClient.fuelBatch.count).toHaveBeenCalledWith({ where: { reportedBySubsidiaryId: 'sub-1', subsidiaryId: { not: 'sub-1' } } });
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('refuses the delete of a company a fuel account is mapped or proposed to, until the mapping goes', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      fuel(prisma, { accounts: 2 });
      const e = await service.remove(makeMasterkey(), 'sub-1').catch((err: unknown) => err);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/2 fuel account\(s\) mapped or proposed to it/);
      expect(prisma.txClient.fuelAccount.count).toHaveBeenCalledWith({ where: { subsidiaryId: 'sub-1' } });
      fuel(prisma, {});
      prisma.txClient.subsidiary.delete.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      await service.remove(makeMasterkey(), 'sub-1');
      expect(prisma.txClient.subsidiary.delete).toHaveBeenCalledTimes(1);
    });

    it('names them to an organisation-wide reader only, and adds no field to the panel', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      fuel(prisma, { accounts: 1 });
      const org = await service.summary(makeMasterkey(), 'sub-1');
      expect(org.blockerCounts).toEqual([{ kind: 'fuelAccounts', count: 1 }]);
      expect(org).not.toHaveProperty('fuelAccounts');
      const scoped = await service.summary(makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-1'] }), 'sub-1');
      expect(scoped.blockerCounts).toEqual([]);
    });
  });

  describe('summary — the counts behind the control panel', () => {
    it('reports every dependent class, and is tenant-scoped', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['approved', 'locked', 'submitted', 'draft', 'draft']);
      countLocations(prisma, { total: 2 });
      stubRead(prisma, (c) => c.periodLock.count, 1);
      stubRead(prisma, (c) => c.target.count, 3);
      stubRead(prisma, (c) => c.subsidiaryDenominator.count, 4);

      const s = await service.summary(user, 'sub-1');

      expect(s).toEqual({
        subsidiaryId: 'sub-1',
        terminalRecords: 2,
        reviewRecords: 1,
        openRecords: 2,
        locations: 2,
        children: 0,
        periodLocks: 1,
        targets: 3,
        denominators: 4,
        hasBlockingDependents: true,
        // Two approved/locked records are present, so the terminal branch wins
        // and the answer is one sentence rather than a list of things to clear.
        // The counts are still all reported — the panel shows them; only the
        // ADVICE collapses, because nothing the caller clears would help.
        blockers: [
          '2 approved, locked or voided activity record(s) belong to this subsidiary, and ' +
            'deleting it would permanently destroy them along with their evidence. ' +
            'Those records cannot be deleted at any point, so a subsidiary that has ' +
            'reported data stays. Set its status to "inactive" to retire it instead.',
        ],
        // The same refusal as facts (LP4-04 PR C): the terminal one stands alone.
        blockerCounts: [{ kind: 'terminalRecords', count: 2 }],
      });
    });

    it('counts a standard user\'s records inside its record scope (security review: no hidden category\'s count)', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1'], categoryGrants: { 'sub-1': ['Electricity'] } });
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      countLocations(prisma, { total: 0 });
      await service.summary(user, 'sub-1');
      const scope = { OR: [{ subsidiaryId: 'sub-1', category: { in: ['Electricity'] } }, { subsidiaryId: { in: ['sub-1'] }, createdBy: user.id }] };
      const recordCounts = prisma.txClient.activityRecord.count.mock.calls.map(([args]: [{ where: { AND?: unknown } }]) => args.where.AND);
      expect(recordCounts.length).toBeGreaterThan(0);
      for (const and of recordCounts) expect(and).toEqual([scope]);
    });

    it('reports no blockers only when literally nothing is left', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);

      expect((await service.summary(user, 'sub-1')).hasBlockingDependents).toBe(false);
    });

    it('a company with an empty facility is not deleted, and neither is the facility (inc26-group-tree, RD9)', async () => {
      // It used to be: the delete cleared record-free facilities, audited. The
      // tree lists a facility as a node, and a node with one is not deleted.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      countLocations(prisma, { total: 1 });

      const s = await service.summary(user, 'sub-1');
      expect(s.locations).toBe(1);
      expect(s.hasBlockingDependents, 'the panel must agree with the guard').toBe(true);
      expect(s.blockerCounts).toEqual([{ kind: 'locations', count: 1 }]);

      const e = await service.remove(user, 'sub-1').catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/1 location\(s\)/);
      expect(locations.deleteLocationForTrustedParent).not.toHaveBeenCalled();
      expect(prisma.txClient.location.findMany).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('a company with a child company is not deleted, and the refusal names child companies', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      stubRead(prisma, (c) => c.subsidiary.count, 1);

      const e = await service.remove(user, 'sub-1').catch((err: unknown) => err);
      expect(e).toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect((e as Error).message).toMatch(/1 company\(ies\) beneath it/);
      expect(prisma.txClient.subsidiary.count).toHaveBeenCalledWith({ where: { parentId: 'sub-1' } });
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
      const s = await service.summary(user, 'sub-1');
      expect(s.children).toBe(1);
      expect(s.blockerCounts).toEqual([{ kind: 'children', count: 1 }]);
    });

    it('an empty leaf is deleted, with one audit row and no facility sweep', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.txClient.subsidiary.delete.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);

      await expect(service.remove(user, 'sub-1')).resolves.toEqual({ id: 'sub-1', deleted: true });
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record.mock.calls[0][1]).toMatchObject({ action: 'delete', entity: 'subsidiary', entityId: 'sub-1' });
      expect(locations.deleteLocationForTrustedParent).not.toHaveBeenCalled();
    });

    it('a location holding ANOTHER subsidiary\'s record blocks', async () => {
      // Not the audit reason — the geography one, and only for the invariant
      // violation. Counting every record at the location instead double-counted
      // this subsidiary's own (already in the three tiers) and produced advice
      // that contradicted itself: remove the location, and the location stays.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      countLocations(prisma, { total: 1 });
      // The invariant says this cannot happen while the record counts are zero.
      // There is no composite FK enforcing it, so the delete checks anyway.
      countLocations(prisma, { total: 1, holdingForeign: 1 });
      // The location must actually be IN the list the clear would walk —
      // otherwise "clear before guard" and "guard before clear" behave
      // identically and the ordering is untested. Swapping the two lines
      // survived the whole suite until this stub existed.
      prisma.txClient.location.findMany.mockResolvedValue([
        makeLocation({ id: 'loc-held', subsidiaryId: 'sub-1' }),
      ]);

      const message = await refusal(service.remove(user, 'sub-1'));
      expect(message).toMatch(/1 location\(s\) holding a record that belongs to another subsidiary/);
      expect(message).toMatch(/the record has to move or go first/);
      expect(locations.deleteLocationForTrustedParent).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it.each([
      'terminalRecords', 'reviewRecords', 'openRecords',
      // inc26-group-tree (RD9): any facility and any child node block.
      'locations', 'children',
      'periodLocks', 'targets', 'denominators',
    ] as const)('%s alone blocks the delete, so it belongs in the blocker list', async (key) => {
      // `describeBlockers` is now the only thing that decides, so this pins the
      // summary and the guard to it by setting each dependent to 1 ON ITS OWN
      // and asserting both answers. (It replaced a `BLOCKING_DEPENDENTS` array
      // that had to be kept in sync by hand — the array is gone, this is not.)
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      const byKey: Record<string, () => void> = {
        terminalRecords: () => countRecords(prisma, ['approved']),
        reviewRecords: () => countRecords(prisma, ['submitted']),
        openRecords: () => countRecords(prisma, ['draft']),
        locations: () => countLocations(prisma, { total: 1 }),
        children: () => stubRead(prisma, (c) => c.subsidiary.count, 1),
        periodLocks: () => stubRead(prisma, (c) => c.periodLock.count, 1),
        targets: () => stubRead(prisma, (c) => c.target.count, 1),
        denominators: () => stubRead(prisma, (c) => c.subsidiaryDenominator.count, 1),
      };
      byKey[key]();

      const summary = await service.summary(user, 'sub-1');
      expect(summary.hasBlockingDependents).toBe(true);
      // The facts name the same dependent, with its count (LP4-04 PR C).
      expect(summary.blockerCounts).toEqual([{ kind: key, count: 1 }]);
      await expect(service.remove(user, 'sub-1')).rejects.toBeInstanceOf(ConflictException);
      // Coded, so a screen words it; the English sentence is unchanged.
      await expect(service.remove(user, 'sub-1')).rejects.toMatchObject({ response: { code: 'subsidiary_in_use' } });
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('scopes EVERY count to this subsidiary, not just the record ones', async () => {
      // `countRecords` only ever inspected `where.status`, and the other six
      // counters were bare `mockResolvedValue` — so the tenant scoping of all
      // seven was invisible to this suite. Dropping `subsidiaryId` from
      // `periodLock.count` passed 369 unit, 56 E2E and 30 RLS probes, because
      // the seed ships zero period locks and every assertion compared 0 to 0.
      // Shared with the delete guard, that would make every subsidiary in the
      // database undeletable the moment one lock existed anywhere.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);

      await service.summary(user, 'sub-1');

      // Counted in the summary's own snapshot (owner's seventh review of WP7).
      for (const counter of [
        prisma.txClient.location.count,
        prisma.txClient.periodLock.count,
        prisma.txClient.target.count,
        prisma.txClient.subsidiaryDenominator.count,
      ]) {
        expect(counter).toHaveBeenCalledWith({ where: { subsidiaryId: 'sub-1' } });
      }
      for (const call of prisma.txClient.activityRecord.count.mock.calls) {
        // The company's own records — or, for the central reporting blocker,
        // other companies' records naming it as their reporting entity.
        if (call[0].where.reportedBySubsidiaryId !== undefined) {
          expect(call[0].where).toEqual({ reportedBySubsidiaryId: 'sub-1', subsidiaryId: { not: 'sub-1' } });
        } else {
          expect(call[0].where).toMatchObject({ subsidiaryId: 'sub-1' });
        }
      }
    });

    it('never takes a row lock — a read must not serialise against the delete', async () => {
      // `remove()` locks the row before counting; `summary()` deliberately does
      // not. Pinned as a NEGATIVE so nobody later "fixes" the snapshot skew
      // below by putting a FOR UPDATE inside a GET.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);

      await service.summary(user, 'sub-1');

      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      // One read-only snapshot for the organisation check and the counts —
      // REPEATABLE READ, no lock (owner's seventh review of WP7, P2).
      expect(prisma.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ isolationLevel: 'RepeatableRead' }),
      );
    });

    it('reports the SAME sentences the 409 uses — they cannot diverge', async () => {
      // The reason `describeBlockers` exists. If the panel's explanation and
      // the endpoint's refusal were written separately, two slightly different
      // accounts of one rule would read like two rules — prose drift, which is
      // worse than the numeric drift `countDependents` was extracted to stop,
      // because nothing typechecks a sentence.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['submitted', 'draft']);
      countLocations(prisma, { total: 1 });
      stubRead(prisma, (c) => c.periodLock.count, 1);

      const { blockers } = await service.summary(user, 'sub-1');
      const message = await refusal(service.remove(user, 'sub-1'));

      expect(blockers.length).toBeGreaterThan(0);
      for (const phrase of blockers) {
        expect(message, `the 409 must contain "${phrase}"`).toContain(phrase);
      }
      // …and the ordering advice the counts alone cannot carry.
      expect(message).toMatch(/reopen any closed period rather than deleting its lock/);
      expect(message).toMatch(/returned by a reviewer/);
    });

    it('gives the terminal refusal as one sentence, not a shopping list', async () => {
      // An approved record is not an item to clear — the answer is that the
      // subsidiary stays. Splitting it into a phrase like the others would
      // invite a UI to render it as a to-do.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['approved', 'locked']);
      stubRead(prisma, (c) => c.location.count, 3);

      const { blockers } = await service.summary(user, 'sub-1');
      expect(blockers).toHaveLength(1);
      expect(blockers[0]).toMatch(/2 approved, locked or voided activity record\(s\)/);
      expect(blockers[0]).toMatch(/"inactive"/);
      // The locations are real but irrelevant: nothing the caller clears will
      // make this subsidiary deletable, so listing them would be a false lead.
      expect(blockers[0]).not.toMatch(/location/);
    });

    it('is empty when nothing blocks', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);

      expect((await service.summary(user, 'sub-1')).blockers).toEqual([]);
    });

    it('refuses an id outside the access set WITHOUT counting anything', async () => {
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1'] });

      await expect(service.summary(user, 'sub-99')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.subsidiary.findUnique).not.toHaveBeenCalled();
      expect(prisma.activityRecord.count).not.toHaveBeenCalled();
    });

    it('is readable by a non-admin inside the tenant (reads are not role-gated)', async () => {
      // SUB-2: the PANEL is masterkey-only, but reads stay tenant-scoped for
      // everyone — and this exposes nothing a standard user could not already
      // count by listing the collections they can see, only far more cheaply.
      const user = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1'] });
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['approved']);

      expect((await service.summary(user, 'sub-1')).terminalRecords).toBe(1);
    });
  });

  describe('remove — RBAC + audit', () => {
    it('throws Forbidden for a non-masterkey and deletes nothing', async () => {
      const user = makeStandardUser();

      await expect(service.remove(user, 'sub-1')).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it.each([
      ['a scoped super_admin, even in its granted company', makeSuperAdmin()],
      ['an auditor', makeAuditor()],
    ])('refuses %s with 403 — nothing deleted or audited', async (_who, user) => {
      const e = await service.remove(user, 'sub-1').catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect((e as Error).message).toBe('Only a masterkey may modify subsidiaries');
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses to delete a subsidiary outside the access set WITHOUT querying it', async () => {
      const user = makeMasterkey();

      await expect(service.remove(user, 'sub-of-another-org')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.subsidiary.findUnique).not.toHaveBeenCalled();
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('throws NotFound when an in-scope row has since been deleted', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(null);

      await expect(service.remove(user, 'sub-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('answers 404, not a 500, when a concurrent delete wins while it waits for the row lock (pre-pilot defects)', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      // The other request committed its delete: the lock reads back no row.
      prisma.$queryRaw.mockResolvedValueOnce([]);

      await expect(service.remove(user, 'sub-1')).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'subsidiary_not_found' }),
      });
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('does NOT tell the caller a reviewable record is permanent', async () => {
      // `submitted`/`under_review` look terminal and are not: a reviewer
      // rejects the record, it becomes deletable, and so does the subsidiary —
      // measured live, the delete then went through with 200. Sending that
      // caller to "inactive" forecloses an action the API actually grants, the
      // same error as promising a delete that cannot happen, inverted.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['submitted', 'under_review']);

      const message = await refusal(service.remove(user, 'sub-1'));
      expect(message).toMatch(/2 record\(s\) awaiting review/);
      expect(message).toMatch(/returned by a reviewer/);
      expect(message).not.toMatch(/"inactive"/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('counts the subsidiary row BEFORE anything can be added to it', async () => {
      // The counts are a time-of-check read. Inserting any child takes a
      // FOR KEY SHARE lock on the parent row, so locking it FOR UPDATE first
      // serialises the guard against a concurrent create — and the loser of
      // that race is not an error, it is a row the FK cascades away silently.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.txClient.subsidiary.delete.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));

      await service.remove(user, 'sub-1');

      // The row lock, then (after the counts) the grants' removal (WP7).
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      const [fragments] = prisma.$queryRaw.mock.calls[0] as [string[]];
      expect(fragments.join('?')).toMatch(/FOR UPDATE/);
      expect((prisma.$queryRaw.mock.calls[1] as [string[]])[0].join('?')).toMatch(/DELETE FROM user_subsidiary_access/);
      // The organisation's admin lock comes before the row lock (owner review
      // of WP7): a grant change holds it and share-locks this row.
      expect((prisma.$executeRaw.mock.calls[0] as [string[]])[0].join('?')).toMatch(/pg_advisory_xact_lock/);
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.$queryRaw.mock.invocationCallOrder[0]);
      expect(prisma.$queryRaw.mock.invocationCallOrder[1]).toBeGreaterThan(prisma.txClient.activityRecord.count.mock.invocationCallOrder[0]);
      // Order is the invariant, not mere presence: a lock taken AFTER the
      // counts protects nothing at all.
      const order = (fn: { mock: { invocationCallOrder: number[] } }) =>
        fn.mock.invocationCallOrder[0];
      expect(order(prisma.$transaction)).toBeLessThan(order(prisma.$queryRaw));
      // The counts happen on the TRANSACTION's client — naming it here is the
      // assertion, not an implementation detail: counting on the default client
      // would be a read outside the lock, which is the race this pins.
      expect(order(prisma.$queryRaw)).toBeLessThan(
        order(prisma.txClient.activityRecord.count),
      );
      // Transaction MEMBERSHIP is not assertable here and this test does not
      // pretend otherwise: `$transaction` hands the callback the same mock
      // object, by design, so `tx.x` and `prisma.x` are one spy. That the
      // counts run on `tx` is structural, and was verified against a live API.
    });

    it('refuses to delete a subsidiary whose only records were VOIDED', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['voided']);

    // A voided record contributes to no total, so "it counts towards nothing"
    // could easily have been read as "it is disposable". It is not: the row is
    // the only trace that a figure was withdrawn and why, and deleting the
    // subsidiary would cascade it away along with the restatement it records.
    // Same answer as approved and locked — a subsidiary that has reported data
    // is retired, not deleted.
      await expect(service.remove(user, 'sub-1')).rejects.toThrow(
        /1 approved, locked or voided/,
      );
    });

  it('lists the removable dependents as facts in the order the sentence names them', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['submitted', 'draft', 'draft']);
      countLocations(prisma, { total: 2, holdingForeign: 1 });
      stubRead(prisma, (c) => c.periodLock.count, 3);
      stubRead(prisma, (c) => c.target.count, 4);
      stubRead(prisma, (c) => c.subsidiaryDenominator.count, 5);
      countBoundaryVersions(prisma, { open: 6 });

      const s = await service.summary(user, 'sub-1');
      expect(s.blockerCounts).toEqual([
        { kind: 'locations', count: 2 },
        { kind: 'reviewRecords', count: 1 },
        { kind: 'openRecords', count: 2 },
        { kind: 'locationsHoldingForeignRecords', count: 1 },
        { kind: 'periodLocks', count: 3 },
        { kind: 'targets', count: 4 },
        { kind: 'denominators', count: 5 },
        { kind: 'openBoundaryVersions', count: 6 },
      ]);
      expect(s.blockers).toHaveLength(s.blockerCounts.length);
      s.blockerCounts.forEach(({ count }, i) => expect(s.blockers[i].startsWith(`${count} `)).toBe(true));
    });

  it('refuses to delete a subsidiary that still holds terminal records', async () => {
      // `ActivityRecord.subsidiary` is ON DELETE CASCADE, so a delete did not
      // detach those records — it DESTROYED them with their evidence, targets
      // and period locks. Measured: a record taken through submit AND approve
      // was a 404 immediately after one DELETE, leaving one "delete subsidiary"
      // audit row and nothing about the approved figures that went with it.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, Array(101).fill('approved').concat('locked'));

      await expect(service.remove(user, 'sub-1')).rejects.toThrow(
        /102 approved, locked or voided/,
      );
      // Committed records cannot be deleted at all, so "inactive" is the only
      // thing the caller can actually do — the message must say so.
      await expect(service.remove(user, 'sub-1')).rejects.toThrow(/"inactive"/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('keeps a subsidiary declared in a frozen inventory boundary version, and says "inactive" (W9)', async () => {
      // A confirmed or captured version records the inventory a report was
      // issued from and never changes, so nothing the caller clears unblocks
      // this: the same advice as committed records.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      countBoundaryVersions(prisma, { frozen: 2, open: 1 });

      const message = await refusal(service.remove(user, 'sub-1'));
      expect(message).toMatch(/listed in 2 retained inventory snapshot\(s\)/);
      expect(message).toMatch(/"inactive"/);
      // The same refusal as facts, standing alone as its sentence does.
      expect((await service.summary(user, 'sub-1')).blockerCounts).toEqual([{ kind: 'frozenBoundaryVersions', count: 2 }]);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('blocks on an open inventory boundary version that declares it, and says how to clear it (W9)', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      countBoundaryVersions(prisma, { open: 2 });

      const message = await refusal(service.remove(user, 'sub-1'));
      expect(message).toMatch(/2 historical inventory declaration\(s\) referencing this subsidiary/);
      expect(message).not.toMatch(/"inactive"/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('the panel agrees with the guard on boundary versions, and the summary DTO gains no field', async () => {
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      countBoundaryVersions(prisma, { open: 1 });

      const s = await service.summary(user, 'sub-1');
      expect(s.hasBlockingDependents).toBe(true);
      expect(s.blockers).toEqual(['1 historical inventory declaration(s) referencing this subsidiary']);
      expect(s.blockerCounts).toEqual([{ kind: 'openBoundaryVersions', count: 1 }]);
      expect(Object.keys(s).sort()).toEqual([
        'blockerCounts', 'blockers', 'children', 'denominators', 'hasBlockingDependents', 'locations', 'openRecords',
        'periodLocks', 'reviewRecords', 'subsidiaryId', 'targets', 'terminalRecords',
      ]);
    });

    it('blocks on drafts, but tells the caller they can be removed', async () => {
      // A drafts-only subsidiary is fully recoverable — the drafts delete
      // through their own endpoint. Sending that caller to `inactive` would be
      // the mirror image of unfollowable advice: telling someone not to bother
      // with the one action that would work.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, ['draft', 'draft', 'rejected']);

      const message = await refusal(service.remove(user, 'sub-1'));
      expect(message).toMatch(/3 draft or returned record\(s\)/);
      expect(message).not.toMatch(/"inactive"/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('blocks on a closed period, and on locations/targets/denominators', async () => {
      // The cascade erases a period lock WITHOUT the `unlock` audit row that
      // `DELETE /period-locks/:id` writes — a closed reporting period reopened
      // with no trace. Same for targets and denominators: compliance artifacts
      // that would vanish behind one "delete subsidiary" row.
      const user = makeMasterkey();
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      countRecords(prisma, []);
      stubRead(prisma, (c) => c.periodLock.count, 1);
      countLocations(prisma, { total: 2 });
      stubRead(prisma, (c) => c.target.count, 1);
      stubRead(prisma, (c) => c.subsidiaryDenominator.count, 1);

      const message = await refusal(service.remove(user, 'sub-1'));
      // A location blocks the delete since inc26-group-tree (RD9): named with
      // the rest. (The earlier `not.toMatch` passed only because its pattern
      // never met the old "facility(ies)" wording.)
      expect(message).toMatch(/2 location\(s\)/);
      expect(message).toMatch(/1 closed reporting period\(s\)/);
      expect(message).toMatch(/1 reduction target\(s\)/);
      expect(message).toMatch(/1 intensity denominator\(s\)/);
      expect(prisma.txClient.subsidiary.delete).not.toHaveBeenCalled();
    });

    it('deletes and audits with the before snapshot for masterkey', async () => {
      const user = makeMasterkey();
      const before = makeSubsidiary({ id: 'sub-1' });
      prisma.subsidiary.findUnique.mockResolvedValue(before);
      prisma.txClient.subsidiary.delete.mockResolvedValue(before);
            const result = await service.remove(user, 'sub-1');

      expect(result).toEqual({ id: 'sub-1', deleted: true });
      expect(prisma.txClient.subsidiary.delete).toHaveBeenCalledWith({ where: { id: 'sub-1' } });
      const auditArg = audit.record.mock.calls[0][1];
      expect(auditArg.action).toBe('delete');
      expect(auditArg.diff).toHaveProperty('before');
      // Written through the transaction client — a delete whose audit row fails
      // must roll back, or the subsidiary is gone with no trail at all.
      expect(audit.record.mock.calls[0][2]).toBe(prisma.txClient);
    });

    it("removes the company's logo with it: the row, an audit row and the object's delete intent in the transaction, the object after it (review P2)", async () => {
      const user = makeMasterkey();
      const before = makeSubsidiary({ id: 'sub-1' });
      prisma.subsidiary.findUnique.mockResolvedValue(before);
      prisma.txClient.subsidiary.delete.mockResolvedValue(before);
      prisma.txClient.subsidiaryLogo.findUnique.mockResolvedValueOnce({
        subsidiaryId: 'sub-1', storagePath: 'org/sub-1/logo-1.png', fileName: 'logo.png', mimeType: 'image/png', sizeBytes: 10, sha256: 'a'.repeat(64),
      });
      intents.enqueueDeletes.mockReset().mockResolvedValue(undefined);
      intents.runNow.mockReset().mockResolvedValue(undefined);

      await service.remove(user, 'sub-1');

      const ref = { bucket: 'company-logos', path: 'org/sub-1/logo-1.png' };
      expect(prisma.txClient.subsidiaryLogo.delete).toHaveBeenCalledWith({ where: { subsidiaryId: 'sub-1' } });
      expect(intents.enqueueDeletes).toHaveBeenCalledWith(prisma.txClient, [ref], expect.objectContaining({ subsidiaryId: 'sub-1' }));
      expect(intents.runNow).toHaveBeenCalledWith([ref]);
      const logoAudit = audit.record.mock.calls.find((c) => c[1].entity === 'subsidiary_logo');
      expect(logoAudit?.[1]).toMatchObject({ action: 'delete', entityId: 'sub-1', diff: { after: null } });
      expect(logoAudit?.[2]).toBe(prisma.txClient);
      // The intent is queued before the company row goes.
      expect(intents.enqueueDeletes.mock.invocationCallOrder[0]).toBeLessThan(prisma.txClient.subsidiary.delete.mock.invocationCallOrder[0]);
    });

    it('a company with no logo queues no Storage work', async () => {
      prisma.subsidiary.findUnique.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      prisma.txClient.subsidiary.delete.mockResolvedValue(makeSubsidiary({ id: 'sub-1' }));
      intents.enqueueDeletes.mockReset();
      intents.runNow.mockReset();
      await service.remove(makeMasterkey(), 'sub-1');
      expect(intents.enqueueDeletes).not.toHaveBeenCalled();
      expect(intents.runNow).not.toHaveBeenCalled();
    });
  });
});
