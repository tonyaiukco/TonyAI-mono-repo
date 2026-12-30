import { ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import { readAccess } from '../auth/auth.guard';
import { ResourceNotFoundError } from '../common/api-error';
import { currentReader, rootCompanies, type ReaderClient } from './current-reader';

/**
 * DB-free: a refusal of the re-read says that the access no longer stands; a
 * failed query says nothing about it, and must reach the caller as it is.
 * `rootCompanies` answers "none" only to the first, because its callers then
 * skip rows for good.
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
  it('reads the companies of the root, and none once the assignment is refused', async () => {
    vi.mocked(readAccess).mockResolvedValueOnce(access({}));
    expect(await rootCompanies(db, user)).toEqual(new Set(['a', 'b', 'c']));
    expect(vi.mocked(readAccess).mock.calls[0]![2]).toBe('a');
    vi.mocked(readAccess).mockRejectedValueOnce(new ResourceNotFoundError('subsidiary_not_found'));
    expect(await rootCompanies(db, user)).toEqual(new Set());
    vi.mocked(readAccess).mockResolvedValueOnce(access({ role: 'standard_user' }));
    expect(await rootCompanies(db, user)).toEqual(new Set());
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
