import { Prisma } from '@tonyai/db';
import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { AcceptInvitationResponse, InvitationAudience, InvitationOpenDTO, UserRole } from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { InvitationNoLongerValidError } from '../auth/access-errors';
import type { RequestUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { AuthAdminError, AuthAdminService } from './auth-admin.service';
import { errorBody } from '../common/api-error';
import { isBootstrapGeneration, closeGeneration, invitationDigest, isInvitationSecret, markMembershipAccepted, openKeyOf } from './invitation-issuances';

/**
 * phase3-round2-access-tree-and-upload (items 19, 22; design Decision 3):
 * the invitee's side of a generation.
 *
 *  - Opening a link (`open`, public) consumes nothing — an email preview or a
 *    second tab changes no state. It answers the audience the identity has
 *    NOW and, for a new account, a fresh short-lived Auth handoff (an Auth
 *    link's own lifetime, so extending an invitation's validity extends no
 *    Auth token).
 *  - Accepting (`accept`) binds the generation to the signed-in identity: the
 *    link's recipient, its membership still standing and not accepted, the
 *    organisation active, before its expiry on the database's clock — all
 *    re-checked under the generation's row lock, then the profile's and the
 *    membership's. Exactly that membership becomes accepted; any other
 *    organisation of the person is untouched. A retry of an accepted link by
 *    its recipient answers the same organisation and writes nothing.
 *  - A legacy (pre-PR2) invitation keeps its old path: the caller's Auth link
 *    signed them in, and `accept` without a token accepts the caller's legacy
 *    memberships — never one whose invitation is a PR2 generation.
 *
 * Every closed, expired, superseded, foreign or unknown link answers the same
 * 410 `invitation_no_longer_valid`.
 */
@Injectable()
export class InvitationAcceptanceService {
  private readonly logger = new Logger(InvitationAcceptanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authAdmin: AuthAdminService,
    private readonly audit: AuditService,
  ) {}

  async open(secret: unknown): Promise<InvitationOpenDTO> {
    if (!isInvitationSecret(secret)) throw new InvitationNoLongerValidError();
    const [g] = await this.prisma.$queryRaw<{
      profileId: string;
      bootstrap: boolean;
      detached: boolean;
      email: string;
      expiresAt: Date;
      legalName: string;
      tradingName: string | null;
    }[]>`
      SELECT x.profile_id::text AS "profileId", x.recipient_email AS email, x.expires_at AS "expiresAt",
             o.legal_name AS "legalName", o.trading_name AS "tradingName", p.organisation_id IS NULL AS detached,
             ${isBootstrapGeneration(Prisma.sql`x.id`)} AS bootstrap
        FROM invitation_issuances x
        JOIN organisation_memberships m ON m.profile_id = x.profile_id AND m.organisation_id = x.organisation_id
        JOIN organisations o ON o.id = x.organisation_id
        JOIN profiles p ON p.id = x.profile_id
       WHERE x.verifier_digest = ${invitationDigest(secret)}
         AND x.open_key IS NOT NULL AND x.expiry_basis = 'issuance' AND x.expires_at > now()
         AND m.accepted_at IS NULL AND m.removed_at IS NULL
         AND o.offboarded_at IS NULL AND o.archived_at IS NULL AND p.disabled_at IS NULL
         AND NOT (EXISTS (SELECT FROM public.platform_staff WHERE user_id = x.profile_id)
              AND ${isBootstrapGeneration(Prisma.sql`x.id`)})`;
    if (!g) throw new InvitationNoLongerValidError();
    // The audience is decided now, by the identity, never by what the
    // generation said when it was issued:
    //  - one that already holds an accepted membership signs in with its own
    //    credentials: a link never mints a session for an account in use
    //    (security-rls review P3-1);
    //  - one that holds none — created by another organisation's invitation
    //    that was cancelled or expired, never accepted anywhere — has no
    //    credentials it could sign in with, and a password reset refuses it
    //    (no accepted membership), so it is handed off like a new account
    //    (PR2 review, item 19). A pending membership confers nothing (the
    //    guard, `/me` and `tenant_principal()` read accepted ones only), and
    //    the other organisation's closed generation stays closed.
    const [{ inUse }] = await this.prisma.$queryRaw<{ inUse: boolean }[]>`
      SELECT EXISTS (SELECT FROM public.platform_staff WHERE user_id = ${g.profileId}::uuid)
          OR EXISTS (SELECT FROM public.organisation_memberships WHERE profile_id = ${g.profileId}::uuid AND accepted_at IS NOT NULL) AS "inUse"`;
    const identityHistory = !inUse && await this.prisma.auditLog.findFirst({
      where: { userId: g.profileId, OR: [{ entity: 'invitation', action: 'accept' }, { action: 'password_set' }] },
      select: { id: true },
    });
    // A detached account can predate the retained acceptance evidence.
    // Confirmed identities sign in or recover their own password.
    let audience: InvitationAudience;
    let handoff: InvitationOpenDTO['handoff'] = null;
    try {
      const existing = inUse || !!identityHistory || ((g.bootstrap || g.detached) && await this.authAdmin.hasVerifiedEmail(g.profileId, g.email));
      audience = existing ? 'existing_identity' : 'new_account';
      if (!existing) handoff = await this.authAdmin.handoffToken(g.profileId, g.email);
    } catch (error) {
      if (error instanceof AuthAdminError && error.code === 'activation_hold') throw new InvitationNoLongerValidError();
      this.logger.warn(`Invitation identity provider unavailable: ${(error as Error).name}`);
      throw new ServiceUnavailableException('Sign-in is unavailable right now. Try again in a few minutes.');
    }
    return {
      audience,
      organisationName: g.tradingName || g.legalName,
      email: g.email,
      expiresAt: g.expiresAt.toISOString(),
      handoff,
    };
  }

  async accept(user: RequestUser, secret: unknown): Promise<AcceptInvitationResponse> {
    if (secret === undefined || secret === null || secret === '') return this.acceptLegacy(user);
    if (!isInvitationSecret(secret)) throw new InvitationNoLongerValidError();
    const digest = invitationDigest(secret);
    return this.prisma.$transaction(async (tx) => {
      // Which membership the link names, unlocked: another identity's link is
      // answered as no link at all.
      const [named] = await tx.$queryRaw<{ profileId: string; organisationId: string }[]>`
        SELECT profile_id::text AS "profileId", organisation_id::text AS "organisationId"
          FROM invitation_issuances WHERE verifier_digest = ${digest}`;
      if (!named || named.profileId !== user.id) throw new InvitationNoLongerValidError();
      // Every access write's order — the profile, the membership, then the
      // generation (as a resend or a cancel takes them) — so the two never
      // deadlock (security-rls review P3-2).
      await tx.$executeRaw`SELECT 1 FROM profiles WHERE id = ${user.id}::uuid FOR UPDATE`;
      const [m] = await tx.$queryRaw<{ role: string; accepted: boolean; standing: boolean; archived: boolean; disabled: boolean }[]>`
        SELECT m.role::text AS role, (m.accepted_at IS NOT NULL) AS accepted,
               (m.removed_at IS NULL AND o.offboarded_at IS NULL) AS standing,
               (p.disabled_at IS NOT NULL) AS disabled, (o.archived_at IS NOT NULL) AS archived
          FROM organisation_memberships m
          JOIN organisations o ON o.id = m.organisation_id
          JOIN profiles p ON p.id = m.profile_id
         WHERE m.profile_id = ${user.id}::uuid AND m.organisation_id = ${named.organisationId}::uuid
           FOR NO KEY UPDATE OF m`;
      const [g] = await tx.$queryRaw<{ id: string; profileId: string; organisationId: string; open: boolean; live: boolean; used: boolean }[]>`
        SELECT id::text AS id, profile_id::text AS "profileId", organisation_id::text AS "organisationId",
               (open_key IS NOT NULL) AS open,
               (expiry_basis = 'issuance' AND expires_at > now()) AS live,
               (used_at IS NOT NULL) AS used
          FROM invitation_issuances
         WHERE verifier_digest = ${digest}
           FOR UPDATE`;
      if (!g || g.profileId !== user.id || g.organisationId !== named.organisationId) throw new InvitationNoLongerValidError();
      if (!m || m.disabled || !m.standing) throw new InvitationNoLongerValidError();
      if (!m.accepted && await tx.platformStaff.findUnique({ where: { userId: user.id }, select: { userId: true } })) {
        const [origin] = await tx.$queryRaw<{ bootstrap: boolean }[]>`SELECT ${isBootstrapGeneration(Prisma.sql`${g.id}::uuid`)} AS bootstrap`;
        if (origin?.bootstrap) throw new InvitationNoLongerValidError();
      }
      // The same link accepted before: the same answer, nothing written.
      if (g.used && m.accepted) return { organisationId: g.organisationId };
      if (!g.open || !g.live || m.accepted) throw new InvitationNoLongerValidError();
      if (m.archived) throw new ConflictException(errorBody('organisation_archived', 'This organisation is archived.'));
      await closeGeneration(tx, g.id, 'used');
      await markMembershipAccepted(tx, user.id, g.organisationId);
      await this.audit.record(
        { ...user, organisationId: g.organisationId, role: m.role as UserRole },
        { action: 'accept', entity: 'invitation', entityId: user.id, diff: { generationId: g.id } },
        tx,
      );
      return { organisationId: g.organisationId };
    });
  }

  /**
   * The previous revision's acceptance, for invitations issued before PR2
   * only: the caller signed in through a legacy Auth link (an invitation or a
   * reset), and each of their memberships that is not accepted, still
   * standing, whose generations are all legacy AND whose legacy generation is
   * still open is accepted — that generation used. A cancelled one (an
   * administrator's cancel, or a disable) is never accepted this way: an
   * administrator resends instead (security-rls review P1-2).
   */
  private async acceptLegacy(user: RequestUser): Promise<AcceptInvitationResponse> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM profiles WHERE id = ${user.id}::uuid FOR NO KEY UPDATE`;
      const rows = await tx.$queryRaw<{ organisationId: string; role: string; email: string; disabled: boolean; archived: boolean }[]>`
        SELECT m.organisation_id::text AS "organisationId", m.role::text AS role, p.email,
               (p.disabled_at IS NOT NULL) AS disabled, (o.archived_at IS NOT NULL) AS archived
          FROM organisation_memberships m
          JOIN organisations o ON o.id = m.organisation_id
          JOIN profiles p ON p.id = m.profile_id
         WHERE m.profile_id = ${user.id}::uuid
           AND m.accepted_at IS NULL AND m.removed_at IS NULL AND o.offboarded_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM invitation_issuances x
                            WHERE x.profile_id = m.profile_id AND x.organisation_id = m.organisation_id
                              AND x.expiry_basis = 'issuance')
           AND EXISTS (SELECT 1 FROM invitation_issuances x
                        WHERE x.open_key = m.profile_id::text || ':' || m.organisation_id::text AND x.expiry_basis = 'auth_link')
         ORDER BY m.organisation_id
           FOR SHARE OF o FOR NO KEY UPDATE OF m`;
      const accepted: string[] = [];
      for (const row of rows) {
        if (row.disabled || row.archived) continue;
        const [open] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM invitation_issuances WHERE open_key = ${openKeyOf(user.id, row.organisationId)} FOR UPDATE`;
        if (!open || !(await closeGeneration(tx, open.id, 'used'))) continue;
        if (!(await markMembershipAccepted(tx, user.id, row.organisationId))) continue;
        await this.audit.record(
          { ...user, organisationId: row.organisationId, role: row.role as UserRole },
          { action: 'accept', entity: 'invitation', entityId: user.id, diff: { legacy: true } },
          tx,
        );
        accepted.push(row.organisationId);
      }
      return { organisationId: accepted.length === 1 ? accepted[0]! : null };
    });
  }
}
