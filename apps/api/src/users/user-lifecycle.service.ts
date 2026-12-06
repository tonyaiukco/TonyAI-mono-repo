import { Injectable } from '@nestjs/common';
import type {
  CentralReporterGrantInput,
  ExpectedUserAccessRow,
  MembershipRowDTO,
  RestoreAccessRequest,
  UserRole,
  UserSummaryDTO,
  UserAccessGrantDTO,
} from '@tonyai/shared-types';
import { AccessAdminService, type InviteMember } from '../auth/access-admin.service';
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
  ) {}

  async invite(actor: RequestUser, input: InviteMember): Promise<UserSummaryDTO> {
    const outcome = await this.access.inviteMember(actor, input);
    // A new account gets its set-password invitation; a role added to an
    // existing account of the organisation gets no invitation (design D5).
    if (outcome.kind === 'invited') await this.delivery.deliver(this.prisma, outcome.generationId);
    // A role added to an existing account: one "you were added" email per
    // company, each recorded on its notice (sent, or failed with a code).
    else for (const noticeId of outcome.noticeIds) await this.notices.deliver(this.prisma, noticeId);
    return this.query.summary(actor, outcome.profileId);
  }

  /** PR2: a new generation for a pending membership, delivered at once. */
  async resendInvitation(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    const generationId = await this.access.resendInvitation(actor, profileId);
    await this.delivery.deliver(this.prisma, generationId);
    return this.query.summary(actor, profileId);
  }

  /** PR2 (item 22): one kept withdrawal given back; answers the person's rows. */
  async restoreAccess(actor: RequestUser, profileId: string, input: RestoreAccessRequest): Promise<MembershipRowDTO[]> {
    await this.access.restoreAccess(actor, profileId, input);
    return this.query.membershipsOf(actor, profileId);
  }

  /** PR2: the open generation cancelled; the membership stays pending without access. */
  async cancelInvitation(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    await this.access.cancelInvitation(actor, profileId);
    return this.query.summary(actor, profileId);
  }

  async setRole(actor: RequestUser, profileId: string, role: UserRole): Promise<UserSummaryDTO> {
    await this.access.setRole(actor, profileId, role);
    return this.query.summary(actor, profileId);
  }

  async replaceAccess(
    actor: RequestUser,
    profileId: string,
    access: UserAccessGrantDTO[],
    expectedAccess?: ExpectedUserAccessRow[],
  ): Promise<UserSummaryDTO> {
    await this.access.replaceSubsidiaryAccess(actor, profileId, access, expectedAccess);
    return this.query.summary(actor, profileId);
  }

  async setCentralReporterGrant(actor: RequestUser, profileId: string, grant: CentralReporterGrantInput): Promise<UserSummaryDTO> {
    await this.access.setCentralReporterGrant(actor, profileId, grant);
    return this.query.summary(actor, profileId);
  }

  async disable(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    await this.access.disableMember(actor, profileId);
    // Also when nothing changed: a flag left by an earlier failed call retries.
    await this.authSync.apply(this.prisma, profileId);
    return this.query.summary(actor, profileId);
  }

  async enable(actor: RequestUser, profileId: string): Promise<UserSummaryDTO> {
    await this.access.enableMember(actor, profileId);
    await this.authSync.apply(this.prisma, profileId);
    return this.query.summary(actor, profileId);
  }
}
