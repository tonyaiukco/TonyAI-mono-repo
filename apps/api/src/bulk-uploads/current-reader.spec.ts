import { ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import { readAuthoritySnapshot, type AuthoritySnapshot } from '../auth/company-authority';
import { currentReader, lockedReader, rootCompanies } from './current-reader';

/**
 * DB-free: a refusal of the re-read says that the access no longer stands; a
 * failed query says nothing about it, and must reach the caller as it is.
 * Neither is ever an empty root, on which a step would skip rows for good.
 */

vi.mock('../auth/company-authority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/company-authority')>()),
  readAuthoritySnapshot: vi.fn(),
}));

const [A, B, C] = ['a', 'b', 'c'].map((x) => `00000000-0000-4000-8000-00000000000${x}`) as [string, string, string];
const membership = { kind: 'company', subsidiaryId: B, authorityRootId: A } as const;
const user = { id: 'u', role: 'super_admin', organisationId: 'org', accessibleSubsidiaryIds: [B], categoryGrants: {}, membership } as unknown as RequestUser;
const db = {} as never;
const row = (subsidiaryId: string, role: 'super_admin' | 'standard_user') => ({ subsidiaryId, kind: 'assigned', role, categories: ['Fuel'], reported: [] });
/** A over B and C, the person assigned to A. */
const snapshot = (over: Partial<AuthoritySnapshot> = {}): AuthoritySnapshot => ({
  role: 'super_admin',
  nodes: [[A, null], [B, A], [C, A]].map(([id, parentId]) => ({ id: id!, parentId: parentId!, nodeType: 'company', control: 'controlled', retiredAt: null })),
  access: [row(A, 'super_admin')],
  ...over,
});
const read = vi.mocked(readAuthoritySnapshot);

beforeEach(() => { read.mockReset(); });

describe('the uploader re-read at its authority root', () => {
  it('reads the companies of the root; a refused assignment is refused, never an empty root', async () => {
    read.mockResolvedValueOnce(snapshot());
    expect(await rootCompanies(db, user)).toEqual(new Set([A, B, C]));
    for (const gone of [snapshot({ access: [] }), snapshot({ access: [row(A, 'standard_user')] }), snapshot({ role: null, nodes: [], access: [] })]) {
      read.mockResolvedValueOnce(gone);
      await expect(rootCompanies(db, user)).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('reads nothing at the root itself, or under another kind of membership', async () => {
    for (const at of [{ ...membership, subsidiaryId: A }, { kind: 'central_reporter' }, { kind: 'organisation', subsidiaryId: null }]) {
      expect(await rootCompanies(db, { ...user, membership: at } as RequestUser)).toBeNull();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('a failed query is neither a refusal nor an empty root', async () => {
    const down = new Error('pool timeout');
    read.mockRejectedValue(down);
    await expect(rootCompanies(db, user)).rejects.toBe(down);
    await expect(currentReader(db, user)).rejects.toBe(down);
  });

  it('a refusal, a role that changed, or the same company under another assignment, answers 403', async () => {
    for (const changed of [
      snapshot({ access: [] }),
      snapshot({ role: 'auditor', access: [] }),
      snapshot({ access: [row(A, 'super_admin'), row(B, 'standard_user')] }),
      snapshot({ access: [row(A, 'super_admin'), row(B, 'super_admin')] }),
    ]) {
      read.mockResolvedValueOnce(changed);
      await expect(currentReader(db, user)).rejects.toBeInstanceOf(ForbiddenException);
    }
    read.mockResolvedValueOnce(snapshot());
    expect(await currentReader(db, user)).toMatchObject({ role: 'super_admin', accessibleSubsidiaryIds: [B] });
  });
});

describe('the uploader held for a write', () => {
  const locking = (free: boolean, stands = snapshot()) => {
    const order: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?').replace(/\s+/g, ' ');
        order.push(/FROM (\w+) .*FOR (?:KEY )?SHARE/.exec(sql)?.[1] ?? 'tree');
        return sql.includes('pg_try_advisory_xact_lock_shared') ? [{ held: free }] : [];
      }),
      $executeRaw: vi.fn(async () => { order.push('category'); return 1; }),
    } as unknown as Parameters<typeof lockedReader>[0];
    read.mockImplementation(async () => { order.push('read'); return stands; });
    return { tx, order };
  };
  const standard = { ...user, role: 'standard_user', membership: { kind: 'company', subsidiaryId: B, authorityRootId: B } } as RequestUser;
  const enters = () => snapshot({ role: 'standard_user', access: [row(B, 'standard_user')] });

  it('locks the profile, the membership and the tree in that order, and reads the access after them', async () => {
    const { tx, order } = locking(true);
    await lockedReader(tx, user, 'Fuel');
    expect(order).toEqual(['profiles', 'organisation_memberships', 'tree', 'read']);
  });

  it('takes no tree lock for a role no tree gives, and refuses at once while a move holds it', async () => {
    const { tx, order } = locking(true, snapshot({ role: 'standard_user', access: [row(B, 'standard_user')] }));
    await lockedReader(tx, standard);
    expect(order).toEqual(['profiles', 'organisation_memberships', 'read']);
    const busy = locking(false);
    await expect(lockedReader(busy.tx, user)).rejects.toMatchObject({ response: { code: 'access_changed' } });
    expect(busy.order).not.toContain('read');
  });

  it('holds who enters the category before a standard user\'s access is read (Codex round 3, F28)', async () => {
    const { tx, order } = locking(true, enters());
    await lockedReader(tx, standard, 'Fuel');
    expect(order).toEqual(['profiles', 'organisation_memberships', 'organisations', 'subsidiaries', 'category', 'user_subsidiary_access', 'read']);
  });

  it('refuses a caller of no organisation before any lock', async () => {
    const { tx, order } = locking(true);
    await expect(lockedReader(tx, { ...user, organisationId: null })).rejects.toBeInstanceOf(ForbiddenException);
    expect(order).toEqual([]);
  });
});
