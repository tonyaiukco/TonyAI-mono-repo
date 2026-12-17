import { isBootstrapGeneration } from './invitation-issuances';
import { Injectable, Logger } from '@nestjs/common';
import { DEFAULT_LOCALE, isLocale } from '@tonyai/shared-types';
import { Prisma } from '@tonyai/db';
import { AuditService } from '../audit/audit.service';
import { normaliseEmail, REGISTRATION_CONSENT_KIND } from '../auth/access-admin.service';
import { RuntimeLimits } from '../common/runtime-limits';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthAdminService } from './auth-admin.service';

function pendingBootstrapMembership(email: string): Prisma.OrganisationMembershipWhereInput {
  return {
    role: 'masterkey', acceptedAt: null, removedAt: null, organisation: { archivedAt: null, offboardedAt: null },
    AND: [{ invitationIssuances: { some: { isBootstrap: true } } },
      { invitationIssuances: { some: { recipientEmail: email, openKey: { not: null }, expiresAt: { gt: new Date() } } } }],
  };
}

/** The durable per-address cooldown (decision S5): one link per five minutes. */
export const RESET_COOLDOWN_SECONDS = 300;
/** Reset jobs one API instance runs at once. */
export const RESET_WORKERS = 4;
/** Requests one API instance holds waiting for a worker; past it they are dropped. */
export const RESET_QUEUE_MAX = 1_000;

/**
 * The public "forgot password" endpoint's work (K5, D16). The response is the
 * same 202 for every address, and it leaves before any of this runs — so
 * neither its body nor its timing says whether an account exists. Then, for
 * an enabled account of an active organisation outside its cooldown: one
 * audited claim of the cooldown, a fresh recovery link, and the email in the
 * account's own language — greeting the account by name, except a
 * self-registered account not yet accepted, whose name is whatever the public
 * form was given. Unknown, disabled or cooling-down addresses get nothing.
 *
 * Capacity never shows in the answer (Codex review, finding 4): requests wait
 * in a bounded queue for a fixed set of workers, and one past the queue's
 * bound is dropped and logged — still a 202. A refusal that depended on how
 * long the work ahead took would tell an outsider whether the accounts behind
 * it exist. Only the per-client-address quota, which knows nothing of
 * accounts, answers 429. A running job is tracked by `RuntimeLimits`, so a
 * shutdown waits for it; queued ones are dropped once it starts.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);
  private readonly queue: string[] = [];
  private workers = 0;

  /** `limits` is the application's one `RuntimeLimits` (RuntimeLimitsModule), whose
   *  quota maps and shutdown settling every request shares — never a second copy. */
  constructor(
    private readonly prisma: PrismaService,
    private readonly authAdmin: AuthAdminService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly limits: RuntimeLimits,
  ) {}

  /** Admits the request (429 past the per-client-address quota) and queues it. */
  async request(clientIp: string, email: string): Promise<void> {
    // Requests per minute one client address may make (decision S6; LIMIT_DEFAULTS since LP4-05 PR C).
    await this.limits.quota(`auth-email:ip:${clientIp}`, this.limits.config.AUTH_EMAIL_PER_IP_PER_MINUTE);
    if (this.queue.length >= RESET_QUEUE_MAX) {
      // Still a 202: whether the queue is full depends on the accounts ahead.
      this.logger.warn('Password reset dropped: the queue is full');
      return;
    }
    this.queue.push(email);
    this.pump();
  }

  /** Starts workers up to the fixed number; each drains the queue after the response has left. */
  private pump(): void {
    while (this.workers < RESET_WORKERS && this.queue.length > 0) {
      this.workers += 1;
      const release = this.limits.acquire('auth-email:jobs', RESET_WORKERS);
      setImmediate(() => {
        void this.drain().finally(() => {
          this.workers -= 1;
          release();
          // A request can arrive after this drain found the queue empty but
          // before it got here — `pump()` then saw every worker still busy and
          // started none. Look again now that a worker is free (Codex
          // re-review, finding 3).
          this.pump();
        });
      });
    }
  }

  private async drain(): Promise<void> {
    for (let email = this.queue.shift(); email !== undefined; email = this.queue.shift()) {
      if (this.limits.stopping) {
        this.logger.warn(`Password reset dropped at shutdown (${this.queue.length + 1} queued)`);
        this.queue.length = 0;
        return;
      }
      await this.run(email).catch((error: unknown) => this.logger.error(`Password reset job failed: ${(error as Error).name}`));
    }
  }

  /** The job itself; exported for the integration suite, which awaits it. */
  async run(rawEmail: string): Promise<'sent' | 'skipped' | 'failed'> {
    const email = normaliseEmail(rawEmail);
    let profile = await this.prisma.profile.findFirst({
      where: {
        // Exact equality on the stored spelling — never a pattern a caller's
        // `%` or `_` could widen to someone else's account.
        email,
        disabledAt: null,
        // PR2 (task 1.6): any eligible membership, whatever the home's state —
        // a standing membership of an active organisation, accepted or still
        // on an open legacy invitation (whose reset link accepts it, as
        // before). A pending PR2 invitation is accepted through its own link only.
        organisationMemberships: {
          some: {
            removedAt: null,
            organisation: { offboardedAt: null },
            // Or a pre-PR2 invitation still open (never a cancelled one:
            // security-rls review P1-2).
            OR: [
              { acceptedAt: { not: null } },
              { AND: [{ invitationIssuances: { none: { expiryBasis: 'issuance' } } }, { invitationIssuances: { some: { expiryBasis: 'auth_link', openKey: { not: null } } } }] },
            ],
          },
        },
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        language: true,
        organisationMemberships: { where: { acceptedAt: { not: null } }, select: { organisationId: true }, take: 1 },
        consents: { where: { OR: [{ kind: REGISTRATION_CONSENT_KIND }, { registrationOrigin: true }] }, select: { id: true }, take: 1 },
      },
    });
    const bootstrapRecovery = !profile;
    if (!profile) {
      // Only the original first customer's membership qualifies. Its current
      // open issuance may be a resend of the immutable bootstrap generation.
      profile = await this.prisma.profile.findFirst({
        where: { email, disabledAt: null, staffIdentity: null, organisationMemberships: { some: {
          ...pendingBootstrapMembership(email),
        } } },
        select: { id: true, email: true, fullName: true, language: true,
          organisationMemberships: { where: { acceptedAt: { not: null } }, select: { organisationId: true }, take: 1 },
          consents: { select: { id: true }, take: 1 } },
      });
      if (!profile || !await this.authAdmin.hasVerifiedEmail(profile.id, email)) return 'skipped';
    }
    // A held transfer must stay identical to the reviewed profile. Check
    // before either the cooldown or its audit event can be written.
    try {
      if (await this.authAdmin.isHeld(profile.id)) return 'skipped';
    } catch {
      this.logger.warn('Password reset Auth status unavailable');
      return 'failed';
    }
    // A self-registered account nobody has accepted yet: its name came from
    // the public form, typed by whoever held the registration code — not
    // necessarily the address's owner. It stays out of this email, as it does
    // out of the invitation (review of 8c9bcf0, finding 1): a registration
    // followed by a reset request must not carry typed text to the address.
    const nameUnvouched = bootstrapRecovery || profile.consents.length > 0 && profile.organisationMemberships.length === 0;

    // One statement claims the cooldown, so two requests at once send one email.
    const claimed = await this.prisma.$transaction(async (tx) => {
      const count = await tx.$executeRaw`
        UPDATE profiles SET recovery_sent_at = now()
        WHERE id = ${profile.id}::uuid AND email = ${email} AND disabled_at IS NULL
          AND (NOT ${bootstrapRecovery} OR
            NOT EXISTS (SELECT FROM platform_staff WHERE user_id = profiles.id)
            AND EXISTS (
              SELECT FROM organisation_memberships m JOIN organisations o ON o.id = m.organisation_id
               WHERE m.profile_id = profiles.id AND m.role = 'masterkey' AND m.accepted_at IS NULL AND m.removed_at IS NULL
                 AND o.archived_at IS NULL AND o.offboarded_at IS NULL
                 AND EXISTS (SELECT FROM invitation_issuances x WHERE x.organisation_id = o.id AND x.profile_id = profiles.id
                              AND x.recipient_email = profiles.email AND x.open_key IS NOT NULL AND x.expires_at > now()
                              AND ${isBootstrapGeneration(Prisma.sql`x.id`)})))
          AND (recovery_sent_at IS NULL OR recovery_sent_at <= now() - make_interval(secs => ${RESET_COOLDOWN_SECONDS}))`;
      if (count !== 1) return false;
      // An identity event (PR2, task 1.7): requested with no organisation
      // selected, it is recorded once and in no organisation's trail — never
      // the home's by inference, never fanned out to every membership.
      await this.audit.recordSystem(
        {
          organisationId: null,
          action: 'password_reset',
          entity: 'profile',
          entityId: profile.id,
          diff: { source: 'auth:password-reset' },
        },
        tx,
      );
      return true;
    });
    if (!claimed) return 'skipped';

    if (!this.mail.config) {
      this.logger.warn('Password reset not sent: mail is not configured');
      return 'failed';
    }
    let token: string;
    try {
      token = await this.authAdmin.recoveryToken(profile.id, profile.email);
    } catch (error) {
      this.logger.warn(`Password reset Auth step failed: ${(error as Error).message}`);
      return 'failed';
    }
    const link = this.mail.confirmLink(token, 'recovery');
    if (!link) return 'failed';
    const sent = await this.mail.send(profile.email, {
      kind: 'password_reset',
      language: isLocale(profile.language) ? profile.language : DEFAULT_LOCALE,
      name: nameUnvouched ? null : profile.fullName,
      link,
    });
    return sent.ok ? 'sent' : 'failed';
  }
}
