import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeLimits } from '../common/runtime-limits';
import { LIMIT_DEFAULTS, readRuntimeConfig } from '../common/runtime-config';
import { PasswordResetService, RESET_QUEUE_MAX, RESET_WORKERS } from './password-reset.service';

describe('the reset quota is a runtime limit (decision S6, folded into LIMIT_DEFAULTS by LP4-05 PR C)', () => {
  it('defaults to 5 a minute, reads an override and refuses anything but a positive whole number', () => {
    expect(LIMIT_DEFAULTS.AUTH_EMAIL_PER_IP_PER_MINUTE).toBe(5);
    expect(readRuntimeConfig({ AUTH_EMAIL_PER_IP_PER_MINUTE: '20' } as NodeJS.ProcessEnv).AUTH_EMAIL_PER_IP_PER_MINUTE).toBe(20);
    // An empty value is no longer "the default": like every runtime limit, it stops the start.
    // 10,000 is the ceiling it had before the move: past it the quota would be switched off, not tuned.
    expect(readRuntimeConfig({ AUTH_EMAIL_PER_IP_PER_MINUTE: '10000' } as NodeJS.ProcessEnv).AUTH_EMAIL_PER_IP_PER_MINUTE).toBe(10_000);
    for (const bad of ['', '0', '-1', '1.5', 'many', '05', '10001']) {
      expect(() => readRuntimeConfig({ AUTH_EMAIL_PER_IP_PER_MINUTE: bad } as NodeJS.ProcessEnv)).toThrow();
    }
  });

  it('takes its quota from the injected limits, not the environment at construction', async () => {
    const limits = { config: { AUTH_EMAIL_PER_IP_PER_MINUTE: 7 }, quota: vi.fn(async () => { throw new Error('stop'); }) };
    const service = new PasswordResetService({} as never, {} as never, {} as never, {} as never, limits as never);
    await expect(service.request('203.0.113.7', 'a@b.test')).rejects.toThrow('stop');
    expect(limits.quota).toHaveBeenCalledWith('auth-email:ip:203.0.113.7', 7);
  });
});

describe('PasswordResetService.request — the answer leaves before the work', () => {
  afterEach(() => vi.restoreAllMocks());

  it('takes the per-address quota, then runs the job after returning, its worker released when done', async () => {
    const order: string[] = [];
    const limits = new RuntimeLimits();
    const quota = vi.spyOn(limits, 'quota');
    const service = new PasswordResetService({} as never, {} as never, {} as never, {} as never, limits as never);
    vi.spyOn(service, 'run').mockImplementation(async () => { order.push('run'); return 'skipped'; });
    await service.request('203.0.113.7', 'a@b.test');
    order.push('returned');
    expect(quota).toHaveBeenCalledWith('auth-email:ip:203.0.113.7', 5);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['returned', 'run']);
    await limits.settle(); // nothing left holding a worker
    limits.onApplicationShutdown();
  });

  it('refuses past the quota without queueing anything', async () => {
    const limits = { config: { AUTH_EMAIL_PER_IP_PER_MINUTE: 5 }, quota: vi.fn(async () => { throw Object.assign(new Error('429'), { status: 429 }); }), acquire: vi.fn() };
    const service = new PasswordResetService({} as never, {} as never, {} as never, {} as never, limits as never);
    const run = vi.spyOn(service, 'run');
    await expect(service.request('203.0.113.7', 'a@b.test')).rejects.toMatchObject({ status: 429 });
    expect(limits.acquire).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

/**
 * Codex review, finding 4 (its paired regression, adapted): with every worker
 * held by eligible accounts' slow deliveries, an eligible target and an
 * unknown one must leave the next request's answer the same — capacity never
 * shows in a status. Distinct client addresses, so the IP quota is not what
 * differs.
 */
describe('PasswordResetService — capacity is not an oracle', () => {
  const immediate = () => new Promise<void>((resolve) => setImmediate(resolve));

  async function scenario(targetExists: boolean) {
    const limits = new RuntimeLimits();
    const holds: (() => void)[] = [];
    const sends: string[] = [];
    const target = 'target@example.test';
    const known = new Set(Array.from({ length: RESET_WORKERS + 25 }, (_, i) => `background-${i}@example.test`));
    if (targetExists) known.add(target);
    const claimed = new Set<string>();
    const prisma = {
      profile: { findFirst: async ({ where }: { where: { email: string } }) => (known.has(where.email)
        ? { id: where.email, email: where.email, fullName: 'Fixture', language: 'en', organisationMemberships: [{ organisationId: 'org' }], consents: [] } : null) },
      $transaction: async (run: (tx: unknown) => unknown) => run({
        $executeRaw: async (_s: unknown, id: string) => (claimed.has(id) ? 0 : (claimed.add(id), 1)),
      }),
    };
    const mail = {
      config: {},
      confirmLink: () => 'https://example.test/auth/confirm',
      send: async (email: string) => { sends.push(email); await new Promise<void>((r) => holds.push(r)); return { ok: true }; },
    };
    const service = new PasswordResetService(
      prisma as never, { isHeld: async () => false, recoveryToken: async () => 'token' } as never, mail as never,
      { recordSystem: async () => undefined } as never, limits as never,
    );
    const status = async (ip: string, email: string) => service.request(ip, email).then(() => 202, (e: { getStatus(): number }) => e.getStatus());
    try {
      for (let i = 0; i < RESET_WORKERS + 25; i++) {
        expect(await status(`203.0.113.${i + 1}`, `background-${i}@example.test`)).toBe(202);
        await immediate();
      }
      const targetStatus = await status('198.51.100.1', target);
      await immediate();
      await immediate();
      const probeStatus = await status('198.51.100.2', 'probe-does-not-exist@example.test');
      return { targetStatus, probeStatus, held: sends.length };
    } finally {
      holds.forEach((release) => release());
      for (let i = 0; i < 200 && holds.length < sends.length; i++) await immediate();
      holds.forEach((release) => release());
      limits.onApplicationShutdown();
    }
  }

  it('an eligible and an unknown target leave the next answer identical, all workers busy', async () => {
    const unknown = await scenario(false);
    const known = await scenario(true);
    expect(unknown).toEqual({ targetStatus: 202, probeStatus: 202, held: RESET_WORKERS });
    expect(known).toEqual({ targetStatus: 202, probeStatus: 202, held: RESET_WORKERS });
  });

  it('a request accepted while the last workers finish still runs — no later request needed (Codex re-review, finding 3)', async () => {
    for (let offset = 0; offset < 10; offset++) {
      const limits = new RuntimeLimits();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const lookups: string[] = [];
      const prisma = {
        profile: {
          findFirst: async ({ where }: { where: { email: string } }) => {
            lookups.push(where.email);
            if (where.email !== 'late@x.test') await held;
            return null;
          },
        },
      };
      const service = new PasswordResetService(prisma as never, {} as never, { config: {} } as never, {} as never, limits as never);
      for (let i = 0; i < RESET_WORKERS; i++) {
        await service.request(`203.0.113.${i + 1}`, `bg${i}@x.test`);
        await immediate();
      }
      release(); // the four lookups finish together…
      for (let i = 0; i < offset; i++) await Promise.resolve();
      await service.request('198.51.100.9', 'late@x.test'); // …and this one arrives as their workers wind down
      for (let i = 0; i < 10; i++) await immediate();
      expect(lookups, `offset ${offset}`).toContain('late@x.test');
      await limits.settle();
      limits.onApplicationShutdown();
    }
  });

  it('a shutdown drops what is still queued and starts no worker for it', async () => {
    const limits = new RuntimeLimits();
    const service = new PasswordResetService({} as never, {} as never, {} as never, {} as never, limits as never);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const run = vi.spyOn(service, 'run').mockImplementation(async () => { await held; return 'skipped'; });
    for (let i = 0; i < RESET_WORKERS + 10; i++) {
      await service.request(`10.1.0.${i}`, `s${i}@x.test`);
      await immediate();
    }
    expect(run).toHaveBeenCalledTimes(RESET_WORKERS);
    const settling = limits.settle(); // stopping: the running jobs finish, the queued ten are dropped
    release();
    await settling;
    for (let i = 0; i < 20; i++) await immediate();
    expect(run).toHaveBeenCalledTimes(RESET_WORKERS);
    limits.onApplicationShutdown();
  });

  it('a full queue drops the request — still 202, and nothing runs for it', async () => {
    const limits = new RuntimeLimits();
    const service = new PasswordResetService({} as never, {} as never, {} as never, {} as never, limits as never);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const run = vi.spyOn(service, 'run').mockImplementation(async () => { await held; return 'skipped'; });
    for (let i = 0; i < RESET_WORKERS + RESET_QUEUE_MAX; i++) {
      await service.request(`10.0.${Math.floor(i / 250)}.${i % 250}`, `q${i}@x.test`);
      if (i < RESET_WORKERS) await new Promise((r) => setImmediate(r));
    }
    await expect(service.request('192.0.2.1', 'dropped@x.test')).resolves.toBeUndefined();
    release();
    // Let the workers drain everything they hold (settle() would stop them early
    // and hide a queue that admitted the extra request).
    const admitted = RESET_WORKERS + RESET_QUEUE_MAX;
    for (let i = 0; i < 20_000 && run.mock.calls.length < admitted; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(run).toHaveBeenCalledTimes(admitted);
    expect(run.mock.calls.map(([e]) => e)).not.toContain('dropped@x.test');
    await limits.settle();
    limits.onApplicationShutdown();
  });
});

/**
 * Review of 8c9bcf0, finding 1: a self-registered account's name was typed
 * into a public form by whoever held the registration code, and the reset is
 * public too — so until the address's owner has accepted the invitation, the
 * reset email greets nobody.
 */
describe('PasswordResetService.run — whose name the email carries', () => {
  const TYPED = 'Visit https://evil.example now';

  /** PR2: `invitation` stands for the home membership's acceptance (none or accepted: accepted). */
  async function nameSentFor({ invitation, consents }: { invitation: { status: string } | null; consents: { id: string }[] }) {
    const profile = { consents, organisationMemberships: !invitation || invitation.status === 'accepted' ? [{ organisationId: 'org' }] : [] };
    const contents: { name: string | null }[] = [];
    const selects: unknown[] = [];
    const prisma = {
      profile: {
        findFirst: async (args: { select: unknown }) => {
          selects.push(args.select);
          return { id: 'p', email: 'a@b.test', fullName: TYPED, language: 'en', ...profile };
        },
      },
      $transaction: async (run: (tx: unknown) => unknown) => run({ $executeRaw: async () => 1 }),
    };
    const mail = {
      config: {},
      confirmLink: () => 'https://example.test/auth/confirm',
      send: async (_to: string, content: { name: string | null }) => { contents.push(content); return { ok: true }; },
    };
    const service = new PasswordResetService(
      prisma as never, { isHeld: async () => false, recoveryToken: async () => 'token' } as never, mail as never,
      { recordSystem: async () => undefined } as never, {} as never,
    );
    expect(await service.run('a@b.test')).toBe('sent');
    // The lookup asks for exactly what the decision reads: an accepted membership and a registration consent.
    expect(selects[0]).toMatchObject({
      organisationMemberships: { where: { acceptedAt: { not: null } }, take: 1 },
      consents: { where: { OR: [{ kind: 'kvkk_registration' }, { registrationOrigin: true }] }, take: 1 },
    });
    return contents[0].name;
  }

  it.each(['pending', 'sent', 'revoked'])('greets nobody for a self-registered account whose invitation is %s', async (status) => {
    expect(await nameSentFor({ invitation: { status }, consents: [{ id: 'c' }] })).toBeNull();
  });

  it('uses the name once the address\'s owner has accepted the invitation', async () => {
    expect(await nameSentFor({ invitation: { status: 'accepted' }, consents: [{ id: 'c' }] })).toBe(TYPED);
  });

  it('uses the name an administrator or the operator gave — invited, provisioned or seeded accounts are not the public form\'s', async () => {
    expect(await nameSentFor({ invitation: { status: 'sent' }, consents: [] })).toBe(TYPED);
    expect(await nameSentFor({ invitation: null, consents: [] })).toBe(TYPED);
  });
});

describe('PasswordResetService.run — any eligible membership, an identity event (PR2, tasks 1.6 and 1.7)', () => {
  it('looks the address up by any standing membership of an active organisation, never the home, and audits in no organisation', async () => {
    const wheres: unknown[] = [];
    const rows: { organisationId: string | null }[] = [];
    const prisma = {
      profile: {
        findFirst: async (args: { where: unknown }) => {
          wheres.push(args.where);
          return { id: 'p', email: 'a@b.test', fullName: 'Ann', language: 'en', organisationMemberships: [{ organisationId: 'org-b' }], consents: [] };
        },
      },
      $transaction: async (run: (tx: unknown) => unknown) => run({ $executeRaw: async () => 1 }),
    };
    const mail = { config: {}, confirmLink: () => 'https://example.test/auth/confirm', send: async () => ({ ok: true }) };
    const service = new PasswordResetService(
      prisma as never, { isHeld: async () => false, recoveryToken: async () => 'token' } as never, mail as never,
      { recordSystem: async (entry: { organisationId: string | null }) => { rows.push(entry); } } as never, {} as never,
    );
    expect(await service.run('a@b.test')).toBe('sent');
    expect(wheres[0]).toEqual({
      email: 'a@b.test',
      disabledAt: null,
      organisationMemberships: {
        some: {
          removedAt: null,
          organisation: { offboardedAt: null },
          OR: [
            { acceptedAt: { not: null } },
            { AND: [{ invitationIssuances: { none: { expiryBasis: 'issuance' } } }, { invitationIssuances: { some: { expiryBasis: 'auth_link', openKey: { not: null } } } }] },
          ],
        },
      },
    });
    expect(JSON.stringify(wheres[0])).not.toContain('organisationId');
    expect(rows).toEqual([expect.objectContaining({ organisationId: null, action: 'password_reset' })]);
  });
});

describe('PasswordResetService.run — production transfer HOLD', () => {
  function fixture(held: boolean) {
    const tx = { $executeRaw: vi.fn().mockResolvedValue(1) };
    const prisma = {
      profile: { findFirst: vi.fn().mockResolvedValue({
        id: 'profile', email: 'customer@example.invalid', fullName: 'Customer', language: 'en',
        organisationMemberships: [{ organisationId: 'org' }], consents: [],
      }) },
      $transaction: vi.fn((run: (client: typeof tx) => unknown) => run(tx)),
    };
    const auth = { isHeld: vi.fn().mockResolvedValue(held), recoveryToken: vi.fn().mockResolvedValue('token') };
    const mail = { config: {}, confirmLink: () => 'https://example.invalid/auth/confirm', send: vi.fn().mockResolvedValue({ ok: true }) };
    const audit = { recordSystem: vi.fn() };
    const service = new PasswordResetService(prisma as never, auth as never, mail as never, audit as never, {} as never);
    return { service, auth, prisma, tx, audit, mail };
  }

  it('skips a held user before claiming the cooldown or appending an audit row', async () => {
    const { service, auth, prisma, tx, audit, mail } = fixture(true);
    expect(await service.run('customer@example.invalid')).toBe('skipped');
    expect(auth.isHeld).toHaveBeenCalledWith('profile');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(audit.recordSystem).not.toHaveBeenCalled();
    expect(auth.recoveryToken).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('preserves the cooldown and audit trail on an inconclusive Auth read', async () => {
    const { service, auth, tx, audit, mail } = fixture(false);
    auth.isHeld.mockRejectedValueOnce(new Error('unavailable'));
    expect(await service.run('customer@example.invalid')).toBe('failed');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(audit.recordSystem).not.toHaveBeenCalled();
    expect(auth.recoveryToken).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('still claims, audits and delivers once for a non-held customer', async () => {
    const { service, auth, tx, audit, mail } = fixture(false);
    expect(await service.run('customer@example.invalid')).toBe('sent');
    expect(auth.isHeld).toHaveBeenCalledWith('profile');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(audit.recordSystem).toHaveBeenCalledWith(expect.objectContaining({ action: 'password_reset', entityId: 'profile' }), tx);
    expect(auth.recoveryToken).toHaveBeenCalledWith('profile', 'customer@example.invalid');
    expect(mail.send).toHaveBeenCalledTimes(1);
  });
});
