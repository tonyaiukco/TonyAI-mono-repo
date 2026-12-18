import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeLimits } from '../common/runtime-limits';
import { MailService } from '../mail/mail.service';
import { AuthAdminService } from './auth-admin.service';
import { AUTH_HOLD } from './auth-hold';
import { InvitationDeliveryService } from './invitation-delivery.service';
import { MembershipNoticeService } from './membership-notice.service';
import { PasswordResetController } from './password-reset.controller';
import { PasswordResetService } from './password-reset.service';

const admin = { updateUserById: vi.fn(), getUserById: vi.fn(), generateLink: vi.fn() };
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: { admin } }) }));

// Characterize unsafe paths. No SMTP or provider client leaves this fixture.
describe('D-05 application counterexamples', () => {
  const id = 'a0b00000-0000-4000-8000-000000000001';
  const email = 'recipient@example.invalid';
  const profile = { id, email, fullName: 'Fixture', language: 'en', consents: [], organisationMemberships: [{ organisationId: 'a' }] };
  const transport = { sendMail: vi.fn() };
  const mail = new MailService(transport, {
    host: 'localhost', port: 1234, secure: false, from: 'sender@example.invalid', appUrl: 'https://app.example.invalid',
  });
  const auth = new AuthAdminService();
  const account = (until: string | null) => ({ data: { user: { id, email, banned_until: until } }, error: null });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic');
    admin.getUserById.mockResolvedValue(account(null));
    admin.generateLink.mockResolvedValue({ data: { user: { id }, properties: { hashed_token: 'synthetic' } } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('distinguishes lookup failure, ordinary ban and post-mint mismatch [counterexample — invert when D-05/D-10 enforcement lands]', async () => {
    admin.getUserById.mockRejectedValueOnce(new Error('offline'));
    await expect(auth.recoveryToken(id, email)).rejects.toMatchObject({
      name: 'AuthAdminError', code: 'auth_unavailable', message: 'Supabase Auth step failed: auth_unavailable',
    });
    expect(admin.generateLink).not.toHaveBeenCalled();
    admin.getUserById.mockResolvedValueOnce(account('2099-01-01T00:00:00Z'));
    await expect(auth.recoveryToken(id, email)).resolves.toBe('synthetic');
    await expect(auth.recoveryToken(id, 'other@example.invalid')).resolves.toBe('synthetic');
    admin.generateLink.mockResolvedValueOnce({ data: { user: { id: 'other' } } });
    await expect(auth.recoveryToken(id, email)).rejects.toMatchObject({
      name: 'AuthAdminError', code: 'auth_user_mismatch', message: 'Supabase Auth step failed: auth_user_mismatch',
    });
    expect(admin.generateLink).toHaveBeenCalledTimes(3);
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it('returns identical 202s but executes pre-activation work after release [counterexample — invert when D-05/D-10 enforcement lands]', async () => {
    const limits = new RuntimeLimits();
    const quota = vi.spyOn(limits, 'quota');
    const audit = { recordSystem: vi.fn() };
    const db = {
      profile: { findFirst: async ({ where }: { where: { email: string } }) => where.email === email ? profile : null },
      $transaction: (run: (tx: unknown) => unknown) => run({ $executeRaw: async () => 1 }),
    };
    const service = new PasswordResetService(db as never, auth, mail, audit as never, limits);
    const controller = new PasswordResetController(service);
    const ip = '192.0.2.1';
    try {
      admin.getUserById.mockResolvedValue(account(AUTH_HOLD));
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, controller.request)).toBe(202);
      for (const address of [email, 'unknown@example.invalid']) {
        await expect(controller.request({ ip } as never, { email: address })).resolves.toBeUndefined();
      }
      expect(quota.mock.calls).toEqual(Array(2).fill(['auth-email:ip:' + ip, 5]));
      expect(admin.getUserById).not.toHaveBeenCalled();
      admin.getUserById.mockResolvedValue(account(null));
      await new Promise(resolve => setImmediate(resolve));
      await limits.settle();
      expect(audit.recordSystem).toHaveBeenCalledTimes(1);
      expect(admin.generateLink).toHaveBeenCalledTimes(1);
      expect(admin.generateLink).toHaveBeenCalledWith({ type: 'recovery', email });
      expect(transport.sendMail).toHaveBeenCalledTimes(1);
    } finally {
      limits.onApplicationShutdown();
    }
  });

  it('dispatches after a disable wins between mint and SMTP [counterexample — invert when D-05/D-10 enforcement lands]', async () => {
    const limits = new RuntimeLimits();
    const db = {
      profile: { findFirst: async () => profile },
      $transaction: (run: (tx: unknown) => unknown) => run({ $executeRaw: async () => 1 }),
    };
    const service = new PasswordResetService(db as never, auth, mail, { recordSystem: vi.fn() } as never, limits);
    const events: string[] = [];
    admin.generateLink.mockImplementationOnce(async () => {
      events.push('mint');
      await auth.setBanned(id, true);
      events.push('disabled');
      return { data: { user: { id }, properties: { hashed_token: 'synthetic' } } };
    });
    admin.updateUserById.mockImplementationOnce(async () => {
      admin.getUserById.mockResolvedValue(account('2099-01-01T00:00:00Z'));
      return { error: null };
    });
    transport.sendMail.mockImplementationOnce(async () => { events.push('dispatch'); });
    try {
      await expect(service.run(email)).resolves.toBe('sent');
      expect(admin.updateUserById).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['mint', 'disabled', 'dispatch']);
    } finally {
      limits.onApplicationShutdown();
    }
  });

  it('dispatches a disabled existing identity and ignores a lost generation claim [counterexample — invert when D-05/D-10 enforcement lands]', async () => {
    const delivery = new InvitationDeliveryService(auth, mail, {} as never);
    for (const org of ['a', 'b']) {
      const generation = {
        profileId: id, recipientEmail: email, openKey: org, expiryBasis: 'issuance', audience: 'existing_identity',
        membership: { organisation: { legalName: org }, profile: { ...profile, disabledAt: org === 'a' ? new Date() : null } },
      };
      const updateMany = vi.fn().mockResolvedValue({ count: org === 'a' ? 1 : 0 });
      const db = { invitationIssuance: { findUnique: async () => generation, updateMany }, consent: { count: async () => 0 } };
      await expect(delivery.deliver(db as never, org)).resolves.toEqual({ delivered: true });
      expect(updateMany).toHaveBeenCalledTimes(2);
    }
    expect(transport.sendMail).toHaveBeenCalledTimes(2);
    expect(admin.generateLink).not.toHaveBeenCalled();
  });

  it('retries a failed notice outside the permitted delivery categories [counterexample — invert when D-05/D-10 enforcement lands]', async () => {
    const notice = { status: 'failed', profileId: id, organisationId: 'a', role: 'standard_user', subsidiaryIds: ['x'] };
    const db = {
      membershipNotice: { findUnique: async () => notice, updateMany: vi.fn() },
      profile: { findFirst: async () => profile }, subsidiary: { findFirst: async () => ({ legalName: 'Fixture' }) },
    };
    await expect(new MembershipNoticeService(mail, auth).deliver(db as never, 'notice')).resolves.toBe('sent');
    expect(transport.sendMail).toHaveBeenCalledTimes(1);
    expect(admin.generateLink).not.toHaveBeenCalled();
  });
});
