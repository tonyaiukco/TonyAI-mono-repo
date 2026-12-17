import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@tonyai/db';
import { DEFAULT_LOCALE, isLocale, isUserRole } from '@tonyai/shared-types';
import { MailService } from '../mail/mail.service';
import { AuthAdminService } from './auth-admin.service';

type Db = Pick<Prisma.TransactionClient, 'membershipNotice' | 'profile' | 'subsidiary'>;

/**
 * Sends the "you were added to <company> as <role>" email (phase3 design D5,
 * `transactional-email`): the role and its `membership_notices` row were
 * committed first; this sends after, and records the outcome on the row with a
 * conditional update, so a failed delivery is visible and never undoes the
 * role. Idempotent: a sent notice is not sent again, a pending or failed one
 * is retried by calling `deliver` again.
 */
@Injectable()
export class MembershipNoticeService {
  private readonly logger = new Logger(MembershipNoticeService.name);

  constructor(private readonly mail: MailService, private readonly authAdmin: AuthAdminService) {}

  async deliver(db: Db, noticeId: string): Promise<'sent' | 'failed' | 'skipped'> {
    const notice = await db.membershipNotice.findUnique({
      where: { id: noticeId },
      select: { status: true, role: true, subsidiaryIds: true, organisationId: true, profileId: true },
    });
    if (!notice || notice.status === 'sent') return 'skipped';
    const [profile, company] = await Promise.all([
      // PR2: a member of the notice's organisation, whatever their home.
      db.profile.findFirst({
        where: { id: notice.profileId, organisationMemberships: { some: { organisationId: notice.organisationId, removedAt: null } } },
        select: { email: true, fullName: true, language: true, disabledAt: true },
      }),
      db.subsidiary.findFirst({
        where: { id: notice.subsidiaryIds[0], organisationId: notice.organisationId },
        select: { tradingName: true, legalName: true },
      }),
    ]);
    // A disabled account, or a company gone meanwhile: nothing to tell.
    if (!profile || profile.disabledAt || !company || !isUserRole(notice.role)) return this.fail(db, noticeId, 'recipient_unavailable');
    // Recheck on every retry. A failed provider read has the same generic outcome as HOLD.
    let held: boolean;
    try {
      held = await this.authAdmin.isHeld(notice.profileId);
    } catch {
      return this.fail(db, noticeId, 'recipient_unavailable');
    }
    if (held) return this.fail(db, noticeId, 'recipient_unavailable');
    const link = this.mail.signInLink();
    if (!link) return this.fail(db, noticeId, 'mail_not_configured');
    const sent = await this.mail.send(profile.email, {
      kind: 'membership_added',
      language: isLocale(profile.language) ? profile.language : DEFAULT_LOCALE,
      name: profile.fullName,
      company: company.tradingName?.trim() || company.legalName,
      role: notice.role,
      link,
    });
    if (!sent.ok) return this.fail(db, noticeId, sent.code);
    await db.membershipNotice.updateMany({
      where: { id: noticeId, status: { in: ['pending', 'failed'] } },
      data: { status: 'sent', sentAt: new Date(), lastErrorCode: null },
    });
    return 'sent';
  }

  private async fail(db: Db, noticeId: string, code: string): Promise<'failed'> {
    // A short machine code only: a provider's message can echo the address.
    this.logger.warn(`membership notice ${noticeId} not delivered: ${code}`);
    await db.membershipNotice.updateMany({
      where: { id: noticeId, status: { in: ['pending', 'failed'] } },
      data: { status: 'failed', lastErrorCode: code },
    });
    return 'failed';
  }
}
