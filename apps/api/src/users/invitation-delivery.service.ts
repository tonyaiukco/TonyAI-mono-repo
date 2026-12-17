import { Prisma } from '@tonyai/db';
import { isBootstrapGeneration } from './invitation-issuances';
import { Injectable, Logger } from '@nestjs/common';
import type { PrismaClient } from '@tonyai/db';
import { isLocale, DEFAULT_LOCALE } from '@tonyai/shared-types';
import { REGISTRATION_CONSENT_KIND } from '../auth/access-admin.service';
import { MailService } from '../mail/mail.service';
import { AuthAdminError, AuthAdminService } from './auth-admin.service';
import { AuthSyncService } from './auth-sync.service';
import { newInvitationSecret } from './invitation-issuances';

/** What a delivery attempt ended in — recorded on the generation either way. */
export type DeliveryOutcome =
  | { delivered: true }
  | { delivered: false; step: 'auth' | 'email'; code: string }
  | { delivered: false; skipped: 'not_pending' | 'disabled' | 'missing' | 'held' };

/**
 * The steps of an invitation that run outside the database (K4, K5), for ONE
 * generation (PR2, design Decision 3): for a new account the Supabase Auth
 * user (with the profile's own id, born banned until the sync), then a fresh
 * one-use application link and the TR/EN email carrying it. An existing
 * identity's generation checks HOLD without provisioning — it is accepted with the person's
 * own credentials. Each attempt is counted on the generation and its outcome
 * recorded there — `sent` with the delivering attempt's own time, or the step
 * it stopped at with a short code — so a partial failure is visible on the
 * users screen and a resend (or `pnpm onboarding reconcile`) completes it.
 *
 * The link's digest is stored only once the email carrying it was accepted
 * for delivery: a failed attempt never voids the link an earlier one
 * delivered. A legacy (Auth-link) generation is never delivered again — a
 * resend replaces it with a generation of its own.
 *
 * `db` is the API's runtime client, or the owner's in the operator CLI.
 */
@Injectable()
export class InvitationDeliveryService {
  private readonly logger = new Logger(InvitationDeliveryService.name);

  constructor(
    private readonly authAdmin: AuthAdminService,
    private readonly mail: MailService,
    private readonly authSync: AuthSyncService,
  ) {}

  async deliver(db: PrismaClient, generationId: string): Promise<DeliveryOutcome> {
    const generation = await db.invitationIssuance.findUnique({
      where: { id: generationId },
      select: {
        profileId: true,
        openKey: true,
        expiryBasis: true,
        expiresAt: true,
        audience: true,
        language: true,
        issuedBy: true,
        recipientEmail: true,
        membership: {
          select: {
            acceptedAt: true,
            removedAt: true,
            invitationIssuances: { where: { isBootstrap: true }, select: { id: true }, take: 1 },
            organisation: { select: { legalName: true, tradingName: true, offboardedAt: true } },
            profile: { select: { fullName: true, disabledAt: true, language: true } },
          },
        },
      },
    });
    if (!generation) return { delivered: false, skipped: 'missing' };
    const { membership, profileId } = generation;
    if (!generation.openKey || generation.expiryBasis !== 'issuance' || membership.acceptedAt) {
      return { delivered: false, skipped: 'not_pending' };
    }
    if (generation.expiresAt && generation.expiresAt.getTime() <= Date.now()) return { delivered: false, skipped: 'not_pending' };
    // A membership this organisation ended, or an offboarded organisation
    // (K6) — this generation's, never the home one. A disabled identity gets
    // no new account's email; an existing identity invited from another
    // organisation is sent its invitation whatever another organisation did
    // to it — the inviter's view never tells (security-rls review P2) — and
    // its acceptance is still refused while it is disabled.
    if (membership.removedAt || membership.organisation.offboardedAt) return { delivered: false, skipped: 'disabled' };
    if (membership.profile.disabledAt && generation.audience !== 'existing_identity') return { delivered: false, skipped: 'disabled' };

    // A previously invited profile can exist before its Auth provisioning
    // succeeds. Bootstrap recovery provisions that same ID on every retry.
    const bootstrap = Boolean(membership.invitationIssuances?.length) &&
      (await db.$queryRaw<{ linked: boolean }[]>`SELECT ${isBootstrapGeneration(Prisma.sql`${generationId}::uuid`)} AS linked`)[0]?.linked;
    if (bootstrap && await db.platformStaff.findUnique({ where: { userId: profileId } })) return { delivered: false, skipped: 'disabled' };
    // A missing identity is expected only on a provisioning path. Do not
    // even count an attempt when a provider lookup cannot establish safety.
    try {
      if (await this.authAdmin.isHeld(profileId)) return { delivered: false, skipped: 'held' };
    } catch (error) {
      const provisioning = generation.audience === 'new_account' || (bootstrap && !membership.profile.disabledAt);
      if (!(provisioning && error instanceof AuthAdminError && error.code === 'auth_user_missing')) {
        return { delivered: false, step: 'auth', code: 'auth_unavailable' };
      }
    }

    const attemptAt = new Date();
    await db.invitationIssuance.updateMany({
      where: { id: generationId, openKey: { not: null } },
      data: { attempts: { increment: 1 }, lastAttemptAt: attemptAt },
    });

    if (generation.audience === 'new_account' || (bootstrap && !membership.profile.disabledAt)) {
      try {
        // Born banned (`ensureUser`): an Auth user exists only banned until
        // the sync below has applied the profile's state.
        const { banned } = await this.authAdmin.ensureUser(profileId, generation.recipientEmail);
        const now = await db.profile.findUnique({ where: { id: profileId }, select: { disabledAt: true } });
        const disabled = Boolean(now?.disabledAt);
        // The profile's state reaches the user through the durable protocol
        // (Codex review, finding 2); an unbanned user of an enabled account is
        // left alone, so a password already chosen survives.
        let synced = true;
        if (banned || disabled) {
          await db.profile.updateMany({
            where: { id: profileId },
            data: { authSyncPendingSince: new Date(), authSyncGeneration: { increment: 1 } },
          });
          synced = await this.authSync.apply(db, profileId);
        }
        if (disabled) return { delivered: false, skipped: 'disabled' };
        if (!synced) return this.fail(db, generationId, 'auth', 'auth_unavailable');
      } catch (error) {
        const code = error instanceof AuthAdminError ? error.code : 'auth_unavailable';
        if (!(error instanceof AuthAdminError)) this.logger.error(`Invitation Auth step failed: ${(error as Error).name}`);
        return this.fail(db, generationId, 'auth', code);
      }
    }

    const { secret, digest } = newInvitationSecret();
    const link = this.mail.invitationLink(secret);
    if (!link) return this.fail(db, generationId, 'email', 'mail_not_configured');
    const inviter = generation.issuedBy
      ? (await db.profile.findUnique({ where: { id: generation.issuedBy }, select: { fullName: true } }))?.fullName ?? null
      : null;
    // A first administrator who registered the organisation holds the consent
    // registration records; one the operator provisioned holds none.
    const selfRegistered = !generation.issuedBy
      && (await db.consent.count({ where: { profileId, OR: [{ kind: REGISTRATION_CONSENT_KIND }, { registrationOrigin: true }] } })) > 0;
    const language = generation.language ?? membership.profile.language;
    const sent = await this.mail.send(generation.recipientEmail, {
      kind: 'invitation',
      language: isLocale(language) ? language : DEFAULT_LOCALE,
      name: membership.profile.fullName,
      organisation: membership.organisation.tradingName || membership.organisation.legalName,
      inviter,
      selfRegistered,
      link,
    });
    if (!sent.ok) return this.fail(db, generationId, 'email', sent.code);

    // Still open: a cancellation, a resend or an acceptance meanwhile stands,
    // and this link then never works.
    await db.invitationIssuance.updateMany({
      where: { id: generationId, openKey: { not: null } },
      data: { verifierDigest: digest, sentAt: new Date(), lastAttemptAt: attemptAt, lastErrorStep: null, lastErrorCode: null },
    });
    return { delivered: true };
  }

  private async fail(db: PrismaClient, generationId: string, step: 'auth' | 'email', code: string): Promise<DeliveryOutcome> {
    await db.invitationIssuance.updateMany({
      where: { id: generationId, openKey: { not: null } },
      data: { lastErrorStep: step, lastErrorCode: code },
    });
    this.logger.warn(`Invitation delivery stopped at the ${step} step: ${code}`);
    return { delivered: false, step, code };
  }
}
