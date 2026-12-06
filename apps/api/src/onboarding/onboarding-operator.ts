import { randomUUID } from 'node:crypto';
import { type Prisma, type PrismaClient, UserRole } from '@tonyai/db';
import type { Locale } from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { lockTenantAdmin, normaliseEmail } from '../auth/access-admin.service';
import { liveRouteOf } from '../activity-records/record-approver';
import { createDefaultSubsidiary } from '../subsidiaries/default-subsidiary';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuthSyncService } from '../users/auth-sync.service';
import type { DeliveryOutcome, InvitationDeliveryService } from '../users/invitation-delivery.service';
import {
  closeGeneration,
  lockOpenGeneration,
  markNextMembershipPending,
  openGeneration,
  reissue,
} from '../users/invitation-issuances';

/** Cancels a membership's open generation; whether one was open. */
async function cancelOpenGeneration(tx: Prisma.TransactionClient, profileId: string, organisationId: string): Promise<boolean> {
  const open = await lockOpenGeneration(tx, profileId, organisationId);
  return open ? closeGeneration(tx, open.id, 'cancelled') : false;
}

/** What a provisioning reports when it creates no subsidiary. */
const NO_SUBSIDIARY = Object.freeze({ id: null, created: false });

/** A refusal the operator must act on (wrong address, wrong organisation…). */
export class OperatorRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorRefusal';
  }
}

export interface NewOrganisation {
  legalName: string;
  tradingName?: string;
  country: string;
  geographyCode: string;
  reportingCurrency: string;
  sector?: string;
}

export interface ProvisionInput {
  /** An existing organisation to add a first administrator to; else `organisation` is created. */
  organisationId?: string;
  organisation?: NewOrganisation;
  adminEmail: string;
  adminName: string;
  language: Locale;
}

export interface ProvisionReport {
  applied: boolean;
  organisation: { id: string | null; created: boolean };
  /** The default subsidiary a new organisation is born with (UAT round 2,
   *  K1) — in a dry run, whether --apply would create it. Never for an
   *  existing organisation. */
  subsidiary: { id: string | null; created: boolean };
  /** `invitation` as found before this run. */
  admin: { id: string | null; created: boolean; invitation: 'pending' | 'sent' | 'accepted' | 'revoked' | 'none' | 'new' };
  /** A sent, unaccepted invitation re-opened and sent again with a fresh link
   *  — in a dry run, one that `--apply` would re-send (voiding the link in the
   *  administrator's inbox). */
  resent: boolean;
  delivery: DeliveryOutcome | null;
}

export interface OffboardReport {
  applied: boolean;
  organisationId: string;
  offboardedAt: string | null;
  disabled: number;
  /** phase3-round2-foundation: members who also belong to another organisation —
   *  their membership here ends and their grants here are withdrawn; their
   *  account stays enabled for the other organisations. */
  membershipsEnded: number;
  invitationsRevoked: number;
  authPending: string[];
}

export interface ReconcileReport {
  applied: boolean;
  authPending: string[];
  authApplied: string[];
  undeliveredInvitations: { profileId: string; organisationId: string | null; step: string | null; code: string | null; attempts: number }[];
}

/** How far a submit's audit row may lie from the attempt's `submittedAt` (either side). */
const SUBMIT_ROW_WINDOW_MS = 60_000;

/**
 * Whether a `submit` row's diff can be the attempt numbered `submissionCount`:
 * a diff naming its submission must name this one. A diff without the number
 * (written before WP5) cannot tell two close attempts apart, so it proves the
 * attempt only when there is no other to confuse it with — the item's first
 * submission (`submissionCount` 1), or the item's only `submit` row in total
 * (`submitRows`, counted by the caller when it needs it). Otherwise the item
 * stays unresolved (PR2 review, S11).
 */
export function provesAttempt(diff: unknown, submissionCount: number, submitRows?: number): boolean {
  const named = diff && typeof diff === 'object' && !Array.isArray(diff) ? (diff as Record<string, unknown>).submission : undefined;
  if (named !== undefined && named !== null) return named === submissionCount;
  return submissionCount === 1 || submitRows === 1;
}

/** Whether a `submit` row's diff names its attempt (`submission`, every submit since WP5). */
function namesAttempt(diff: unknown): boolean {
  if (!diff || typeof diff !== 'object' || Array.isArray(diff)) return false;
  const named = (diff as Record<string, unknown>).submission;
  return named !== undefined && named !== null;
}

/** PR2 (task 4.3): one legacy pending item of the reconciliation. */
export interface RoutingItem {
  subject: 'record' | 'package';
  id: string;
  subsidiaryId: string;
  submissionCount: number;
  /** The queue proven for it; null while unresolved. */
  queue: string | null;
  reason: string | null;
  /**
   * Why it stays unassigned: `no_submission_record` (no submit row proves THIS
   * attempt: none within a minute of its submission, the nearest one names
   * another attempt, or it names none and the item has more than one
   * submission), `staffing_changed`, `changed_meanwhile`.
   */
  unresolved: string | null;
}

/** PR2 (task 4.3): the routing reconciliation's report — tenant-scoped, counts apart. */
export interface RoutingReport {
  applied: boolean;
  organisationId: string;
  /** Pending items whose current attempt has no stored route (legacy). */
  legacy: number;
  /** Of those, the ones whose route is proven (written with --apply). */
  resolved: number;
  unresolved: number;
  /** Written by this run (0 on a dry run, and on a repeat). */
  written: number;
  items: RoutingItem[];
}

/** PR2 (task 1.5): the operator's re-enable of a disabled shared identity. */
export interface ReenableReport {
  applied: boolean;
  profileId: string;
  /** Accepted, standing memberships of active organisations the identity returns to. */
  eligibleMemberships: number;
  /** Whether this run enabled it (false: already enabled, or a dry run). */
  changed: boolean;
  /** Auth's unban still to catch up (`reconcile` retries it). */
  authPending: boolean;
}

/**
 * The operator's side of D18 and K6 (`pnpm onboarding …`): provisioning an
 * organisation and its first administrator, offboarding one, and retrying
 * Supabase Auth steps left pending. Runs on the OWNER's connection
 * (`DIRECT_URL`) — the runtime role may neither create an organisation nor
 * mark one offboarded — and audits each change with a null `userId` and the
 * operator in the diff. Every command is idempotent: a re-run completes what
 * a failed one left half done, and changes nothing that is already right.
 */
export class OnboardingOperator {
  private readonly audit: AuditService;

  constructor(
    private readonly db: PrismaClient,
    private readonly operator: string,
    private readonly delivery: InvitationDeliveryService,
    private readonly authSync: AuthSyncService,
  ) {
    this.audit = new AuditService(db as unknown as PrismaService);
  }

  /**
   * The guards on `organisations` and on records admit the tables' owner by
   * `session_user` (LP4-01 PR A) — a login that SET ROLEs to it would be
   * refused half-way, so the run refuses before it starts ("LP4-01
   * follow-ups" (5)). After a restore under another owner this fails closed.
   */
  async assertOwner(): Promise<void> {
    // Every table in `public` — the operator writes several, and the guards
    // sit on others it reaches (a profile's grants, an organisation's tree).
    const rows = await this.db.$queryRaw<{ relname: string; owner: string; login: string; acting: string }[]>`
      SELECT c.relname::text AS relname, pg_catalog.pg_get_userbyid(c.relowner)::text AS owner,
             session_user::text AS login, current_user::text AS acting
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       ORDER BY c.relname`;
    if (!rows.some((r) => r.relname === 'invitations')) {
      throw new OperatorRefusal('The onboarding tables are missing — is every migration applied?');
    }
    for (const row of rows) {
      if (row.login !== row.owner || row.acting !== row.owner) {
        throw new OperatorRefusal(
          `Connect as the tables' owner: public.${row.relname} belongs to ${row.owner}, this login is ${row.login}` +
            (row.acting !== row.login ? ` acting as ${row.acting}` : '') +
            ' (DIRECT_URL, not the runtime role and not a SET ROLE).',
        );
      }
    }
  }

  private operatorDiff(source: string, extra: Record<string, unknown> = {}) {
    return { ...extra, operator: this.operator, source: `onboarding:${source}` };
  }

  async provision(input: ProvisionInput, apply: boolean): Promise<ProvisionReport> {
    await this.assertOwner();
    const email = normaliseEmail(input.adminEmail);
    const existing = await this.db.profile.findUnique({
      where: { email },
      select: { id: true, organisationId: true, organisation: { select: { legalName: true } } },
    });

    if (existing) {
      // A re-run, or an address already in use (PR2: decided on the membership
      // of the organisation named — the home one when it is named by its
      // legal name, as before; never another organisation's).
      const orgId = input.organisationId
        ?? (input.organisation && existing.organisation?.legalName === input.organisation.legalName ? existing.organisationId : null);
      const membership = orgId
        ? await this.db.organisationMembership.findUnique({
            where: { profileId_organisationId: { profileId: existing.id, organisationId: orgId } },
            select: {
              role: true,
              acceptedAt: true,
              removedAt: true,
              organisation: { select: { offboardedAt: true } },
              invitationIssuances: {
                orderBy: [{ issuedAt: 'desc' }, { createdAt: 'desc' }],
                take: 1,
                select: { id: true, openKey: true, sentAt: true, cancelledAt: true, expiryBasis: true },
              },
            },
          })
        : null;
      if (!orgId || !membership || membership.removedAt) {
        throw new OperatorRefusal('That address already has an account and no membership of that organisation; invite it from the organisation\'s Users screen.');
      }
      if (membership.organisation.offboardedAt) throw new OperatorRefusal('That organisation is offboarded.');
      if (membership.role !== UserRole.masterkey) {
        throw new OperatorRefusal(`That address already holds the role ${membership.role} in the organisation; its masterkey changes roles in the app.`);
      }
      const latest = membership.invitationIssuances[0];
      const invitation: ProvisionReport['admin']['invitation'] = membership.acceptedAt
        ? 'accepted'
        : !latest ? 'none' : latest.cancelledAt ? 'revoked' : latest.openKey === null ? 'revoked' : latest.sentAt ? 'sent' : 'pending';
      // A sent invitation not yet accepted is sent again — its link may have
      // expired, and the first administrator has nobody else to ask (the
      // email tells them to ask TonyAI). Pending: the last delivery did not
      // finish (a legacy one is replaced by a generation of its own, which
      // alone has an application link). Accepted, revoked or none: nothing.
      const resend = invitation === 'sent' || (invitation === 'pending' && latest?.expiryBasis !== 'issuance');
      if (!apply || (invitation !== 'pending' && !resend)) {
        return { applied: apply, organisation: { id: orgId, created: false }, subsidiary: NO_SUBSIDIARY, admin: { id: existing.id, created: false, invitation }, resent: !apply && resend, delivery: null };
      }
      let generationId = latest!.id;
      if (resend) {
        const reissued = await this.db.$transaction(async (tx) => {
          await lockTenantAdmin(tx, orgId);
          const open = await lockOpenGeneration(tx, existing.id, orgId);
          if (!open) return null; // accepted or cancelled in the meantime
          const g = await reissue(tx, {
            profileId: existing.id,
            organisationId: orgId,
            recipientEmail: email,
            issuedBy: null,
            audience: 'new_account',
            language: input.language,
          });
          await this.audit.recordSystem(
            {
              organisationId: orgId,
              action: 'invite',
              entity: 'invitation',
              entityId: existing.id,
              diff: this.operatorDiff('provision', { resend: true, before: { status: invitation }, generationId: g.id, supersedes: g.supersededId }),
            },
            tx,
          );
          return g.id;
        });
        // Nothing re-opened: report that, and send nothing.
        if (!reissued) {
          return { applied: true, organisation: { id: orgId, created: false }, subsidiary: NO_SUBSIDIARY, admin: { id: existing.id, created: false, invitation }, resent: false, delivery: null };
        }
        generationId = reissued;
      }
      const delivery = await this.delivery.deliver(this.db, generationId);
      return { applied: true, organisation: { id: orgId, created: false }, subsidiary: NO_SUBSIDIARY, admin: { id: existing.id, created: false, invitation }, resent: resend, delivery };
    }

    let organisationId = input.organisationId ?? null;
    if (organisationId) {
      const org = await this.db.organisation.findUnique({ where: { id: organisationId }, select: { offboardedAt: true } });
      if (!org) throw new OperatorRefusal('No organisation has that id.');
      if (org.offboardedAt) throw new OperatorRefusal('That organisation is offboarded.');
    } else if (!input.organisation) {
      throw new OperatorRefusal('Name the organisation to create, or --organisation-id of an existing one.');
    }
    if (!apply) {
      return {
        applied: false,
        organisation: { id: organisationId, created: !organisationId },
        subsidiary: { id: null, created: !organisationId },
        admin: { id: null, created: true, invitation: 'new' },
        resent: false,
        delivery: null,
      };
    }

    const profileId = randomUUID();
    const createOrganisation = !organisationId;
    let subsidiaryId: string | null = null;
    let generationId = '';
    organisationId = await this.db.$transaction(async (tx) => {
      let orgId = organisationId;
      if (orgId) {
        // An existing organisation: the tenant administrators' lock, as
        // offboarding takes it, and its state read again under it — an
        // offboarding that commits after the check above is seen here, so no
        // enabled administrator is ever added to an offboarded organisation.
        await lockTenantAdmin(tx, orgId);
        const now = await tx.organisation.findUniqueOrThrow({ where: { id: orgId }, select: { offboardedAt: true } });
        if (now.offboardedAt) throw new OperatorRefusal('That organisation is offboarded.');
      } else {
        const o = input.organisation!;
        const created = await tx.organisation.create({
          data: {
            legalName: o.legalName,
            tradingName: o.tradingName ?? null,
            country: o.country,
            geographyCode: o.geographyCode,
            reportingCurrency: o.reportingCurrency,
            sector: o.sector ?? null,
          },
          select: { id: true },
        });
        orgId = created.id;
        await this.audit.recordSystem(
          {
            organisationId: orgId,
            action: 'create',
            entity: 'organisation',
            entityId: orgId,
            diff: this.operatorDiff('provision', { country: o.country, geographyCode: o.geographyCode, reportingCurrency: o.reportingCurrency }),
          },
          tx,
        );
        // K1: the company itself as its one subsidiary, so its administrator can
        // add a facility at once. Only for an organisation created here — an
        // existing one (--organisation-id) keeps the subsidiaries it has.
        ({ id: subsidiaryId } = await createDefaultSubsidiary(tx, this.audit, {
          organisationId: orgId,
          legalName: o.legalName,
          tradingName: o.tradingName ?? null,
          sector: o.sector ?? null,
          geographyCode: o.geographyCode,
          source: this.operatorDiff('provision'),
        }));
      }
      await markNextMembershipPending(tx);
      await tx.profile.create({
        data: { id: profileId, email, fullName: input.adminName.trim(), role: UserRole.masterkey, language: input.language, organisationId: orgId },
      });
      const g = await openGeneration(tx, {
        profileId,
        organisationId: orgId,
        recipientEmail: email,
        issuedBy: null,
        audience: 'new_account',
        language: input.language,
        origin: 'invitation',
      });
      generationId = g.id;
      await this.audit.recordSystem(
        {
          organisationId: orgId,
          action: 'invite',
          entity: 'invitation',
          entityId: profileId,
          diff: this.operatorDiff('provision', { role: UserRole.masterkey, language: input.language, subsidiaryIds: [], generationId: g.id }),
        },
        tx,
      );
      return orgId;
    });
    const delivery = await this.delivery.deliver(this.db, generationId);
    return {
      applied: true,
      organisation: { id: organisationId, created: createOrganisation },
      subsidiary: { id: subsidiaryId, created: subsidiaryId !== null },
      admin: { id: profileId, created: true, invitation: 'new' },
      resent: false,
      delivery,
    };
  }

  async offboard(organisationId: string, apply: boolean): Promise<OffboardReport> {
    await this.assertOwner();
    const org = await this.db.organisation.findUnique({ where: { id: organisationId }, select: { offboardedAt: true } });
    if (!org) throw new OperatorRefusal('No organisation has that id.');
    const plan = await this.offboardPlan(this.db, organisationId);
    if (!apply) {
      const pending = await this.pendingIn(organisationId);
      return {
        applied: false,
        organisationId,
        offboardedAt: org.offboardedAt?.toISOString() ?? null,
        disabled: plan.disable.length,
        membershipsEnded: plan.end.length,
        invitationsRevoked: 0,
        authPending: pending,
      };
    }
    const { offboardedAt, revoked, disabled, ended } = await this.db.$transaction(async (tx) => {
      // The tenant administrators' lock: an invitation or an enable that is in
      // flight finishes first, and none starts until this commits — so no
      // member is left enabled (and unbanned) in an offboarded organisation.
      await lockTenantAdmin(tx, organisationId);
      const now = new Date();
      let at = (await tx.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { offboardedAt: true } })).offboardedAt;
      if (!at) {
        // Conditional: two operators at once record one offboarding.
        const { count } = await tx.organisation.updateMany({ where: { id: organisationId, offboardedAt: null }, data: { offboardedAt: now } });
        if (count === 1) {
          at = now;
          await this.audit.recordSystem(
            { organisationId, action: 'offboard', entity: 'organisation', entityId: organisationId, diff: this.operatorDiff('offboard') },
            tx,
          );
        }
      }
      // phase3-round2-foundation: each member decided under its profile's lock,
      // in id order, after this organisation is marked offboarded — so two
      // offboardings of two organisations a person shares are serialised on
      // that person, and the second sees the first's ending (committed) and
      // disables the account instead of ending a membership again.
      await tx.$queryRaw`
        SELECT p.id FROM profiles p
         WHERE p.id IN (SELECT m.profile_id FROM organisation_memberships m WHERE m.organisation_id = ${organisationId}::uuid)
         ORDER BY p.id FOR NO KEY UPDATE`;
      const { disable: enabled, end } = await this.offboardPlan(tx, organisationId);
      // phase3-round2-foundation: a member who also belongs to another
      // organisation keeps their account there — only this membership ends,
      // with its grants here withdrawn (each one audited and kept for a
      // restore); a repeat finds it ended and does nothing.
      let invitationsRevoked = 0;
      for (const id of end) {
        const { count } = await tx.organisationMembership.updateMany({
          where: { profileId: id, organisationId, removedAt: null },
          data: { removedAt: now },
        });
        if (count === 0) continue;
        // PR2: this membership's open generation stops working with it.
        const revokedHere = await cancelOpenGeneration(tx, id, organisationId);
        if (revokedHere) invitationsRevoked += 1;
        const withdrawn = await tx.$queryRaw<Array<{ subsidiaryId: string; kind: string; role: string; categories: string[] }>>`
          DELETE FROM user_subsidiary_access
          WHERE user_id = ${id}::uuid AND organisation_id = ${organisationId}::uuid
          RETURNING subsidiary_id::text AS "subsidiaryId", kind, role::text AS role, categories`;
        withdrawn.sort((x, y) => x.subsidiaryId.localeCompare(y.subsidiaryId) || x.kind.localeCompare(y.kind));
        await this.audit.recordSystem(
          { organisationId, action: 'update', entity: 'profile', entityId: id, diff: this.operatorDiff('offboard', { membershipEnded: true, invitationRevoked: revokedHere }) },
          tx,
        );
        for (const g of withdrawn) {
          await this.audit.recordSystem(
            {
              organisationId,
              action: 'delete',
              entity: 'subsidiary_access',
              entityId: id,
              diff: this.operatorDiff('offboard', { subsidiaryId: g.subsidiaryId, kind: g.kind, role: g.role, categories: [...g.categories].sort() }),
            },
            tx,
          );
        }
      }
      for (const id of enabled) {
        const { count } = await tx.profile.updateMany({
          where: { id, disabledAt: null },
          data: { disabledAt: now, sessionsRevokedAt: now, authSyncPendingSince: now, authSyncGeneration: { increment: 1 } },
        });
        if (count === 0) continue;
        const revoked = await cancelOpenGeneration(tx, id, organisationId);
        if (revoked) invitationsRevoked += 1;
        await this.audit.recordSystem(
          {
            organisationId,
            action: 'disable',
            entity: 'profile',
            entityId: id,
            diff: this.operatorDiff('offboard', { invitationRevoked: revoked }),
          },
          tx,
        );
      }
      return { offboardedAt: at, revoked: invitationsRevoked, disabled: enabled.length, ended: end.length };
    });
    for (const id of await this.pendingIn(organisationId)) await this.authSync.apply(this.db, id);
    return {
      applied: true,
      organisationId,
      offboardedAt: offboardedAt?.toISOString() ?? null,
      disabled,
      membershipsEnded: ended,
      invitationsRevoked: revoked,
      authPending: await this.pendingIn(organisationId),
    };
  }

  /**
   * Who an offboarding disables and whose membership it only ends
   * (phase3-round2-foundation): every enabled member of the organisation —
   * by membership, so one whose home is elsewhere is found too — is disabled
   * unless they hold an active membership of another organisation, which is
   * then the only thing that ends here.
   */
  private async offboardPlan(db: Pick<Prisma.TransactionClient, 'organisationMembership'>, organisationId: string): Promise<{ disable: string[]; end: string[] }> {
    const members = await db.organisationMembership.findMany({
      where: { organisationId, removedAt: null },
      select: {
        profileId: true,
        profile: {
          select: {
            disabledAt: true,
            organisationMemberships: {
              // PR2: an accepted membership elsewhere — a pending invitation
              // confers nothing there, so it keeps no account enabled.
              where: { organisationId: { not: organisationId }, removedAt: null, acceptedAt: { not: null }, organisation: { offboardedAt: null } },
              select: { organisationId: true },
            },
          },
        },
      },
      orderBy: { profileId: 'asc' },
    });
    const end = members.filter((m) => m.profile.organisationMemberships.length > 0).map((m) => m.profileId);
    const disable = members.filter((m) => m.profile.organisationMemberships.length === 0 && !m.profile.disabledAt).map((m) => m.profileId);
    return { disable, end };
  }

  async reconcile(organisationId: string | undefined, apply: boolean): Promise<ReconcileReport> {
    await this.assertOwner();
    const before = await this.pendingIn(organisationId);
    const authApplied: string[] = [];
    if (apply) {
      for (const id of before) if (await this.authSync.apply(this.db, id)) authApplied.push(id);
    }
    // PR2: open generations never delivered, per membership.
    const undelivered = await this.db.invitationIssuance.findMany({
      where: {
        openKey: { not: null },
        sentAt: null,
        membership: { acceptedAt: null, removedAt: null, ...(organisationId ? { organisationId } : {}) },
      },
      select: { profileId: true, organisationId: true, lastErrorStep: true, lastErrorCode: true, attempts: true },
      orderBy: [{ organisationId: 'asc' }, { profileId: 'asc' }],
    });
    return {
      applied: apply,
      authPending: apply ? await this.pendingIn(organisationId) : before,
      authApplied,
      // Re-sending is an administrator's act (the users screen) — listed here,
      // not sent: an operator run must not mail a tenant's people unasked.
      undeliveredInvitations: undelivered.map((i) => ({
        profileId: i.profileId,
        organisationId: i.organisationId,
        step: i.lastErrorStep,
        code: i.lastErrorCode,
        attempts: i.attempts,
      })),
    };
  }

  /**
   * PR2 (design Decision 2, task 1.5): re-enables a disabled identity —
   * identity-wide, which no organisation's administrator may do for a person
   * who belongs to another live organisation (`account_in_another_organisation`).
   * Only into what still stands: at least one accepted membership that was
   * not ended, of an organisation not offboarded, counted under the profile's
   * lock (an offboarding takes it per member). Nothing withdrawn comes back —
   * no membership is reopened and no grant restored; a tenant administrator
   * restores a grant in their own organisation. One identity event, in no
   * organisation's trail; a retry after an Auth failure changes nothing and
   * retries the unban.
   */
  async reenable(rawProfileId: string, apply: boolean): Promise<ReenableReport> {
    await this.assertOwner();
    const profileId = rawProfileId.toLowerCase();
    const eligibleOf = (db: Pick<Prisma.TransactionClient, 'organisationMembership'>) => db.organisationMembership.count({
      where: { profileId, removedAt: null, acceptedAt: { not: null }, organisation: { offboardedAt: null } },
    });
    const profile = await this.db.profile.findUnique({ where: { id: profileId }, select: { disabledAt: true } });
    if (!profile) throw new OperatorRefusal('No account has that id.');
    const eligible = await eligibleOf(this.db);
    if (eligible === 0) {
      throw new OperatorRefusal('That account holds no accepted membership of an active organisation: there is nothing to re-enable it into.');
    }
    if (!apply) {
      return { applied: false, profileId, eligibleMemberships: eligible, changed: false, authPending: false };
    }
    const changed = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM profiles WHERE id = ${profileId}::uuid FOR NO KEY UPDATE`;
      const memberships = await eligibleOf(tx);
      if (memberships === 0) throw new OperatorRefusal('That account holds no accepted membership of an active organisation: there is nothing to re-enable it into.');
      const now = new Date();
      const { count } = await tx.profile.updateMany({
        where: { id: profileId, disabledAt: { not: null } },
        // As a tenant's enable does: every session from before is refused,
        // and Auth's unban (with its password rotation) is flagged.
        data: { disabledAt: null, sessionsRevokedAt: now, authSyncPendingSince: now, authSyncGeneration: { increment: 1 } },
      });
      if (count === 0) return false;
      await this.audit.recordSystem(
        { organisationId: null, action: 'enable', entity: 'profile', entityId: profileId, diff: this.operatorDiff('reenable', { memberships }) },
        tx,
      );
      return true;
    });
    // Also when nothing changed: a flag an earlier failed call left retries.
    await this.authSync.apply(this.db, profileId);
    const after = await this.db.profile.findUnique({ where: { id: profileId }, select: { authSyncPendingSince: true } });
    return { applied: true, profileId, eligibleMemberships: eligible, changed, authPending: after?.authSyncPendingSince != null };
  }

  /**
   * PR2 (item 27, task 4.3): legacy pending submissions — records and fuel
   * packages submitted before the foundation, whose current attempt has no
   * stored route — previewed, and with --apply given the route the live rule
   * gives now ONLY where nothing that decides it has changed since the
   * submission: the submission's own audit row names who submitted and when,
   * and no row of the organisation's trail about a role, an access row, an
   * invitation or a disabling (and no kept withdrawal of the company) is later
   * than it. Anything else stays unassigned on its existing review path and
   * is reported as unresolved. A package's pending records take the package's
   * route. Decided items are never touched; a repeat writes nothing again.
   * Each assignment written is audited (`reconcile`, no actor, the operator).
   */
  async routing(organisationId: string, apply: boolean): Promise<RoutingReport> {
    await this.assertOwner();
    const org = await this.db.organisation.findUnique({ where: { id: organisationId }, select: { id: true } });
    if (!org) throw new OperatorRefusal('No organisation has that id.');
    const legacy = await this.legacyPending(this.db, organisationId);
    const items: RoutingItem[] = [];
    for (const item of legacy) items.push({ ...item, ...(await this.routeProof(this.db, organisationId, item)) });
    let written = 0;
    if (apply) {
      for (const item of items) {
        if (!item.queue) continue;
        const wrote = await this.db.$transaction(async (tx) => {
          await lockTenantAdmin(tx, organisationId);
          // Re-read under the item's lock: still pending, the same attempt, still unassigned, still proven.
          const [now] = item.subject === 'record'
            ? await tx.$queryRaw<{ status: string; submissionCount: number; createdBy: string | null; submittedAt: Date | null }[]>`
                SELECT status::text AS status, submission_count AS "submissionCount", created_by::text AS "createdBy", submitted_at AS "submittedAt"
                  FROM activity_records WHERE id = ${item.id}::uuid FOR UPDATE`
            : await tx.$queryRaw<{ status: string; submissionCount: number; createdBy: string | null; submittedAt: Date | null }[]>`
                SELECT status::text AS status, submission_count AS "submissionCount", created_by::text AS "createdBy", submitted_at AS "submittedAt"
                  FROM fuel_batches WHERE id = ${item.id}::uuid FOR UPDATE`;
          if (!now || !['submitted', 'under_review'].includes(now.status) || now.submissionCount !== item.submissionCount || !now.submittedAt) return false;
          const key = item.subject === 'record' ? { activityRecordId: item.id } : { fuelBatchId: item.id };
          if (await tx.reviewAssignment.findFirst({ where: { ...key, submissionCount: item.submissionCount }, select: { id: true } })) return false;
          const proof = await this.routeProof(tx, organisationId, { ...item, createdBy: now.createdBy, submittedAt: now.submittedAt });
          if (!proof.queue || !proof.submittedBy) return false;
          const created = await tx.reviewAssignment.create({
            data: {
              organisationId, subsidiaryId: item.subsidiaryId, subject: item.subject, ...key,
              submissionCount: item.submissionCount, submittedAt: now.submittedAt, submittedBy: proof.submittedBy,
              queue: proof.queue, reason: proof.reason!,
            },
            select: { id: true },
          });
          if (item.subject === 'package') {
            const records = await tx.activityRecord.findMany({
              where: { fuelBatchId: item.id, status: { in: ['submitted', 'under_review'] } },
              select: { id: true, subsidiaryId: true, submissionCount: true, submittedAt: true },
            });
            for (const r of records) {
              const held = await tx.reviewAssignment.findFirst({ where: { activityRecordId: r.id, submissionCount: r.submissionCount }, select: { id: true } });
              if (held) continue;
              await tx.reviewAssignment.create({
                data: {
                  organisationId, subsidiaryId: r.subsidiaryId, subject: 'record', activityRecordId: r.id, packageAssignmentId: created.id,
                  submissionCount: r.submissionCount, submittedAt: r.submittedAt ?? now.submittedAt, submittedBy: proof.submittedBy,
                  queue: proof.queue, reason: proof.reason!,
                },
              });
            }
          }
          await this.audit.recordSystem(
            {
              organisationId,
              action: 'reconcile',
              entity: 'review_assignment',
              entityId: item.id,
              diff: this.operatorDiff('routing', { subject: item.subject, submissionCount: item.submissionCount, queue: proof.queue, reason: proof.reason, assignmentId: created.id }),
            },
            tx,
          );
          return true;
        });
        if (wrote) written += 1;
      }
    }
    const resolved = items.filter((i) => i.queue).length;
    return { applied: apply, organisationId, legacy: items.length, resolved, unresolved: items.length - resolved, written, items };
  }

  /** The organisation's pending items whose current attempt has no stored route (a package's own records excluded: they follow it). */
  private async legacyPending(db: Pick<Prisma.TransactionClient, '$queryRaw'>, organisationId: string) {
    const rows = await db.$queryRaw<{ subject: 'record' | 'package'; id: string; subsidiaryId: string; submissionCount: number; createdBy: string | null; submittedAt: Date | null }[]>`
      SELECT 'record' AS subject, r.id::text AS id, r.subsidiary_id::text AS "subsidiaryId", r.submission_count AS "submissionCount",
             r.created_by::text AS "createdBy", r.submitted_at AS "submittedAt"
        FROM activity_records r JOIN subsidiaries s ON s.id = r.subsidiary_id
       WHERE s.organisation_id = ${organisationId}::uuid AND r.status IN ('submitted', 'under_review') AND r.fuel_batch_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM review_assignments a WHERE a.activity_record_id = r.id AND a.submission_count = r.submission_count)
      UNION ALL
      SELECT 'package', b.id::text, b.subsidiary_id::text, b.submission_count, b.created_by::text, b.submitted_at
        FROM fuel_batches b
       WHERE b.organisation_id = ${organisationId}::uuid AND b.status IN ('submitted', 'under_review')
         AND NOT EXISTS (SELECT 1 FROM review_assignments a WHERE a.fuel_batch_id = b.id AND a.submission_count = b.submission_count)
       ORDER BY 1, 2`;
    return rows;
  }

  /**
   * Whether an item's route is proven: who submitted it, and that nothing
   * deciding the route changed since. The submission is the CURRENT attempt's
   * own `submit` row (PR2 review, S11): written within a minute either side of
   * the attempt's `submittedAt`, and — where its diff carries the attempt's
   * number (`submission`, written on every submit since WP5) — naming this
   * attempt; an unnumbered row proves only a first attempt or the item's only
   * submit row. An earlier attempt's row never proves the current one. A bulk
   * submit's batch row (`bulk_submit`, no entity) proves nothing: each record
   * it moved wrote its own `submit` row.
   */
  private async routeProof(
    db: Prisma.TransactionClient | PrismaClient,
    organisationId: string,
    item: { subject: 'record' | 'package'; id: string; subsidiaryId: string; submissionCount: number; createdBy: string | null; submittedAt: Date | null },
  ): Promise<Pick<RoutingItem, 'queue' | 'reason' | 'unresolved'> & { submittedBy?: string }> {
    if (!item.submittedAt) return { queue: null, reason: null, unresolved: 'no_submission_record' };
    const tx = db as Prisma.TransactionClient;
    const submission = await tx.auditLog.findFirst({
      where: {
        organisationId,
        entity: item.subject === 'record' ? 'activity_record' : 'fuel_batch',
        entityId: item.id,
        action: 'submit',
        createdAt: {
          gte: new Date(item.submittedAt.getTime() - SUBMIT_ROW_WINDOW_MS),
          lte: new Date(item.submittedAt.getTime() + SUBMIT_ROW_WINDOW_MS),
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { userId: true, diff: true },
    });
    // An unnumbered (pre-WP5) row of a later attempt: is it the item's only submit row?
    const submitRows = submission && !namesAttempt(submission.diff) && item.submissionCount !== 1
      ? await tx.auditLog.count({
          where: { organisationId, entity: item.subject === 'record' ? 'activity_record' : 'fuel_batch', entityId: item.id, action: 'submit' },
        })
      : undefined;
    if (!submission?.userId || !provesAttempt(submission.diff, item.submissionCount, submitRows)) {
      return { queue: null, reason: null, unresolved: 'no_submission_record' };
    }
    const members = (await tx.organisationMembership.findMany({ where: { organisationId }, select: { profileId: true } })).map((m) => m.profileId);
    const changed = await tx.auditLog.count({
      where: {
        createdAt: { gt: item.submittedAt },
        OR: [
          {
            organisationId,
            OR: [
              { entity: { in: ['profile', 'subsidiary_access', 'invitation'] } },
              { action: { in: ['disable', 'enable', 'offboard', 'restore'] } },
            ],
          },
          // An identity event of one of its members (an operator's re-enable,
          // recorded in no organisation's trail: security-rls review P3-3).
          { organisationId: null, entity: 'profile', entityId: { in: members } },
        ],
      },
    });
    const withdrawn = await tx.membershipAccessRemoval.count({
      where: { organisationId, removedAt: { gt: item.submittedAt }, OR: [{ subsidiaryId: item.subsidiaryId }, ...(item.createdBy ? [{ profileId: item.createdBy }] : [])] },
    });
    if (changed > 0 || withdrawn > 0) return { queue: null, reason: null, unresolved: 'staffing_changed' };
    const route = await liveRouteOf(tx, organisationId, item);
    return { ...route, unresolved: null, submittedBy: submission.userId };
  }

  private async pendingIn(organisationId: string | undefined): Promise<string[]> {
    // phase3-round2-foundation: the organisation's members are its memberships
    // not ended — the home one included (every home has its membership), and
    // never the home field alone: a person whose home membership ended is no
    // longer the home organisation's, and their later Auth work is the other
    // organisation's. A member disabled by an offboarding keeps the membership.
    const rows = await this.db.profile.findMany({
      where: {
        authSyncPendingSince: { not: null },
        ...(organisationId ? { organisationMemberships: { some: { organisationId, removedAt: null } } } : {}),
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => r.id);
  }
}
