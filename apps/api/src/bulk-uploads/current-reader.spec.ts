import { ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import { readAccess } from '../auth/auth.guard';
import { ResourceNotFoundError } from '../common/api-error';
import { currentReader, lockedReader, rootCompanies, type ReaderClient } from './current-reader';

/**
 * DB-free: a refusal of the re-read says that the access no longer stands; a
 * failed query says nothing about it, and must reach the caller as it is.
 * Neither is ever an empty root, on which a step would skip rows for good.
 */

vi.mock('../auth/auth.guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/auth.guard')>()),
  readAccess: vi.fn(),
}));
vi.mock('../auth/organisation-membership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/organisation-membership')>()),
  standingMembership: vi.fn(async () => ({ role: 'super_admin', organisationId: 'org' })),
}));

const membership = { kind: 'company', subsidiaryId: 'b', authorityRootId: 'a' } as const;
const user = { id: 'u', role: 'super_admin', organisationId: 'org', accessibleSubsidiaryIds: ['b'], categoryGrants: {}, membership } as unknown as RequestUser;
const db = { profile: { findUnique: async () => ({ id: 'u', disabledAt: null, subsidiaryAccess: [] }) } } as unknown as ReaderClient;
const access = (over: object) => ({ role: 'super_admin', accessibleSubsidiaryIds: ['a', 'b', 'c'], membership: { ...membership, subsidiaryId: 'a' }, ...over }) as never;

beforeEach(() => { vi.mocked(readAccess).mockReset(); });

describe('the uploader re-read at its authority root', () => {
  it('reads the companies of the root; a refused assignment is refused, never an empty root', async () => {
    vi.mocked(readAccess).mockResolvedValueOnce(access({}));
    expect(await rootCompanies(db, user)).toEqual(new Set(['a', 'b', 'c']));
    expect(vi.mocked(readAccess).mock.calls[0]![2]).toBe('a');
    vi.mocked(readAccess).mockRejectedValueOnce(new ResourceNotFoundError('subsidiary_not_found'));
    await expect(rootCompanies(db, user)).rejects.toBeInstanceOf(ForbiddenException);
    vi.mocked(readAccess).mockResolvedValueOnce(access({ role: 'standard_user' }));
    await expect(rootCompanies(db, user)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('reads nothing at the root itself, or under another kind of membership', async () => {
    for (const at of [{ ...membership, subsidiaryId: 'a' }, { kind: 'central_reporter' }, { kind: 'organisation', subsidiaryId: null }]) {
      expect(await rootCompanies(db, { ...user, membership: at } as RequestUser)).toBeNull();
    }
    expect(readAccess).not.toHaveBeenCalled();
  });

  it('a failed query is neither a refusal nor an empty root', async () => {
    const down = new Error('pool timeout');
    vi.mocked(readAccess).mockRejectedValue(down);
    await expect(rootCompanies(db, user)).rejects.toBe(down);
    await expect(currentReader(db, user)).rejects.toBe(down);
  });

  it('a refusal, or the same company under another assignment, answers 403', async () => {
    vi.mocked(readAccess).mockRejectedValueOnce(new ResourceNotFoundError('subsidiary_not_found'));
    await expect(currentReader(db, user)).rejects.toBeInstanceOf(ForbiddenException);
    vi.mocked(readAccess).mockResolvedValueOnce(access({ membership: { ...membership, authorityRootId: 'other' } }));
    await expect(currentReader(db, user)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('the uploader held for a write', () => {
  const locking = (free: boolean) => {
    const order: string[] = [];
    const tx = {
      ...db,
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        order.push(/FROM (\w+) .*FOR SHARE/.exec(sql)?.[1] ?? 'tree');
        return sql.includes('pg_try_advisory_xact_lock_shared') ? [{ held: free }] : [];
      }),
    } as unknown as ReaderClient;
    vi.mocked(readAccess).mockImplementation(async () => { order.push('read'); return access({ membership }); });
    return { tx, order };
  };

  it('locks the profile, the membership and the tree in that order, and reads the access after them', async () => {
    const { tx, order } = locking(true);
    await lockedReader(tx, user);
    expect(order).toEqual(['profiles', 'organisation_memberships', 'tree', 'read']);
  });

  it('takes no tree lock for a role no tree gives, and refuses at once while a move holds it', async () => {
    const standard = locking(true);
    vi.mocked(readAccess).mockImplementation(async () => { standard.order.push('read'); return access({ role: 'standard_user', membership }); });
    await lockedReader(standard.tx, { ...user, role: 'standard_user' });
    expect(standard.order).toEqual(['profiles', 'organisation_memberships', 'read']);
    const busy = locking(false);
    await expect(lockedReader(busy.tx, user)).rejects.toMatchObject({ response: { code: 'access_changed' } });
    expect(busy.order).not.toContain('read');
  });
});
