import { UserRole } from '@tonyai/db';
import { describe, expect, it, vi } from 'vitest';
import type { AuthSyncService } from '../users/auth-sync.service';
import type { InvitationDeliveryService } from '../users/invitation-delivery.service';
import { OnboardingOperator, provesAttempt } from './onboarding-operator';

// The live rule's own reads are pinned in record-approver.spec; here it answers one route.
vi.mock('../activity-records/record-approver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../activity-records/record-approver')>()),
  liveRouteOf: vi.fn(async () => ({ queue: 'company_super_admins', reason: 'company_super_admin' })),
}));

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';

/** The owner check: every table belongs to the login. */
const OWNER_ROWS = [{ relname: 'invitations', owner: 'postgres', login: 'postgres', acting: 'postgres' }];

/**
 * An owner connection for an address already provisioned (PR2: its masterkey
 * membership of ORG, not accepted, with a sent generation). `stillOpen`: the
 * generation is still open when the re-send locks it.
 */
function ownerDb(stillOpen: boolean) {
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO invitation_issuances')) return [{ id: 'gen-new', expiresAt: new Date('2026-12-13') }];
      if (sql.includes('open_key =')) return stillOpen ? [{ id: 'gen-old', audience: 'new_account', language: 'en' }] : [];
      throw new Error(`unexpected raw query: ${sql}`);
    }),
    invitationIssuance: { updateMany: vi.fn(async () => ({ count: 1 })) },
    auditLog: { create: vi.fn() },
  };
  return {
    tx,
    db: {
      $queryRaw: vi.fn(async () => OWNER_ROWS),
      profile: { findUnique: vi.fn(async () => ({ id: ADMIN, organisationId: ORG, organisation: { legalName: 'Org' } })) },
      organisationMembership: {
        findUnique: vi.fn(async () => ({
          role: UserRole.masterkey,
          acceptedAt: null,
          removedAt: null,
          organisation: { offboardedAt: null },
          invitationIssuances: [{ id: 'gen-old', openKey: `${ADMIN}:${ORG}`, sentAt: new Date('2026-12-01'), cancelledAt: null, expiryBasis: 'issuance' }],
        })),
      },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
}

describe('OnboardingOperator.provision — re-sending an unaccepted invitation (R2; PR2: a new generation)', () => {
  const input = { organisationId: ORG, adminEmail: 'admin@org.test', adminName: 'A', language: 'en' as const };

  it('supersedes the sent generation with a new one, audits it with the operator, and delivers the new one', async () => {
    const { db, tx } = ownerDb(true);
    const deliver = vi.fn(async () => ({ delivered: true as const }));
    const operator = new OnboardingOperator(db as never, 'ops@x.io', { deliver } as unknown as InvitationDeliveryService, {} as AuthSyncService);
    const report = await operator.provision(input, true);
    expect(report).toMatchObject({ resent: true, admin: { invitation: 'sent' }, delivery: { delivered: true } });
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: null, action: 'invite', diff: expect.objectContaining({ resend: true, operator: 'ops@x.io', generationId: 'gen-new', supersedes: 'gen-old' }) }),
    }));
    expect(tx.invitationIssuance.updateMany).toHaveBeenCalledWith({ where: { id: 'gen-old', openKey: { not: null } }, data: expect.objectContaining({ supersededAt: expect.any(Date), openKey: null }) });
    expect(deliver).toHaveBeenCalledWith(db, 'gen-new');
  });

  it('a dry run says whether --apply would re-send, and changes nothing', async () => {
    const { db, tx } = ownerDb(true);
    const deliver = vi.fn();
    const operator = new OnboardingOperator(db as never, 'ops@x.io', { deliver } as unknown as InvitationDeliveryService, {} as AuthSyncService);
    expect(await operator.provision(input, false)).toMatchObject({ applied: false, resent: true, delivery: null });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.invitationIssuance.updateMany).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('says nothing was re-sent, and sends nothing, when the invitation was accepted or cancelled meanwhile', async () => {
    const { db, tx } = ownerDb(false);
    const deliver = vi.fn();
    const operator = new OnboardingOperator(db as never, 'ops@x.io', { deliver } as unknown as InvitationDeliveryService, {} as AuthSyncService);
    const report = await operator.provision(input, true);
    expect(report).toMatchObject({ resent: false, delivery: null });
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('refuses an address with no membership of the named organisation, naming none of its others', async () => {
    const { db } = ownerDb(true);
    db.organisationMembership.findUnique.mockResolvedValueOnce(null as never);
    const operator = new OnboardingOperator(db as never, 'ops@x.io', { deliver: vi.fn() } as unknown as InvitationDeliveryService, {} as AuthSyncService);
    await expect(operator.provision(input, true)).rejects.toThrow(/no membership of that organisation/);
  });
});

describe('OnboardingOperator.reenable — a disabled shared identity (PR2, task 1.5)', () => {
  function reenableDb(eligible: number, disabled = true) {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      organisationMembership: { count: vi.fn(async () => eligible) },
      profile: { updateMany: vi.fn(async () => ({ count: disabled ? 1 : 0 })) },
      auditLog: { create: vi.fn() },
    };
    const db = {
      $queryRaw: vi.fn(async () => OWNER_ROWS),
      profile: { findUnique: vi.fn(async () => ({ disabledAt: disabled ? new Date() : null, authSyncPendingSince: null })) },
      organisationMembership: { count: vi.fn(async () => eligible) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const authSync = { apply: vi.fn(async () => true) } as unknown as AuthSyncService;
    return { db, tx, authSync };
  }

  it('enables the identity once, as one event in no organisation, and applies the unban; a retry changes nothing and retries Auth', async () => {
    const { db, tx, authSync } = reenableDb(2);
    const operator = new OnboardingOperator(db as never, 'ops@x.io', {} as InvitationDeliveryService, authSync);
    expect(await operator.reenable(ADMIN.toUpperCase(), true)).toMatchObject({ applied: true, changed: true, eligibleMemberships: 2 });
    expect(tx.profile.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: ADMIN, disabledAt: { not: null } } }));
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ organisationId: null, action: 'enable', entityId: ADMIN, diff: expect.objectContaining({ memberships: 2, operator: 'ops@x.io' }) }),
    }));
    // Only accepted, standing memberships of active organisations count; nothing else is touched (no grant, no membership).
    expect(db.organisationMembership.count).toHaveBeenCalledWith({
      where: { profileId: ADMIN, removedAt: null, acceptedAt: { not: null }, organisation: { offboardedAt: null } },
    });
    expect(Object.keys(tx)).toEqual(['$executeRaw', 'organisationMembership', 'profile', 'auditLog']);
    const again = reenableDb(2, false);
    const op2 = new OnboardingOperator(again.db as never, 'ops@x.io', {} as InvitationDeliveryService, again.authSync);
    expect(await op2.reenable(ADMIN, true)).toMatchObject({ changed: false });
    expect(again.tx.auditLog.create).not.toHaveBeenCalled();
    expect(again.authSync.apply).toHaveBeenCalledWith(again.db, ADMIN);
  });

  it('refuses an identity with nothing standing to return to, and a dry run writes nothing', async () => {
    const none = reenableDb(0);
    await expect(new OnboardingOperator(none.db as never, 'ops@x.io', {} as InvitationDeliveryService, none.authSync).reenable(ADMIN, true))
      .rejects.toThrow(/nothing to re-enable/);
    const dry = reenableDb(1);
    expect(await new OnboardingOperator(dry.db as never, 'ops@x.io', {} as InvitationDeliveryService, dry.authSync).reenable(ADMIN, false))
      .toMatchObject({ applied: false, changed: false });
    expect(dry.db.$transaction).not.toHaveBeenCalled();
  });
});

/** An owner connection with no profile for the address: a first provisioning. */
function newAddressDb() {
  const SUB = '33333333-3333-4333-8333-333333333333';
  const tx = {
    $executeRaw: vi.fn(async () => 0),
    organisation: {
      create: vi.fn(async () => ({ id: ORG })),
      findUniqueOrThrow: vi.fn(async () => ({ offboardedAt: null })),
    },
    subsidiary: { create: vi.fn(async () => ({ id: SUB })) },
    profile: { create: vi.fn() },
    // PR2: the first generation, written by the operator's own transaction.
    $queryRaw: vi.fn(async () => [{ id: 'gen-1', expiresAt: new Date('2026-12-13') }]),
    auditLog: { create: vi.fn() },
  };
  return {
    SUB,
    tx,
    db: {
      $queryRaw: vi.fn(async () => [{ relname: 'invitations', owner: 'postgres', login: 'postgres', acting: 'postgres' }]),
      profile: { findUnique: vi.fn(async () => null) },
      organisation: { findUnique: vi.fn(async () => ({ offboardedAt: null })) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
}

describe('OnboardingOperator.provision — the default subsidiary (UAT round 2, K1)', () => {
  const NEW = {
    organisation: { legalName: 'Örnek Gıda A.Ş.', tradingName: 'Örnek', country: 'TR', geographyCode: 'TR', reportingCurrency: 'TRY', sector: 'Food' },
    adminEmail: 'admin@ornek.test',
    adminName: 'Ayşe',
    language: 'tr' as const,
  };
  const delivered = () => ({ deliver: vi.fn(async () => ({ delivered: true as const })) }) as unknown as InvitationDeliveryService;

  it('creates it with a new organisation, in the same transaction, named and placed like the organisation', async () => {
    const { db, tx, SUB } = newAddressDb();
    const operator = new OnboardingOperator(db as never, 'ops@x.io', delivered(), {} as AuthSyncService);
    const report = await operator.provision(NEW, true);
    expect(report).toMatchObject({ applied: true, organisation: { id: ORG, created: true }, subsidiary: { id: SUB, created: true } });
    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(tx.subsidiary.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organisationId: ORG, legalName: 'Örnek Gıda A.Ş.', tradingName: 'Örnek', sector: 'Food', geographyCode: 'TR',
        includedScopes: [1, 2], trackingGranularity: 'subsidiary', reportingStatus: 'active',
      }),
      select: { id: true },
    });
    const audits = tx.auditLog.create.mock.calls.map((c) => (c as unknown as [{ data: { entity: string; userId: null; diff: Record<string, unknown> } }])[0].data);
    expect(audits.map((a) => a.entity)).toEqual(['organisation', 'subsidiary', 'invitation']);
    const row = audits[1];
    expect(row.userId).toBeNull();
    expect(row.diff).toMatchObject({ operator: 'ops@x.io', source: 'onboarding:provision', default: true, geographyCode: 'TR' });
    expect(JSON.stringify(row.diff)).not.toContain('Örnek');
  });

  it('a dry run says --apply would create it, and writes nothing', async () => {
    const { db, tx } = newAddressDb();
    const operator = new OnboardingOperator(db as never, 'ops@x.io', delivered(), {} as AuthSyncService);
    expect(await operator.provision(NEW, false)).toMatchObject({ applied: false, subsidiary: { id: null, created: true } });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.subsidiary.create).not.toHaveBeenCalled();
  });

  it('adds none when an administrator is added to an existing organisation — applied or dry run', async () => {
    const input = { organisationId: ORG, adminEmail: 'second@ornek.test', adminName: 'B', language: 'en' as const };
    for (const apply of [false, true]) {
      const { db, tx } = newAddressDb();
      const operator = new OnboardingOperator(db as never, 'ops@x.io', delivered(), {} as AuthSyncService);
      expect(await operator.provision(input, apply)).toMatchObject({ applied: apply, organisation: { id: ORG, created: false }, subsidiary: { id: null, created: false } });
      expect(tx.organisation.create).not.toHaveBeenCalled();
      expect(tx.subsidiary.create).not.toHaveBeenCalled();
    }
  });

  it('adds none on a re-run for an address already provisioned', async () => {
    const { db } = ownerDb(true);
    const operator = new OnboardingOperator(db as never, 'ops@x.io', delivered(), {} as AuthSyncService);
    const report = await operator.provision({ organisationId: ORG, adminEmail: 'admin@org.test', adminName: 'A', language: 'en' }, true);
    expect(report).toMatchObject({ resent: true, subsidiary: { id: null, created: false } });
  });

  it('stores nothing when the subsidiary cannot be written: the transaction rejects', async () => {
    const { db, tx } = newAddressDb();
    tx.subsidiary.create.mockRejectedValue(new Error('subsidiary failed'));
    const deliver = vi.fn();
    const operator = new OnboardingOperator(db as never, 'ops@x.io', { deliver } as unknown as InvitationDeliveryService, {} as AuthSyncService);
    await expect(operator.provision(NEW, true)).rejects.toThrow('subsidiary failed');
    expect(tx.profile.create).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('OnboardingOperator.routing — the submit row proves the CURRENT attempt only (PR2 review, S11)', () => {
  const ITEM = '33333333-3333-4333-8333-333333333333';
  const SUBMITTER = '44444444-4444-4444-8444-444444444444';
  const submittedAt = new Date('2026-12-04T10:00:00Z');
  /** A dry run over one legacy record (attempt 2 unless named), its submit rows answered by `findFirst`; `submitRows` its submit rows in total. */
  function routingDb(submitRow: { userId: string; diff: unknown } | null, submissionCount = 2, submitRows = 2) {
    const findFirst = vi.fn(async () => submitRow);
    const count = vi.fn(async ({ where }: { where: { action?: string } }) => (where.action === 'submit' ? submitRows : 0));
    const db = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('pg_catalog.pg_class')) return OWNER_ROWS;
        if (sql.includes('UNION ALL')) {
          return [{ subject: 'record', id: ITEM, subsidiaryId: 'sub-a', submissionCount, createdBy: SUBMITTER, submittedAt }];
        }
        throw new Error(`unexpected raw query: ${sql}`);
      }),
      organisation: { findUnique: vi.fn(async () => ({ id: ORG })) },
      organisationMembership: { findMany: vi.fn(async () => []) },
      auditLog: { findFirst, count },
      membershipAccessRemoval: { count: vi.fn(async () => 0) },
    };
    return { db, findFirst };
  }
  const operator = (db: unknown) => new OnboardingOperator(db as never, 'ops@x.io', {} as InvitationDeliveryService, {} as AuthSyncService);

  it("looks only within a minute either side of the attempt's submission, at entity submit rows (never the bulk batch row)", async () => {
    const { db, findFirst } = routingDb({ userId: SUBMITTER, diff: { submission: 2 } });
    const report = await operator(db).routing(ORG, false);
    expect(report.items).toEqual([expect.objectContaining({ id: ITEM, queue: 'company_super_admins', unresolved: null })]);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        entityId: ITEM,
        action: 'submit',
        createdAt: { gte: new Date(submittedAt.getTime() - 60_000), lte: new Date(submittedAt.getTime() + 60_000) },
      }),
    }));
  });

  it("an earlier attempt's submit row never proves the current attempt: the item stays unresolved", async () => {
    const { db } = routingDb({ userId: SUBMITTER, diff: { transition: { from: 'draft', to: 'submitted' }, submission: 1 } });
    const report = await operator(db).routing(ORG, false);
    expect(report).toMatchObject({ legacy: 1, resolved: 0, unresolved: 1 });
    expect(report.items).toEqual([expect.objectContaining({ id: ITEM, queue: null, unresolved: 'no_submission_record' })]);
  });

  it('no submit row in the window leaves it unresolved', async () => {
    const { db } = routingDb(null);
    expect((await operator(db).routing(ORG, false)).items).toEqual([expect.objectContaining({ queue: null, unresolved: 'no_submission_record' })]);
  });

  it('provesAttempt: a numbered diff must name the attempt; an unnumbered (pre-WP5) one proves a first attempt or an only submit row', () => {
    expect(provesAttempt({ submission: 2 }, 2)).toBe(true);
    expect(provesAttempt({ submission: 1 }, 2)).toBe(false);
    expect(provesAttempt({ submission: '2' }, 2)).toBe(false);
    expect(provesAttempt({ submission: 1 }, 1, 1)).toBe(true);
    // Unnumbered: the first attempt, or the item's only submit row.
    expect(provesAttempt({ transition: {} }, 1)).toBe(true);
    expect(provesAttempt(null, 1)).toBe(true);
    expect(provesAttempt({ transition: {} }, 2, 1)).toBe(true);
    // Unnumbered, with another attempt to confuse it with: never by time alone.
    expect(provesAttempt({ transition: {} }, 2)).toBe(false);
    expect(provesAttempt({ transition: {} }, 2, 2)).toBe(false);
    expect(provesAttempt(null, 3, 3)).toBe(false);
  });

  it('an unnumbered (pre-WP5) submit row resolves a first submission', async () => {
    const { db } = routingDb({ userId: SUBMITTER, diff: { transition: { from: 'draft', to: 'submitted' } } }, 1, 1);
    expect((await operator(db).routing(ORG, false)).items).toEqual([expect.objectContaining({ id: ITEM, queue: 'company_super_admins', unresolved: null })]);
  });

  it('an unnumbered submit row of a resubmitted record (two submit rows close together) proves no one: unresolved', async () => {
    const { db } = routingDb({ userId: SUBMITTER, diff: { transition: { from: 'draft', to: 'submitted' } } }, 2, 2);
    const report = await operator(db).routing(ORG, false);
    expect(report).toMatchObject({ legacy: 1, resolved: 0, unresolved: 1 });
    expect(report.items).toEqual([expect.objectContaining({ id: ITEM, queue: null, unresolved: 'no_submission_record' })]);
  });

  it('an unnumbered submit row that is the item\'s only one proves it, whatever its count says', async () => {
    const { db } = routingDb({ userId: SUBMITTER, diff: null }, 2, 1);
    expect((await operator(db).routing(ORG, false)).items).toEqual([expect.objectContaining({ id: ITEM, unresolved: null })]);
  });
});
