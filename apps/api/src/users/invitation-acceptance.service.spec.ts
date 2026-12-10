import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { InvitationNoLongerValidError } from '../auth/access-errors';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuthAdminService } from './auth-admin.service';
import { InvitationAcceptanceService } from './invitation-acceptance.service';

/**
 * `open` (PR2, item 19): the audience a link answers is the identity's NOW —
 * an account in use signs in with its own credentials; one that holds no
 * accepted membership anywhere (created by another organisation's
 * invitation, cancelled or expired) is handed off like a new account,
 * whatever the stored generation said. The SQL is proven in
 * test/int/round2-codex-users.int.spec.ts.
 */
const SECRET = 'A'.repeat(43);
const PROFILE = '0a0a0a0a-0000-4000-8000-00000000000a';

function harness(found: boolean, inUse: boolean, previouslyAccepted = false, bootstrap = false) {
  const queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('FROM invitation_issuances x')) {
      // The stored audience is not read: it said existing_identity here.
      expect(sql).not.toMatch(/x\.audience/);
      return found
        ? [{ bootstrap, profileId: PROFILE, email: 'p@x.io', expiresAt: new Date('2026-12-13T00:00:00.000Z'), legalName: 'Org B Ltd', tradingName: 'Org B' }]
        : [];
    }
    if (sql.includes('accepted_at IS NOT NULL')) return [{ inUse }];
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const hasVerifiedEmail = vi.fn(async () => false);
  const handoffToken = vi.fn(async () => ({ tokenHash: 'hash', type: 'invite' as const }));
  const service = new InvitationAcceptanceService(
    { $queryRaw: queryRaw, auditLog: { findFirst: vi.fn(async () => previouslyAccepted ? { id: 1 } : null) } } as unknown as PrismaService,
    { handoffToken, hasVerifiedEmail } as unknown as AuthAdminService,
    {} as AuditService,
  );
  return { service, handoffToken, queryRaw, hasVerifiedEmail };
}

describe('InvitationAcceptanceService.open — the audience is decided by the identity now (PR2 review, item 19)', () => {
  it('keeps a former customer with retained acceptance evidence on the sign-in path', async () => {
    const { service, handoffToken } = harness(true, false, true);
    expect(await service.open(SECRET)).toMatchObject({ audience: 'existing_identity', handoff: null });
    expect(handoffToken).not.toHaveBeenCalled();
  });

  it('an identity with no accepted membership anywhere is handed off as a new account', async () => {
    const { service, handoffToken } = harness(true, false);
    expect(await service.open(SECRET)).toEqual({
      audience: 'new_account', organisationName: 'Org B', email: 'p@x.io', expiresAt: '2026-12-13T00:00:00.000Z',
      handoff: { tokenHash: 'hash', type: 'invite' },
    });
    expect(handoffToken).toHaveBeenCalledWith(PROFILE, 'p@x.io');
  });

  it('an identity holding an accepted membership signs in with its own credentials: no handoff', async () => {
    const { service, handoffToken } = harness(true, true);
    expect(await service.open(SECRET)).toMatchObject({ audience: 'existing_identity', handoff: null });
    expect(handoffToken).not.toHaveBeenCalled();
  });

  it('an unknown, closed or malformed link is 410 before any identity is read or any handoff minted', async () => {
    const { service, handoffToken, queryRaw } = harness(false, false);
    await expect(service.open(SECRET)).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    await expect(service.open('short')).rejects.toBeInstanceOf(InvitationNoLongerValidError);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(handoffToken).not.toHaveBeenCalled();
  });

  it('returns 503 if the Auth provider cannot verify a detached identity', async () => {
    const { service, hasVerifiedEmail, handoffToken } = harness(true, false, false, true);
    hasVerifiedEmail.mockRejectedValueOnce(new Error('unavailable'));
    await expect(service.open(SECRET)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(handoffToken).not.toHaveBeenCalled();
  });

  it('a failed handoff is 503, never an answer without one', async () => {
    const { service, handoffToken } = harness(true, false);
    handoffToken.mockRejectedValueOnce(new Error('down'));
    await expect(service.open(SECRET)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
