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
import { membershipKey } from './auth.guard';
import { AUTHORITY_NODE_SELECT, offeredCompanies, readAuthoritySnapshot } from './company-authority';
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
    const profile = await this.prisma.profile.findUnique({ where: { id: user.id } });
    // phase3-round2-foundation: the person's selectable organisations (their
    // active memberships) and the one this answer was read in. Its role there,
    // not the profile's, decides the company picker and the setup wizard.
    const contexts = await this.prisma.organisationMembership.findMany({
      // PR2: an accepted membership only — a pending invitation is not selectable.
      where: { profileId: user.id, acceptedAt: { not: null }, removedAt: null, organisation: { offboardedAt: null, archivedAt: null } },
      select: { organisationId: true, role: true, organisation: { select: { legalName: true, tradingName: true, onboardingCompletedAt: true } } },
      orderBy: [{ organisation: { legalName: 'asc' } }, { organisationId: 'asc' }],
    });
    const current = contexts.find((c) => c.organisationId === user.organisationId);
    const selectedAccess = user.role === 'super_admin' && user.membership?.kind === 'company'
      ? [user.membership.authorityRootId] : user.accessibleSubsidiaryIds;
    const pendingNotices = (await currentNotices(this.prisma, user.id)).filter(n => n.pending);
    return {
      ...(pendingNotices.length ? { pendingNotices } : {}),
      id: user.id,
      email: user.email,
      fullName: profile?.fullName ?? '',
      role: user.role,
      organisationId: user.organisationId,
      accessibleSubsidiaryIds: user.accessibleSubsidiaryIds,
      // The caller's own rows under the selected membership (Data Entry
      // filters its category picker by them): a standard user's with their
      // open categories, a super_admin's with none — under an inherited
      // company the assignment above that gives it; the organisation-wide
      // roles hold none.
      access: can(user.role, 'scope.granted')
        ? selectedAccess.map((subsidiaryId) => ({
            subsidiaryId,
            categories: can(user.role, 'scope.categories') ? [...(user.categoryGrants?.[subsidiaryId] ?? [])] : [],
            kind: user.grantKinds?.[subsidiaryId] ?? 'assigned',
          }))
        : [],
      memberships: profile && current ? await this.memberships(user, current.role, inherited === 'true') : [],
      selectedMembership: membershipKey(user.membership) ?? null,
      selectedAuthorityRoot: user.membership?.kind === 'company' ? user.membership.authorityRootId : null,
      closedCategories: Object.entries(user.closedCategories ?? {}).map(([subsidiaryId, categories]) => ({ subsidiaryId, categories: [...categories] })),
      // The column's CHECK admits only supported locales; a row from before it
      // (or a missing profile) reads as the default rather than as a string
      // the web cannot load a catalogue for.
      language: isLocale(profile?.language) ? profile.language : DEFAULT_LOCALE,
      theme: profile?.theme ?? 'light',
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
      selectedOrganisationId: user.organisationId,
    };
  }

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
  private async memberships(user: RequestUser, accountRole: UserRole, inherited: boolean): Promise<MembershipDTO[]> {
    if (!user.organisationId) return [];
    const { organisationId } = user;
    const organisationWide = can(accountRole, 'scope.organisation');
    // The names, the tree and the rows are of one moment: a company renamed as
    // it moves into the branch is never shown under the name it had outside it
    // (Codex review round 2, F17).
    const { nodes, rows } = await this.prisma.$transaction(async (tx) => ({
      nodes: await tx.subsidiary.findMany({
        where: { organisationId },
        select: { ...AUTHORITY_NODE_SELECT, tradingName: true, legalName: true, logo: { select: { subsidiaryId: true } } },
        orderBy: { legalName: 'asc' },
      }),
      rows: organisationWide ? [] : (await readAuthoritySnapshot(tx, user.id, organisationId, { companies: 'held' })).access,
    }), { isolationLevel: 'RepeatableRead', maxWait: 5_000 });
    const selected = membershipKey(user.membership);
    const offered = offeredCompanies(nodes, accountRole, rows).filter(({ node, authorityRootId }) =>
      inherited || authorityRootId === null || authorityRootId === node.id || node.id === selected);
    const out = offered.map(({ node, role, authorityRootId }): MembershipDTO => ({
      key: node.id,
      kind: 'company',
      subsidiaryId: node.id,
      shortName: node.tradingName?.trim() || node.legalName,
      hasLogo: node.logo !== null,
      role,
      root: organisationWide && node.parentId === null,
      authorityRootId,
    }));
    if (organisationWide) return out.sort((a, b) => Number(b.root) - Number(a.root));
    const active = new Set(nodes.filter((n) => n.retiredAt === null).map((n) => n.id));
    const grant = rows.find((r) => r.kind === 'central_reporter' && active.has(r.subsidiaryId));
    if (grant) {
      out.push({ key: CENTRAL_REPORTER_MEMBERSHIP, kind: 'central_reporter', subsidiaryId: null, shortName: null, hasLogo: false, role: grant.role, root: false, authorityRootId: null });
    }
    return out;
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
