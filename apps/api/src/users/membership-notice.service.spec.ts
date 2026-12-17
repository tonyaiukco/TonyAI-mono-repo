import { describe, expect, it, vi } from 'vitest';
import { AuthAdminError } from './auth-admin.service';
import { MembershipNoticeService } from './membership-notice.service';

function noticeFixture() {
  const db = {
    membershipNotice: {
      findUnique: vi.fn(async () => ({
        status: 'pending', profileId: 'recipient', organisationId: 'org', subsidiaryIds: ['site'], role: 'standard_user',
      })),
      updateMany: vi.fn(),
    },
    profile: { findFirst: vi.fn(async () => ({ fullName: 'Recipient', email: 'test@example.invalid', language: 'en', disabledAt: null })) },
    subsidiary: { findFirst: vi.fn(async () => ({ legalName: 'Company' })) },
  };
  const mail = { signInLink: vi.fn(() => 'https://example.invalid/login'), send: vi.fn(async () => ({ ok: true })) };
  const auth = { isHeld: vi.fn(async (_id: string) => false) };
  const service = new MembershipNoticeService(mail as never, auth as never);
  return { db, mail, auth, deliver: () => service.deliver(db as never, 'notice') };
}

describe('MembershipNoticeService', () => {
  it.each(['held', 'unreadable'])('records recipient_unavailable before mail for a %s account', async state => {
    const { db, mail, auth, deliver } = noticeFixture();
    if (state === 'held') auth.isHeld.mockResolvedValueOnce(true);
    else auth.isHeld.mockRejectedValueOnce(new AuthAdminError('auth_unavailable'));
    expect(await deliver(), 'an unverified recipient cannot receive mail').toBe('failed');
    expect(auth.isHeld).toHaveBeenCalledWith('recipient');
    expect(mail.signInLink).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
    expect(db.membershipNotice.updateMany).toHaveBeenCalledOnce();
    expect(db.membershipNotice.updateMany).toHaveBeenCalledWith({
      where: { id: 'notice', status: { in: ['pending', 'failed'] } },
      data: { status: 'failed', lastErrorCode: 'recipient_unavailable' },
    });
  });

  it('sends a membership notice to an ordinary recipient', async () => {
    const { db, mail, auth, deliver } = noticeFixture();
    expect(await deliver(), 'ordinary delivery failed').toBe('sent');
    expect(auth.isHeld).toHaveBeenCalledWith('recipient');
    expect(mail.send).toHaveBeenCalledOnce();
    expect(mail.send).toHaveBeenCalledWith('test@example.invalid', expect.objectContaining({ kind: 'membership_added' }));
    expect(db.membershipNotice.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'sent', lastErrorCode: null, sentAt: expect.any(Date) },
    }));
  });
});
