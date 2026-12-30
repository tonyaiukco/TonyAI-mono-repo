import { lockedSelectedBranch } from './company-branch';
import { declarationSelection, INVENTORY_CATEGORIES } from '@tonyai/shared-types';
import type { AcceptNoticeRequest, PublishedNoticeDTO } from '@tonyai/shared-types';
import { assertRegistrationNotices, currentNotices, lockNoticeEditions, recordAcceptedEdition } from './reviewed-notices';
import { createHash, randomUUID } from 'node:crypto';
import { ResourceNotFoundError } from '../common/api-error';
import { triggerRaise } from '../common/trigger-raise';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma, UserRole as DbUserRole } from '@tonyai/db';
import {
  ACCESS_ASSIGNABLE_ROLES,
  INVITABLE_ROLES,
  ROLE_CHANGE_TARGETS,
  can,
  holdsRecords,
  isCategory,
  isCompanyRole,
  isLocale,
  isUserRole,
  type Capability,
  type Category,
  type CentralReporterGrantInput,
  type CompanyRole,
  type ConsentKind,
  type ExpectedUserAccessRow,
  type RestoreAccessRequest,
  type Locale,
  type UserAccessGrantDTO,
  type UserRole,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockReportedCategoriesForGrant } from '../central-reporting/record-entities';
import { createDefaultSubsidiary } from '../subsidiaries/default-subsidiary';
import { subsidiaryNotAssignable, treeTriggerRefusal } from '../subsidiaries/tree-errors';
import {
  accessTriggerRefusal,
} from '../central-reporting/central-reporting-errors';
import { PrismaService } from '../prisma/prisma.service';
import {
  AccessRoleMismatchError,
  AccountDisabledError,
  AccountInAnotherOrganisationError,
  EmailUnavailableError,
  InvitationClosedError,
  InviteRefusalsExhaustedError,
  LastMasterkeyError,
  ReporterGrantReviewRequiredError,
  MembershipExistsError,
  MembershipRoleConflictError,
  OwnAccountError,
  UserDisabledError,
  AccessRestoreIncompleteError,
  AccessRestoreSupersededError,
  AccessChangedError,
} from './access-errors';
import type { RequestUser } from './auth.types';
import {
  closeGeneration,
  latestGeneration,
  lockOpenGeneration,
  markNextMembershipPending,
  openGeneration,
  reissue,
} from '../users/invitation-issuances';

/** What an administrator invites (LP4-01) — validated by the DTO, re-checked here. */
export interface InviteMember {
  email: string;
  fullName: string;
  role: UserRole;
  language: Locale;
  /** The companies the role is held in, and for a standard user their categories. */
  access: UserAccessGrantDTO[];
  /** A masterkey's confirmed replacement of another role (phase3 design D5). */
  replaceRole?: boolean;
}

/** What an invitation did (phase3 design D5): a new account invited, or a
 *  role added to an existing account of the organisation (`subsidiaryIds`:
 *  the companies added or changed, which its email names). */
export type InviteOutcome =
  | { kind: 'invited'; profileId: string; generationId: string }
  | { kind: 'membership_added'; profileId: string; subsidiaryIds: string[]; noticeIds: string[] };

/** What a self-service registration creates — validated by the DTO, re-checked here. */
export interface RegisterOrganisation {
  email: string;
  fullName: string;
  jobTitle: string;
  companyName: string;
  language: Locale;
  consentVersion: string;
  notices?: AcceptNoticeRequest[];
  /** Passed only by the registration worker, from its validated admission. */
  admittedEditions?: PublishedNoticeDTO[];
}

/** The consent a registration records. */
export const REGISTRATION_CONSENT_KIND: ConsentKind = 'kvkk_registration';
/** What a registered organisation is born with (owner decision 2026-11-11):
 *  the pilot runs on Türkiye's factors. Other values are the operator's. */
export const REGISTRATION_ORGANISATION_DEFAULTS = Object.freeze({
  country: 'TR',
  geographyCode: 'TR',
  reportingCurrency: 'TRY',
});
/** What the audit rows of a registration name as their origin. */
const REGISTRATION_SOURCE = 'auth:registration';

/** The outcome of a disable or enable: whether anything changed. */
export interface EnabledChange {
  changed: boolean;
}

/**
 * The one boundary through which a tenant's roles and subsidiary grants change
 * (LP1-03, F06/F07). LP4-01's onboarding screens and invitation flow call it;
 * nothing else writes `profiles.role` or `user_subsidiary_access`.
 *
 * The rules, each enforced here and — where the database can — again below:
 *  - Who administers whom follows INC-2.6 §6 (design Decision 9): a
 *    `masterkey` invites accounts of every role — a masterkey included
 *    (Phase 3, Bug Report v5 item 02) — sets a super_admin's companies and a
 *    standard user's company and categories, changes roles, disables and
 *    enables accounts; a `super_admin` invites standard users into its own
 *    companies and sets their company and categories there. There is
 *    no cross-tenant administrator: every lookup is bounded by the actor's
 *    own organisation, and an id from another tenant answers 404, exactly as
 *    an id that does not exist (no existence oracle).
 *  - A grant joins a profile and a subsidiary of the SAME organisation — the
 *    composite foreign keys on `user_subsidiary_access` refuse anything else,
 *    whoever writes it.
 *  - A profile never changes organisation (D17): the runtime database role may
 *    UPDATE only `profiles.role`, so not even a bug here could move one.
 *  - Nobody changes their own role or disables their own account, and an
 *    organisation keeps at least one active masterkey: a role change or a
 *    disabling that would leave none is refused `last_masterkey`, counted
 *    under the lock (so two masterkeys demoting each other at once leave one).
 *  - A super_admin acts only inside its own grants, re-read under the lock: a
 *    company outside them answers as unknown, and a target's grants outside
 *    them are neither returned nor touched.
 *  - A standard user is assigned one company (ruling R6): an added company
 *    that would leave them holding more than one is refused, counted over all
 *    their grants; withdrawals and category changes always pass.
 *  - The actor is re-read under a per-organisation lock, so an administrator
 *    demoted a moment ago cannot act on the stale role their request was
 *    authenticated with, and two administrators cannot demote each other at
 *    once.
 *  - Only super_admin and standard_user accounts hold grants, and only a
 *    standard user's names categories. Any role change withdraws every grant,
 *    each withdrawal audited: the two granted roles read a grant differently
 *    (every category, or the ticked ones), so nothing is carried.
 *  - Every change writes its audit row in the same transaction.
 *  - LP4-01: an invitation creates its profile, grants and invitation row here
 *    in one transaction (the database first; Auth and the email follow, in
 *    `users/`). Nobody disables their own account, and a disabled actor is
 *    refused under the lock — so an organisation always keeps an active
 *    `masterkey`: the actor, who is one and is never the target.
 *
 * Organisations and first administrators come from two places (owner decision
 * 2026-11-11, replacing D18's "the operator only"): the operator
 * (`pnpm onboarding provision`, on the owner's connection, not through this
 * service) and self-service registration — `registerOrganisation` and
 * `reopenRegistration` below, the two methods here with no actor, called only
 * by the registration service after it has checked the registration code.
 */
@Injectable()
export class AccessAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Changes the role of `profileId`, a member of the actor's organisation
   * other than the actor — a masterkey's power only (INC-2.6 §6, ruling R4),
   * to any role, `masterkey` included (Phase 3, item 02). The organisation's
   * last active masterkey keeps the role (`last_masterkey`, before
   * `own_account_forbidden`). Only a change to or from an organisation-wide
   * role is made here (phase3 design D1): made a masterkey or an auditor, the
   * account's company roles and central reporter grant are withdrawn in the
   * same transaction, each audited; no longer one, it starts with no company.
   * A company role is changed per company (`replaceSubsidiaryAccess`); asking
   * this route for one while the account holds access rows answers
   * `access_role_mismatch`.
   */
  async setRole(actor: RequestUser, rawProfileId: string, role: UserRole): Promise<void> {
    const organisationId = assertActorMay(actor, 'users.set_role');
    const profileId = canonicalId(rawProfileId);
    if (!isUserRole(role)) throw new BadRequestException('Unknown role');
    if (!(ROLE_CHANGE_TARGETS as readonly string[]).includes(role)) {
      throw new ForbiddenException(`An account may not be changed to ${role}.`);
    }
    await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.set_role');
      const target = await findMember(tx, organisationId, profileId);
      if (role !== 'masterkey') await assertKeepsAMasterkey(tx, organisationId, target);
      if (profileId === actor.id) throw new OwnAccountError('role');
      const held = await tx.userSubsidiaryAccess.count({ where: { userId: profileId, organisationId } });
      // A company role is changed per company (phase3 design D1): the account's
      // role is changed only to or from an organisation-wide one. An account
      // with no access row takes a company role and starts with no company.
      if (held > 0 && !can(role, 'scope.organisation')) throw new AccessRoleMismatchError();
      if (target.role === role) return;
      // One statement, so the audit names exactly the grants it removed — a
      // subsidiary deleted (or a grant added by the seed) between a read and
      // a delete would otherwise be audited without being removed, or the
      // reverse (`security-rls` round 2).
      const grants = await tx.$queryRaw<{ subsidiaryId: string; kind: string; role: string; categories: string[] }[]>`
        DELETE FROM user_subsidiary_access
        WHERE user_id = ${profileId}::uuid AND organisation_id = ${organisationId}::uuid
        RETURNING subsidiary_id::text AS "subsidiaryId", kind, role::text AS role, categories`;
      // The rows are withdrawn before the profile becomes organisation-wide
      // (TA030 refuses the profile while it still holds one).
      await writeMembershipRole(tx, organisationId, profileId, role);
      await this.audit.record(
        admin,
        { action: 'update', entity: 'profile', entityId: profileId, diff: { before: { role: target.role }, after: { role } } },
        tx,
      );
      grants.sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId) || x.kind.localeCompare(y.kind));
      for (const { subsidiaryId, kind, role: heldRole, categories } of grants) {
        await this.audit.record(
          admin,
          {
            action: 'delete',
            entity: 'subsidiary_access',
            entityId: profileId,
            // A central reporter grant's row names its kind and the categories
            // it held, as every withdrawal of one does (design D6).
            diff: kind === 'central_reporter'
              ? { subsidiaryId, reason: `role changed from ${target.role} to ${role}`, kind, role: heldRole, categories: sortedCategories(categories) }
              : { subsidiaryId, reason: `role changed from ${target.role} to ${role}`, role: heldRole },
          },
          tx,
        );
      }
    });
  }

  /**
   * Sets a person's company roles to exactly `access` WITHIN the actor's scope
   * (an access screen's whole selection; phase3 design D1): each row a company
   * with the role held there and, for a standard user's, its categories. A
   * masterkey adds, withdraws and changes any company role; a super_admin, in
   * its selected company, a standard user's role only, and never touches a
   * super_admin's row there. Rows outside the actor's scope, and a central
   * reporter grant's rows, are neither read back nor touched, so the person's
   * roles in other companies stay as they are. A masterkey with a company
   * selected is shown that company's rows alone, so it writes only there: a
   * row of another company is kept, and a body naming another company is
   * refused 404 `subsidiary_not_found`, nothing written.
   * Each row added, withdrawn or changed is audited on its own with the role
   * (and categories) before and after; nothing changed writes nothing.
   * With `expectedAccess` (PR2 review, P1) — the assigned rows the editor was
   * opened on — the rows within the caller's view are compared with it after
   * the administration lock; any difference (a row withdrawn, added or changed
   * meanwhile) is refused 409 `access_changed`, nothing written — before any
   * other answer about the body, so also when the person became
   * organisation-wide meanwhile and an empty list would otherwise succeed.
   */
  async replaceSubsidiaryAccess(
    actor: RequestUser,
    rawProfileId: string,
    access: UserAccessGrantDTO[],
    expectedAccess?: ExpectedUserAccessRow[],
  ): Promise<void> {
    const organisationId = assertActorMay(actor, 'users.set_access');
    const profileId = canonicalId(rawProfileId);
    await mapAccessRefusals(this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.set_access');
      const target = await findMember(tx, organisationId, profileId);
      const organisationWide = can(target.role, 'scope.organisation');
      // A scoped actor never learns which accounts are organisation-wide.
      if (organisationWide && admin.scope !== null) throw new ResourceNotFoundError('user_not_found');
      const heldAll = await tx.userSubsidiaryAccess.findMany({
        where: { userId: profileId, organisationId, kind: 'assigned' },
        select: { subsidiaryId: true, categories: true, role: true },
      });
      const inScope = (id: string) => admin.scope === null || admin.scope.has(id);
      const inScopeRows = heldAll.filter((g) => inScope(g.subsidiaryId));
      const heldRoleOf = new Map(inScopeRows.map((g) => [g.subsidiaryId, g.role as CompanyRole]));
      const view = admin.scope === null ? (actor.viewSubsidiaryId ?? null) : null;
      const held = view === null ? inScopeRows : inScopeRows.filter((g) => g.subsidiaryId === view);
      // The caller's last read, against the rows as they stand under the lock
      // (PR2 review, P1): another administrator's save between the two is
      // never overwritten unseen. Only the rows the caller can see (this
      // save's own set) are compared, and before the body is judged against
      // them — a body built on a stale read is refused as one. A scoped actor
      // with no row of the person inside its companies learns no more than
      // its users list tells it: an account it does not administer is unknown.
      if (expectedAccess !== undefined) {
        const visible = (id: string) => inScope(id) && (view === null || id === view);
        if (!sameAccessRows(held, expectedAccess.filter((g) => visible(canonicalId(g.subsidiaryId))))) {
          if (admin.scope !== null && held.length === 0) {
            const seen = await tx.userSubsidiaryAccess.count({
              where: { userId: profileId, organisationId, subsidiaryId: { in: [...admin.scope] } },
            });
            if (seen === 0) throw new ResourceNotFoundError('user_not_found');
          }
          throw new AccessChangedError();
        }
      }
      // An organisation-wide account holds no company role. Answered only
      // after the caller's read is compared (PR2 review): a person made an
      // auditor or masterkey meanwhile — their company rows withdrawn — is
      // refused access_changed to an editor that still showed those rows,
      // never told an empty save succeeded.
      if (organisationWide) {
        if (access.length > 0) throw new AccessRoleMismatchError();
        return;
      }
      // A row naming no role keeps the role held there; a new company takes,
      // from a masterkey, the account's company role (an earlier client's
      // body names none, and a super_admin moved to a new company stays one),
      // and from a super_admin, a standard user's.
      const fallback: CompanyRole = admin.scope === null && isCompanyRole(target.role) ? target.role : 'standard_user';
      const wanted = normaliseAccess(access, (id) => heldRoleOf.get(id), fallback);
      // A masterkey with a company selected is shown that company's rows alone
      // (owner review of phase3, P2), so it writes that company alone: a row
      // of another company is one it was not shown — kept, never withdrawn —
      // and a body naming another company, held or new, is refused as one
      // outside the view before anything is read back or written (second
      // owner review of phase3, P2: an editor opened in B could otherwise
      // overwrite the role held in A it never showed).
      if (view !== null && wanted.some((g) => g.subsidiaryId !== view)) throw new ResourceNotFoundError('subsidiary_not_found');
      const heldById = new Map(held.map((g) => [g.subsidiaryId, { role: g.role as CompanyRole, categories: sortedCategories(g.categories) }]));
      // A scoped actor asking nothing of an account it does not administer
      // (no row inside its companies) learns nothing about it either: answered
      // as an unknown account, as its users list hides it. A central reporter
      // row inside its companies is one it sees, so an empty save of such an
      // account is answered, and changes nothing (access-roles: "Saving the
      // same access again").
      if (admin.scope !== null && wanted.length === 0 && held.length === 0) {
        const seen = await tx.userSubsidiaryAccess.count({
          where: { userId: profileId, organisationId, subsidiaryId: { in: [...admin.scope] } },
        });
        if (seen === 0) throw new ResourceNotFoundError('user_not_found');
      }
      await assertSubsidiaries(tx, organisationId, wanted.map((g) => g.subsidiaryId), admin.scope);
      const wantedById = new Map(wanted.map((g) => [g.subsidiaryId, g]));
      if (admin.scope !== null) {
        // A super_admin sets standard users' roles only, and leaves a
        // super_admin's row in its company exactly as it is.
        const assignable = isUserRole(admin.role) ? ACCESS_ASSIGNABLE_ROLES[admin.role] : [];
        for (const g of wanted) {
          const before = heldById.get(g.subsidiaryId);
          if (before && before.role === 'super_admin' && g.role === 'super_admin' && g.categories.length === 0) continue;
          if (!(assignable as readonly string[]).includes(g.role)) throw new ForbiddenException(`A ${admin.role} may not set a ${g.role}'s role.`);
        }
        for (const h of held) {
          if (h.role === 'super_admin' && wantedById.get(h.subsidiaryId)?.role !== 'super_admin') {
            throw new ForbiddenException(`A ${admin.role} may not change a super_admin's role.`);
          }
        }
      }
      const removed = held.filter((g) => !wantedById.has(g.subsidiaryId)).sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId));
      const added = wanted.filter((g) => !heldById.has(g.subsidiaryId));
      const changed = wanted.filter((g) => {
        const before = heldById.get(g.subsidiaryId);
        return before !== undefined && (before.role !== g.role || !sameList(before.categories, g.categories));
      });
      if (removed.length) {
        await tx.userSubsidiaryAccess.deleteMany({
          where: { userId: profileId, organisationId, kind: 'assigned', subsidiaryId: { in: removed.map((g) => g.subsidiaryId) } },
        });
      }
      for (const g of removed) {
        await this.audit.record(
          admin,
          { action: 'delete', entity: 'subsidiary_access', entityId: profileId, diff: { subsidiaryId: g.subsidiaryId, role: g.role } },
          tx,
        );
      }
      await createGrants(tx, profileId, organisationId, added);
      for (const grant of added) {
        await this.audit.record(admin, grantCreatedRow(profileId, grant), tx);
      }
      for (const g of changed) {
        const before = heldById.get(g.subsidiaryId)!;
        await tx.userSubsidiaryAccess.update({
          where: { userId_subsidiaryId_kind: { userId: profileId, subsidiaryId: g.subsidiaryId, kind: 'assigned' } },
          data: { role: g.role, categories: g.categories },
        });
        await this.audit.record(
          admin,
          {
            action: 'update',
            entity: 'subsidiary_access',
            entityId: profileId,
            diff: { subsidiaryId: g.subsidiaryId, before: rowState(before), after: rowState(g) },
          },
          tx,
        );
      }
      if (removed.length || added.length || changed.length) await syncDerivedRole(tx, this.audit, admin, profileId, organisationId);
    }));
  }

  /**
   * A person's central reporter grant (INC-2.6 §1, §4.1, §6; phase3 design D8),
   * the whole of it: the role it names, one category list and the companies.
   * A masterkey's power only (`central_reporter.grant`). The person may hold
   * any company roles or none; a masterkey or an auditor holds no grant
   * (`access_role_mismatch`). Each named company holds one grant row, beside
   * any company role the person holds there; each grant row not named is
   * withdrawn; no company withdraws the grant. A category a grant names closes
   * for the company's own standard users at read time (design D7), so nothing
   * is refused for it here. One audit row per company changed, with the role
   * and categories before and after; nothing changed writes nothing.
   */
  async setCentralReporterGrant(actor: RequestUser, rawProfileId: string, input: CentralReporterGrantInput): Promise<void> {
    const organisationId = assertActorMay(actor, 'central_reporter.grant');
    const profileId = canonicalId(rawProfileId);
    const grant = normaliseGrant(input);
    await mapAccessRefusals(this.prisma.$transaction(async (tx) => {
      await boundGrantWait(tx);
      const admin = await lockAndReadActor(tx, actor, organisationId, 'central_reporter.grant');
      const target = await findMember(tx, organisationId, profileId);
      if (can(target.role, 'scope.organisation')) throw new AccessRoleMismatchError();
      // A disabled person is given no grant (phase3-follow-ups-group-a, D8);
      // an empty grant — a withdrawal — stays allowed, so one held from before
      // the disabling withdrew grants can still be taken away.
      if (target.disabledAt && grant.subsidiaryIds.length > 0) throw new UserDisabledError();
      // The masterkey's own organisation, companies that hold records only.
      await assertSubsidiaries(tx, organisationId, grant.subsidiaryIds, null);
      const heldRows = await tx.userSubsidiaryAccess.findMany({
        where: { userId: profileId, organisationId, kind: 'central_reporter' },
        select: { subsidiaryId: true, categories: true, role: true },
      });
      const held = new Map(heldRows.map((g) => [g.subsidiaryId, { role: g.role as CompanyRole, categories: sortedCategories(g.categories) }]));
      const desired = input.preview && grant.subsidiaryIds.length
        ? await reviewedGrantRows(tx, organisationId, grant, input.preview)
        : new Map(grant.subsidiaryIds.map(id => [id, grant.categories]));

      const changes: { subsidiaryId: string; before: GrantRowState | null; after: GrantRowState | null }[] = [];
      for (const [subsidiaryId, categories] of desired) {
        const before = held.get(subsidiaryId) ?? null;
        const after: GrantRowState = { role: grant.role, categories };
        if (before && before.role === after.role && sameList(before.categories, after.categories)) continue;
        changes.push({ subsidiaryId, before, after });
      }
      for (const [subsidiaryId, before] of held) {
        if (!desired.has(subsidiaryId)) changes.push({ subsidiaryId, before, after: null });
      }
      if (changes.length === 0) return;
      if (grant.subsidiaryIds.length && !input.preview) throw new ReporterGrantReviewRequiredError();
      changes.sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId));
      // Each (company, category) the grant adds closes it for the company's
      // standard users (design D7): locked before any row is written, so a
      // record write judging it either committed before or reads this grant
      // (owner review of phase3, P1).
      await lockReportedCategoriesForGrant(tx, changes.flatMap((c) =>
        (c.after?.categories ?? [])
          .filter((category) => !(c.before?.categories ?? []).includes(category))
          .map((category) => ({ subsidiaryId: c.subsidiaryId, category }))));
      const withdrawn = changes.filter((c) => c.after === null).map((c) => c.subsidiaryId);
      if (withdrawn.length) {
        await tx.userSubsidiaryAccess.deleteMany({
          where: { userId: profileId, organisationId, kind: 'central_reporter', subsidiaryId: { in: withdrawn } },
        });
      }
      for (const c of changes) {
        if (c.after === null || c.before === null) continue;
        await tx.userSubsidiaryAccess.update({
          where: { userId_subsidiaryId_kind: { userId: profileId, subsidiaryId: c.subsidiaryId, kind: 'central_reporter' } },
          data: { role: c.after.role, categories: c.after.categories },
        });
      }
      const created = changes.flatMap(c => c.before === null && c.after
        ? [{ userId: profileId, subsidiaryId: c.subsidiaryId, organisationId, kind: 'central_reporter' as const, ...c.after }]
        : []);
      if (created.length) {
        try {
          await tx.userSubsidiaryAccess.createMany({
            data: created,
          });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
            throw new ResourceNotFoundError('subsidiary_not_found');
          }
          throw treeTriggerRefusal(err) ?? err;
        }
      }
      for (const c of changes) {
        await this.audit.record(admin, grantChangeRow(profileId, c.subsidiaryId, c.before, c.after), tx);
      }
      await syncDerivedRole(tx, this.audit, admin, profileId, organisationId);
    }));
  }

  /**
   * PR2 (item 22, task 2.2): gives back one kept withdrawal
   * (`membership_access_removals`) through the access writer — exactly as it
   * was when it records its kind, role and categories, else with what the
   * request supplies (an explicit empty category list stays empty; nothing
   * missing is guessed: 409 `access_restore_incomplete`). The administrator
   * may name another permitted role. Who restores what follows the access
   * rules: a masterkey any company row and (`central_reporter.grant`) a
   * reporter grant row, re-checked against the company's current boundary
   * declaration; a super_admin only a row stored as a standard user's company
   * row (kind and role recorded) in its own companies — anything else answers
   * as unknown. Only the latest withdrawal of its company and kind is given
   * back (409 `access_restore_superseded` for an older one). Refused when the person
   * holds an organisation-wide role (`access_role_mismatch`), is disabled
   * (`user_disabled`), or already holds that company and kind again
   * (`membership_exists`: a replay creates no second grant). The row, its
   * `restore` audit row and the removal's `restoredAt` commit together.
   */
  async restoreAccess(actor: RequestUser, rawProfileId: string, input: RestoreAccessRequest): Promise<void> {
    const organisationId = assertActorMay(actor, 'users.set_access');
    const profileId = canonicalId(rawProfileId);
    const removalId = canonicalId(input.removalId);
    if (input.kind !== undefined && input.kind !== 'assigned' && input.kind !== 'central_reporter') throw new BadRequestException('Unknown kind');
    if (input.role !== undefined && !isCompanyRole(input.role)) throw new BadRequestException('Unknown role');
    if (input.categories !== undefined && (!Array.isArray(input.categories) || input.categories.some((c) => !isCategory(c)))) {
      throw new BadRequestException('Unknown category');
    }
    await mapAccessRefusals(this.prisma.$transaction(async (tx) => {
      await boundGrantWait(tx);
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.set_access');
      const target = await findMember(tx, organisationId, profileId);
      // A scoped actor never learns which accounts are organisation-wide.
      if (can(target.role, 'scope.organisation')) {
        if (admin.scope !== null) throw new ResourceNotFoundError('user_not_found');
        throw new AccessRoleMismatchError();
      }
      const [removal] = await tx.$queryRaw<{
        subsidiaryId: string;
        kind: 'assigned' | 'central_reporter' | null;
        role: CompanyRole | null;
        categories: string[];
        categoriesKnown: boolean;
        restoredAt: Date | null;
      }[]>`
        SELECT subsidiary_id::text AS "subsidiaryId", kind, role::text AS role, categories,
               categories_known AS "categoriesKnown", restored_at AS "restoredAt"
          FROM membership_access_removals
         WHERE id = ${removalId}::uuid AND profile_id = ${profileId}::uuid AND organisation_id = ${organisationId}::uuid
           FOR UPDATE`;
      if (!removal) throw new ResourceNotFoundError('user_not_found');
      // A masterkey with a company selected restores that company's rows
      // alone (PR2 review): a withdrawal elsewhere is one its view does not
      // show — answered as unknown, nothing written. A super_admin's scope is
      // already its selected company; organisation-wide view unchanged.
      const view = admin.scope === null ? (actor.viewSubsidiaryId ?? null) : null;
      if (view !== null && canonicalId(removal.subsidiaryId) !== canonicalId(view)) throw new ResourceNotFoundError('user_not_found');
      const kind = removal.kind ?? input.kind;
      const role = input.role ?? removal.role ?? undefined;
      // A super_admin's company row covers every category: none needed.
      const needsCategories = !(kind === 'assigned' && role === 'super_admin');
      const categories = input.categories !== undefined
        ? sortedCategories(input.categories)
        : removal.categoriesKnown ? sortedCategories(removal.categories) : undefined;
      // A scoped actor: a standard user's company row inside its companies, or
      // nothing it may know of. The STORED withdrawal decides, as the list's
      // rule (`administers`) does: a row that records no kind or no role, a
      // super_admin's row or a reporter grant is not its to restore, whatever
      // the request names (PR2 review, N3).
      if (admin.scope !== null) {
        if (!admin.scope.has(removal.subsidiaryId) || removal.kind !== 'assigned' || removal.role !== 'standard_user' || input.kind === 'central_reporter') {
          throw new ResourceNotFoundError('user_not_found');
        }
        if (role !== undefined && role !== 'standard_user') {
          throw new ForbiddenException('A super_admin restores a standard user\'s company role only.');
        }
      }
      if (kind === undefined || role === undefined || (needsCategories && categories === undefined)) {
        throw new AccessRestoreIncompleteError();
      }
      if (kind === 'central_reporter' && !can(admin.role, 'central_reporter.grant')) {
        throw new ForbiddenException('Only a masterkey gives a central reporter grant.');
      }
      if (kind === 'assigned' && role === 'super_admin' && !can(admin.role, 'users.set_role')) {
        throw new ForbiddenException('Only a masterkey gives a super_admin\'s company role.');
      }
      if (target.disabledAt) throw new UserDisabledError();
      await assertSubsidiaries(tx, organisationId, [removal.subsidiaryId], admin.scope);
      const held = await tx.userSubsidiaryAccess.findUnique({
        where: { userId_subsidiaryId_kind: { userId: profileId, subsidiaryId: removal.subsidiaryId, kind } },
        select: { role: true },
      });
      if (held || removal.restoredAt) throw new MembershipExistsError(held?.role ?? role);
      // Only the latest withdrawal of this company and kind is given back (the
      // one the list shows): a later withdrawal — restored since or not —
      // supersedes it, so a stale form never restores an older, wider grant
      // (PR2 review, N2). Compared in SQL: `removed_at` keeps microseconds.
      const [{ superseded }] = await tx.$queryRaw<{ superseded: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM membership_access_removals n JOIN membership_access_removals r ON r.id = ${removalId}::uuid
           WHERE n.profile_id = r.profile_id AND n.organisation_id = r.organisation_id AND n.subsidiary_id = r.subsidiary_id
             AND n.id <> r.id AND (n.kind IS NOT DISTINCT FROM r.kind OR n.kind = ${kind})
             AND (n.removed_at, n.id) > (r.removed_at, r.id)
        ) AS superseded`;
      if (superseded) throw new AccessRestoreSupersededError();
      const granted: Category[] = needsCategories ? categories! : [];
      if (kind === 'central_reporter') {
        if (granted.length === 0) throw new AccessRestoreIncompleteError();
        const declared = await currentDeclaredCategories(tx, organisationId, removal.subsidiaryId);
        if (granted.some((c) => !declared.includes(c))) throw new ReporterGrantReviewRequiredError();
        await lockReportedCategoriesForGrant(tx, granted.map((category) => ({ subsidiaryId: removal.subsidiaryId, category })));
        try {
          await tx.userSubsidiaryAccess.create({
            data: { userId: profileId, subsidiaryId: removal.subsidiaryId, organisationId, kind, role, categories: granted },
          });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') throw new ResourceNotFoundError('subsidiary_not_found');
          throw treeTriggerRefusal(err) ?? err;
        }
      } else {
        await createGrants(tx, profileId, organisationId, [{ subsidiaryId: removal.subsidiaryId, role, categories: granted }]);
      }
      await tx.membershipAccessRemoval.update({
        where: { id: removalId },
        data: { restoredAt: new Date(), restoredBy: admin.id },
      });
      await this.audit.record(
        admin,
        {
          action: 'restore',
          entity: 'subsidiary_access',
          entityId: profileId,
          diff: { removalId, subsidiaryId: removal.subsidiaryId, kind, role, categories: granted },
        },
        tx,
      );
      await syncDerivedRole(tx, this.audit, admin, profileId, organisationId);
    }));
  }

  /**
   * inc26-group-tree (design D5, ruling R6): a super_admin creating a child
   * company under one of its companies. Called by `SubsidiariesService.create`
   * inside its transaction BEFORE the node is written: takes the
   * organisation's administration lock and re-reads the actor, so a
   * super_admin whose grant on the parent was withdrawn a moment ago — or who
   * was demoted or disabled — creates nothing. A parent outside its grants
   * answers as an unknown company.
   */
  async lockChildCompanyCreator(tx: Prisma.TransactionClient, actor: RequestUser, parentId: string): Promise<void> {
    const organisationId = assertActorMay(actor, 'company.create_child');
    const admin = await lockAndReadActor(tx, actor, organisationId, 'company.create_child');
    if (admin.scope !== null && !admin.scope.has(parentId)) throw new ResourceNotFoundError('subsidiary_not_found');
  }

  /**
   * The same step's grant (D5): the super_admin who created child company
   * `subsidiaryId` is granted it, with its `subsidiary_access` audit row, in
   * the caller's transaction — so if the grant cannot be stored, the company
   * is not stored either. No other account gains access by the creation.
   */
  async grantChildCompanyCreator(tx: Prisma.TransactionClient, actor: RequestUser, subsidiaryId: string): Promise<void> {
    const organisationId = assertActorMay(actor, 'company.create_child');
    if (!can(actor.role, 'scope.granted')) return; // a masterkey reads the whole organisation already
    // The creator holds the new company as a super_admin, the role it created
    // it with (only a super_admin's membership holds `company.create_child`).
    const grant: AccessGrant = { subsidiaryId, role: 'super_admin', categories: [] };
    await createGrants(tx, actor.id, organisationId, [grant]);
    await this.audit.record(actor, grantCreatedRow(actor.id, grant), tx);
  }

  /**
   * LP4-01: creates an invited account — its profile (the Auth user's id
   * chosen here, so the database is written before Auth, K4), its company
   * roles and its invitation — in one audited transaction. Delivery (the Auth
   * user, the link, the email) follows outside it and is retried from the
   * invitation's state. The audit names the role, language and companies,
   * never the address or the name: the trail has no correction path (D20).
   *
   * phase3 (design D5): an address that already has an account in the
   * inviter's organisation gets the role added to that account — no account,
   * no invitation; the caller tells the person (`membership_added`). The same
   * role in a named company is `membership_exists`; another role there, or an
   * organisation-wide role, is `membership_role_conflict` naming it, replaced
   * only on a masterkey's confirmation (`replaceRole`) under the last-masterkey
   * rule. An address with an account in another organisation is refused as
   * before (`email_unavailable`, an `invite_refused` row, the hourly bound).
   *
   * phase3-follow-ups-group-a: a super_admin is answered `email_unavailable`
   * for an organisation-wide person too (D1), never told the role held; a
   * super_admin's invitation, and a confirmed replacement to a company role,
   * name a company or are a 400 before any lookup (D2).
   */
  async inviteMember(actor: RequestUser, input: InviteMember): Promise<InviteOutcome> {
    const organisationId = assertActorMay(actor, 'users.invite');
    if (!isUserRole(input.role)) throw new BadRequestException('Unknown role');
    if (!isLocale(input.language)) throw new BadRequestException('Unsupported language');
    assertMayInvite(actor.role, input.role);
    const email = normaliseEmail(input.email);
    if (can(input.role, 'scope.organisation') && (input.access ?? []).length > 0) throw new AccessRoleMismatchError();
    const companyRole = isCompanyRole(input.role) ? input.role : null;
    // Every named company takes the invited role (a row's own role is ignored).
    const access = companyRole ? normaliseAccess((input.access ?? []).map((g) => ({ ...g, role: companyRole })), () => undefined, companyRole) : [];
    assertInvitationNamesACompany(actor.role, input, companyRole, access);
    const subsidiaryIds = access.map((g) => g.subsidiaryId);
    const profileId = randomUUID();
    let outcome: InviteOutcome | 'refused';
    try {
      outcome = await this.prisma.$transaction(async (tx): Promise<InviteOutcome | 'refused'> => {
        const admin = await lockAndReadActor(tx, actor, organisationId, 'users.invite');
        // Re-checked on the role read under the lock.
        assertMayInvite(admin.role, input.role);
        assertInvitationNamesACompany(admin.role, input, companyRole, access);
        // The request's own companies first, so a refusal about them never
        // depends on whether some address exists. A super_admin names only
        // its own; any other answers as unknown.
        await assertSubsidiaries(tx, organisationId, subsidiaryIds, admin.scope);
        // Past its bound, the organisation learns nothing more about any
        // address, new or taken: refused before the lookup (`account-access`).
        await assertInviteRefusalBound(tx, organisationId);
        // Exact equality on the stored spelling (CHECK `profiles_email_normalised`),
        // never a pattern; the unique index catches the race between tenants.
        const taken = await tx.profile.findUnique({ where: { email }, select: { id: true } });
        if (taken) {
          const held = await tx.organisationMembership.findUnique({
            where: { profileId_organisationId: { profileId: taken.id, organisationId } },
            select: { removedAt: true },
          });
          // A member of this organisation (pending or accepted): the role is
          // added to that membership (design D5).
          if (held && !held.removedAt) return this.addMembership(tx, admin, organisationId, taken.id, input, companyRole, access);
          // A membership this organisation ended stays ended: answered as an
          // address that cannot be invited, audited and counted.
          if (held) {
            await this.recordInviteRefusal(tx, admin);
            return 'refused' as const;
          }
          // PR2 (account-access): an identity whose memberships are all
          // elsewhere is invited into THIS organisation — a pending membership
          // and a recipient-bound generation it accepts with its own
          // credentials. The inviter's answer is the one a new address gets:
          // nothing about the other memberships.
          return this.inviteExistingIdentity(tx, admin, organisationId, taken.id, email, input, access);
        }
        await markNextMembershipPending(tx);
        await tx.profile.create({
          data: {
            id: profileId,
            email,
            fullName: input.fullName.trim(),
            role: input.role,
            language: input.language,
            organisationId,
          },
        });
        await createGrants(tx, profileId, organisationId, access);
        const generation = await openGeneration(tx, {
          profileId,
          organisationId,
          recipientEmail: email,
          issuedBy: admin.id,
          audience: 'new_account',
          language: input.language,
          invitedName: input.fullName.trim(),
          origin: 'invitation',
        });
        await this.audit.record(
          admin,
          {
            action: 'invite',
            entity: 'invitation',
            entityId: profileId,
            // No audience: the inviting organisation reads this row, and whether the
            // address already had an account is not its to learn (security re-review).
            diff: { role: input.role, language: input.language, subsidiaryIds, generationId: generation.id },
          },
          tx,
        );
        for (const grant of access) {
          await this.audit.record(admin, grantCreatedRow(profileId, grant), tx);
        }
        return { kind: 'invited' as const, profileId, generationId: generation.id };
      });
    } catch (err) {
      const raced = accessTriggerRefusal(err);
      if (raced) throw raced;
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Another tenant took the address between the lookup and the insert:
        // the same refusal, audited in a transaction of its own. The lock was
        // released with the first transaction, so the bound is counted again
        // under it: another request of this organisation may have used the
        // last refusal meanwhile (Codex review).
        await this.prisma.$transaction(async (tx) => {
          const admin = await lockAndReadActor(tx, actor, organisationId, 'users.invite');
          await assertInviteRefusalBound(tx, organisationId);
          await this.recordInviteRefusal(tx, admin);
        });
        throw new EmailUnavailableError();
      }
      throw err;
    }
    if (outcome === 'refused') throw new EmailUnavailableError();
    return outcome;
  }

  /**
   * PR2: the invitation of an identity that holds no membership of
   * `organisationId` — its own organisations untouched and never named. A
   * pending membership with the invited role and companies, and one
   * `existing_identity` generation: accepting it needs the recipient signed in
   * with their own credentials and the link (no password is reset, no
   * account created). Until then it confers nothing (the guard reads accepted
   * memberships only; the approver rule likewise).
   */
  private async inviteExistingIdentity(
    tx: Prisma.TransactionClient,
    admin: AdminActor,
    organisationId: string,
    profileId: string,
    email: string,
    input: InviteMember,
    access: AccessGrant[],
  ): Promise<InviteOutcome> {
    await tx.organisationMembership.create({ data: { profileId, organisationId, role: input.role } });
    await createGrants(tx, profileId, organisationId, access);
    const generation = await openGeneration(tx, {
      profileId,
      organisationId,
      recipientEmail: email,
      issuedBy: admin.id,
      audience: 'existing_identity',
      language: input.language,
      // What this organisation shows until acceptance: its inviter's spelling.
      invitedName: input.fullName.trim(),
      origin: 'invitation',
    });
    await this.audit.record(
      admin,
      {
        action: 'invite',
        entity: 'invitation',
        entityId: profileId,
        diff: {
          role: input.role,
          language: input.language,
          subsidiaryIds: access.map((g) => g.subsidiaryId),
          generationId: generation.id,
        },
      },
      tx,
    );
    for (const grant of access) await this.audit.record(admin, grantCreatedRow(profileId, grant), tx);
    return { kind: 'invited', profileId, generationId: generation.id };
  }

  /**
   * The registered-address branch of an invitation (design D5), under the
   * caller's lock: `profileId` is a member of `organisationId`. Writes only
   * what changes; an identical role writes nothing (`membership_exists`).
   */
  private async addMembership(
    tx: Prisma.TransactionClient,
    admin: AdminActor,
    organisationId: string,
    profileId: string,
    input: InviteMember,
    companyRole: CompanyRole | null,
    access: AccessGrant[],
  ): Promise<InviteOutcome | 'refused'> {
    const target = await findMember(tx, organisationId, profileId);
    const mayReplace = can(admin.role, 'users.set_role');
    const confirm = (heldRole: string) => {
      if (!input.replaceRole || !mayReplace) throw new MembershipRoleConflictError(heldRole);
    };
    // An organisation-wide role asked for: the account's role is replaced
    // whole, as a role change is (its company rows withdrawn).
    if (companyRole === null) {
      if (target.role === input.role) throw new MembershipExistsError(input.role);
      confirm(target.role);
      await assertKeepsAMasterkey(tx, organisationId, target);
      if (profileId === admin.id) throw new OwnAccountError('role');
      await this.withdrawAllAccess(tx, admin, organisationId, target, input.role);
      return { kind: 'membership_added', profileId, subsidiaryIds: [], noticeIds: [] };
    }
    // A company role is added to an account with company roles; an account
    // with an organisation-wide role gives that up only on confirmation.
    if (can(target.role, 'scope.organisation')) {
      // D1: an inviter who may not replace roles (a super_admin) is answered
      // as for an address that cannot be invited — audited and counted toward
      // the bound like it — and never told the role held.
      if (!mayReplace) {
        await this.recordInviteRefusal(tx, admin);
        return 'refused';
      }
      confirm(target.role);
      await assertKeepsAMasterkey(tx, organisationId, target);
      if (profileId === admin.id) throw new OwnAccountError('role');
      await this.withdrawAllAccess(tx, admin, organisationId, target, companyRole);
    }
    const held = await tx.userSubsidiaryAccess.findMany({
      where: { userId: profileId, organisationId, kind: 'assigned', subsidiaryId: { in: access.map((g) => g.subsidiaryId) } },
      select: { subsidiaryId: true, role: true, categories: true },
    });
    const heldById = new Map(held.map((g) => [g.subsidiaryId, g]));
    const conflicting = access.filter((g) => heldById.has(g.subsidiaryId) && heldById.get(g.subsidiaryId)!.role !== g.role);
    if (conflicting.length) confirm(heldById.get(conflicting[0]!.subsidiaryId)!.role);
    const added = access.filter((g) => !heldById.has(g.subsidiaryId));
    if (!can(target.role, 'scope.organisation') && added.length === 0 && conflicting.length === 0) {
      throw new MembershipExistsError(companyRole);
    }
    await createGrants(tx, profileId, organisationId, added);
    for (const grant of added) await this.audit.record(admin, grantCreatedRow(profileId, grant), tx);
    for (const g of conflicting) {
      const before = heldById.get(g.subsidiaryId)!;
      await tx.userSubsidiaryAccess.update({
        where: { userId_subsidiaryId_kind: { userId: profileId, subsidiaryId: g.subsidiaryId, kind: 'assigned' } },
        data: { role: g.role, categories: g.categories },
      });
      await this.audit.record(
        admin,
        {
          action: 'update',
          entity: 'subsidiary_access',
          entityId: profileId,
          diff: {
            subsidiaryId: g.subsidiaryId,
            before: rowState({ role: before.role as CompanyRole, categories: sortedCategories(before.categories) }),
            after: rowState(g),
          },
        },
        tx,
      );
    }
    await syncDerivedRole(tx, this.audit, admin, profileId, organisationId);
    // The email owed for each company added or changed, written with the role
    // (transactional-email: the database first); the send follows the commit.
    const subsidiaryIds = [...added, ...conflicting].map((g) => g.subsidiaryId).sort();
    const noticeIds: string[] = [];
    for (const subsidiaryId of subsidiaryIds) {
      const notice = await tx.membershipNotice.create({
        data: { organisationId, profileId, subsidiaryIds: [subsidiaryId], role: companyRole },
        select: { id: true },
      });
      noticeIds.push(notice.id);
    }
    return { kind: 'membership_added', profileId, subsidiaryIds, noticeIds };
  }

  /**
   * Replaces an account's role whole: every access row withdrawn (each
   * audited), then the profile's role set (TA030 refuses an organisation-wide
   * role while a row is held), audited with the role before and after.
   */
  private async withdrawAllAccess(
    tx: Prisma.TransactionClient,
    admin: RequestUser,
    organisationId: string,
    target: { id: string; role: string },
    role: UserRole,
  ): Promise<void> {
    const rows = await tx.$queryRaw<{ subsidiaryId: string; kind: string; role: string; categories: string[] }[]>`
      DELETE FROM user_subsidiary_access
      WHERE user_id = ${target.id}::uuid AND organisation_id = ${organisationId}::uuid
      RETURNING subsidiary_id::text AS "subsidiaryId", kind, role::text AS role, categories`;
    rows.sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId) || x.kind.localeCompare(y.kind));
    for (const row of rows) {
      await this.audit.record(
        admin,
        {
          action: 'delete',
          entity: 'subsidiary_access',
          entityId: target.id,
          diff: { subsidiaryId: row.subsidiaryId, kind: row.kind, role: row.role, reason: `role changed from ${target.role} to ${role}` },
        },
        tx,
      );
    }
    if (target.role === role) return;
    await writeMembershipRole(tx, organisationId, target.id, role);
    await this.audit.record(
      admin,
      { action: 'update', entity: 'profile', entityId: target.id, diff: { before: { role: target.role }, after: { role } } },
      tx,
    );
  }

  /**
   * One `invite_refused` row for the inviting organisation — the reason, never
   * the address. These rows are the bound's state (`assertInviteRefusalBound`):
   * an audit writer that ever turns asynchronous would silently lift the bound.
   */
  private async recordInviteRefusal(tx: Prisma.TransactionClient, admin: RequestUser): Promise<void> {
    await this.audit.record(
      admin,
      { action: 'invite_refused', entity: 'invitation', entityId: null, diff: { reason: 'email_unavailable' } },
      tx,
    );
  }

  /**
   * Self-service registration: creates an organisation, its default
   * subsidiary (named by the company, so a facility can be added at once —
   * UAT round 2, K1), its first `masterkey`, that account's invitation and
   * the consent it gave — in one audited transaction, all or nothing. There is
   * no actor: the caller is the public registration endpoint, which has
   * already checked the registration code. Delivery follows outside, as for an
   * invitation. The audit rows name the defaults, role, language and notice
   * version — never the address, the name, the job title or the company (D20). An address that already has a
   * profile anywhere is refused (D17), the unique index catching a race.
   */
  async registerOrganisation(input: RegisterOrganisation): Promise<{ organisationId: string; profileId: string; generationId: string }> {
    if (!isLocale(input.language)) throw new BadRequestException('Unsupported language');
    const email = normaliseEmail(input.email);
    const profileId = randomUUID();
    let generationId = '';
    try {
      const organisationId = await this.prisma.$transaction(async (tx) => {
        if (!input.admittedEditions) await lockNoticeEditions(tx);
        const editions = input.admittedEditions ?? await currentNotices(tx);
        assertRegistrationNotices(editions, input);
        const taken = await tx.profile.findUnique({ where: { email }, select: { id: true } });
        if (taken) throw new EmailUnavailableError();
        const organisation = await tx.organisation.create({
          data: { legalName: input.companyName.trim(), ...REGISTRATION_ORGANISATION_DEFAULTS },
          select: { id: true },
        });
        await this.audit.recordSystem(
          {
            organisationId: organisation.id,
            action: 'create',
            entity: 'organisation',
            entityId: organisation.id,
            diff: { source: REGISTRATION_SOURCE, ...REGISTRATION_ORGANISATION_DEFAULTS },
          },
          tx,
        );
        await createDefaultSubsidiary(tx, this.audit, {
          organisationId: organisation.id,
          legalName: input.companyName.trim(),
          geographyCode: REGISTRATION_ORGANISATION_DEFAULTS.geographyCode,
          source: { source: REGISTRATION_SOURCE },
        });
        await markNextMembershipPending(tx);
        await tx.profile.create({
          data: {
            id: profileId,
            email,
            fullName: input.fullName.trim(),
            jobTitle: input.jobTitle.trim(),
            role: DbUserRole.masterkey,
            language: input.language,
            organisationId: organisation.id,
          },
        });
        const generation = await openGeneration(tx, {
          profileId,
          organisationId: organisation.id,
          recipientEmail: email,
          issuedBy: null,
          audience: 'new_account',
          language: input.language,
          origin: 'invitation',
        });
        generationId = generation.id;
        await this.audit.recordSystem(
          {
            organisationId: organisation.id,
            action: 'invite',
            entity: 'invitation',
            entityId: profileId,
            diff: { source: REGISTRATION_SOURCE, role: DbUserRole.masterkey, language: input.language, subsidiaryIds: [], generationId: generation.id },
          },
          tx,
        );
        if (editions.length === 0) {
          await tx.consent.create({
            data: { profileId, kind: REGISTRATION_CONSENT_KIND, textVersion: input.consentVersion, language: input.language },
          });
          await this.audit.recordSystem(
            {
              organisationId: organisation.id,
              action: 'create',
              entity: 'consent',
              entityId: profileId,
              diff: { source: REGISTRATION_SOURCE, kind: REGISTRATION_CONSENT_KIND, textVersion: input.consentVersion, language: input.language },
            },
            tx,
          );
        }
        for (const answer of input.notices ?? []) {
          await recordAcceptedEdition(tx, this.audit, { id: profileId, email, fullName: input.fullName,
            organisationId: organisation.id, role: 'masterkey', accessibleSubsidiaryIds: [] }, answer, editions.find(n => n.kind === answer.kind)!, { origin: answer.kind === 'kvkk_disclosure' });
        }
        return organisation.id;
      });
      return { organisationId, profileId, generationId };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new EmailUnavailableError();
      throw err;
    }
  }

  /**
   * Self-service registration, submitted again for an address whose invitation
   * is not accepted: re-opens that invitation for a fresh link — only a
   * registered account's (it holds a registration consent), enabled, in an
   * active organisation, only outside the cooldown since its last attempt, and
   * only while it has had fewer than `maxAttempts` deliveries — the address
   * may not be the submitter's, so the emails it can be sent are bounded.
   * One statement claims the cooldown, so two submissions at once re-send
   * once. False when nothing was re-opened; no actor, as above.
   */
  async reopenRegistration(rawProfileId: string, cooldownSeconds: number, maxAttempts: number): Promise<string | null> {
    const profileId = canonicalId(rawProfileId);
    return this.prisma.$transaction(async (tx) => {
      // PR2: the open generation of the registrant's own (home) membership,
      // not yet accepted; the delivery bound counts every generation's
      // attempts, so a resend does not reset it.
      const [target] = await tx.$queryRaw<{ organisationId: string; email: string; openId: string; language: string | null }[]>`
        SELECT m.organisation_id::text AS "organisationId", p.email, x.id::text AS "openId", x.language
          FROM profiles p
          JOIN organisation_memberships m ON m.profile_id = p.id AND m.organisation_id = p.organisation_id
          JOIN organisations o ON o.id = m.organisation_id
          JOIN invitation_issuances x ON x.open_key = p.id::text || ':' || m.organisation_id::text
         WHERE p.id = ${profileId}::uuid
           AND m.accepted_at IS NULL
           AND m.removed_at IS NULL
           AND x.issued_by IS NULL
           AND p.disabled_at IS NULL
           AND o.offboarded_at IS NULL
           AND EXISTS (SELECT 1 FROM consents c WHERE c.profile_id = p.id AND (c.kind = ${REGISTRATION_CONSENT_KIND} OR c.registration_origin))
           AND COALESCE(GREATEST(x.sent_at, x.last_attempt_at), x.issued_at) <= now() - make_interval(secs => ${cooldownSeconds})
           AND (SELECT COALESCE(sum(y.attempts), 0) FROM invitation_issuances y
                 WHERE y.profile_id = p.id AND y.organisation_id = m.organisation_id) < ${maxAttempts}
           FOR UPDATE OF x`;
      if (!target) return null;
      const generation = await reissue(tx, {
        profileId,
        organisationId: target.organisationId,
        recipientEmail: target.email,
        issuedBy: null,
        audience: 'new_account',
        language: target.language ?? 'en',
      });
      await this.audit.recordSystem(
        {
          organisationId: target.organisationId,
          action: 'invite',
          entity: 'invitation',
          entityId: profileId,
          diff: { source: REGISTRATION_SOURCE, resend: true, generationId: generation.id, supersedes: generation.supersededId },
        },
        tx,
      );
      return generation.id;
    });
  }

  /**
   * PR2 (items 19, 22): a new generation for a member of the actor's
   * organisation whose membership is not accepted — the open one (pending or
   * past its expiry) superseded, a cancelled one followed. A masterkey may
   * resend any; a super_admin only its own invitation, to a standard user it
   * administers (a grant in its companies). Refused once accepted
   * (`invitation_closed`) or while the identity is disabled. Answers the new
   * generation, which the caller delivers.
   */
  async resendInvitation(actor: RequestUser, rawProfileId: string): Promise<string> {
    const organisationId = assertActorMay(actor, 'users.invite');
    const profileId = canonicalId(rawProfileId);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.invite');
      const target = await findMember(tx, organisationId, profileId);
      const latest = await assertMayHandleInvitation(tx, admin, organisationId, target);
      if (target.acceptedAt) throw new InvitationClosedError();
      // An identity invited from another organisation is re-sent whatever
      // another organisation did to it, like its first delivery — its
      // acceptance is refused while it is disabled (security re-review).
      if (target.disabledAt && target.home) throw new UserDisabledError();
      const [{ email, language }] = await tx.$queryRaw<{ email: string; language: string }[]>`
        SELECT email, language FROM profiles WHERE id = ${profileId}::uuid`;
      const generation = await reissue(tx, {
        profileId,
        organisationId,
        recipientEmail: email,
        issuedBy: admin.id,
        audience: (latest?.audience ?? (target.home ? 'new_account' : 'existing_identity')) as 'new_account' | 'existing_identity',
        language: latest?.language ?? language,
        invitedName: latest?.invitedName ?? null,
      });
      await this.audit.record(
        admin,
        {
          action: 'invite',
          entity: 'invitation',
          entityId: profileId,
          diff: { resend: true, generationId: generation.id, supersedes: generation.supersededId },
        },
        tx,
      );
      return generation.id;
    });
    if (outcome === 'probe') {
      await this.refuseProbe(actor, organisationId, 'users.invite');
      throw new UserDisabledError();
    }
    return outcome;
  }

  /**
   * PR2 (security-rls review P2): an answer about an identity invited from
   * another organisation — disabled there, or holding an accepted membership
   * there — is counted toward the organisation's hourly invite refusal bound
   * (an `invite_refused` row, no address) before it is given, as the invite
   * route's own refusal is; past the bound it is 429.
   */
  private async refuseProbe(actor: RequestUser, organisationId: string, capability: Capability): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, capability);
      await assertInviteRefusalBound(tx, organisationId);
      await this.recordInviteRefusal(tx, admin);
    });
  }

  /**
   * PR2: cancels a member's open generation; its link stops working at once
   * and the membership stays pending, with no access, until a resend. The
   * resend rule's authority; nothing open is `invitation_closed`.
   */
  async cancelInvitation(actor: RequestUser, rawProfileId: string): Promise<void> {
    const organisationId = assertActorMay(actor, 'users.invite');
    const profileId = canonicalId(rawProfileId);
    await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.invite');
      const target = await findMember(tx, organisationId, profileId);
      await assertMayHandleInvitation(tx, admin, organisationId, target);
      if (target.acceptedAt) throw new InvitationClosedError();
      const open = await lockOpenGeneration(tx, profileId, organisationId);
      if (!open || !(await closeGeneration(tx, open.id, 'cancelled'))) throw new InvitationClosedError();
      await this.audit.record(
        admin,
        { action: 'cancel', entity: 'invitation', entityId: profileId, diff: { generationId: open.id } },
        tx,
      );
    });
  }

  /**
   * D19: disables a member of the actor's organisation — the guard refuses
   * them from their next request — and withdraws an invitation not yet
   * accepted. Flags Supabase Auth's ban as pending in the same transaction
   * (K4); the caller then applies it. Idempotent.
   */
  async disableMember(actor: RequestUser, rawProfileId: string): Promise<EnabledChange> {
    const organisationId = assertActorMay(actor, 'users.disable');
    const profileId = canonicalId(rawProfileId);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.disable');
      const target = await findMember(tx, organisationId, profileId);
      await assertKeepsAMasterkey(tx, organisationId, target);
      if (profileId === actor.id) throw new OwnAccountError('disable');
      // An identity invited from another organisation, not accepted here:
      // counted like an invite refusal (security-rls review P2) — before
      // anything about its state elsewhere is answered.
      if (!target.acceptedAt && !target.home) return 'probe' as const;
      if (target.disabledAt) return { changed: false };
      await assertBelongsNowhereElse(tx, profileId, organisationId);
      const now = new Date();
      await tx.profile.update({
        where: { id: profileId },
        // Every access token issued so far dies with this (the guard holds them
        // to `sessions_revoked_at`), and Auth has a new change to catch up with.
        data: { disabledAt: now, sessionsRevokedAt: now, authSyncPendingSince: now, authSyncGeneration: { increment: 1 } },
      });
      // This organisation's open generation is cancelled (PR2: the legacy
      // row is frozen); a re-enabled account is sent a new one by a resend.
      const open = await lockOpenGeneration(tx, profileId, organisationId);
      const revoked = open ? await closeGeneration(tx, open.id, 'cancelled') : false;
      await this.audit.record(
        admin,
        { action: 'disable', entity: 'profile', entityId: profileId, diff: { invitationRevoked: revoked } },
        tx,
      );
      // phase3-follow-ups-group-a (D8, item 11a): the person's central reporter
      // grant goes with the disabling, so each category it named opens again
      // for the company's own users; enabling gives nothing back. A removal
      // needs no category lock (only an addition closes a category). Records
      // the reporter entered keep their entry party.
      const grantRows = await tx.userSubsidiaryAccess.findMany({
        where: { userId: profileId, organisationId, kind: 'central_reporter' },
        select: { subsidiaryId: true, categories: true, role: true },
      });
      if (grantRows.length > 0) {
        grantRows.sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId));
        await tx.userSubsidiaryAccess.deleteMany({
          where: { userId: profileId, organisationId, kind: 'central_reporter', subsidiaryId: { in: grantRows.map((g) => g.subsidiaryId) } },
        });
        for (const g of grantRows) {
          const row = grantChangeRow(profileId, g.subsidiaryId, { role: g.role as CompanyRole, categories: sortedCategories(g.categories) }, null);
          await this.audit.record(admin, { ...row, diff: { ...row.diff, reason: 'account disabled' } }, tx);
        }
        await syncDerivedRole(tx, this.audit, admin, profileId, organisationId);
      }
      return { changed: true };
    });
    if (outcome === 'probe') {
      await this.refuseProbe(actor, organisationId, 'users.disable');
      throw new AccountInAnotherOrganisationError();
    }
    return outcome;
  }

  /** Re-enables a disabled member; Auth's unban is flagged pending (K4). Idempotent. */
  async enableMember(actor: RequestUser, rawProfileId: string): Promise<EnabledChange> {
    const organisationId = assertActorMay(actor, 'users.disable');
    const profileId = canonicalId(rawProfileId);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const admin = await lockAndReadActor(tx, actor, organisationId, 'users.disable');
      const target = await findMember(tx, organisationId, profileId);
      if (!target.acceptedAt && !target.home) return 'probe' as const;
      if (!target.disabledAt) return { changed: false };
      await assertBelongsNowhereElse(tx, profileId, organisationId);
      const now = new Date();
      await tx.profile.update({
        where: { id: profileId },
        // The boundary moves to the enable too: a session begun while the
        // account was disabled — through one Auth still honoured, before its
        // ban landed or because it failed — is refused like the older ones
        // (security re-review P2). No legitimate session outlives an enable:
        // its sync replaces the password and Auth ends every session.
        data: { disabledAt: null, sessionsRevokedAt: now, authSyncPendingSince: now, authSyncGeneration: { increment: 1 } },
      });
      await this.audit.record(admin, { action: 'enable', entity: 'profile', entityId: profileId }, tx);
      return { changed: true };
    });
    if (outcome === 'probe') {
      await this.refuseProbe(actor, organisationId, 'users.disable');
      throw new AccountInAnotherOrganisationError();
    }
    return outcome;
  }
}

/**
 * An id as the database spells it (lowercase). Postgres matches either case,
 * but this service compares ids as strings ("the actor's own account?") and
 * writes them into audit rows, so one spelling is used throughout — an
 * uppercase spelling of one's own id must not pass for another account's.
 */
function canonicalId(id: string): string {
  return id.toLowerCase();
}

/** Addresses compare without case or surrounding space; stored lower-case. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Every id a subsidiary of `organisationId` AND, for a scoped actor, one of
 * its own grants; any other — another tenant's, or a company of the
 * organisation the actor is not granted — is 404, as one that does not exist.
 */
async function assertSubsidiaries(
  tx: Prisma.TransactionClient,
  organisationId: string,
  ids: string[],
  scope: ReadonlySet<string> | null,
): Promise<void> {
  if (!ids.length) return;
  if (scope !== null && ids.some((id) => !scope.has(id))) throw new ResourceNotFoundError('subsidiary_not_found');
  const found = await tx.subsidiary.findMany({
    where: { id: { in: ids }, organisationId },
    select: { nodeType: true, control: true },
  });
  if (found.length !== ids.length) throw new ResourceNotFoundError('subsidiary_not_found');
  // No account is assigned to an associate or a sector group (inc26-group-tree,
  // INC-2.6 §6: never to an associate; design D6) — after the scope and tenant
  // checks, so a foreign id still answers as unknown. TA020 holds it for
  // every writer.
  if (found.some((node) => !holdsRecords(node))) throw subsidiaryNotAssignable();
}

/** A company role as the service handles it: canonical id, the role, a
 *  standard user's sorted unique categories (none for a super_admin). */
interface AccessGrant {
  subsidiaryId: string;
  role: CompanyRole;
  categories: Category[];
}

function sortedCategories(categories: readonly string[]): Category[] {
  return [...new Set(categories.filter(isCategory))].sort();
}

/**
 * Whether the assigned rows held match the rows a caller expected (PR2
 * review, P1): the same companies, each with the same role and the same
 * category set (order and repeats aside; a super_admin's row has none). An
 * expected list naming one company twice matches nothing.
 */
function sameAccessRows(
  held: readonly { subsidiaryId: string; role: string; categories: readonly string[] }[],
  expected: readonly ExpectedUserAccessRow[],
): boolean {
  const categoriesOf = (role: string, categories: readonly string[]) =>
    (role === 'super_admin' ? [] : [...new Set(categories)].sort());
  const want = new Map(expected.map((g) => [canonicalId(g.subsidiaryId), { role: g.role as string, categories: categoriesOf(g.role, g.categories) }]));
  if (want.size !== expected.length || want.size !== held.length) return false;
  return held.every((h) => {
    const w = want.get(canonicalId(h.subsidiaryId));
    return w !== undefined && w.role === h.role && sameList(w.categories, categoriesOf(h.role, h.categories));
  });
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** A company row's role and categories, as an audit row states them. */
function rowState(g: { role: CompanyRole; categories: readonly Category[] }) {
  return g.role === 'standard_user' ? { role: g.role, categories: [...g.categories] } : { role: g.role };
}

/**
 * The request's company roles: each company once, each role a company role,
 * each category one of `CATEGORIES` (400 otherwise), stored sorted and unique.
 * A row naming no role keeps the role held there (`heldRole`), else
 * `fallback`. Categories belong to a standard user's row only
 * (`access_role_mismatch`).
 */
function normaliseAccess(
  access: readonly UserAccessGrantDTO[] | undefined,
  heldRole: (subsidiaryId: string) => CompanyRole | undefined,
  fallback: CompanyRole = 'standard_user',
): AccessGrant[] {
  const list = access ?? [];
  const seen = new Set<string>();
  const out: AccessGrant[] = [];
  for (const grant of list) {
    const subsidiaryId = canonicalId(grant.subsidiaryId);
    if (seen.has(subsidiaryId)) throw new BadRequestException('Each company may appear once');
    seen.add(subsidiaryId);
    const role = grant.role ?? heldRole(subsidiaryId) ?? fallback;
    if (!isCompanyRole(role)) throw new AccessRoleMismatchError();
    const categories = grant.categories ?? [];
    if (categories.some((c) => !isCategory(c))) throw new BadRequestException('Unknown category');
    if (!can(role, 'scope.categories') && categories.length) throw new AccessRoleMismatchError();
    out.push({ subsidiaryId, role, categories: sortedCategories(categories) });
  }
  return out.sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId));
}

/** The audit row of a company role added: the company, the role, and a standard user's categories. */
function grantCreatedRow(profileId: string, grant: AccessGrant) {
  return {
    action: 'create' as const,
    entity: 'subsidiary_access' as const,
    entityId: profileId,
    diff: { subsidiaryId: grant.subsidiaryId, ...rowState(grant) },
  };
}

async function createGrants(
  tx: Prisma.TransactionClient,
  profileId: string,
  organisationId: string,
  grants: AccessGrant[],
): Promise<void> {
  if (!grants.length) return;
  try {
    await tx.userSubsidiaryAccess.createMany({
      data: grants.map(({ subsidiaryId, role, categories }) => ({ userId: profileId, subsidiaryId, organisationId, role, categories, kind: 'assigned' })),
    });
  } catch (err) {
    // A subsidiary deleted after the check above (its delete takes no lock here).
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    // Ticked associate after the check above: TA020 refused the row.
    throw treeTriggerRefusal(err) ?? accessTriggerRefusal(err) ?? err;
  }
}


/** A grant row's role and categories, before or after a grant change. */
interface GrantRowState {
  role: CompanyRole;
  categories: Category[];
}

/**
 * The grant request's input: each company once (400 otherwise), canonical
 * ids, each category one of `CATEGORIES`, stored sorted and unique. Companies
 * with no category are invalid input (§4.1: one category list per grant); no
 * company is a withdrawal, whatever the list.
 */
function normaliseGrant(input: CentralReporterGrantInput): { subsidiaryIds: string[]; categories: Category[]; role: CompanyRole } {
  if (!isCompanyRole(input.role)) throw new BadRequestException('A central reporter grant names the role super_admin or standard_user');
  const ids = (input.subsidiaryIds ?? []).map(canonicalId);
  if (new Set(ids).size !== ids.length) throw new BadRequestException('Each company may appear once');
  const raw = input.categories ?? [];
  if (raw.some((c) => !isCategory(c))) throw new BadRequestException('Unknown category');
  const categories = sortedCategories(raw);
  if (ids.length > 0 && categories.length === 0) throw new BadRequestException('A central reporter grant names at least one category');
  return { subsidiaryIds: [...ids].sort(), categories: ids.length > 0 ? categories : [], role: input.role };
}

/**
 * PR2: the categories a company declares in its organisation's current
 * boundary — the latest reporting year's open, else confirmed, version, read
 * under its header lock as the grant writer reads it. None when no version
 * exists (a grant then cannot be restored: the masterkey reviews a new one).
 */
async function currentDeclaredCategories(
  tx: Prisma.TransactionClient,
  organisationId: string,
  subsidiaryId: string,
): Promise<readonly Category[]> {
  const current = await tx.boundaryDeclaration.findFirst({
    where: { organisationId }, orderBy: { reportingYear: 'desc' },
    include: { cells: { where: { subsidiaryId } }, sources: { where: { subsidiaryId } } },
  });
  if (!current) return [];
  return INVENTORY_CATEGORIES.filter(category => declarationSelection(current, subsidiaryId, category) === 'included');
}

async function reviewedGrantRows(
  tx: Prisma.TransactionClient,
  organisationId: string,
  grant: ReturnType<typeof normaliseGrant>,
  preview: NonNullable<CentralReporterGrantInput['preview']>,
): Promise<Map<string, Category[]>> {
  // Cell writers take the same organisation admin lock before writing.
  const boundary = await tx.boundaryDeclaration.findUnique({
    where: { organisationId_reportingYear: { organisationId, reportingYear: preview.reportingYear } },
    include: { cells: { where: { subsidiaryId: { in: grant.subsidiaryIds } } }, sources: { where: { subsidiaryId: { in: grant.subsidiaryIds } } } },
  });
  if (!boundary) throw new ReporterGrantReviewRequiredError();
  const eligible = new Map<string, Category[]>();
  for (const id of grant.subsidiaryIds) {
    const declared: readonly Category[] = INVENTORY_CATEGORIES.filter(category => declarationSelection(boundary, id, category) === 'included');
    const categories = grant.categories.filter(category => declared.includes(category));
    if (categories.length) eligible.set(id, categories);
  }
  const checkedRows = (rows: typeof preview.eligibleRows) => {
    const result = new Map<string, Category[]>();
    for (const row of rows) {
      const id = canonicalId(row.subsidiaryId);
      const categories = sortedCategories(row.categories);
      if (result.has(id) || !categories.length || categories.some(c => !eligible.get(id)?.includes(c))) {
        throw new ReporterGrantReviewRequiredError();
      }
      result.set(id, categories);
    }
    return result;
  };
  const seen = checkedRows(preview.eligibleRows);
  if (seen.size !== eligible.size || [...eligible].some(([id, categories]) => !sameList(categories, seen.get(id) ?? []))) {
    throw new ReporterGrantReviewRequiredError();
  }
  return checkedRows(preview.selectedRows);
}

/** The audit row of one company of a grant changed: its kind, role and categories before and after, never an address or a name. */
function grantChangeRow(profileId: string, subsidiaryId: string, before: GrantRowState | null, after: GrantRowState | null) {
  const state = (s: GrantRowState) => ({ kind: 'central_reporter' as const, role: s.role, categories: s.categories });
  if (before === null && after !== null) {
    return { action: 'create' as const, entity: 'subsidiary_access' as const, entityId: profileId, diff: { subsidiaryId, ...state(after) } };
  }
  if (after === null && before !== null) {
    return { action: 'delete' as const, entity: 'subsidiary_access' as const, entityId: profileId, diff: { subsidiaryId, ...state(before) } };
  }
  return {
    action: 'update' as const,
    entity: 'subsidiary_access' as const,
    entityId: profileId,
    diff: { subsidiaryId, before: state(before!), after: state(after!) },
  };
}

/** A write's database refusals answered as the API's own: TA030's access row
 *  of an organisation-wide role. */
async function mapAccessRefusals<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    if (triggerRaise(err, ['55P03'])) throw new AccessChangedError();
    throw accessTriggerRefusal(err) ?? err;
  }
}

/**
 * A grant write waits for the steps that hold what it changes, and a bulk send
 * may hold it for longer than this transaction may last (Codex review round 3,
 * F28): the wait ends first, with the 409 of a change under way. For each
 * lock: short enough for the usual two, the organisation's administration
 * behind another such write and then the category. More in a row can still
 * reach the transaction's limit.
 */
const boundGrantWait = (tx: Prisma.TransactionClient) => tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;

// The first key of the two-int advisory-lock form, so these locks share no key
// with the lifecycle protocol's period locks ("TPLK") — "TADM".
const TENANT_ADMIN_LOCK_NAMESPACE = 0x5441444d;

export async function lockReviewAuthority(tx: Prisma.TransactionClient, organisationId: string) {
  // Masterkey fallback also depends on receiver staffing until the decision commits.
  // A decision already holds the subject. Avoid waiting behind an administrator
  // who needs that same subject while holding the tenant lock.
  const [lock] = await tx.$queryRaw<{ held: boolean }[]>`
    SELECT pg_try_advisory_xact_lock_shared(${TENANT_ADMIN_LOCK_NAMESPACE}::int4, ${tenantAdminLockKey(organisationId)}::int4) AS held`;
  if (!lock?.held) throw new AccessChangedError();
}

/** An organisation's advisory-lock key: 32 bits of a SHA-256 of its id. */
export function tenantAdminLockKey(organisationId: string): number {
  // Lowercased here too: every caller must reach the same key for one
  // organisation, whatever spelling of its id it holds (`architect` re-review).
  return createHash('sha256').update(organisationId.toLowerCase()).digest().readInt32BE(0);
}

/** The actor's organisation, when the actor's role holds `capability` at all. */
function assertActorMay(actor: RequestUser, capability: Capability): string {
  if (!actor.organisationId || !can(actor.role, capability)) {
    throw new ForbiddenException(REFUSAL[capability] ?? 'Your role may not manage accounts.');
  }
  return actor.organisationId;
}

const REFUSAL: Partial<Record<Capability, string>> = {
  'users.invite': 'Only a masterkey or a super_admin invites accounts.',
  'users.set_access': 'Only a masterkey or a super_admin sets access.',
  'users.set_role': 'Only a masterkey changes roles.',
  'users.disable': 'Only a masterkey disables or enables accounts.',
};

/**
 * Two request-shape refusals of an invitation (phase3-follow-ups-group-a, D2),
 * a plain 400 that depends on nothing about the address: a super_admin's
 * invitation names at least one company, and so does a confirmed replacement
 * to a company role. A masterkey's unconfirmed invitation may name none (the
 * central reporter assignment relies on it).
 */
function assertInvitationNamesACompany(
  inviterRole: UserRole,
  input: Pick<InviteMember, 'replaceRole'>,
  companyRole: CompanyRole | null,
  access: readonly AccessGrant[],
): void {
  if (access.length > 0) return;
  if (can(inviterRole, 'scope.granted')) throw new BadRequestException('An invitation by a super_admin names at least one company.');
  if (input.replaceRole && companyRole !== null) throw new BadRequestException('A confirmed role replacement names at least one company.');
}

/** A masterkey invites every role, a super_admin standard users only
 *  (design Decision 9; Phase 3, item 02). */
function assertMayInvite(actorRole: string, role: string): void {
  const allowed = isUserRole(actorRole) ? INVITABLE_ROLES[actorRole] : [];
  if (!(allowed as readonly string[]).includes(role)) {
    throw new ForbiddenException(`A ${actorRole} may not invite a ${role}.`);
  }
}

/**
 * The organisation keeps one active masterkey (Phase 3, item 02): `target`
 * leaving the role or being disabled is refused `last_masterkey` when it is an
 * active masterkey and no OTHER active masterkey remains. "Active" is the
 * approver rule's: not disabled, and the membership accepted. Called
 * under the tenant-admin lock, which every role write and disabling takes, so
 * two concurrent demotions are serialised and the second sees the first.
 */
async function assertKeepsAMasterkey(
  tx: Prisma.TransactionClient,
  organisationId: string,
  target: { id: string; role: string; disabledAt: Date | null; acceptedAt: Date | null },
): Promise<void> {
  // A pending masterkey keeps no organisation running: leaving changes nothing.
  if (target.role !== 'masterkey' || target.disabledAt || !target.acceptedAt) return;
  // phase3-round2-foundation: the organisation's own masterkey memberships —
  // a masterkey of another organisation keeps nobody's organisation running.
  const others = await tx.organisationMembership.count({
    where: {
      organisationId,
      profileId: { not: target.id },
      role: 'masterkey',
      removedAt: null,
      // PR2: an accepted membership of THIS organisation, an enabled identity.
      acceptedAt: { not: null },
      profile: { disabledAt: null },
    },
  });
  if (others === 0) throw new LastMasterkeyError();
}


/**
 * The organisation's administrative lock, held until the transaction ends.
 * Every change through this service takes it, and so does the operator's
 * offboarding (LP4-01), so an invitation or an enable cannot slip past an
 * offboarding that is disabling everyone.
 */
export async function lockTenantAdmin(tx: Prisma.TransactionClient, organisationId: string, actorId?: string): Promise<void> {
  if (actorId === undefined) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TENANT_ADMIN_LOCK_NAMESPACE}::int4, ${tenantAdminLockKey(organisationId)}::int4)`;
    return;
  }
  // phase3-round2-foundation: the same statement names the acting profile for
  // this transaction, which the trigger keeping a withdrawn access row
  // (`user_subsidiary_access_removed`) records as its remover.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TENANT_ADMIN_LOCK_NAMESPACE}::int4, ${tenantAdminLockKey(organisationId)}::int4), set_config('tonyai.actor_id', ${actorId}, true)`;
}

/** Refusals an organisation may meet within an hour before every invitation is refused (`account-access`). */
export const INVITE_REFUSALS_PER_HOUR = 5;

/**
 * The invite route answers whether an address has an account anywhere (D17),
 * and self-service registration makes a `masterkey` of anyone holding the
 * code. So an organisation's `invite_refused` rows of the last hour bound it:
 * at `INVITE_REFUSALS_PER_HOUR`, every invitation is refused 429 before the
 * address is looked up, until the oldest ages out. Counted on the database's
 * clock, which also stamps the rows; run under the tenant lock, so one
 * organisation's invitations cannot race past the bound.
 */
async function assertInviteRefusalBound(tx: Prisma.TransactionClient, organisationId: string): Promise<void> {
  // The database's clock — the one `created_at` defaults to — read without
  // naming the trail in raw SQL (the append-only guard forbids that).
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
  const { _count: refusals, _min: { createdAt: oldest } } = await tx.auditLog.aggregate({
    where: { organisationId, action: 'invite_refused', createdAt: { gt: new Date(now.getTime() - 3_600_000) } },
    _count: true,
    _min: { createdAt: true },
  });
  if (refusals >= INVITE_REFUSALS_PER_HOUR) {
    const retryAfter = oldest ? Math.max(1, Math.ceil((oldest.getTime() + 3_600_000 - now.getTime()) / 1000)) : 3600;
    throw new InviteRefusalsExhaustedError(retryAfter);
  }
}

/**
 * Serialises every administrative change within one organisation, then
 * re-reads the actor: the role the request was authenticated with may have
 * been withdrawn since.
 */
/** The actor as re-read under the lock, with its scope: null for the whole
 *  organisation (a masterkey), else its own same-organisation grants. */
interface AdminActor extends RequestUser {
  scope: ReadonlySet<string> | null;
}

/**
 * The organisation's administrative lock, then the actor as it stands now: its
 * role (holding `capability`) and, for a scoped role, its companies. A write
 * another module gates on a company grant re-checks it here, so a grant
 * withdrawn while the request waited no longer lets it through (the boundary
 * declarations; owner review of WP7, P2).
 */
export async function lockAndReadActor(
  tx: Prisma.TransactionClient,
  actor: RequestUser,
  organisationId: string,
  capability: Capability,
): Promise<AdminActor> {
  return lockAndReadSelectorActor(tx, actor, organisationId, capability);
}

export async function lockAndReadSelectorActor(
  tx: Prisma.TransactionClient, actor: RequestUser, organisationId: string, capability?: Capability,
): Promise<AdminActor> {
  await lockTenantAdmin(tx, organisationId, actor.id);
  const current = await tx.profile.findUnique({
    where: { id: actor.id },
    select: {
      disabledAt: true,
      subsidiaryAccess: { where: { organisationId }, select: { subsidiaryId: true, kind: true, role: true } },
      organisationMemberships: {
        where: { organisationId },
        select: { role: true, acceptedAt: true, removedAt: true, organisation: { select: { offboardedAt: true } } },
      },
    },
  });
  // phase3-round2-foundation: the actor's membership of THIS organisation —
  // its role there, never the profile's (the home membership's mirror).
  const membership = current?.organisationMemberships[0];
  // Disabled — or the organisation offboarded — since the guard admitted the
  // request (D19, K6): the same answer the guard gives, so the session ends
  // rather than acting once more.
  if (current?.disabledAt || membership?.organisation.offboardedAt) throw new AccountDisabledError();
  if (!current || !membership || !membership.acceptedAt || membership.removedAt) {
    throw new ForbiddenException((capability && REFUSAL[capability]) ?? 'Your role cannot perform this operation.');
  }
  const { role, scope } = actingRole({ role: membership.role, subsidiaryAccess: current.subsidiaryAccess }, actor.membership);
  if (!role || (capability && !can(role, capability))) {
    throw new ForbiddenException((capability && REFUSAL[capability]) ?? 'Your role cannot perform this operation.');
  }
  if (role === 'super_admin' && actor.membership?.kind === 'company') {
    const ids = await lockedSelectedBranch(tx, organisationId, actor.membership);
    // Moved out of the root's branch since the request was admitted: no
    // authority stands here any more, as when the assignment is withdrawn.
    if (!ids.length) throw new ForbiddenException((capability && REFUSAL[capability]) ?? 'Your role cannot perform this operation.');
    return { ...actor, role, scope: new Set(ids) };
  }
  return { ...actor, role, scope };
}

/**
 * The role and companies an actor acts with now (phase3 design D3), from its
 * rows as they stand: the organisation-wide role over the whole organisation;
 * the role of its row at the authority root of the selected company, in the
 * selected company only; under the central
 * reporter membership a standard user's, in the grant's companies. A role
 * withdrawn since the request was admitted acts with none, as does a request
 * under no membership (a person with no company row). An actor built
 * without a membership (only a test's hand-built user) acts with the
 * account's role over all its company rows.
 */
function actingRole(
  current: { role: UserRole; subsidiaryAccess: { subsidiaryId: string; kind: string; role: string }[] },
  membership: RequestUser['membership'],
): { role: UserRole | null; scope: ReadonlySet<string> | null } {
  if (can(current.role, 'scope.organisation')) return { role: current.role, scope: null };
  const rows = current.subsidiaryAccess;
  if (membership === undefined) {
    return { role: current.role, scope: new Set(rows.filter((r) => r.kind !== 'central_reporter').map((r) => r.subsidiaryId)) };
  }
  // No membership: no company row to act with, so no company power — never
  // the role left on the profile (owner review of phase3, P1).
  if (membership === null) return { role: null, scope: new Set() };
  if (membership.kind === 'company') {
    const row = rows.find((r) => r.kind !== 'central_reporter' && r.subsidiaryId === membership.authorityRootId);
    // Only a super admin's assignment reaches a company below it.
    const reaches = membership.authorityRootId === membership.subsidiaryId || row?.role === 'super_admin';
    return row && isCompanyRole(row.role) && reaches ? { role: row.role, scope: new Set([membership.subsidiaryId]) } : { role: null, scope: new Set() };
  }
  if (membership.kind === 'central_reporter') {
    const grant = rows.filter((r) => r.kind === 'central_reporter');
    return grant.length ? { role: 'standard_user', scope: new Set(grant.map((r) => r.subsidiaryId)) } : { role: null, scope: new Set() };
  }
  return { role: null, scope: new Set() };
}

/**
 * The membership role kept for a person with company roles
 * (phase3 design D1), written in the same transaction as every access write:
 * super_admin when any company row is one, else standard_user when the person
 * holds any company row, else the role their grant names, else unchanged (an
 * account with no access row keeps the role it was given). No rule reads it
 * for a company decision. An organisation-wide role is never touched here.
 * A change is audited like any role change.
 */
export async function syncDerivedRole(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  admin: RequestUser,
  profileId: string,
  organisationId: string,
): Promise<void> {
  // PR2: the membership of this organisation, whatever the person's home.
  const membership = await tx.organisationMembership.findUnique({
    where: { profileId_organisationId: { profileId, organisationId } },
    select: { role: true },
  });
  if (!membership || can(membership.role, 'scope.organisation')) return;
  const rows = await tx.userSubsidiaryAccess.findMany({ where: { userId: profileId, organisationId }, select: { kind: true, role: true } });
  const derived = derivedAccountRole(rows);
  if (derived === null || derived === membership.role) return;
  await writeMembershipRole(tx, organisationId, profileId, derived);
  await audit.record(
    admin,
    { action: 'update', entity: 'profile', entityId: profileId, diff: { before: { role: membership.role }, after: { role: derived }, reason: 'derived_from_company_roles' } },
    tx,
  );
}

/** The derived account role of a person's access rows, or null for none. */
export function derivedAccountRole(rows: readonly { kind: string; role: string }[]): CompanyRole | null {
  const company = rows.filter((r) => r.kind !== 'central_reporter');
  if (company.some((r) => r.role === 'super_admin')) return 'super_admin';
  if (company.length > 0) return 'standard_user';
  const grant = rows.find((r) => r.kind === 'central_reporter');
  return grant && isCompanyRole(grant.role) ? grant.role : null;
}

/**
 * phase3-round2-foundation: disabling or enabling an account is identity-wide
 * (every organisation, and Supabase Auth). One organisation's administrator
 * may do it only to a person who belongs to no other organisation now — an
 * accepted, standing membership elsewhere answers 409
 * `account_in_another_organisation` and nothing changes (a pending invitation
 * elsewhere confers nothing there, so it does not count). PR2 offers ending
 * this organisation's access instead, and the operator re-enables a shared
 * identity (`pnpm onboarding reenable`).
 */
async function assertBelongsNowhereElse(tx: Prisma.TransactionClient, profileId: string, organisationId: string): Promise<void> {
  // Locked FOR SHARE: a membership elsewhere ended or begun meanwhile commits
  // first and is seen, or waits for this transaction.
  const elsewhere = await tx.$queryRaw<{ organisationId: string }[]>`
    SELECT m.organisation_id::text AS "organisationId"
      FROM organisation_memberships m
      JOIN organisations o ON o.id = m.organisation_id
     WHERE m.profile_id = ${profileId}::uuid AND m.organisation_id <> ${organisationId}::uuid
       AND m.removed_at IS NULL AND m.accepted_at IS NOT NULL AND o.offboarded_at IS NULL
       FOR SHARE OF m`;
  if (elsewhere.length > 0) throw new AccountInAnotherOrganisationError();
}

/**
 * Who may resend or cancel a member's invitation (company-memberships: seven-day
 * invitations): a masterkey any; a super_admin only an invitation it issued,
 * to a standard user it administers — a grant in its companies, or none. A
 * member outside that authority answers as unknown. Answers the membership's
 * latest generation (its audience and language carry over to a resend).
 */
async function assertMayHandleInvitation(
  tx: Prisma.TransactionClient,
  admin: AdminActor,
  organisationId: string,
  target: Member,
): Promise<Awaited<ReturnType<typeof latestGeneration>>> {
  assertMayInvite(admin.role, target.role);
  const latest = await latestGeneration(tx, target.id, organisationId);
  if (admin.scope !== null) {
    const grants = await tx.userSubsidiaryAccess.findMany({
      where: { userId: target.id, organisationId, kind: 'assigned' },
      select: { subsidiaryId: true },
    });
    const administers = grants.length === 0 || grants.some((g) => admin.scope!.has(g.subsidiaryId));
    if (!administers || latest?.issuedBy !== admin.id) throw new ResourceNotFoundError('user_not_found');
  }
  return latest;
}

/** A member of `organisationId` as administration reads it: the membership's role and state there. */
export interface Member {
  id: string;
  /** The role of this organisation's membership — never the profile's mirror. */
  role: UserRole;
  /** Identity-wide. */
  disabledAt: Date | null;
  /** Null while this membership's invitation is pending. */
  acceptedAt: Date | null;
  /** Whether this organisation is the person's home (the profile mirrors its role). */
  home: boolean;
}

/**
 * A member of `organisationId` — whatever their home organisation (PR2: the
 * membership is the administrative key); any other id, another tenant's
 * included, and a membership that ended (an offboarding), is 404.
 *
 * The profile first, then the membership: a record write takes the author's
 * profile before its rows too (lockAuthorAccess), so an access change and a
 * record write never hold one row each of the other's (owner's second review
 * of WP8, P2). NO KEY: the key checks of rows that reference them (an access
 * row, a generation, a consent) still pass while they are held.
 */
export async function findMember(tx: Prisma.TransactionClient, organisationId: string, profileId: string): Promise<Member> {
  await tx.$executeRaw`
    SELECT 1 FROM profiles p
     WHERE p.id = ${profileId}::uuid
       AND EXISTS (SELECT 1 FROM organisation_memberships m
                    WHERE m.profile_id = p.id AND m.organisation_id = ${organisationId}::uuid AND m.removed_at IS NULL)
       FOR NO KEY UPDATE OF p`;
  const [member] = await tx.$queryRaw<{ id: string; role: string; disabledAt: Date | null; acceptedAt: Date | null; home: boolean }[]>`
    SELECT p.id::text AS id, m.role::text AS role, p.disabled_at AS "disabledAt", m.accepted_at AS "acceptedAt",
           (p.organisation_id IS NOT DISTINCT FROM m.organisation_id) AS home
      FROM profiles p
      JOIN organisation_memberships m ON m.profile_id = p.id AND m.organisation_id = ${organisationId}::uuid
     WHERE p.id = ${profileId}::uuid AND m.removed_at IS NULL
       FOR NO KEY UPDATE OF m`;
  if (!member) throw new ResourceNotFoundError('user_not_found');
  return { ...member, role: member.role as UserRole };
}

/**
 * The one application writer of a membership's role (PR2): the membership's
 * row; the `organisation_memberships_home_mirror` trigger carries a HOME
 * membership's role to `profiles.role` for its remaining readers.
 */
export async function writeMembershipRole(
  tx: Prisma.TransactionClient,
  organisationId: string,
  profileId: string,
  role: UserRole,
): Promise<void> {
  await tx.organisationMembership.update({
    where: { profileId_organisationId: { profileId, organisationId } },
    data: { role },
  });
}
