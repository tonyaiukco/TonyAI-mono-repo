import { currentNotices } from './reviewed-notices';
import { Body, Controller, Get, Headers, HttpCode, Patch, Post } from '@nestjs/common';
import {
  CENTRAL_REPORTER_MEMBERSHIP,
  DEFAULT_LOCALE,
  INHERITED_COMPANIES_HEADER,
  can,
  isLocale,
  type AuthUser,
  type MembershipDTO,
  type UserRole,
} from '@tonyai/shared-types';
import { AccountDisabledError } from './access-errors';
import { membershipKey, resolveAccess } from './auth.guard';
import { offeredCompanies, readAuthoritySnapshot, type AuthorityNode, type AuthoritySnapshot, type OfferedCompany } from './company-authority';
import { NoticeBootstrap, AllowUnselected } from './public.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser } from './current-user.decorator';
import type { RequestUser } from './auth.types';
import { RecordPasswordSetDto } from './dto/record-password-set.dto';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';
import { PreferencesService } from './preferences.service';

@Controller()
export class AuthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly preferences: PreferencesService,
  ) {}

  @Get('me')
  @NoticeBootstrap()
  @AllowUnselected()
  async me(@CurrentUser() user: RequestUser, @Headers(INHERITED_COMPANIES_HEADER) inherited?: string): Promise<AuthUser> {
    const pendingNotices = (await currentNotices(this.prisma, user.id)).filter(n => n.pending);
    // The person, the role, the rows, the tree and the names are of one moment,
    // and the access is resolved from it again: a company renamed as it moves
    // into the branch is never shown under the name it had outside it (Codex
    // review round 2, F17), nor one created after the person lost the
    // organisation (round 3, F25).
    const { profile, contexts, snapshot, companies } = await this.prisma.$transaction(async (tx) => {
      const profile = await tx.profile.findUnique({ where: { id: user.id } });
      if (!profile || profile.disabledAt) throw new AccountDisabledError();
      // phase3-round2-foundation: the person's selectable organisations (their
      // active memberships) and the one this answer was read in. Its role there,
      // not the profile's, decides the company picker and the setup wizard.
      const contexts = await tx.organisationMembership.findMany({
        // PR2: an accepted membership only — a pending invitation is not selectable.
        where: { profileId: user.id, acceptedAt: { not: null }, removedAt: null, organisation: { offboardedAt: null, archivedAt: null } },
        select: { organisationId: true, role: true, organisation: { select: { legalName: true, tradingName: true, onboardingCompletedAt: true } } },
        orderBy: [{ organisation: { legalName: 'asc' } }, { organisationId: 'asc' }],
      });
      const snapshot = user.organisationId ? await readAuthoritySnapshot(tx, user.id, user.organisationId) : null;
      const offered = snapshot?.role ? offeredCompanies(snapshot.nodes, snapshot.role, snapshot.access) : [];
      const names = offered.length === 0 ? [] : await tx.subsidiary.findMany({
        where: { organisationId: user.organisationId!, id: { in: offered.map(({ node }) => node.id) } },
        select: { id: true, tradingName: true, legalName: true, logo: { select: { subsidiaryId: true } } },
        orderBy: { legalName: 'asc' },
      });
      const byId = new Map(offered.map((o) => [o.node.id, o]));
      return { profile, contexts, snapshot, companies: names.map((name) => ({ ...name, ...byId.get(name.id)! })) };
    }, { isolationLevel: 'RepeatableRead', maxWait: 5_000 });
    const current = contexts.find((c) => c.organisationId === user.organisationId);
    // None once the membership the guard let in by has ended; an archived
    // organisation is still read, though it is not listed.
    const organisationId = snapshot?.role ? user.organisationId : null;
    // A selection lost since the guard judged it is an unknown company (404), as there.
    const access = snapshot ? resolveAccess(snapshot, membershipKey(user.membership), { allowUnselected: true }) : user;
    const selectedAccess = access.role === 'super_admin' && access.membership?.kind === 'company'
      ? [access.membership.authorityRootId] : access.accessibleSubsidiaryIds;
    return {
      ...(pendingNotices.length ? { pendingNotices } : {}),
      id: user.id,
      email: user.email,
      fullName: profile.fullName,
      role: access.role,
      organisationId,
      accessibleSubsidiaryIds: access.accessibleSubsidiaryIds,
      // The caller's own rows under the selected membership (Data Entry
      // filters its category picker by them): a standard user's with their
      // open categories, a super_admin's with none — under an inherited
      // company the assignment above that gives it; the organisation-wide
      // roles hold none.
      access: can(access.role, 'scope.granted')
        ? selectedAccess.map((subsidiaryId) => ({
            subsidiaryId,
            categories: can(access.role, 'scope.categories') ? [...(access.categoryGrants?.[subsidiaryId] ?? [])] : [],
            kind: access.grantKinds?.[subsidiaryId] ?? 'assigned',
          }))
        : [],
      memberships: current && snapshot?.role ? memberships(snapshot.role, snapshot, companies, membershipKey(access.membership), inherited === 'true') : [],
      selectedMembership: membershipKey(access.membership) ?? null,
      selectedAuthorityRoot: access.membership?.kind === 'company' ? access.membership.authorityRootId : null,
      closedCategories: Object.entries(access.closedCategories ?? {}).map(([subsidiaryId, categories]) => ({ subsidiaryId, categories: [...categories] })),
      // The column's CHECK admits only supported locales; a row from before it
      // reads as the default rather than as a string the web cannot load a
      // catalogue for.
      language: isLocale(profile.language) ? profile.language : DEFAULT_LOCALE,
      theme: profile.theme ?? 'light',
      // A masterkey of an organisation whose setup is not finished (D8): the
      // web holds them on the wizard. Read from the membership's own role in
      // the organisation read, so the wizard comes before the company picker.
      onboardingPending: !!current && can(current.role, 'onboarding.run') && current.organisation.onboardingCompletedAt === null,
      organisations: contexts.map((c) => ({
        organisationId: c.organisationId,
        legalName: c.organisation.legalName,
        tradingName: c.organisation.tradingName,
        role: c.role,
        selected: c.organisationId === user.organisationId,
      })),
      selectedOrganisationId: organisationId,
    };
  }

  /** The caller's own preferences; answers the updated user, as GET /me does. */
  @Patch('me/preferences')
  @NoticeBootstrap()
  @AllowUnselected()
  async updatePreferences(
    @CurrentUser() user: RequestUser,
    @Body() dto: UpdatePreferencesDto,
    @Headers(INHERITED_COMPANIES_HEADER) inherited?: string,
  ): Promise<AuthUser> {
    await this.preferences.setLanguage(user, dto.language);
    return this.me(user, inherited);
  }

  /** The web's record of a password set from an email link: 204, one `password_set` audit row. */
  @Post('me/password-set')
  @NoticeBootstrap()
  @AllowUnselected()
  @HttpCode(204)
  async recordPasswordSet(@CurrentUser() user: RequestUser, @Body() dto: RecordPasswordSetDto): Promise<void> {
    await this.preferences.recordPasswordSet(user, dto.flow, dto.changeId);
  }
}

/** A company the caller is offered, with what its tile shows. */
type NamedCompany = OfferedCompany<AuthorityNode> & { tradingName: string | null; legalName: string; logo: { subsidiaryId: string } | null };

/**
 * Every membership the caller may select (phase3 design D4): one per company
 * of the organisation that holds records for a masterkey or an auditor (the
 * root first), one per company role, one per company below a super-admin
 * assignment (`offeredCompanies`), and one central reporter membership for
 * a grant. Read from the stored rows and the current tree, not the request's
 * narrowed scope, so the picker lists them all whatever is selected. The
 * inherited ones but the selected are listed to a client that asks for them
 * (`INHERITED_COMPANIES_HEADER`).
 *
 * A retired company is offered for selection no more (phase3-round2 PR2,
 * "future selection and entry omit retired nodes"): its tile goes, and the
 * central reporter tile stays while any company of the grant is active.
 * Offering is all this changes — the guard still resolves a stored or sole
 * membership of a retired company, so its historic records and reports read
 * on; a person whose only company is retired is offered no tile, and the
 * database refuses them any new record there (TA019).
 */
function memberships(
  role: UserRole,
  { nodes, access }: AuthoritySnapshot,
  companies: readonly NamedCompany[],
  selected: string | undefined,
  inherited: boolean,
): MembershipDTO[] {
  const organisationWide = can(role, 'scope.organisation');
  const out = companies
    .filter(({ node, authorityRootId }) => inherited || authorityRootId === null || authorityRootId === node.id || node.id === selected)
    .map((company): MembershipDTO => ({
      key: company.node.id,
      kind: 'company',
      subsidiaryId: company.node.id,
      shortName: company.tradingName?.trim() || company.legalName,
      hasLogo: company.logo !== null,
      role: company.role,
      root: organisationWide && company.node.parentId === null,
      authorityRootId: company.authorityRootId,
    }));
  if (organisationWide) return out.sort((a, b) => Number(b.root) - Number(a.root));
  const active = new Set(nodes.filter((n) => n.retiredAt === null).map((n) => n.id));
  const grant = access.find((r) => r.kind === 'central_reporter' && active.has(r.subsidiaryId));
  if (grant) {
    out.push({ key: CENTRAL_REPORTER_MEMBERSHIP, kind: 'central_reporter', subsidiaryId: null, shortName: null, hasLogo: false, role: grant.role, root: false, authorityRootId: null });
  }
  return out;
}
