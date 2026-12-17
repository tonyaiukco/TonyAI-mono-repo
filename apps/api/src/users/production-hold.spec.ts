import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@tonyai/db';
import { AuthAdminService } from './auth-admin.service';
import { AUTH_HOLD, AUTH_SYNC_LOCK_NAMESPACE, authSyncLockKey } from './auth-hold';
import { AuthSyncService } from './auth-sync.service';
import { InvitationAcceptanceService } from './invitation-acceptance.service';

const admin = { getUserById: vi.fn(), updateUserById: vi.fn(), generateLink: vi.fn() };
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: { admin } }) }));

// Also asserted by test_production_qualification_activation.py.
const id = 'a0b00000-0000-4000-8000-000000000001';
const mixedCaseId = 'A0b00000-0000-4000-8000-000000000001';
const signedKey = -330522801;
const hold = '9999-12-31T00:00:00.000+00:00';
const account = (until: string | null) => ({ data: { user: { id, banned_until: until } }, error: null });
function database(disabled: boolean) {
  const tx = {
    $executeRaw: vi.fn(),
    profile: {
      findUnique: vi.fn().mockResolvedValue({
        disabledAt: disabled ? new Date() : null, authSyncPendingSince: new Date(), authSyncGeneration: 42,
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const db = { $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) } as unknown as PrismaClient;
  return { db, tx };
}

describe('owner-only production activation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic');
    admin.getUserById.mockResolvedValue(account(hold));
    admin.updateUserById.mockResolvedValue({ error: null });
    return () => vi.unstubAllEnvs();
  });

  it('pins the Python activation protocol in the required API suite', () => {
    const read = (name: string) => readFileSync(resolve(__dirname, '../../../../infra/scripts', name), 'utf8');
    const python = read('production_qualification_activation.py');
    const held = read('production_relational.py').match(/^HOLD = '([^']+)'$/m)?.[1];
    expect(held, 'Python HOLD instant').toBe(AUTH_HOLD.replace('T', ' ').replace('Z', '+00'));
    expect(Number(python.match(/^AUTH_SYNC_LOCK_NAMESPACE = (0x[\da-fA-F]+)$/m)?.[1]), 'TAUS namespace').toBe(AUTH_SYNC_LOCK_NAMESPACE);
    expect(python, 'lock key derivation').toMatch(/def auth_sync_lock_key\(uid\):\s+(?:"{3}[^\n]+\s+)?return int\.from_bytes\(sha256\(uid\.lower\(\)\.encode\(\)\)\.digest\(\)\[:4\], 'big', signed=True\)/);
  });

  it('matches the owner activation lock keys for canonical and mixed-case IDs', () => {
    expect(AUTH_SYNC_LOCK_NAMESPACE).toBe(0x54415553);
    expect(authSyncLockKey(id)).toBe(signedKey);
    expect(authSyncLockKey(mixedCaseId)).toBe(signedKey);
    expect(AUTH_HOLD).toBe('9999-12-31T00:00:00Z');
  });

  it.each(['9999-12-31T00:00:00Z', '9999-12-31T00:00:00+00:00', '9999-12-31T00:00:00.000000Z', hold])(
    'protects the same instant in provider representation %s',
    async until => {
      admin.getUserById.mockResolvedValue(account(until));
      const service = new AuthAdminService();
      await expect(service.isHeld(id)).resolves.toBe(true);
      await service.setBanned(id, true);
      await service.setBanned(id, false);
      expect(admin.updateUserById).not.toHaveBeenCalled();
    },
  );

  it.each(['provider error', 'network error', 'invalid date', 'other user'])('keeps sync pending on %s', async problem => {
    if (problem === 'other user') admin.getUserById.mockResolvedValue({ data: { user: { id: 'other', banned_until: null } }, error: null });
    if (problem === 'provider error') admin.getUserById.mockResolvedValue({ data: { user: null }, error: { code: 'unexpected_failure' } });
    if (problem === 'network error') admin.getUserById.mockRejectedValue(new Error('unavailable'));
    if (problem === 'invalid date') admin.getUserById.mockResolvedValue(account('not-a-date'));
    const service = new AuthAdminService();
    await expect(service.setBanned(id, false)).rejects.toMatchObject({ code: 'auth_unavailable' });
    await expect(service.recoveryToken(id, 'held@example.invalid')).rejects.toMatchObject({ code: 'auth_unavailable' });
    const { db, tx } = database(false);
    await expect(new AuthSyncService(service).apply(db, id)).resolves.toBe(false);
    expect(tx.profile.updateMany).not.toHaveBeenCalled();
    expect(admin.updateUserById).not.toHaveBeenCalled();
    expect(admin.generateLink).not.toHaveBeenCalled();
  });

  it('finishes sync for a missing identity without changing Auth or minting a link', async () => {
    admin.getUserById.mockResolvedValue({ data: { user: null }, error: { code: 'user_not_found' } });
    const service = new AuthAdminService();
    const { db, tx } = database(true);
    await expect(new AuthSyncService(service).apply(db, id)).resolves.toBe(true);
    expect(tx.profile.updateMany).toHaveBeenCalledWith({
      where: { id, authSyncGeneration: 42 }, data: { authSyncPendingSince: null },
    });
    await expect(service.recoveryToken(id, 'unknown@example.invalid')).rejects.toMatchObject({ code: 'auth_user_missing' });
    expect(admin.updateUserById).not.toHaveBeenCalled();
    expect(admin.generateLink).not.toHaveBeenCalled();
  });

  it.each([true, false])('finishes sync and retry without changing HOLD for disabled=%s', async disabled => {
    const { db, tx } = database(disabled);
    const sync = new AuthSyncService(new AuthAdminService());
    for (const uid of [id, id.toUpperCase()]) expect(await sync.apply(db, uid)).toBe(true);
    expect(tx.profile.updateMany).toHaveBeenLastCalledWith({
      where: { id, authSyncGeneration: 42 }, data: { authSyncPendingSince: null },
    });
    expect(admin.updateUserById).not.toHaveBeenCalled();
  });

  it('refuses the invitation handoff and reset without minting a token', async () => {
    const service = new AuthAdminService();
    await expect(service.recoveryToken(id, 'held@example.invalid')).rejects.toMatchObject({ code: 'activation_hold' });
    const stub = {
      $queryRaw: vi.fn().mockResolvedValueOnce([{ profileId: id, email: 'held@example.invalid' }])
        .mockResolvedValueOnce([{ inUse: false }]),
      auditLog: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const acceptance = new InvitationAcceptanceService(stub as never, service, {} as never);
    await expect(acceptance.open('A'.repeat(43))).rejects.toMatchObject({ status: 410 });
    expect(admin.getUserById).toHaveBeenCalledTimes(2);
    expect(admin.generateLink).not.toHaveBeenCalled();
    expect(admin.updateUserById).not.toHaveBeenCalled();
  });

  it.each([true, false])('waits for the owner lock before the Auth read for disabled=%s', async disabled => {
    const { db, tx } = database(disabled);
    let unblock!: () => void;
    tx.$executeRaw.mockReturnValueOnce(new Promise<void>(resolve => { unblock = resolve; }));
    const running = new AuthSyncService(new AuthAdminService()).apply(db, mixedCaseId);
    await new Promise(resolve => setImmediate(resolve));
    expect(tx.$executeRaw).toHaveBeenCalledWith(expect.anything(), 0x54415553, signedKey);
    expect(tx.profile.findUnique).not.toHaveBeenCalled();
    expect(admin.getUserById).not.toHaveBeenCalled();
    admin.getUserById.mockResolvedValue(account(null));
    unblock();
    expect(await running).toBe(true);
    expect(admin.updateUserById).toHaveBeenCalledWith(id, expect.objectContaining({ ban_duration: disabled ? '876000h' : 'none' }));
  });

  it.each([true, false])('retains ordinary ban semantics for disabled=%s', async disabled => {
    for (const until of ['2099-01-01T00:00:00Z', new Date(Date.now() + 876000 * 3600000).toISOString(), '9998-12-31T00:00:00Z', '9999-12-31T00:00:01Z']) {
      admin.getUserById.mockResolvedValue(account(until));
      admin.updateUserById.mockClear();
      await new AuthAdminService().setBanned(id, disabled);
      expect(admin.updateUserById).toHaveBeenCalledWith(id, expect.objectContaining({ ban_duration: disabled ? '876000h' : 'none' }));
    }
  });
});
