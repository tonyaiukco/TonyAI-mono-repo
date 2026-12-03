import { can } from '@tonyai/shared-types';
import type { HandoverOptions } from '@tonyai/shared-types';
import { Injectable } from '@nestjs/common';
import { InvitationStatus } from '@tonyai/db';
import type { CentralReporterGrantInput, UserRole, UserSummaryDTO, UserAccessGrantDTO } from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import { AccessAdminService, type InviteMember } from '../auth/access-admin.service';
import { AccountDisabledError } from '../auth/access-errors';
import type { RequestUser } from '../auth/auth.types';
import { PrismaService } from '../prisma/prisma.service';
import { AuthSyncService } from './auth-sync.service';
import { InvitationDeliveryService } from './invitation-delivery.service';
import { MembershipNoticeService } from './membership-notice.service';
import { UsersQueryService } from './users-query.service';

/**
 * The users screen's operations (LP4-01). The database change goes through
 * `AccessAdminService` — the one boundary for roles, grants and the enabled
 * state (LP1-03) — and commits first; the steps outside the database follow
 * and record their own outcome (K4): an invitation's delivery, Supabase
 * Auth's ban. Each answers the member as the list shows them, so a step that
 * did not go through is on screen at once.
 */
@Injectable()
export class UserLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessAdminService,
    private readonly delivery: InvitationDeliveryService,
    private readonly notices: MembershipNoticeService,
    private readonly authSync: AuthSyncService,
    private readonly query: UsersQueryService,
    private readonly audit: AuditService,
  ) {}

  async invite(actor: RequestUser, input: InviteMember): Promise<UserSummaryDTO> {
    const outcome = await this.access.inviteMember(actor, input);
    // A new account gets its set-password invitation; a role added to an
    // existing account of the organisation gets no invitation (design D5).
    if (outcome.kind === 'invited') await this.delivery.deliver(this.prisma, outcome.profileId);
    // A role added to an existing account: one "you were added" email per
    // company, each recorded on its notice (sent, or failed with a code).
    else for (const noticeId of outcome.noticeIds) await this.notices.deliver(this.prisma, noticeId);
    return this.query.summary(actor, outcome.profileId);
  }

  async resendInvitation(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    await this.access.reopenInvitation(actor, profileId);
    await this.delivery.deliver(this.prisma, profileId);
    return this.query.summary(actor, profileId);
  }

  async setRole(actor: RequestUser, profileId: string, role: UserRole): Promise<UserSummaryDTO> {
    await this.access.setRole(actor, profileId, role);
    return this.query.summary(actor, profileId);
  }

  async replaceAccess(actor: RequestUser, profileId: string, access: UserAccessGrantDTO[]): Promise<UserSummaryDTO> {
    await this.access.replaceSubsidiaryAccess(actor, profileId, access);
    return this.query.summary(actor, profileId);
  }

  async setCentralReporterGrant(actor: RequestUser, profileId: string, grant: CentralReporterGrantInput): Promise<UserSummaryDTO> {
    const handover = await this.access.setCentralReporterGrant(actor, profileId, grant);
    return { ...await this.query.summary(actor, profileId), handover };
  }

  async disable(actor: RequestUser, profileId: string, options?: HandoverOptions): Promise<UserSummaryDTO> {
    const outcome = await this.access.disableMember(actor, profileId, options);
    // Also when nothing changed: a flag left by an earlier failed call retries.
    await this.authSync.apply(this.prisma, profileId);
    return { ...await this.query.summary(actor, profileId), ...(outcome.handover && can(actor.role, 'handover.read') ? { handover: outcome.handover } : {}) };
  }

  async enable(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    await this.access.enableMember(actor, profileId);
    await this.authSync.apply(this.prisma, profileId);
    return this.query.summary(actor, profileId);
  }

  /**
   * The invitee opened a valid invitation (or reset) link: their invitation,
   * whatever state it was left in, is accepted — audited as theirs. The guard
   * has already refused a disabled account. A no-op for an account with no
   * open invitation (seeded ones, or a second call).
   *
   * The guard's check is a read before the transaction: a disable that commits
   * in between revokes the invitation, and this update would reopen it as
   * accepted on a disabled account. So the profile row is locked first — a
   * disable updates that row before it revokes, so the two serialise; `NO KEY`
   * is enough for that and leaves inserts that reference the profile alone — and the
   * account is checked again under the lock. A re-enabled account still
   * accepts (Codex review of #350 P2).
   */
  async accept(user: RequestUser): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const [profile] = await tx.$queryRaw<{ disabled_at: Date | null; offboarded_at: Date | null }[]>`
        SELECT p.disabled_at, o.offboarded_at
          FROM profiles p LEFT JOIN organisations o ON o.id = p.organisation_id
         WHERE p.id = ${user.id}::uuid
           FOR NO KEY UPDATE OF p`;
      if (!profile || profile.disabled_at || profile.offboarded_at) throw new AccountDisabledError();
      const { count } = await tx.invitation.updateMany({
        where: { profileId: user.id, status: { not: InvitationStatus.accepted } },
        data: {
          status: InvitationStatus.accepted,
          acceptedAt: new Date(),
          revokedAt: null,
          lastErrorStep: null,
          lastErrorCode: null,
        },
      });
      if (count === 1) {
        await this.audit.record(user, { action: 'accept', entity: 'invitation', entityId: user.id }, tx);
      }
    });
  }
}
