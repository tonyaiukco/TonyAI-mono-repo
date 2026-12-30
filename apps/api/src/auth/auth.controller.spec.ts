import 'reflect-metadata';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';
import { authorityRows, makeAuditor, makeMasterkey, makeStandardUser, makeSuperAdmin } from '../../test/helpers';
import { AuthController } from './auth.controller';
import type { RequestUser } from './auth.types';
import type { PreferencesService } from './preferences.service';

const user = { id: 'u-1', role: 'standard_user' } as RequestUser;
/** A company's id by a readable name: a selection is judged as an id before it is looked up. */
const id = (name: string) => `00000000-0000-4000-8000-${Buffer.from(name).toString('hex').slice(-12).padStart(12, '0')}`;

type HeldRow = { kind: string; role: string; categories?: string[]; reported?: string[]; subsidiary: { id: string } };
/** The reads `GET /me` makes, all in its one transaction: the caller's profile,
 *  the organisations, and the authority snapshot — the membership's role
 *  (`accountRole`), the organisation's companies and the caller's rows. */
function prismaFor(
  caller: RequestUser,
  onboardingCompletedAt: Date | null = new Date('2026-11-26T12:00:00Z'),
  data: { accountRole?: string | null; disabledAt?: Date; companies?: { id: string }[]; rows?: HeldRow[] } = {},
) {
  const rows = data.rows ?? [];
  const companies = data.companies ?? rows.map((r) => r.subsidiary);
  const accountRole = data.accountRole === undefined ? caller.role : data.accountRole;
  const client: Record<string, any> = {
    $transaction: vi.fn(async (read: (tx: unknown) => Promise<unknown>, _options?: { isolationLevel?: string }) => read(client)),
    // The authority snapshot: the tree with the caller's rows, in one read.
    $queryRaw: vi.fn(async () => authorityRows(accountRole, companies, rows.map(({ subsidiary, ...row }) => ({ ...row, subsidiaryId: subsidiary.id })))),
    reviewedNotice: { findMany: vi.fn(async () => []) },
    profile: {
      findUnique: vi.fn(async () => ({
        fullName: caller.fullName, disabledAt: data.disabledAt ?? null, language: 'en', theme: 'light', organisation: { onboardingCompletedAt },
      })),
    },
    subsidiary: { findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => companies.filter((c) => where.id.in.includes(c.id))) },
    // phase3-round2-foundation: the caller's one membership — the organisation
    // the request was read in, with the account's role there.
    organisationMembership: {
      findMany: vi.fn(async () => (caller.organisationId && accountRole !== null
        ? [{
            organisationId: caller.organisationId, role: accountRole,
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
 * organisation never appears is the snapshot's, and is proven on PostgreSQL.
 */
describe('GET /me — the caller\'s access (INC-2.6 §1)', () => {
  const me = (caller: RequestUser, data: Parameters<typeof prismaFor>[2]) =>
    new AuthController(prismaFor(caller, new Date(), data) as never, {} as PreferencesService).me(caller);
  const row = (id: string, role: string, categories: string[] = [], kind = 'assigned'): HeldRow => ({ kind, role, categories, subsidiary: { id } });
  const at = (subsidiaryId: string) => ({ membership: { kind: 'company', subsidiaryId, authorityRootId: subsidiaryId } as const });

  it('a standard user: the selected company with its ticked categories, and no other company of theirs', async () => {
    const body = await me(makeStandardUser(at(id('sub-1'))), { rows: [row(id('sub-1'), 'standard_user', ['Electricity', 'Natural Gas']), row(id('sub-2'), 'standard_user', ['Water'])] });
    expect(body.role).toBe('standard_user');
    expect(body.access).toEqual([{ subsidiaryId: id('sub-1'), categories: ['Electricity', 'Natural Gas'], kind: 'assigned' }]);
  });

  it('a central reporter: each grant company, with its kind (task 3.1)', async () => {
    const body = await me(makeStandardUser({ membership: { kind: 'central_reporter' } }), { rows: [
      row(id('sub-t'), 'standard_user', ['Water']), row(id('sub-a'), 'standard_user', ['Mobile Combustion'], 'central_reporter'), row(id('sub-b'), 'standard_user', ['Mobile Combustion'], 'central_reporter'),
    ] });
    expect(body.access).toEqual([
      { subsidiaryId: id('sub-a'), categories: ['Mobile Combustion'], kind: 'central_reporter' },
      { subsidiaryId: id('sub-b'), categories: ['Mobile Combustion'], kind: 'central_reporter' },
    ]);
  });

  it('a super_admin: the branch in scope, and the assignment alone as access — with no category list, even if the row carried one', async () => {
    const body = await me(makeSuperAdmin(at(id('sub-1'))), { companies: [{ id: id('sub-1') }, { id: id('sub-2'), parentId: id('sub-1') } as never], rows: [row(id('sub-1'), 'super_admin', ['Electricity'])] });
    expect(body.accessibleSubsidiaryIds).toEqual([id('sub-1'), id('sub-2')]);
    expect(body.access).toEqual([{ subsidiaryId: id('sub-1'), kind: 'assigned', categories: [] }]);
  });

  it('a standard user whose grant has no category entry reads an empty list there, never every category', async () => {
    const body = await me(makeStandardUser(at(id('sub-1'))), { rows: [row(id('sub-1'), 'standard_user')] });
    expect(body.access).toEqual([{ subsidiaryId: id('sub-1'), categories: [], kind: 'assigned' }]);
  });

  it('a person with no company role left: an empty list, as a standard user whatever role the account keeps', async () => {
    const body = await me(makeSuperAdmin({ membership: null }), { companies: [{ id: id('sub-1') }] });
    expect(body).toMatchObject({ role: 'standard_user', access: [], accessibleSubsidiaryIds: [], memberships: [] });
  });

  it.each([
    ['masterkey', makeMasterkey()],
    ['auditor', makeAuditor()],
  ] as const)('a %s holds no grant: an empty list, though it reads every company', async (_role, caller) => {
    const body = await me(caller, { companies: [{ id: id('sub-1') }, { id: id('sub-2') }] });
    expect(body.access).toEqual([]);
    expect(body.accessibleSubsidiaryIds).toEqual([id('sub-1'), id('sub-2')]);
  });

  it('answers what the person holds at the moment of the read, not what the guard found before it (Codex round 3, F25)', async () => {
    const auditor = makeAuditor({ membership: { kind: 'organisation', subsidiaryId: null } });
    const companies = [{ id: id('sub-1'), legalName: 'One' }, { id: id('sub-new'), legalName: 'Created since' }];
    const lowered = await me(auditor, { accountRole: 'standard_user', companies });
    expect(lowered).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], memberships: [] });
    const withdrawn = await me(auditor, { accountRole: null, companies });
    expect(withdrawn).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], memberships: [], organisations: [], organisationId: null, selectedOrganisationId: null });
    await expect(me(auditor, { disabledAt: new Date(), companies })).rejects.toMatchObject({ response: { code: 'account_disabled' } });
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
        { kind: 'assigned', role: 'super_admin', subsidiary: node(id('sub-a'), 'Alpha A.Ş.', { tradingName: 'Alpha', logo: { subsidiaryId: id('sub-a') } }) },
        { kind: 'assigned', role: 'standard_user', subsidiary: node(id('sub-b'), 'Beta Ltd.') },
      ],
    });
    expect(body.memberships).toEqual([
      { key: id('sub-a'), kind: 'company', subsidiaryId: id('sub-a'), shortName: 'Alpha', hasLogo: true, role: 'super_admin', root: false, authorityRootId: id('sub-a') },
      { key: id('sub-b'), kind: 'company', subsidiaryId: id('sub-b'), shortName: 'Beta Ltd.', hasLogo: false, role: 'standard_user', root: false, authorityRootId: id('sub-b') },
    ]);
    expect(body.selectedMembership).toBeNull();
  });

  it('a super admin: a tile for every active company below the assignment, each naming its authority root (LP4-10, change 01)', async () => {
    const companies = [
      node(id('sub-a'), 'Alpha'), node(id('sub-b'), 'Beta', { parentId: id('sub-a') }), node(id('sub-d'), 'Delta', { parentId: id('sub-g') }),
      node(id('sub-g'), 'Group', { parentId: id('sub-a'), nodeType: 'sector_group' }), node(id('sub-r'), 'Retired', { parentId: id('sub-a'), ...RETIRED }),
      node(id('sub-z'), 'Zeta'),
    ];
    const caller = makeSuperAdmin({ membership: { kind: 'company', subsidiaryId: id('sub-b'), authorityRootId: id('sub-a') } });
    const body = await me(caller, { companies, rows: [{ kind: 'assigned', role: 'super_admin', subsidiary: { id: id('sub-a') } }] }, 'true');
    expect(body.memberships.map((m) => [m.key, m.role, m.authorityRootId])).toEqual([
      [id('sub-a'), 'super_admin', id('sub-a')], [id('sub-b'), 'super_admin', id('sub-a')], [id('sub-d'), 'super_admin', id('sub-a')],
    ]);
    expect(body).toMatchObject({ selectedMembership: id('sub-b'), selectedAuthorityRoot: id('sub-a'), accessibleSubsidiaryIds: [id('sub-b')] });
    // The person's own assignment, never one at the inherited company.
    expect(body.access).toEqual([{ subsidiaryId: id('sub-a'), categories: [], kind: 'assigned' }]);
  });

  it('a client that does not ask for inherited companies is listed the stored ones and the one it selected (an older web during a rollout)', async () => {
    const data = {
      companies: [node(id('sub-a'), 'Alpha'), node(id('sub-b'), 'Beta', { parentId: id('sub-a') }), node(id('sub-c'), 'Gamma', { parentId: id('sub-a') })],
      rows: [{ kind: 'assigned', role: 'super_admin', subsidiary: { id: id('sub-a') } }],
    };
    const at = (subsidiaryId: string) => makeSuperAdmin({ membership: { kind: 'company', subsidiaryId, authorityRootId: id('sub-a') } });
    const keys = async (selected: string, asked?: string) => (await me(at(selected), data, asked)).memberships.map((m) => m.key);
    expect(await keys(id('sub-a'))).toEqual([id('sub-a')]);
    expect(await keys(id('sub-b'))).toEqual([id('sub-a'), id('sub-b')]);
    expect(await keys(id('sub-b'), 'false')).toEqual([id('sub-a'), id('sub-b')]);
    expect(await keys(id('sub-b'), 'true')).toEqual([id('sub-a'), id('sub-b'), id('sub-c')]);
  });

  it('a retired inherited selection has no tile and still states its authority root', async () => {
    const caller = makeSuperAdmin({ accessibleSubsidiaryIds: [id('sub-r')], membership: { kind: 'company', subsidiaryId: id('sub-r'), authorityRootId: id('sub-a') } });
    const body = await me(caller, {
      companies: [node(id('sub-a'), 'Alpha'), node(id('sub-r'), 'Retired', { parentId: id('sub-a'), ...RETIRED })],
      rows: [{ kind: 'assigned', role: 'super_admin', subsidiary: { id: id('sub-a') } }],
    });
    expect(body.memberships.map((m) => m.key)).toEqual([id('sub-a')]);
    expect(body).toMatchObject({ selectedMembership: id('sub-r'), selectedAuthorityRoot: id('sub-a') });
  });

  it('a company role and a grant: the company and one central reporter membership naming the grant\'s role', async () => {
    const caller = makeStandardUser({ accessibleSubsidiaryIds: [id('sub-t')], membership: { kind: 'company', subsidiaryId: id('sub-t'), authorityRootId: id('sub-t') } });
    const body = await me(caller, {
      rows: [
        { kind: 'assigned', role: 'standard_user', subsidiary: node(id('sub-t'), 'Tee') },
        { kind: 'central_reporter', role: 'standard_user', subsidiary: node(id('sub-a'), 'Alpha') },
        { kind: 'central_reporter', role: 'standard_user', subsidiary: node(id('sub-b'), 'Beta') },
      ],
    });
    expect(body.memberships.map((m) => [m.key, m.kind, m.role])).toEqual([
      [id('sub-t'), 'company', 'standard_user'],
      ['central_reporter', 'central_reporter', 'standard_user'],
    ]);
    expect(body.selectedMembership).toBe(id('sub-t'));
  });

  it('a masterkey of a group: the root first, then each company that holds records — never an associate or a sector group', async () => {
    const caller = makeMasterkey({ membership: { kind: 'organisation', subsidiaryId: null } });
    const body = await me(caller, {
      companies: [
        node(id('sub-a'), 'Alpha'),
        node('root', 'Holding', { parentId: null, nodeType: 'holding' }),
        node(id('sub-x'), 'Associate', { control: 'associate' }),
        node(id('sub-s'), 'Sector', { nodeType: 'sector_group' }),
        node(id('sub-b'), 'Beta'),
      ],
    });
    expect(body.memberships.map((m) => [m.key, m.role, m.root])).toEqual([
      ['root', 'masterkey', true], [id('sub-a'), 'masterkey', false], [id('sub-b'), 'masterkey', false],
    ]);
    expect(body.memberships.every((m) => m.authorityRootId === null)).toBe(true);
    expect(body.selectedAuthorityRoot).toBeNull();
  });

  it('a single membership is listed alone and is the one selected', async () => {
    const caller = makeStandardUser({ accessibleSubsidiaryIds: [id('sub-a')], membership: { kind: 'company', subsidiaryId: id('sub-a'), authorityRootId: id('sub-a') } });
    const body = await me(caller, { rows: [{ kind: 'assigned', role: 'standard_user', subsidiary: node(id('sub-a'), 'Alpha') }] });
    expect(body.memberships).toHaveLength(1);
    expect(body.selectedMembership).toBe(id('sub-a'));
  });

  describe('a retired company is offered no more (phase3-round2 PR2: future selection omits retired nodes)', () => {
    it('a masterkey: the retired company has no tile; the root and the active companies keep theirs', async () => {
      const caller = makeMasterkey({ membership: { kind: 'organisation', subsidiaryId: null } });
      const body = await me(caller, {
        companies: [
          node(id('sub-a'), 'Alpha'),
          node('root', 'Holding', { parentId: null, nodeType: 'holding' }),
          node(id('sub-r'), 'Retired', RETIRED),
          node(id('sub-b'), 'Beta'),
        ],
      });
      expect(body.memberships.map((m) => m.key)).toEqual(['root', id('sub-a'), id('sub-b')]);
    });

    it('company roles: the retired company\'s tile goes; a stale selection of it is still reported as selected (reads go on)', async () => {
      const caller = makeSuperAdmin({ accessibleSubsidiaryIds: [id('sub-r')], membership: { kind: 'company', subsidiaryId: id('sub-r'), authorityRootId: id('sub-r') } });
      const body = await me(caller, {
        accountRole: 'super_admin',
        rows: [
          { kind: 'assigned', role: 'super_admin', subsidiary: node(id('sub-a'), 'Alpha') },
          { kind: 'assigned', role: 'standard_user', subsidiary: node(id('sub-r'), 'Retired', RETIRED) },
        ],
      });
      expect(body.memberships.map((m) => m.key)).toEqual([id('sub-a')]);
      // The guard resolved the stored selection; /me only stops offering it.
      expect(body.selectedMembership).toBe(id('sub-r'));
      expect(body.accessibleSubsidiaryIds).toEqual([id('sub-r')]);
    });

    it('a person whose only company is retired is offered no tile at all', async () => {
      const caller = makeStandardUser({ accessibleSubsidiaryIds: [id('sub-r')], membership: { kind: 'company', subsidiaryId: id('sub-r'), authorityRootId: id('sub-r') } });
      const body = await me(caller, { rows: [{ kind: 'assigned', role: 'standard_user', subsidiary: node(id('sub-r'), 'Retired', RETIRED) }] });
      expect(body.memberships).toEqual([]);
    });

    it('the central reporter tile stays while any granted company is active', async () => {
      const caller = makeStandardUser({ accessibleSubsidiaryIds: [id('sub-a'), id('sub-r')], membership: { kind: 'central_reporter' } });
      const body = await me(caller, {
        rows: [
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node(id('sub-r'), 'Retired', RETIRED) },
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node(id('sub-a'), 'Alpha') },
        ],
      });
      expect(body.memberships.map((m) => [m.key, m.kind])).toEqual([['central_reporter', 'central_reporter']]);
    });

    it('the central reporter tile goes once every granted company is retired', async () => {
      const caller = makeStandardUser({ accessibleSubsidiaryIds: [id('sub-r'), id('sub-q')], membership: { kind: 'central_reporter' } });
      const body = await me(caller, {
        rows: [
          { kind: 'assigned', role: 'standard_user', subsidiary: node(id('sub-t'), 'Tee') },
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node(id('sub-r'), 'Retired', RETIRED) },
          { kind: 'central_reporter', role: 'standard_user', subsidiary: node(id('sub-q'), 'Quit', RETIRED) },
        ],
      });
      expect(body.memberships.map((m) => m.key)).toEqual([id('sub-t')]);
    });
  });

  it("states the closed categories of the caller's company (design D7)", async () => {
    const caller = makeStandardUser({ membership: { kind: 'company', subsidiaryId: id('sub-a'), authorityRootId: id('sub-a') } });
    const body = await me(caller, { rows: [
      { kind: 'assigned', role: 'standard_user', categories: ['Electricity', 'Mobile Combustion'], reported: ['Mobile Combustion'], subsidiary: node(id('sub-a'), 'Alpha') },
    ] });
    expect(body.closedCategories).toEqual([{ subsidiaryId: id('sub-a'), categories: ['Mobile Combustion'] }]);
    expect(body.access).toEqual([{ subsidiaryId: id('sub-a'), categories: ['Electricity'], kind: 'assigned' }]);
  });

  it('a masterkey whose setup is unfinished is pending whatever company is selected (the wizard comes first)', async () => {
    const caller = makeMasterkey({ viewSubsidiaryId: id('sub-a') });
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

