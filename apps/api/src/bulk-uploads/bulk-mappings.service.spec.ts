/**
 * A saved choice's correction or deletion judges the ACTING manager's
 * authority inside its transaction, on the profile and grant as they stand
 * (second owner review of phase3, P2): a central reporter whose grant was
 * withdrawn — or narrowed — after the request was authenticated changes
 * nothing, and writes no audit row. The race itself, on the real database:
 * `test/int/phase3-owner-review.int.spec.ts`.
 */
import { ForbiddenException } from '@nestjs/common';
import { authorityRows } from '../../test/helpers';
import type { RequestUser } from '../auth/auth.types';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BulkMappingsService } from './bulk-mappings.service';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const REPORTER = '00000000-0000-4000-8000-0000000000c1';
const MASTERKEY = '00000000-0000-4000-8000-0000000000c2';
const MC = 'Mobile Combustion';
const CHOICE = '00000000-0000-4000-8000-0000000000d1';

type Row = Record<string, unknown>;
type AccessRow = { subsidiaryId: string; kind: string; role: string; categories: string[] };

let profiles: { id: string; organisationId: string; role: string; disabledAt: Date | null; subsidiaryAccess: AccessRow[] }[];
let mappings: Row[];
let sql: string[];
let audit: { record: ReturnType<typeof vi.fn> };
let service: BulkMappingsService;

function fakePrisma() {
  const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'in' in (v as Row)) return ((v as { in: unknown[] }).in).includes(row[k]);
    return row[k] === v;
  });
  const client: Row = {
    bulkMapping: {
      findMany: vi.fn(async ({ where }: { where: Row }) => mappings.filter(m => matches(m, where))),
      findFirst: vi.fn(async ({ where }: { where: Row }) => {
        const hit = mappings.find((m) => matches(m, where));
        return hit ? { ...hit } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: Row }) => ({ ...mappings.find((m) => m.id === where.id)! })),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = mappings.filter((m) => matches(m, where));
        hit.forEach((m) => Object.assign(m, data));
        return { count: hit.length };
      }),
      deleteMany: vi.fn(async ({ where }: { where: Row }) => {
        const before = mappings.length;
        mappings = mappings.filter((m) => !matches(m, where));
        return { count: before - mappings.length };
      }),
    },
    subsidiary: {
      findMany: vi.fn(async ({ where }: { where: Row }) => [A, B]
        .filter((id) => where.id === undefined || ((where.id as { in: string[] }).in).includes(id))
        .map((id) => ({ id, legalName: id, tradingName: null, nodeType: 'company', control: 'controlled', parentId: null }))),
    },
    location: { findMany: vi.fn(async () => [
      { id: 'site-a', subsidiaryId: A, name: 'A depot' },
      { id: 'site-b', subsidiaryId: B, name: 'B depot' },
    ]) },
    profile: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const p = profiles.find((q) => q.id === where.id);
        return p ? { ...p, subsidiaryAccess: p.subsidiaryAccess.map((a) => ({ organisationId: p.organisationId, ...a })) } : null;
      }),
    },
    // phase3-round2-foundation: each profile's one membership, in its organisation.
    organisationMembership: {
      findUnique: vi.fn(async ({ where }: { where: { profileId_organisationId: { profileId: string; organisationId: string } } }) => {
        const key = where.profileId_organisationId;
        const p = profiles.find((q) => q.id === key.profileId && q.organisationId === key.organisationId);
        return p ? { organisationId: p.organisationId, role: p.role, acceptedAt: new Date('2026-01-01'), removedAt: null, organisation: { offboardedAt: null } } : null;
      }),
    },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      sql.push(strings.join('?').replace(/\s+/g, ' '));
      // The person's rows, as the authority snapshot reads them.
      if (sql.at(-1)!.includes('WITH member')) {
        const person = profiles.find((p) => values.includes(p.id) && p.disabledAt === null);
        return authorityRows(person?.role ?? null, [{ id: A }, { id: B }], person?.subsidiaryAccess ?? []);
      }
      return [];
    }),
  };
  client.$transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client));
  return client;
}

const reporter: RequestUser = {
  id: REPORTER, email: 'r@example.test', fullName: 'Reporter', role: 'standard_user', organisationId: ORG,
  accessibleSubsidiaryIds: [A], categoryGrants: { [A]: [MC] }, grantKinds: { [A]: 'central_reporter' }, membership: { kind: 'central_reporter' },
};
const masterkey: RequestUser = {
  id: MASTERKEY, email: 'm@example.test', fullName: 'Masterkey', role: 'masterkey', organisationId: ORG, accessibleSubsidiaryIds: [A, B],
};

beforeEach(() => {
  profiles = [
    { id: REPORTER, organisationId: ORG, role: 'standard_user', disabledAt: null, subsidiaryAccess: [{ subsidiaryId: A, kind: 'central_reporter', role: 'standard_user', categories: [MC] }] },
    { id: MASTERKEY, organisationId: ORG, role: 'masterkey', disabledAt: null, subsidiaryAccess: [] },
  ];
  mappings = [{
    id: CHOICE, organisationId: ORG, category: MC, kind: 'entity', fieldKey: null, foldedKey: 'delta filo', value: null,
    subsidiaryId: A, locationId: null, savedBy: MASTERKEY, savedAt: new Date(0), updatedBy: null, updatedAt: null,
  }];
  sql = [];
  audit = { record: vi.fn(async () => undefined) };
  service = new BulkMappingsService(fakePrisma() as unknown as PrismaService, audit as unknown as AuditService);
});

const reporterGrant = () => profiles.find((p) => p.id === REPORTER)!;

describe("a saved choice's change judges the acting manager as it stands (second owner review of phase3, P2)", () => {
  it("a central reporter with its grant intact corrects and deletes, its profile read FOR SHARE before the choice is locked", async () => {
    await service.update(reporter, CHOICE, { outOfScope: true });
    const share = sql.findIndex((q) => /FROM profiles .*FOR SHARE/.test(q));
    const lock = sql.findIndex((q) => /FROM bulk_mappings .*FOR UPDATE/.test(q));
    expect(share).toBeGreaterThanOrEqual(0);
    expect(share).toBeLessThan(lock);
    await service.remove(reporter, CHOICE);
    expect(mappings).toEqual([]);
    expect(audit.record).toHaveBeenCalledTimes(2);
  });

  it('uses the category on the target company for company and location mappings', async () => {
    const mixed: RequestUser = { ...reporter, accessibleSubsidiaryIds: [A, B], categoryGrants: { [A]: [MC], [B]: ['Electricity'] }, grantKinds: { [A]: 'central_reporter', [B]: 'central_reporter' } };
    reporterGrant().subsidiaryAccess.push({ subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'] });
    const outside = { ...mappings[0], id: 'other', subsidiaryId: B, locationId: 'site-b' };
    mappings.push(outside);
    const before = structuredClone(mappings);
    expect((await service.list(mixed, MC)).map(m => m.id)).toEqual([CHOICE]);
    await expect(service.update(mixed, CHOICE, { entityKey: B })).rejects.toMatchObject({ status: 422, response: { code: 'bulk_mapping_target_invalid' } });
    await expect(service.update(mixed, CHOICE, { entityKey: 'site-b' })).rejects.toMatchObject({ status: 422, response: { code: 'bulk_mapping_target_invalid' } });
    await expect(service.update(mixed, outside.id, { entityKey: A })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.remove(mixed, outside.id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mappings).toEqual(before);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rechecks the proposed target when its company lost the mapping category after authentication', async () => {
    const atAuthentication: RequestUser = {
      ...reporter, accessibleSubsidiaryIds: [A, B], categoryGrants: { [A]: [MC], [B]: [MC] },
      grantKinds: { [A]: 'central_reporter', [B]: 'central_reporter' },
    };
    reporterGrant().subsidiaryAccess.push({ subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: ['Electricity'] });
    const before = structuredClone(mappings);
    await expect(service.update(atAuthentication, CHOICE, { entityKey: B })).rejects.toMatchObject({
      status: 422, response: { code: 'bulk_mapping_target_invalid' },
    });
    expect(mappings).toEqual(before);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each([
    ['its grant withdrawn whole', () => { reporterGrant().subsidiaryAccess = []; }],
    ['the bulk category taken off its grant', () => { reporterGrant().subsidiaryAccess[0]!.categories = ['Electricity']; }],
    ["the answer's company taken off its grant", () => { reporterGrant().subsidiaryAccess[0]!.subsidiaryId = B; }],
    ['the target category moved to a different grant company', () => {
      reporterGrant().subsidiaryAccess[0]!.categories = ['Electricity'];
      reporterGrant().subsidiaryAccess.push({ subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: [MC] });
    }],
    ['its account disabled', () => { reporterGrant().disabledAt = new Date(); }],
  ])('a central reporter with %s since authentication changes nothing: refused 403, no audit row', async (_label, withdraw) => {
    withdraw();
    const before = structuredClone(mappings);
    await expect(service.update(reporter, CHOICE, { outOfScope: true })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.remove(reporter, CHOICE)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mappings).toEqual(before);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('a masterkey demoted since authentication changes nothing', async () => {
    profiles.find((p) => p.id === MASTERKEY)!.role = 'auditor';
    const before = structuredClone(mappings);
    await expect(service.update(masterkey, CHOICE, { outOfScope: true })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.remove(masterkey, CHOICE)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mappings).toEqual(before);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
