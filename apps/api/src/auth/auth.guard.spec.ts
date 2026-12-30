import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Logger, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { NoticesController } from './notices.controller';
import { InvitationsController } from '../users/invitations.controller';
import { YearClosureController } from '../inventory-boundary/year-closure';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Reflector } from '@nestjs/core';
import { SupabaseAuthGuard, sessionStartedAt } from './auth.guard';
import { authorityRows } from '../../test/helpers';
import { tokenVerifier, TokenVerificationError } from './token-verifier';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from './auth.types';

// Token verification is stubbed so these cases can drive the token subject
// without real keys; the verifier itself is covered by token-verifier.spec.ts.
vi.mock('./token-verifier', async (importOriginal) => ({
  // Keep the real TokenVerificationError so the guard's instanceof check (which
  // decides whether a config problem gets logged) behaves as in production.
  ...(await importOriginal<typeof import('./token-verifier')>()),
  tokenVerifier: { verify: vi.fn().mockResolvedValue({ sub: 'user-1' }) },
}));

function createPrismaMock() {
  const profile = { findUnique: vi.fn() };
  const tree: { nodes: Parameters<typeof authorityRows>[1] } = { nodes: [] };
  // phase3-round2-foundation: the person's active memberships — by default the
  // home membership the profile just read mirrors (its organisation and role),
  // none when it has no organisation or that organisation was offboarded.
  // A case about several organisations stubs its own.
  const organisationMembership = {
    findMany: vi.fn(async () => {
      const read = await profile.findUnique.mock.results.at(-1)?.value;
      if (!read?.organisationId || read.organisation?.offboardedAt) return [];
      return [{ organisationId: read.organisationId, role: read.role }];
    }),
  };
  return {
    tree,
    // The authority snapshot: the tree a case sets, with the rows of the profile
    // just read and the role of the membership just read. A case about what
    // changed between the two reads says so (`atSnapshot`).
    $queryRaw: vi.fn(async (_query: TemplateStringsArray, ...values: unknown[]) => {
      const read = await profile.findUnique.mock.results.at(-1)?.value;
      const memberships: { organisationId: string; role: string }[] = await organisationMembership.findMany.mock.results.at(-1)?.value;
      const organisationId = values.at(-1) as string;
      return authorityRows(
        memberships.find((m) => m.organisationId === organisationId)?.role ?? null, tree.nodes,
        read.subsidiaryAccess.filter((a: { organisationId: string }) => a.organisationId === organisationId),
      );
    }),
    reviewedNotice: { findMany: vi.fn().mockResolvedValue([]) },
    consent: { findMany: vi.fn().mockResolvedValue([]) },
    profile,
    subsidiary: { findMany: vi.fn().mockResolvedValue([]) },
    organisationMembership,
  };
}
type PrismaMock = ReturnType<typeof createPrismaMock>;

function makeContext(membership?: string, organisation?: string): { context: ExecutionContext; request: { user?: RequestUser } } {
  const request: { headers: Record<string, string>; user?: RequestUser } = {
    headers: {
      authorization: 'Bearer tok',
      ...(membership === undefined ? {} : { 'x-tonyai-membership': membership }),
      ...(organisation === undefined ? {} : { 'x-tonyai-organisation': organisation }),
    },
  };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => null,
    getClass: () => null,
  } as unknown as ExecutionContext;
  return { context, request };
}

const reflector = {
  getAllAndOverride: vi.fn().mockReturnValue(false),
} as unknown as Reflector;

describe('SupabaseAuthGuard — the selected membership (phase3 design D3)', () => {
  let prisma: PrismaMock;
  let guard: SupabaseAuthGuard;

  beforeEach(() => {
    process.env.SUPABASE_JWT_SECRET = 'test-secret';
    prisma = createPrismaMock();
    guard = new SupabaseAuthGuard(reflector, prisma as unknown as PrismaService);
  });

  type Row = { subsidiaryId: string; categories?: string[]; kind?: string; role?: string };
  const profileOf = (role: string, rows: Row[], organisationId: string | null = 'org-1') => ({
    id: 'user-1',
    email: 'u@x',
    role,
    organisationId,
    subsidiaryAccess: rows.map((r) => ({ categories: [], kind: 'assigned', role: 'standard_user', organisationId: organisationId ?? 'org-1', ...r })),
  });
  // The guard's same-organisation read answers the ids it is asked for that are in `inOrg`.
  const organisation = (inOrg: string[], nodes: { id: string; parentId: string | null; nodeType?: string; control?: string }[] = []) => {
    prisma.tree.nodes = nodes.length ? nodes : inOrg.map((id) => ({ id }));
    prisma.subsidiary.findMany.mockImplementation(async ({ where }: { where: { id?: { in: string[] } } }) =>
      where.id ? inOrg.filter((id) => where.id!.in.includes(id)).map((id) => ({ id })) : nodes.map((n) => ({ nodeType: 'company', control: 'controlled', ...n })));
  };
  // What the authority snapshot finds, whatever the reads before it found.
  const atSnapshot = (role: string | null, access: Parameters<typeof authorityRows>[2]) =>
    prisma.$queryRaw.mockImplementation(async () => authorityRows(role, prisma.tree.nodes, access) as never);
  const A = '11111111-1111-4111-8111-11111111111a';
  const B = '11111111-1111-4111-8111-11111111111b';
  const FOREIGN = '99999999-9999-4999-8999-999999999999';
  const run = async (membership?: string) => {
    const { context, request } = makeContext(membership);
    await guard.canActivate(context);
    return request.user!;
  };

  it('a request of no organisation has no scope and refuses no selection: the web names the open company on personnel routes too', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('masterkey', [], null));
    for (const membership of [undefined, A, 'central_reporter']) {
      expect(await run(membership)).toMatchObject({ role: 'standard_user', organisationId: null, accessibleSubsidiaryIds: [], membership: null });
    }
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('enforces pending editions on protected routes and admits the notice bootstrap handlers', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('masterkey', []));
    prisma.reviewedNotice.findMany.mockResolvedValue([{ kind: 'kvkk_disclosure', version: 'v1',
      publishedAt: new Date(), en: 'Fixture', tr: 'Deneme' }]);
    const realGuard = new SupabaseAuthGuard(new Reflector(), prisma as unknown as PrismaService);
    const request = { headers: { authorization: 'Bearer tok' } };
    const protectedRoute = new ExecutionContextHost([request], YearClosureController, YearClosureController.prototype.close);
    await expect(realGuard.canActivate(protectedRoute)).rejects.toMatchObject({
      status: 403, response: { code: 'notice_acknowledgement_required' },
    });
    for (const [controller, handler] of [
      [AuthController, AuthController.prototype.me], [AuthController, AuthController.prototype.updatePreferences],
      [AuthController, AuthController.prototype.recordPasswordSet], [NoticesController, NoticesController.prototype.current],
      [NoticesController, NoticesController.prototype.accept], [InvitationsController, InvitationsController.prototype.accept],
    ] as const) expect(await realGuard.canActivate(new ExecutionContextHost([request], controller, handler))).toBe(true);
  });

  // phase3-round2-foundation: one identity in two organisations.
  const ORG_B = '22222222-2222-4222-8222-222222222222';
  const twoOrganisations = () => {
    prisma.profile.findUnique.mockResolvedValue({
      ...profileOf('masterkey', []),
      subsidiaryAccess: [{ subsidiaryId: B, categories: ['Electricity'], kind: 'assigned', role: 'standard_user', organisationId: ORG_B }],
    });
    prisma.organisationMembership.findMany.mockResolvedValue([
      { organisationId: 'org-1', role: 'masterkey' },
      { organisationId: ORG_B, role: 'standard_user' },
    ]);
  };

  it("names the organisation first: in B, B's role and B's rows alone — never A's masterkey", async () => {
    twoOrganisations();
    organisation([B]);
    const { context, request } = makeContext(undefined, ORG_B.toUpperCase());
    await guard.canActivate(context);
    expect(request.user).toMatchObject({
      organisationId: ORG_B, role: 'standard_user', accessibleSubsidiaryIds: [B], membership: { kind: 'company', subsidiaryId: B, authorityRootId: B },
    });
  });

  it('with two organisations and none named: organisation_selection_required; one it does not hold: organisation_not_found', async () => {
    twoOrganisations();
    organisation([B]);
    await expect(run()).rejects.toMatchObject({ response: { code: 'organisation_selection_required' } });
    const { context } = makeContext(undefined, FOREIGN);
    await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'organisation_not_found' } });
  });

  it('a person with one company role needs no selection: that company, its role and its categories', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [{ subsidiaryId: A, categories: ['Electricity', 'Natural Gas'] }]));
    organisation([A]);
    const user = await run();
    expect(user).toMatchObject({
      role: 'standard_user', accessibleSubsidiaryIds: [A], categoryGrants: { [A]: ['Electricity', 'Natural Gas'] },
      grantKinds: { [A]: 'assigned' }, membership: { kind: 'company', subsidiaryId: A, authorityRootId: A }, closedCategories: {},
    });
  });

  it('expands only the selected super-admin root and keeps overlapping memberships independently selectable', async () => {
    const child = '11111111-1111-4111-8111-11111111111c';
    const leaf = '11111111-1111-4111-8111-11111111111d';
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [
      { subsidiaryId: A, role: 'super_admin' }, { subsidiaryId: child, role: 'super_admin' },
      { subsidiaryId: B, role: 'super_admin' }, { subsidiaryId: leaf, role: 'standard_user' },
    ]));
    organisation([], [{ id: A, parentId: null }, { id: B, parentId: null }, { id: child, parentId: A }, { id: leaf, parentId: child }]);
    expect(await run(A)).toMatchObject({ accessibleSubsidiaryIds: [A, child, leaf], membership: { subsidiaryId: A } });
    expect((await run(child)).accessibleSubsidiaryIds).toEqual([child, leaf]);
    expect((await run(B)).accessibleSubsidiaryIds).toEqual([B]);
    expect(await run(leaf)).toMatchObject({ accessibleSubsidiaryIds: [leaf], role: 'standard_user' });
    // One statement each, for the person in the selected organisation; the tree is read nowhere else.
    expect(prisma.$queryRaw.mock.calls.map(([, ...values]) => [...new Set(values.filter((v) => typeof v === 'string'))])).toEqual(Array(4).fill(['user-1', 'org-1']));
    expect(prisma.subsidiary.findMany).not.toHaveBeenCalled();
  });

  describe('a company below a super-admin assignment (LP4-10, change 01)', () => {
    const C = '11111111-1111-4111-8111-11111111111c';
    const D = '11111111-1111-4111-8111-11111111111d';
    const CLOSED = '11111111-1111-4111-8111-11111111111e';
    const branches: Record<string, string[]> = { [A]: [A, B, C, D, CLOSED], [B]: [B, D] };
    beforeEach(() => {
      prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [{ subsidiaryId: A, role: 'super_admin' }]));
      organisation([A, B, C, D, CLOSED], [
        { id: A, parentId: null }, { id: B, parentId: A }, { id: C, parentId: A }, { id: D, parentId: B },
        { id: CLOSED, parentId: A, nodeType: 'sector_group' },
      ]);
    });

    it('selected, it narrows the scope to its own branch and names the assignment above as the authority root', async () => {
      expect(await run(B)).toMatchObject({
        role: 'super_admin', accessibleSubsidiaryIds: [B, D], categoryGrants: {}, closedCategories: {},
        membership: { kind: 'company', subsidiaryId: B, authorityRootId: A },
      });
      expect(await run(A)).toMatchObject({ accessibleSubsidiaryIds: branches[A], membership: { subsidiaryId: A, authorityRootId: A } });
    });

    it('none named: the one assignment, whatever is below it', async () => {
      expect(await run()).toMatchObject({ membership: { kind: 'company', subsidiaryId: A, authorityRootId: A } });
    });

    it('a sector group below it, a company outside it and a foreign id all answer as an unknown company', async () => {
      for (const id of [CLOSED, FOREIGN, 'not-a-company']) {
        await expect(run(id)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
      }
      // Assigned to B alone, A and the sibling C are outside.
      prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [{ subsidiaryId: B, role: 'super_admin' }]));
      for (const id of [A, C]) await expect(run(id)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    });

    it('a standard role or a central reporter grant above reaches nothing below', async () => {
      for (const row of [{ subsidiaryId: A, role: 'standard_user' }, { subsidiaryId: A, role: 'super_admin', kind: 'central_reporter' }]) {
        prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [row]));
        await expect(run(B)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
      }
    });

    it('the explicit role at a company wins over the assignment above it', async () => {
      prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [
        { subsidiaryId: A, role: 'super_admin' }, { subsidiaryId: B, role: 'standard_user', categories: ['Electricity'] },
      ]));
      expect(await run(B)).toMatchObject({
        role: 'standard_user', accessibleSubsidiaryIds: [B], categoryGrants: { [B]: ['Electricity'] }, membership: { subsidiaryId: B, authorityRootId: B },
      });
      expect(await run(D)).toMatchObject({ role: 'super_admin', membership: { subsidiaryId: D, authorityRootId: A } });
    });
  });

  it('judges a super admin on the rows read with the tree, not on those of the profile read before it', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [{ subsidiaryId: A, role: 'super_admin' }]));
    organisation([], [{ id: A, parentId: null }, { id: B, parentId: null }]);
    // The assignment moved from A to B between the two reads.
    atSnapshot('super_admin', [{ subsidiaryId: B, kind: 'assigned', role: 'super_admin' }]);
    await expect(run(A)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    expect(await run()).toMatchObject({ role: 'super_admin', accessibleSubsidiaryIds: [B] });
    // Withdrawn altogether: no company, and no role left over from the profile.
    atSnapshot('super_admin', []);
    expect(await run()).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], membership: null });
  });

  it('takes the role from the moment of the tree and the rows, not from the memberships read before it (Codex round 3, F25, F27)', async () => {
    organisation([], [{ id: A, parentId: null }, { id: B, parentId: A }]);
    // An auditor made a standard user meanwhile: that user's own company, and nothing the auditor read.
    prisma.profile.findUnique.mockResolvedValue(profileOf('auditor', []));
    atSnapshot('standard_user', [{ subsidiaryId: B, kind: 'assigned', role: 'standard_user', categories: ['Electricity'] }]);
    expect(await run()).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [B] });
    // A standard user made a super admin of the company meanwhile: its whole branch.
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [{ subsidiaryId: A, categories: ['Electricity'] }]));
    atSnapshot('super_admin', [{ subsidiaryId: A, kind: 'assigned', role: 'super_admin' }]);
    expect(await run(A)).toMatchObject({ role: 'super_admin', accessibleSubsidiaryIds: [A, B] });
    // The membership withdrawn meanwhile: nothing, by whatever name.
    prisma.profile.findUnique.mockResolvedValue(profileOf('auditor', []));
    atSnapshot(null, []);
    expect(await run()).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], membership: null });
    await expect(run(A)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
  });

  it('a parent cycle in the tree ends the walk', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [{ subsidiaryId: A, role: 'super_admin' }]));
    organisation([], [{ id: A, parentId: B }, { id: B, parentId: A }]);
    expect((await run(A)).accessibleSubsidiaryIds).toEqual([A, B]);
  });

  it('a super_admin in A and a standard user in B acts in the selected company alone, with the role held there', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [
      { subsidiaryId: A, role: 'super_admin' },
      { subsidiaryId: B, role: 'standard_user', categories: ['Electricity'] },
    ]));
    organisation([A, B]);
    expect(await run(A)).toMatchObject({ role: 'super_admin', accessibleSubsidiaryIds: [A], categoryGrants: {} });
    expect(await run(B)).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [B], categoryGrants: { [B]: ['Electricity'] } });
  });

  it('several memberships and none named: company_selection_required, unless the route allows none (no scope at all)', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [
      { subsidiaryId: A, role: 'super_admin' },
      { subsidiaryId: B, role: 'standard_user', categories: ['Electricity'] },
    ]));
    organisation([A, B]);
    const { context } = makeContext();
    await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'company_selection_required', statusCode: 409 } });
    const allowing = { getAllAndOverride: vi.fn((key: string) => key === 'allowUnselectedMembership') } as unknown as Reflector;
    const lenient = new SupabaseAuthGuard(allowing, prisma as unknown as PrismaService);
    const { context: c2, request } = makeContext();
    await lenient.canActivate(c2);
    expect(request.user).toMatchObject({ accessibleSubsidiaryIds: [], categoryGrants: {}, membership: null });
  });

  it('a person with company roles and no company row left (the last withdrawn) acts as a standard user with no company, never with the role left on the profile (owner review P1)', async () => {
    for (const role of ['super_admin', 'standard_user']) {
      prisma.profile.findUnique.mockResolvedValue(profileOf(role, []));
      expect(await run()).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], categoryGrants: {}, membership: null });
    }
    // A row of another organisation is no row either.
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [{ subsidiaryId: FOREIGN, role: 'super_admin' }]));
    organisation([]);
    expect(await run()).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], membership: null });
  });

  it('several memberships and none named on a route that allows it: no company power either (owner review P1)', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [
      { subsidiaryId: A, role: 'super_admin' },
      { subsidiaryId: B, role: 'super_admin' },
    ]));
    organisation([A, B]);
    const allowing = { getAllAndOverride: vi.fn((key: string) => key === 'allowUnselectedMembership') } as unknown as Reflector;
    const lenient = new SupabaseAuthGuard(allowing, prisma as unknown as PrismaService);
    const { context, request } = makeContext();
    await lenient.canActivate(context);
    expect(request.user).toMatchObject({ role: 'standard_user', accessibleSubsidiaryIds: [], membership: null });
  });

  it('a company role and a grant are two memberships: the grant acts as a standard user in its companies and categories, whatever role it names', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [
      { subsidiaryId: A, role: 'super_admin' },
      { subsidiaryId: A, kind: 'central_reporter', role: 'super_admin', categories: ['Mobile Combustion'] },
      { subsidiaryId: B, kind: 'central_reporter', role: 'super_admin', categories: ['Mobile Combustion'] },
    ]));
    organisation([A, B]);
    expect(await run('central_reporter')).toMatchObject({
      role: 'standard_user', accessibleSubsidiaryIds: [A, B].sort(),
      categoryGrants: { [A]: ['Mobile Combustion'], [B]: ['Mobile Combustion'] },
      grantKinds: { [A]: 'central_reporter', [B]: 'central_reporter' }, membership: { kind: 'central_reporter' },
    });
    expect(await run(A)).toMatchObject({ role: 'super_admin', accessibleSubsidiaryIds: [A], grantKinds: { [A]: 'assigned' } });
  });

  it('a person holding grant rows only — one naming super_admin — has the central reporter membership alone: a grant company is never a company membership (qa review F4)', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [
      { subsidiaryId: A, kind: 'central_reporter', role: 'super_admin', categories: ['Mobile Combustion'] },
      { subsidiaryId: B, kind: 'central_reporter', role: 'standard_user', categories: ['Mobile Combustion'] },
    ]));
    organisation([A, B]);
    // No header: the one membership is selected for the person.
    expect(await run()).toMatchObject({
      role: 'standard_user', accessibleSubsidiaryIds: [A, B].sort(), membership: { kind: 'central_reporter' },
      grantKinds: { [A]: 'central_reporter', [B]: 'central_reporter' },
    });
    // Naming a grant company as a company membership is unknown — never the grant's super_admin.
    for (const header of [A, B]) {
      const { context } = makeContext(header);
      await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    }
  });

  it("masks a category a central reporter enters for the company from its standard user, and lists it as closed (design D7)", async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [{ subsidiaryId: A, categories: ['Electricity', 'Mobile Combustion'] }]));
    organisation([A]);
    atSnapshot('standard_user', [
      { subsidiaryId: A, kind: 'assigned', role: 'standard_user', categories: ['Electricity', 'Mobile Combustion'], reported: ['Mobile Combustion', 'Water'] },
    ]);
    const user = await run();
    expect(user.categoryGrants).toEqual({ [A]: ['Electricity'] });
    expect(user.closedCategories).toEqual({ [A]: ['Mobile Combustion'] });
  });

  it('a super_admin is never masked', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('super_admin', [{ subsidiaryId: A, role: 'super_admin' }]));
    organisation([A]);
    atSnapshot('super_admin', [
      { subsidiaryId: A, kind: 'assigned', role: 'super_admin', categories: ['Mobile Combustion'], reported: ['Mobile Combustion'] },
    ]);
    expect(await run()).toMatchObject({ role: 'super_admin', closedCategories: {} });
  });

  it.each([
    ['a company the person holds no role in', B],
    ["another organisation's company", FOREIGN],
    ['the central reporter membership without a grant', 'central_reporter'],
    ['something that is not an id', 'not-an-id'],
  ])('answers %s as an unknown company', async (_label, header) => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [{ subsidiaryId: A, categories: ['Electricity'] }]));
    organisation([A]);
    const { context } = makeContext(header);
    await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
  });

  it("drops an access row of another organisation: it is no membership", async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [
      { subsidiaryId: A, categories: ['Electricity'] },
      { subsidiaryId: FOREIGN, categories: ['Fuel'] },
    ]));
    organisation([A]);
    expect(await run()).toMatchObject({ accessibleSubsidiaryIds: [A], categoryGrants: { [A]: ['Electricity'] } });
    const { context } = makeContext(FOREIGN);
    await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
  });

  it.each(['masterkey', 'auditor'])('a %s keeps the organisation and its role; a selected company only sets the view, the root none', async (role) => {
    prisma.profile.findUnique.mockResolvedValue(profileOf(role, [{ subsidiaryId: 'sub-stray', categories: [] }]));
    const ROOT = '11111111-1111-4111-8111-1111111111ff';
    organisation([], [{ id: ROOT, parentId: null, nodeType: 'holding' }, { id: A, parentId: ROOT }, { id: B, parentId: ROOT, control: 'associate' }]);
    const whole = await run();
    expect(whole).toMatchObject({ role, accessibleSubsidiaryIds: [ROOT, A, B], viewSubsidiaryId: null, categoryGrants: {}, grantKinds: {} });
    expect(await run(A)).toMatchObject({ role, accessibleSubsidiaryIds: [ROOT, A, B], viewSubsidiaryId: A, membership: { kind: 'organisation', subsidiaryId: A } });
    expect(await run(ROOT)).toMatchObject({ viewSubsidiaryId: null });
    // An associate holds no records and is not offered; another organisation's company is unknown.
    for (const header of [B, FOREIGN, 'central_reporter']) {
      const { context } = makeContext(header);
      await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'subsidiary_not_found' } });
    }
  });

  it.each(['masterkey', 'auditor', 'super_admin', 'standard_user'])(
    'DEFAULT-DENIES a %s profile with a null organisationId (no cross-tenant leak)',
    async (role) => {
      prisma.profile.findUnique.mockResolvedValue(profileOf(role, [{ subsidiaryId: A, categories: ['Fuel'] }], null));
      const user = await run();
      expect(prisma.subsidiary.findMany).not.toHaveBeenCalled();
      expect(user.accessibleSubsidiaryIds).toEqual([]);
      expect(user.categoryGrants).toEqual({});
    },
  );

  it.each(['consultant', 'data_entry', 'executive_viewer', 'MASTERKEY'])('gives a role it does not know (%s) nothing', async (role) => {
    prisma.profile.findUnique.mockResolvedValue(profileOf(role, [{ subsidiaryId: A, categories: ['Fuel'] }]));
    organisation([A]);
    const user = await run();
    expect(user.accessibleSubsidiaryIds).toEqual([]);
    expect(prisma.subsidiary.findMany).not.toHaveBeenCalled();
  });

  it('keeps only category names the product knows', async () => {
    prisma.profile.findUnique.mockResolvedValue(profileOf('standard_user', [{ subsidiaryId: A, categories: ['Electricity', 'Steam'] }]));
    organisation([A]);
    expect((await run()).categoryGrants).toEqual({ [A]: ['Electricity'] });
  });
});

/**
 * The guard is the PRIMARY tenant-isolation enforcement point, so every way it
 * can refuse a request is locked down here. Without these, a refactor that
 * dropped the try/catch or the `sub` check would ship green.
 */
describe('SupabaseAuthGuard — rejection paths', () => {
  let prisma: PrismaMock;
  let guard: SupabaseAuthGuard;

  beforeEach(() => {
    prisma = createPrismaMock();
    guard = new SupabaseAuthGuard(reflector, prisma as unknown as PrismaService);
    vi.mocked(tokenVerifier.verify).mockResolvedValue({ sub: 'user-1' });
  });

  it.each([
    ['no Authorization header', undefined],
    ['a non-Bearer scheme', 'Basic dXNlcjpwYXNz'],
    ['a bare token without the Bearer prefix', 'eyJhbGciOiJIUzI1NiJ9.e30.x'],
  ])('rejects %s without touching the database', async (_label, header) => {
    const request: { headers: Record<string, string>; user?: RequestUser } = { headers: {} };
    if (header) request.headers.authorization = header;
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => null,
      getClass: () => null,
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    expect(prisma.profile.findUnique).not.toHaveBeenCalled();
    expect(request.user).toBeUndefined();
  });

  it('rejects when verification fails, and never attaches a user', async () => {
    vi.mocked(tokenVerifier.verify).mockRejectedValue(new Error('bad signature'));
    const { context, request } = makeContext();
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    expect(prisma.profile.findUnique).not.toHaveBeenCalled();
    expect(request.user).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ['absent', {}],
    ['non-string', { sub: 42 }],
  ])('rejects a verified token whose sub is %s', async (_label, payload) => {
    vi.mocked(tokenVerifier.verify).mockResolvedValue(payload);
    const { context, request } = makeContext();
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    expect(prisma.profile.findUnique).not.toHaveBeenCalled();
    expect(request.user).toBeUndefined();
  });

  it('rejects a valid token with no matching profile', async () => {
    prisma.profile.findUnique.mockResolvedValue(null);
    const { context, request } = makeContext();
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    expect(request.user).toBeUndefined();
  });

  it('logs a config error ONCE per process, not once per request', async () => {
    // On a single-scheme deployment an unauthenticated caller can reach the
    // "not configured" branch at will just by writing an alg header, so this
    // must never become a free ERROR-level flood.
    const logged: string[] = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    vi.mocked(tokenVerifier.verify).mockRejectedValue(
      new TokenVerificationError('Auth is not configured: nope', true),
    );

    const { context } = makeContext();
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/Auth is not configured/);
  });

  it('throttles by logKey, so messages quoting a token’s issuer cannot flood the log or the map', async () => {
    const logged: string[] = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    const { context } = makeContext();
    for (const iss of ['https://a.test/auth/v1', 'https://b.test/auth/v1', 'https://c.test/auth/v1']) {
      vi.mocked(tokenVerifier.verify).mockRejectedValueOnce(
        new TokenVerificationError(`Auth issuer mismatch: ${iss}`, true, 'issuer-mismatch'),
      );
      await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    }
    vi.mocked(tokenVerifier.verify).mockRejectedValueOnce(
      new TokenVerificationError('Auth issuer missing: no iss', true, 'issuer-missing'),
    );
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);

    expect(logged).toEqual(['Auth issuer mismatch: https://a.test/auth/v1', 'Auth issuer missing: no iss']);
  });

  it('never logs an ordinary verification failure', async () => {
    const logged: string[] = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    vi.mocked(tokenVerifier.verify).mockRejectedValue(new Error('bad signature'));

    const { context } = makeContext();
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    expect(logged).toHaveLength(0);
  });

  it('lets a @Public() route through without a token', async () => {
    vi.mocked(reflector.getAllAndOverride).mockReturnValueOnce(true);
    const request = { headers: {} };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => null,
      getClass: () => null,
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(tokenVerifier.verify).not.toHaveBeenCalled();
  });
});

describe('SupabaseAuthGuard — a disabled account (D19, LP4-01)', () => {
  let prisma: PrismaMock;
  let guard: SupabaseAuthGuard;
  const profile = (over: Record<string, unknown>) => ({
    id: 'user-1',
    email: 'e@x',
    role: 'masterkey',
    organisationId: 'org-1',
    subsidiaryAccess: [],
    disabledAt: null,
    organisation: { offboardedAt: null },
    ...over,
  });

  beforeEach(() => {
    prisma = createPrismaMock();
    guard = new SupabaseAuthGuard(reflector, prisma as unknown as PrismaService);
  });

  it.each([
    ['a disabled profile', { disabledAt: new Date() }],
    ["an offboarded organisation's member", { organisation: { offboardedAt: new Date() } }],
  ])('refuses %s with 401 account_disabled, before any access is computed', async (_label, over) => {
    prisma.profile.findUnique.mockResolvedValue(profile(over));
    const { context, request } = makeContext();
    await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 401, response: { code: 'account_disabled' } });
    expect(request.user).toBeUndefined();
    expect(prisma.subsidiary.findMany).not.toHaveBeenCalled();
  });

  it('refuses a token issued before the sessions were revoked — even once the account is enabled again', async () => {
    const revokedAt = new Date('2026-10-10T12:00:00.500Z');
    const iatSeconds = (date: string) => Math.floor(new Date(date).getTime() / 1000);
    const cases: [string, number | undefined, boolean][] = [
      ['issued before', iatSeconds('2026-10-10T11:59:00Z'), false],
      ['issued in the same second (whole seconds: refused too)', iatSeconds('2026-10-10T12:00:00Z'), false],
      ['no iat at all', undefined, false],
      ['issued after (a fresh sign-in)', iatSeconds('2026-10-10T12:00:02Z'), true],
    ];
    for (const [label, iat, admitted] of cases) {
      vi.mocked(tokenVerifier.verify).mockResolvedValueOnce({ sub: 'user-1', ...(iat === undefined ? {} : { iat }) } as never);
      prisma.profile.findUnique.mockResolvedValueOnce(profile({ sessionsRevokedAt: revokedAt }));
      const { context } = makeContext();
      const outcome = await guard.canActivate(context).then(() => 'admitted', (e: { response?: { code?: string } }) => e.response?.code);
      expect(outcome, label).toBe(admitted ? 'admitted' : 'session_revoked');
    }
    // A revocation on a whole second and a token stamped with that second: refused.
    vi.mocked(tokenVerifier.verify).mockResolvedValueOnce({ sub: 'user-1', iat: iatSeconds('2026-10-10T12:00:00Z') } as never);
    prisma.profile.findUnique.mockResolvedValueOnce(profile({ sessionsRevokedAt: new Date('2026-10-10T12:00:00.000Z') }));
    const { context } = makeContext();
    await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'session_revoked' } });
  });

  it('judges the session by when it began — `amr` — so a refresh after the revocation does not revive it', async () => {
    const revokedAt = new Date('2026-10-10T12:00:00.500Z');
    const at = (date: string) => Math.floor(new Date(date).getTime() / 1000);
    const cases: [string, Record<string, unknown>, boolean][] = [
      ['a session begun before, refreshed after', { iat: at('2026-10-10T12:05:00Z'), amr: [{ method: 'password', timestamp: at('2026-10-10T11:00:00Z') }] }, false],
      ['a session begun after (a recovery link)', { iat: at('2026-10-10T12:05:00Z'), amr: [{ method: 'otp', timestamp: at('2026-10-10T12:04:00Z') }] }, true],
      ['a step-up after, on a session begun before', { iat: at('2026-10-10T12:05:00Z'), amr: [{ method: 'totp', timestamp: at('2026-10-10T12:05:00Z') }, { method: 'password', timestamp: at('2026-10-10T11:00:00Z') }] }, false],
      ['an `amr` without timestamps falls back to `iat`', { iat: at('2026-10-10T12:05:00Z'), amr: ['pwd', null, { method: 'password' }] }, true],
      ['an `amr` without timestamps and an old `iat`', { iat: at('2026-10-10T11:00:00Z'), amr: ['pwd'] }, false],
    ];
    for (const [label, claims, admitted] of cases) {
      vi.mocked(tokenVerifier.verify).mockResolvedValueOnce({ sub: 'user-1', ...claims } as never);
      prisma.profile.findUnique.mockResolvedValueOnce(profile({ sessionsRevokedAt: revokedAt }));
      const { context } = makeContext();
      const outcome = await guard.canActivate(context).then(() => 'admitted', (e: { response?: { code?: string } }) => e.response?.code);
      expect(outcome, label).toBe(admitted ? 'admitted' : 'session_revoked');
    }
  });

  it('sessionStartedAt: the earliest finite stamp, in milliseconds; none at all is older than anything', () => {
    expect(sessionStartedAt({ iat: 200, amr: [{ timestamp: 100 }, { timestamp: 150 }] })).toBe(100_000);
    expect(sessionStartedAt({ iat: 200 })).toBe(200_000);
    expect(sessionStartedAt({ iat: 200, amr: [{ timestamp: Number.NaN }, { timestamp: '50' }] })).toBe(200_000);
    expect(sessionStartedAt({ amr: 'password' })).toBe(-Infinity);
    expect(sessionStartedAt({})).toBe(-Infinity);
  });

  it('admits an enabled member of an active organisation, reading both in the one profile query', async () => {
    prisma.profile.findUnique.mockResolvedValue(profile({}));
    const { context } = makeContext();
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(prisma.profile.findUnique.mock.calls[0][0]).toMatchObject({
      include: { organisation: { select: { offboardedAt: true } } },
    });
  });
});
