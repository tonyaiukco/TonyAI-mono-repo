import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@tonyai/db';
import { makeAuditor, makeMasterkey, makeSuperAdmin } from '../../test/helpers';
import type { RequestUser } from '../auth/auth.types';
import { CompanyTreeService } from './company-tree.service';

/**
 * PR2 review (disclosure): `holdsRecords` is read only from the records the
 * caller may read. A super_admin granted an empty company never sees a node
 * flip when a company it cannot read gets a record.
 *
 * Tree: org-1 → HOLD → { A, B }; A has location LOC-A, B has LOC-B.
 */

const ORG = 'org-1';
const HOLD = 'sub-hold';
const A = 'sub-a';
const B = 'sub-b';

interface Held {
  subsidiaryId: string;
  locationId: string | null;
}

/** The companies a nested `recordScopeSql` fragment admits (null: TRUE, every company). */
function admittedBy(values: unknown[]): Set<string> | null {
  const scope = values.find((v): v is Prisma.Sql => typeof v === 'object' && v !== null && typeof (v as Prisma.Sql).sql === 'string');
  if (!scope) throw new Error('the record read carries no scope fragment');
  if (scope.sql.trim() === 'TRUE') return null;
  if (scope.sql.trim() === 'FALSE') return new Set();
  return new Set(scope.values.filter((v): v is string => typeof v === 'string'));
}

function serviceWith(records: Held[], rows: unknown[] = []) {
  const queryRaw = vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
    const admitted = admittedBy(values);
    return records.filter((r) => admitted === null || admitted.has(r.subsidiaryId));
  });
  const prisma = {
    organisation: { findUniqueOrThrow: vi.fn(async () => ({ legalName: 'Org', tradingName: null })) },
    location: {
      findMany: vi.fn(async () => [
        { id: 'loc-a', name: 'LA', subsidiaryId: A, retiredAt: null },
        { id: 'loc-b', name: 'LB', subsidiaryId: B, retiredAt: new Date('2025-02-10'), retiredBy: 'operator', lastOperatingMonth: new Date('2025-01-01') },
      ]),
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join('?').includes('chart_sector_colours') ? Promise.resolve([
        { id: HOLD, legalName: 'Hold', tradingName: null, parentId: null, nodeType: 'company', reportingStatus: 'active', retiredAt: null },
        { id: A, legalName: 'A', tradingName: null, parentId: HOLD, nodeType: 'company', reportingStatus: 'active', retiredAt: null },
        { id: B, legalName: 'B', tradingName: null, parentId: HOLD, nodeType: 'company', reportingStatus: 'active', retiredAt: null },
      ]) : queryRaw(strings, ...values),
  };
  const users = { treeRows: vi.fn(async () => rows) };
  const service = new CompanyTreeService(prisma as never, {} as never, users as never, {} as never);
  return { service, queryRaw };
}

const holds = async (service: CompanyTreeService, user: RequestUser) =>
  Object.fromEntries((await service.read(user)).nodes.map((n) => [n.id, n.holdsRecords]));

describe('CompanyTreeService.read — holdsRecords discloses nothing outside the reader\'s records (PR2 review)', () => {
  const saOfA = makeSuperAdmin({ organisationId: ORG, accessibleSubsidiaryIds: [A], membership: { kind: 'company', subsidiaryId: A, authorityRootId: A } as never });
  const inB: Held[] = [{ subsidiaryId: B, locationId: 'loc-b' }];

  it('offers close in place of location retirement and only shows the operator to a masterkey', async () => {
    const { service } = serviceWith([]);
    const { nodes } = await service.read(makeMasterkey({ organisationId: ORG }));
    expect(nodes.find(n => n.id === A)?.actions).toContain('retire');
    expect(nodes.find(n => n.id === 'loc-a')).toMatchObject({
      actions: ['rename', 'move'], closure: { state: 'open', actions: ['close'] },
    });
    expect(nodes.find(n => n.id === 'loc-b')).toMatchObject({
      actions: [], closure: { state: 'closed', actions: ['reopen'], retiredBy: 'operator' },
    });
    const auditor = await service.read(makeAuditor({ organisationId: ORG }));
    expect(auditor.nodes.find(n => n.id === 'loc-b')?.closure).toMatchObject({
      state: 'closed', lastOperatingMonth: '2025-01', actions: [], retiredBy: null,
    });
  });

  it('projects chart roots from scope while preserving ancestor context and read-only roots', async () => {
    const { service } = serviceWith([]);
    for (const [scope, roots] of [
      [[A], [A]], [[A, B], [A, B]], [[HOLD, A, B], [HOLD]],
    ]) {
      const tree = await service.read({ ...saOfA, accessibleSubsidiaryIds: scope });
      expect(tree.chartRootIds).toEqual(roots);
      if (!scope.includes(HOLD)) expect(tree.nodes.find(n => n.id === HOLD)?.actions).toEqual([]);
    }
    const auditor = await service.read(makeAuditor({ organisationId: ORG }));
    expect(auditor.chartRootIds).toEqual([HOLD]);
    expect(auditor.nodes.every(n => n.actions.length === 0)).toBe(true);
  });

  it('a super_admin of an empty company sees holdsRecords false everywhere, before and after a sibling it cannot read gets a record', async () => {
    const before = await holds(serviceWith([]).service, saOfA);
    const after = await holds(serviceWith(inB).service, saOfA);
    expect(before).toEqual({ [ORG]: false, [HOLD]: false, [A]: false, 'loc-a': false });
    expect(after).toEqual(before);
  });

  it("the super_admin's own company holds its own records; the context chain and the organisation node stay false", async () => {
    const { service, queryRaw } = serviceWith([...inB, { subsidiaryId: A, locationId: 'loc-a' }]);
    expect(await holds(service, saOfA)).toEqual({ [ORG]: false, [HOLD]: false, [A]: true, 'loc-a': true });
    // The read itself is narrowed to the reader's companies.
    expect(admittedBy(queryRaw.mock.calls[0]!.slice(1))).toEqual(new Set([A]));
  });

  it('a masterkey and an auditor are unchanged: the whole organisation, propagated to every ancestor', async () => {
    for (const reader of [makeMasterkey({ organisationId: ORG }), makeAuditor({ organisationId: ORG })]) {
      const { service, queryRaw } = serviceWith(inB);
      expect(await holds(service, reader)).toEqual({ [ORG]: true, [HOLD]: true, [A]: false, [B]: true, 'loc-a': false, 'loc-b': true });
      expect(admittedBy(queryRaw.mock.calls[0]!.slice(1))).toBeNull();
    }
  });
});

describe('CompanyTreeService.read — each person carries the kind of what they hold (PR2 review, N6)', () => {
  const row = (over: Record<string, unknown>) => ({
    profileId: 'p-1', fullName: 'P', email: 'p@x.test', subsidiaryId: A, role: 'standard_user', kind: 'assigned', state: 'active', ...over,
  });

  it('a company role and a reporter grant at one company are two entries, one per kind; the organisation level reads assigned; a withdrawal is not shown', async () => {
    const { service } = serviceWith([], [
      row({}),
      row({ kind: 'central_reporter' }),
      row({ profileId: 'mk', subsidiaryId: null, role: 'masterkey', kind: null }),
      row({ profileId: 'p-2', kind: 'central_reporter', state: 'access_removed' }),
    ]);
    const { people } = await service.read(makeMasterkey({ organisationId: ORG }));
    expect(people.map((p) => [p.profileId, p.subsidiaryId, p.role, p.kind])).toEqual([
      ['p-1', A, 'standard_user', 'assigned'],
      ['p-1', A, 'standard_user', 'central_reporter'],
      ['mk', null, 'masterkey', 'assigned'],
    ]);
  });
});
