/**
 * phase3-round2-foundation (PR #411 review): a delivered invitation generation
 * is dated from the attempt that delivered it. The invitation bridge reads
 * `last_attempt_at` on the move to `sent`; an overlapping attempt that
 * stamped later must not lend it its time. DB-free: an in-memory invitation
 * row applies each update under its status filter, as PostgreSQL would.
 */
import { describe, expect, it, vi } from 'vitest';
import { InvitationStatus } from '@tonyai/db';
import { AuthAdminError } from './auth-admin.service';
import { InvitationDeliveryService } from './invitation-delivery.service';

const PROFILE = '11111111-1111-4111-8111-111111111111';

function harness() {
  const row: Record<string, unknown> = { status: InvitationStatus.pending, lastAttemptAt: null, sentAt: null, attempts: 0 };
  const sentUpdates: Record<string, unknown>[] = [];
  const db = {
    invitation: {
      findUnique: vi.fn(async () => ({
        status: row.status,
        language: 'en',
        invitedBy: null,
        profile: { email: 'a@x.io', fullName: 'A', disabledAt: null, organisation: { legalName: 'Org', tradingName: null, offboardedAt: null } },
      })),
      updateMany: vi.fn(async ({ where, data }: { where: { status: InvitationStatus }; data: Record<string, unknown> }) => {
        if (row.status !== where.status) return { count: 0 };
        if (data.status === InvitationStatus.sent) sentUpdates.push(data);
        for (const [k, v] of Object.entries(data)) {
          row[k] = k === 'attempts' ? (row.attempts as number) + 1 : v;
        }
        return { count: 1 };
      }),
    },
    profile: {
      findUnique: vi.fn(async () => ({ disabledAt: null, organisation: { offboardedAt: null } })),
      updateMany: vi.fn(),
    },
    consent: { count: vi.fn(async () => 0) },
  };
  return { db, row, sentUpdates };
}

describe('InvitationDeliveryService — the delivered generation is dated from its own attempt', () => {
  it('an overlapping attempt that stamps later and fails before its link never lends the delivery its time', async () => {
    const { db, row, sentUpdates } = harness();
    let releaseFirstMail!: () => void;
    const firstMailHeld = new Promise<void>((resolve) => { releaseFirstMail = resolve; });
    let inviteCalls = 0;
    const authAdmin = {
      ensureUser: vi.fn(async () => ({ banned: false })),
      inviteToken: vi.fn(async () => {
        inviteCalls += 1;
        if (inviteCalls === 2) throw new AuthAdminError('auth_unavailable'); // the second attempt makes no link
        return 'token-1';
      }),
    };
    let sendCalls = 0;
    let firstMailReached!: () => void;
    const reached = new Promise<void>((resolve) => { firstMailReached = resolve; });
    const mail = {
      config: {},
      confirmLink: vi.fn(() => 'https://app/confirm'),
      send: vi.fn(async () => {
        sendCalls += 1;
        if (sendCalls === 1) {
          firstMailReached();
          await firstMailHeld; // the provider answers the first attempt late
        }
        return { ok: true };
      }),
    };
    const service = new InvitationDeliveryService(authAdmin as never, mail as never, { apply: vi.fn() } as never);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const t1 = new Date('2026-12-05T10:00:00.000Z');
      vi.setSystemTime(t1);
      const first = service.deliver(db as never, PROFILE);
      await reached;
      expect(row.lastAttemptAt).toEqual(t1);

      const t2 = new Date('2026-12-05T10:20:00.000Z');
      vi.setSystemTime(t2);
      expect(await service.deliver(db as never, PROFILE)).toEqual({ delivered: false, step: 'auth', code: 'auth_unavailable' });
      expect(row.lastAttemptAt).toEqual(t2); // the overlapping attempt stamped the shared column

      vi.setSystemTime(new Date('2026-12-05T10:21:00.000Z'));
      releaseFirstMail();
      expect(await first).toEqual({ delivered: true });
    } finally {
      vi.useRealTimers();
    }

    // The move to `sent` carries the delivering attempt's own stamp, so the bridge dates the generation from t1.
    expect(sentUpdates).toHaveLength(1);
    expect(sentUpdates[0].lastAttemptAt).toEqual(new Date('2026-12-05T10:00:00.000Z'));
    expect(row).toMatchObject({ status: InvitationStatus.sent, lastAttemptAt: new Date('2026-12-05T10:00:00.000Z') });
  });
});
