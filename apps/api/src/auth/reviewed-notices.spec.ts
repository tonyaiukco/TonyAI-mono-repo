import { describe, it, expect, vi } from 'vitest';
import type { Prisma } from '@tonyai/db';
import type { AcceptNoticeRequest } from '@tonyai/shared-types';
import type { AuditService } from '../audit/audit.service';
import { assertRegistrationNotices, currentNotices, recordNotice, requireNotices } from './reviewed-notices';
import type { RequestUser } from './auth.types';

const user: RequestUser = { id: 'profile', fullName: 'Reviewer', email: 'review@example.test',
  role: 'auditor', organisationId: null, accessibleSubsidiaryIds: [] };
const at = new Date('2025-01-01T00:00:00Z');
const editions = (['kvkk_disclosure', 'kvkk_explicit_consent'] as const).map(kind => ({
  kind, version: 'test-edition', publishedAt: at, en: 'English fixture', tr: 'Türkçe test metni',
}));
const inputs: AcceptNoticeRequest[] = editions.map(n => ({ kind: n.kind, version: n.version, accepted: true, language: 'tr' }));

function harness(published = editions) {
  const receipts: Array<{ kind: string; textVersion: string; language: string; acceptedAt: Date; profileId: string }> = [];
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    organisationMembership: { findMany: vi.fn(async () => [{ organisationId: 'home', role: 'auditor' }, { organisationId: 'another', role: 'masterkey' }]) },
    reviewedNotice: { findMany: vi.fn(async () => published) },
    consent: {
      createMany: vi.fn(async ({ data: [answer] }) => {
        if (receipts.some(r => r.profileId === answer.profileId && r.kind === answer.kind && r.textVersion === answer.textVersion)) return { count: 0 };
        receipts.push({ ...answer, acceptedAt: at });
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async ({ where: { profileId_kind_textVersion: k } }) =>
        receipts.find(r => r.profileId === k.profileId && r.kind === k.kind && r.textVersion === k.textVersion)!),
      findMany: vi.fn(async ({ where }) => receipts.filter(r => r.profileId === where.profileId)),
    },
  };
  const audit = { record: vi.fn(async () => undefined) };
  return { tx: tx as unknown as Prisma.TransactionClient, audit: audit as unknown as AuditService, receipts, logged: audit.record };
}

describe('reviewed notice receipts', () => {
  it('allows existing access when no reviewed edition has been published', async () => {
    const { tx } = harness([]);
    expect(await currentNotices(tx, user.id)).toEqual([]);
    await requireNotices(tx, user.id);
  });
  it('requires both editions and binds the language and version shown at registration', async () => {
    const { tx } = harness();
    const notices = await currentNotices(tx);
    const check = (answers: AcceptNoticeRequest[]) => assertRegistrationNotices(notices, { consentVersion: 'test-edition', language: 'tr', notices: answers });
    expect(() => check([inputs[0]!])).toThrow();
    expect(() => check([inputs[0]!, inputs[0]!])).toThrow();
    expect(() => check(inputs.map(a => ({ ...a, language: 'en' })))).toThrow();
    expect(() => check(inputs)).not.toThrow();
  });
  it('records one receipt and one audit per active organisation for each purpose across memberships and retries', async () => {
    const { tx, audit, logged, receipts } = harness();
    const first = await recordNotice(tx, audit, user, inputs[0]!);
    const otherMembership = { ...user, organisationId: 'another' };
    expect(await recordNotice(tx, audit, otherMembership, inputs[0]!)).toEqual(first);
    await expect(requireNotices(tx, user.id)).rejects.toMatchObject({ response: { code: 'notice_acknowledgement_required' } });
    await recordNotice(tx, audit, otherMembership, inputs[1]!);
    await requireNotices(tx, user.id);
    await expect(requireNotices(tx, 'other-profile')).rejects.toThrow();
    expect(receipts).toHaveLength(2);
    expect(logged).toHaveBeenCalledTimes(4);
    expect(first).toMatchObject({ language: 'tr', purpose: 'acknowledgement', acceptedAt: at.toISOString() });
  });
  it('rejects an obsolete edition without recording an acceptance', async () => {
    const { tx, audit, receipts, logged } = harness();
    await expect(recordNotice(tx, audit, user, { ...inputs[0]!, version: 'older' })).rejects.toMatchObject({ response: { code: 'notice_version_changed' } });
    expect(receipts).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });
});
