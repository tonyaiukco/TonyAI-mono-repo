import { REGISTRATION_CONFIG, readRegistrationConfig } from './registration-config';
import { PrismaService } from '../prisma/prisma.service';
import { currentNotices } from '../auth/reviewed-notices';
import { MembershipNoticeService } from './membership-notice.service';
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { MailModule } from '../mail/mail.module';
import { AuthAdminService } from './auth-admin.service';
import { AuthSyncService } from './auth-sync.service';
import { InvitationAcceptanceService } from './invitation-acceptance.service';
import { InvitationDeliveryService } from './invitation-delivery.service';
import { InvitationsController } from './invitations.controller';
import { PasswordResetController } from './password-reset.controller';
import { PasswordResetService } from './password-reset.service';
import { RegistrationController, RegistrationEnabledGuard } from './registration.controller';
import { RegistrationService } from './registration.service';
import { UserLifecycleService } from './user-lifecycle.service';
import { UsersController } from './users.controller';
import { UsersQueryService } from './users-query.service';
import { RuntimeLimitsModule } from '../common/runtime-limits.module';

/**
 * Onboarding and the user lifecycle (LP4-01): invitations, acceptance,
 * password resets, self-service registration, role and access changes,
 * disabling — over
 * `AccessAdminService` (AuthModule) for every database change.
 */
@Module({
  imports: [AuthModule, AuditModule, MailModule, RuntimeLimitsModule],
  controllers: [UsersController, InvitationsController, PasswordResetController, RegistrationController],
  providers: [
    MembershipNoticeService,
    AuthAdminService,
    AuthSyncService,
    InvitationAcceptanceService,
    InvitationDeliveryService,
    PasswordResetService,
    RegistrationEnabledGuard,
    { provide: REGISTRATION_CONFIG, inject: [PrismaService], useFactory: async (db: PrismaService) => {
      const current = process.env.REGISTRATION_CODE ? await currentNotices(db) : [];
      return readRegistrationConfig(process.env, current.find(n => n.kind === 'kvkk_disclosure')?.version);
    } },
    RegistrationService,
    UserLifecycleService,
    UsersQueryService,
  ],
  // PR2: the company tree shows the people the caller administers.
  exports: [UsersQueryService, InvitationDeliveryService],
})
export class UsersModule {}
