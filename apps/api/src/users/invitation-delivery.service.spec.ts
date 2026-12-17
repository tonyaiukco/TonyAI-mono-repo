/**
 * phase3-round2-access-tree-and-upload (design Decision 3, task 2.1): one
 * invitation GENERATION is delivered — its own organisation, audience and
 * delivery state. DB-free: an in-memory generation applies each update under
 * its `openKey` filter, as PostgreSQL would.
 */
import { describe, expect, it, vi } from 'vitest';
import { AuthAdminError } from './auth-admin.service';
import { InvitationDeliveryService } from './invitation-delivery.service';
import { invitationDigest } from './invitation-issuances';

const GEN = 'gen-1';

function harness(over: Partial<{
  audience: string;
  expiryBasis: string;
  expiresAt: Date;
  open: boolean;
  acceptedAt: Date | null;
  removedAt: Date | null;
  offboardedAt: Date | null;
  disabledAt: Date | null;
}> = {}) {
  const row: Record<string, unknown> = {
    openKey: over.open === false ? null : 'p:org-b',
    attempts: 0,
    lastAttemptAt: null,
    sentAt: null,
    verifierDigest: null,
    lastErrorStep: null,
    lastErrorCode: null,
  };
  const db = {
    $queryRaw: vi.fn(async () => [{ linked: true }]),
    platformStaff: { findUnique: vi.fn(async () => null) },
    invitationIssuance: {
      findUnique: vi.fn(async () => ({
        profileId: 'p',
        openKey: row.openKey,
        expiryBasis: over.expiryBasis ?? 'issuance',
        expiresAt: over.expiresAt ?? new Date(Date.now() + 86_400_000),
        audience: over.audience === 'bootstrap' ? 'existing_identity' : over.audience ?? 'new_account',
        language: 'tr',
        issuedBy: null,
        recipientEmail: 'a@x.io',
        membership: {
          invitationIssuances: over.audience === 'bootstrap' ? [{ id: GEN }] : [],
          acceptedAt: over.acceptedAt ?? null,
          removedAt: over.removedAt ?? null,
          // The generation's own organisation — not the person's home.
          organisation: { legalName: 'Org B', tradingName: null, offboardedAt: over.offboardedAt ?? null },
          profile: { fullName: 'A', disabledAt: over.disabledAt ?? null, language: 'en' },
        },
      })),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; openKey: { not: null } }; data: Record<string, unknown> }) => {
        if (where.id !== GEN || row.openKey === null) return { count: 0 };
        for (const [k, v] of Object.entries(data)) row[k] = k === 'attempts' ? (row.attempts as number) + 1 : v;
        return { count: 1 };
      }),
    },
    profile: {
      findUnique: vi.fn(async () => ({ disabledAt: null })),
      updateMany: vi.fn(),
    },
    consent: { count: vi.fn(async () => 0) },
  };
  const links: string[] = [];
  const mail = {
    config: {},
    invitationLink: vi.fn((secret: string) => {
      links.push(secret);
      return `https://app/invitation#token=${secret}`;
    }),
    send: vi.fn(async () => ({ ok: true })),
  };
  const authAdmin = { isHeld: vi.fn(async (_id: string) => false), ensureUser: vi.fn(async () => ({ banned: false })) };
  const authSync = { apply: vi.fn(async () => true) };
  const service = new InvitationDeliveryService(authAdmin as never, mail as never, authSync as never);
  return { db, row, mail, authAdmin, authSync, links, service };
}

describe('InvitationDeliveryService — one generation', () => {
  it.each(['new_account', 'existing_identity', 'bootstrap'])('checks HOLD before any work for %s', async audience => {
    const { db, authAdmin, authSync, mail, service } = harness({ audience });
    authAdmin.isHeld.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('unavailable'));
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: false, skipped: 'held' });
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: false, step: 'auth', code: 'auth_unavailable' });
    expect(authAdmin.isHeld).toHaveBeenCalledWith('p');
    expect(db.profile.updateMany).not.toHaveBeenCalled();
    expect(db.invitationIssuance.updateMany).not.toHaveBeenCalled();
    expect(authAdmin.ensureUser).not.toHaveBeenCalled();
    expect(authSync.apply).not.toHaveBeenCalled();
    expect(mail.invitationLink).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: true });
  });

  it.each([
    ['new_account', null, 'auth_unavailable'],
    ['bootstrap', null, 'auth_unavailable'],
    ['bootstrap', new Date(), 'auth_user_missing'],
  ] as const)('refuses %s with disabledAt=%s on %s before provisioning', async (audience, disabledAt, code) => {
    const { db, mail, authAdmin, authSync, service } = harness({ audience, disabledAt });
    authAdmin.isHeld.mockRejectedValueOnce(new AuthAdminError(code));
    expect(await service.deliver(db as never, GEN), 'provider failure must not start provisioning').toEqual({
      delivered: false, step: 'auth', code: 'auth_unavailable',
    });
    expect(authAdmin.isHeld).toHaveBeenCalledWith('p');
    expect(db.invitationIssuance.updateMany).not.toHaveBeenCalled();
    expect(db.profile.updateMany).not.toHaveBeenCalled();
    expect(authAdmin.ensureUser).not.toHaveBeenCalled();
    expect(authSync.apply).not.toHaveBeenCalled();
    expect(mail.invitationLink).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it.each(['new_account', 'bootstrap', 'existing_identity'])('permits missing Auth only when provisioning %s', async audience => {
    const { db, authAdmin, service } = harness({ audience });
    authAdmin.isHeld.mockRejectedValueOnce(new AuthAdminError('auth_user_missing'));
    const result = await service.deliver(db as never, GEN);
    if (audience === 'existing_identity') {
      expect(result).toEqual({ delivered: false, step: 'auth', code: 'auth_unavailable' });
      expect(db.invitationIssuance.updateMany).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ delivered: true });
      expect(authAdmin.ensureUser).toHaveBeenCalledOnce();
    }
  });

  it("delivers a new account's generation: the Auth user, an application link in its organisation's language, the digest stored once sent", async () => {
    const { db, row, mail, authAdmin, links, service } = harness();
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: true });
    expect(authAdmin.ensureUser).toHaveBeenCalledWith('p', 'a@x.io');
    expect(mail.send).toHaveBeenCalledWith('a@x.io', expect.objectContaining({ kind: 'invitation', language: 'tr', organisation: 'Org B' }));
    expect(row.verifierDigest).toBe(invitationDigest(links[0]!));
    // Only the digest is stored: the secret is in the email alone.
    expect(JSON.stringify(row)).not.toContain(links[0]);
    expect(row).toMatchObject({ attempts: 1, lastErrorStep: null });
  });

  it("an existing identity's generation has no Auth step: it is accepted with the person's own credentials", async () => {
    const { db, authAdmin, service } = harness({ audience: 'existing_identity' });
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: true });
    expect(authAdmin.ensureUser).not.toHaveBeenCalled();
  });

  it('a failed email keeps the link an earlier attempt delivered, and records the step and code', async () => {
    const { db, row, mail, links, service } = harness();
    await service.deliver(db as never, GEN);
    const delivered = row.verifierDigest;
    mail.send.mockResolvedValueOnce({ ok: false, code: 'smtp_failed' } as never);
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: false, step: 'email', code: 'smtp_failed' });
    expect(row.verifierDigest).toBe(delivered);
    expect(links).toHaveLength(2);
    expect(row).toMatchObject({ lastErrorStep: 'email', lastErrorCode: 'smtp_failed', attempts: 2 });
  });

  it("dates a delivery from its own attempt: an overlapping attempt that stamps later and fails never lends it its time", async () => {
    const { db, row, mail, authAdmin, service } = harness();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const atMail = new Promise<void>((r) => { reached = r; });
    mail.send.mockImplementationOnce(async () => { reached(); await held; return { ok: true }; });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const t1 = new Date('2026-12-06T10:00:00.000Z');
      vi.setSystemTime(t1);
      const first = service.deliver(db as never, GEN);
      await atMail;
      vi.setSystemTime(new Date('2026-12-06T10:20:00.000Z'));
      authAdmin.ensureUser.mockRejectedValueOnce(new AuthAdminError('auth_unavailable'));
      expect(await service.deliver(db as never, GEN)).toEqual({ delivered: false, step: 'auth', code: 'auth_unavailable' });
      vi.setSystemTime(new Date('2026-12-06T10:21:00.000Z'));
      release();
      expect(await first).toEqual({ delivered: true });
    } finally {
      vi.useRealTimers();
    }
    expect(row.lastAttemptAt).toEqual(new Date('2026-12-06T10:00:00.000Z'));
  });

  it.each([
    ['a closed generation', { open: false }, 'not_pending'],
    ['a legacy (Auth-link) generation, which never gains an application link', { expiryBasis: 'auth_link' }, 'not_pending'],
    ['an accepted membership', { acceptedAt: new Date() }, 'not_pending'],
    ['a generation past its seven days', { expiresAt: new Date(Date.now() - 1000) }, 'not_pending'],
    ['a disabled identity', { disabledAt: new Date() }, 'disabled'],
    ["an offboarded organisation (the generation's own)", { offboardedAt: new Date() }, 'disabled'],
    ['a membership this organisation ended', { removedAt: new Date() }, 'disabled'],
  ] as const)('sends nothing for %s', async (_label, over, skipped) => {
    const { db, mail, row, service } = harness(over);
    expect(await service.deliver(db as never, GEN)).toEqual({ delivered: false, skipped });
    expect(mail.send).not.toHaveBeenCalled();
    expect(row.attempts).toBe(0);
  });
});
