import 'reflect-metadata';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';
import { authorityRows, makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin } from '../../test/helpers';
import { AuthController } from './auth.controller';
import type { RequestUser } from './auth.types';
import type { PreferencesService } from './preferences.service';

const user = { id: 'u-1', role: 'standard_user' } as RequestUser;

/** The reads `GET /me` makes: the caller's profile (its account role), and for
 *  the memberships the organisation's companies or the caller's rows. */
function prismaFor(
  caller: RequestUser,
  onboardingCompletedAt: Date | null = new Date('2026-11-26T12:00:00Z'),
  data: { accountRole?: string; companies?: { id: string }[]; rows?: { kind: string; role: string; subsidiary: { id: string } }[] } = {},
) {
  const rows = data.rows ?? [];
  const companies = data.companies ?? rows.map((r) => r.subsidiary);
  const client: Record<string, any> = {
    $transaction: vi.fn(async (read: (tx: unknown) => Promise<unknown>, _options?: { isolationLevel?: string }) => read(client)),
    // The authority snapshot: the tree with the caller's rows, in one read.
    $queryRaw: vi.fn(async () => authorityRows(companies, rows.map((r) => ({ kind: r.kind, role: r.role, subsidiaryId: r.subsidiary.id })))),
    reviewedNotice: { findMany: vi.fn(async () => []) },
    profile: {
      findUnique: vi.fn(async () => ({
        fullName: caller.fullName, role: data.accountRole ?? caller.role, language: 'en', theme: 'light', organisation: { onboardingCompletedAt },
      })),
    },
    subsidiary: { findMany: vi.fn(async () => companies) },
    // phase3-round2-foundation: the caller's one membership — the organisation
    // the request was read in, with the account's role there.
    organisationMembership: {
      findMany: vi.fn(async () => (caller.organisationId
        ? [{
            organisationId: caller.organisationId, role: data.accountRole ?? caller.role,
            organisation: { legalName: 'Org One', tradingName: null, onboardingCompletedAt },
          }]
        : [])),
    },
  };
  return client;
}

describe('POST /me/password-set (pre-g5-security-hardening)', () => {
  it.each(['invite', 'recovery'] as const)('records the caller\'s own password set with the flow it was given (%s)', async (flow) => {
    const recordPasswordSet = vi.fn(async () => undefined);
    const controller = new AuthController({} as never, { recordPasswordSet } as unknown as PreferencesService);
    await expect(controller.recordPasswordSet(user, { flow, changeId: 'c-1' })).resolves.toBeUndefined();
    expect(recordPasswordSet).toHaveBeenCalledWith(user, flow, 'c-1');
  });

  it('answers 204', () => {
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, AuthController.prototype.recordPasswordSet)).toBe(204);
  });
});

/**
 * inc26-roles-approval-chain task 8.3: `GET /me` states the caller's own
 * grants — the two granted roles a list (a standard user's with its ticked
 * categories, a super_admin's with none), the organisation-wide roles an
 * empty one, whatever companies they read. That a standard user of another
 * organisation never appears is the guard's (`accessibleSubsidiaryIds`), and
 * is proven on PostgreSQL.
 */
describe('GET /me — the caller\'s access (INC-2.6 §1)', () => {
  function me(caller: RequestUser, onboardingCompletedAt: Date | null = new Date('2026-11-26T12:00:00Z')) {
    return new AuthController(prismaFor(caller, onboardingCompletedAt) as never, {} as PreferencesService).me(caller);
  }

  it('a standard user: each granted company with its ticked categories, as the guard read them', async () => {
    const caller = makeStandardUser({
      accessibleSubsidiaryIds: ['sub-1', 'sub-2'],
      categoryGrants: { 'sub-1': ['Electricity', 'Natural Gas'], 'sub-2': [] },
    });
    const body = await me(caller);
    expect(body.role).toBe('standard_user');
    expect(body.access).toEqual([
      { subsidiaryId: 'sub-1', categories: ['Electricity', 'Natural Gas'], kind: 'assigned' },
      { subsidiaryId: 'sub-2', categories: [], kind: 'assigned' },
    ]);
  });

  it('a central reporter: its main company and each grant company, with their kinds (task 3.1)', async () => {
    const caller = makeStandardUser({
      accessibleSubsidiaryIds: ['sub-t', 'sub-a'],
      categoryGrants: { 'sub-t': ['Water'], 'sub-a': ['Mobile Combustion'] },
      grantKinds: { 'sub-t': 'assigned', 'sub-a': 'central_reporter' },
    });
    expect((await me(caller)).access).toEqual([
      { subsidiaryId: 'sub-t', categories: ['Water'], kind: 'assigned' },
      { subsidiaryId: 'sub-a', categories: ['Mobile Combustion'], kind: 'central_reporter' },
    ]);
  });

  it('lists inherited companies in scope and keeps the selected explicit access row', async () => {
    const caller = makeSuperAdmin({
      membership: { kind: 'company', subsidiaryId: 'sub-1', authorityRootId: 'sub-1' },
      accessibleSubsidiaryIds: ['sub-1', 'sub-2'],
    });
    const body = await me(caller);
    expect(body.accessibleSubsidiaryIds).toEqual(['sub-1', 'sub-2']);
    expect(body.access).toEqual([{ subsidiaryId: 'sub-1', kind: 'assigned', categories: [] }]);
  });

  it('a standard user whose grant has no category entry reads an empty list there, never every category', async () => {
    const body = await me(makeStandardUser({ accessibleSubsidiaryIds: ['sub-1'], categoryGrants: {} }));
    expect(body.access).toEqual([{ subsidiaryId: 'sub-1', categories: [], kind: 'assigned' }]);
  });

  it('the list is a copy: mutating the answer does not reach the request user', async () => {
    const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-1'], categoryGrants: { 'sub-1': ['Electricity'] } });
    const body = await me(caller);
    body.access[0].categories.push('Fuel');
    expect(caller.categoryGrants?.['sub-1']).toEqual(['Electricity']);
  });

  it('a super_admin: each granted company with no category list, even if the guard carried one', async () => {
    const body = await me(makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-1', 'sub-2'], categoryGrants: { 'sub-1': ['Electricity'] } }));
    expect(body.access).toEqual([
      { subsidiaryId: 'sub-1', categories: [], kind: 'assigned' },
      { subsidiaryId: 'sub-2', categories: [], kind: 'assigned' },
    ]);
  });

  it('a super_admin with no grant: an empty list', async () => {
    const body = await me(makeSuperAdmin({ accessibleSubsidiaryIds: [] }));
    expect(body.access).toEqual([]);
    expect(body.accessibleSubsidiaryIds).toEqual([]);
  });

  it.each([
    ['masterkey', makeMasterkey()],
    ['auditor', makeAuditor()],
  ] as const)('a %s holds no grant: an empty list, though it reads every company', async (_role, caller) => {
    const body = await me(caller);
    expect(body.access).toEqual([]);
    expect(body.accessibleSubsidiaryIds).toEqual(caller.accessibleSubsidiaryIds);
    expect(body.accessibleSubsidiaryIds.length).toBeGreaterThan(0);
  });
});

describe('GET /me — onboardingPending (inc26-central-reporter-onboarding, task 7.3)', () => {
  function me(caller: RequestUser, onboardingCompletedAt: Date | null) {
    return new AuthController(prismaFor(caller, onboardingCompletedAt) as never, {} as PreferencesService).me(caller);
  }

  it('a masterkey of an unfinished organisation is pending; of a finished one, not', async () => {
    expect((await me(makeMasterkey(), null)).onboardingPending).toBe(true);
    expect((await me(makeMasterkey(), new Date())).onboardingPending).toBe(false);
  });

  it.each([
    ['super_admin', makeSuperAdmin()],
    ['standard_user', makeStandardUser()],
    ['auditor', makeAuditor()],
  ] as const)('a %s is never pending, finished or not', async (_role, caller) => {
    expect((await me(caller, null)).onboardingPending).toBe(false);
    expect((await me(caller, new Date())).onboardingPending).toBe(false);
  });
});

/**
 * phase3 (design D4): `GET /me` lists every membership the caller may select,
 * read from the stored rows whatever is selected, and the closed categories.
 */
describe('GET /me — memberships (phase3 design D4)', () => {
  const node = (id: string, legalName: string, more: Record<string, unknown> = {}) => ({
    id, legalName, tradingName: null, parentId: 'root', nodeType: 'company', control: 'controlled', retiredAt: null, logo: null, ...more,
  });
  const RETIRED = { retiredAt: new Date('2026-12-01T00:00:00Z') };
  const me = (caller: RequestUser, data: Parameters<typeof prismaFor>[2], inherited?: string) =>
    new AuthController(prismaFor(caller, new Date(), data) as never, {} as PreferencesService).me(caller, inherited);

  it('two company roles: two memberships, each with the short name, the logo flag and the role held there', async () => {
    const caller = makeSuperAdmin({ accessibleSubsidiaryIds: [], membership: null });
    const body = await me(caller, {
      accountRole: 'super_admin',
      rows: [
        { kind: 'assigned', role: 'super_admin', subsidiary: node('sub-a', 'Alpha A.Ş.', { tradingName: 'Alpha', logo: { subsidiaryId: 'sub-a' } }) },
        { kind: 'assigned', role: 'standard_user', subsidiary: node('sub-b', 'Beta Ltd.') },
      ],
    });
    expect(body.memberships).toEqual([
      { key: 'sub-a', kind: 'company', subsidiaryId: 'sub-a', shortName: 'Alpha', hasLogo: true, role: 'super_admin', root: false, authorityRootId: 'sub-a' },
      { key: 'sub-b', kind: 'company', subsidiaryId: 'sub-b', shortName: 'Beta Ltd.', hasLogo: false, role: 'standard_user', root: false, authorityRootId: 'sub-b' },
    ]);
    expect(body.selectedMembership).toBeNull();
  });

  it('a super admin: a tile for every active company below the assignment, each naming its authority root (LP4-10, change 01)', async () => {
    const companies = [
      node('sub-a', 'Alpha'), node('sub-b', 'Beta', { parentId: 'sub-a' }), node('sub-d', 'Delta', { parentId: 'sub-g' }),
      node('sub-g', 'Group', { parentId: 'sub-a', nodeType: 'sector_group' }), node('sub-r', 'Retired', { parentId: 'sub-a', ...RETIRED }),
      node('sub-z', 'Zeta'),
    ];
    const caller = makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-b'], grantKinds: { 'sub-a': 'assigned' }, membership: { kind: 'company', subsidiaryId: 'sub-b', authorityRootId: 'sub-a' } });
    const body = await me(caller, { companies, rows: [{ kind: 'assigned', role: 'super_admin', subsidiary: { id: 'sub-a' } }] }, 'true');
    expect(body.memberships.map((m) => [m.key, m.role, m.authorityRootId])).toEqual([
      ['sub-a', 'super_admin', 'sub-a'], ['sub-b', 'super_admin', 'sub-a'], ['sub-d', 'super_admin', 'sub-a'],
    ]);
    expect(body).toMatchObject({ selectedMembership: 'sub-b', selectedAuthorityRoot: 'sub-a', accessibleSubsidiaryIds: ['sub-b'] });
    // The person's own assignment, never one at the inherited company.
    expect(body.access).toEqual([{ subsidiaryId: 'sub-a', categories: [], kind: 'assigned' }]);
  });

  it('a client that does not ask for inherited companies is listed the stored ones and the one it selected (an older web during a rollout)', async () => {
    const data = {
      companies: [node('sub-a', 'Alpha'), node('sub-b', 'Beta', { parentId: 'sub-a' }), node('sub-c', 'Gamma', { parentId: 'sub-a' })],
      rows: [{ kind: 'assigned', role: 'super_admin', subsidiary: { id: 'sub-a' } }],
    };
    const at = (subsidiaryId: string) => makeSuperAdmin({ membership: { kind: 'company', subsidiaryId, authorityRootId: 'sub-a' } });
    const keys = async (selected: string, asked?: string) => (await me(at(selected), data, asked)).memberships.map((m) => m.key);
    expect(await keys('sub-a')).toEqual(['sub-a']);
    expect(await keys('sub-b')).toEqual(['sub-a', 'sub-b']);
    expect(await keys('sub-b', 'false')).toEqual(['sub-a', 'sub-b']);
    expect(await keys('sub-b', 'true')).toEqual(['sub-a', 'sub-b', 'sub-c']);
  });

  it('a retired inherited selection has no tile and still states its authority root', async () => {
    const caller = makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-r'], membership: { kind: 'company', subsidiaryId: 'sub-r', authorityRootId: 'sub-a' } });
    const body = await me(caller, {
      companies: [node('sub-a', 'Alpha'), node('sub-r', 'Retired', { parentId: 'sub-a', ...RETIRED })],
      rows: [{ kind: 'assigned', role: 'super_admin', subsidiary: { id: 'sub-a' } }],
    });
    expect(body.memberships.map((m) => m.key)).toEqual(['sub-a']);
    expect(body).toMatchObject({ selectedMembership: 'sub-r', selectedAuthorityRoot: 'sub-a' });
  });

  it('a company role and a grant: the company and one central reporter membership naming the grant\'s role', async () => {
    const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-t'], membership: { kind: 'company', subsidiaryId: 'sub-t', authorityRootId: 'sub-t' } });
    const body = await me(caller, {
      rows: [
        { kind: 'assigned', role: 'standard_user', subsidiary: node('sub-t', 'Tee') },
        { kind: 'central_reporter', role: 'standard_user', subsidiary: node('sub-a', 'Alpha') },
        { kind: 'central_reporter', role: 'standard_user', subsidiary: node('sub-b', 'Beta') },
      ],
    });
    expect(body.memberships.map((m) => [m.key, m.kind, m.role])).toEqual([
      ['sub-t', 'company', 'standard_user'],
      ['central_reporter', 'central_reporter', 'standard_user'],
    ]);
    expect(body.selectedMembership).toBe('sub-t');
  });

  it('a masterkey of a group: the root first, then each company that holds records — never an associate or a sector group', async () => {
    const caller = makeMasterkey({ membership: { kind: 'organisation', subsidiaryId: null } });
    const body = await me(caller, {
      companies: [
        node('sub-a', 'Alpha'),
        node('root', 'Holding', { parentId: null, nodeType: 'holding' }),
        node('sub-x', 'Associate', { control: 'associate' }),
        node('sub-s', 'Sector', { nodeType: 'sector_group' }),
        node('sub-b', 'Beta'),
      ],
    });
    expect(body.memberships.map((m) => [m.key, m.role, m.root])).toEqual([
      ['root', 'masterkey', true], ['sub-a', 'masterkey', false], ['sub-b', 'masterkey', false],
    ]);
    expect(body.memberships.every((m) => m.authorityRootId === null)).toBe(true);
    expect(body.selectedAuthorityRoot).toBeNull();
  });

  it('a single membership is listed alone and is the one selected', async () => {
    const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-a'], membership: { kind: 'company', subsidiaryId: 'sub-a', authorityRootId: 'sub-a' } });
    const body = await me(caller, { rows: [{ kind: 'assigned', role: 'standard_user', subsidiary: node('sub-a', 'Alpha') }] });
    expect(body.memberships).toHaveLength(1);
    expect(body.selectedMembership).toBe('sub-a');
  });

  describe('a retired company is offered no more (phase3-round2 PR2: future selection omits retired nodes)', () => {
    it('a masterkey: the retired company has no tile; the root and the active companies keep theirs', async () => {
      const caller = makeMasterkey({ membership: { kind: 'organisation', subsidiaryId: null } });
      const body = await me(caller, {
        companies: [
          node('sub-a', 'Alpha'),
          node('root', 'Holding', { parentId: null, nodeType: 'holding' }),
          node('sub-r', 'Retired', RETIRED),
          node('sub-b', 'Beta'),
        ],
      });
      expect(body.memberships.map((m) => m.key)).toEqual(['root', 'sub-a', 'sub-b']);
    });

    it('company roles: the retired company\'s tile goes; a stale selection of it is still reported as selected (reads go on)', async () => {
      const caller = makeSuperAdmin({ accessibleSubsidiaryIds: ['sub-r'], membership: { kind: 'company', subsidiaryId: 'sub-r', authorityRootId: 'sub-r' } });
      const body = await me(caller, {
        accountRole: 'super_admin',
        rows: [
          { kind: 'assigned', role: 'super_admin', subsidiary: node('sub-a', 'Alpha') },
          { kind: 'assigned', role: 'standard_user', subsidiary: node('sub-r', 'Retired', RETIRED) },
        ],
      });
      expect(body.memberships.map((m) => m.key)).toEqual(['sub-a']);
      // The guard resolved the stored selection; /me only stops offering it.
      expect(body.selectedMembership).toBe('sub-r');
      expect(body.accessibleSubsidiaryIds).toEqual(['sub-r']);
    });

    it('a person whose only company is retired is offered no tile at all', async () => {
      const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-r'], membership: { kind: 'company', subsidiaryId: 'sub-r', authorityRootId: 'sub-r' } });
      const body = await me(caller, { rows: [{ kind: 'assigned', role: 'standard_user', subsidiary: node('sub-r', 'Retired', RETIRED) }] });
      expect(body.memberships).toEqual([]);
    });

    it('the central reporter tile stays while any granted company is active', async () => {
      const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-a', 'sub-r'], membership: { kind: 'central_reporter' } });
      const body = await me(caller, {
        rows: [
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node('sub-r', 'Retired', RETIRED) },
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node('sub-a', 'Alpha') },
        ],
      });
      expect(body.memberships.map((m) => [m.key, m.kind])).toEqual([['central_reporter', 'central_reporter']]);
    });

    it('the central reporter tile goes once every granted company is retired', async () => {
      const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-r', 'sub-q'], membership: { kind: 'central_reporter' } });
      const body = await me(caller, {
        rows: [
          { kind: 'assigned', role: 'standard_user', subsidiary: node('sub-t', 'Tee') },
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node('sub-r', 'Retired', RETIRED) },
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node('sub-q', 'Quit', RETIRED) },
        ],
      });
      expect(body.memberships.map((m) => m.key)).toEqual(['sub-t']);
    });

    it('asks the database for each company\'s retirement with the tile', async () => {
      const caller = makeMasterkey({ membership: { kind: 'organisation', subsidiaryId: null } });
      const prisma = prismaFor(caller, new Date(), { companies: [] });
      await new AuthController(prisma as never, {} as PreferencesService).me(caller);
      expect((prisma.subsidiary.findMany.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({ select: { retiredAt: true } });
    });
  });

  it("states the closed categories of the caller's company (design D7), as copies", async () => {
    const closed = { 'sub-a': ['Mobile Combustion'] as const };
    const caller = makeStandardUser({ accessibleSubsidiaryIds: ['sub-a'], closedCategories: closed });
    const body = await me(caller, {});
    expect(body.closedCategories).toEqual([{ subsidiaryId: 'sub-a', categories: ['Mobile Combustion'] }]);
    body.closedCategories[0]!.categories.push('Water');
    expect(closed['sub-a']).toEqual(['Mobile Combustion']);
  });

  it('a masterkey whose setup is unfinished is pending whatever company is selected (the wizard comes first)', async () => {
    const caller = makeMasterkey({ viewSubsidiaryId: 'sub-a' });
    const body = await new AuthController(prismaFor(caller, null) as never, {} as PreferencesService).me(caller);
    expect(body.onboardingPending).toBe(true);
  });
});

describe('GET /me — the selectable organisations (phase3-round2-foundation)', () => {
  it('lists only active memberships of organisations not offboarded, and the one read in', async () => {
    const caller = makeMasterkey();
    const prisma = prismaFor(caller);
    const body = await new AuthController(prisma as never, {} as PreferencesService).me(caller);
    expect(prisma.organisationMembership.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { profileId: caller.id, acceptedAt: { not: null }, removedAt: null, organisation: { offboardedAt: null, archivedAt: null } },
    }));
    expect(body.organisations).toEqual([{ organisationId: caller.organisationId, legalName: 'Org One', tradingName: null, role: 'masterkey', selected: true }]);
    expect(body.selectedOrganisationId).toBe(caller.organisationId);
  });
});

