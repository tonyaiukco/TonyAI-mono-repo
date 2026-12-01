import { describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import { listRecentUploads, RECENT_UPLOADS_LIMIT } from './recent-uploads';

const ORG = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const user = (role: RequestUser['role']): RequestUser => ({ id: ME, organisationId: ORG, role }) as RequestUser;

function fakeDb(uploads: Record<string, unknown>[], staged: { importBatchId: string; _count: { _all: number } }[] = []) {
  return {
    importBatch: { findMany: vi.fn(async () => uploads) },
    profile: { findMany: vi.fn(async () => [{ id: ME, fullName: 'Me' }, { id: OTHER, fullName: 'Other' }]) },
    bulkRow: { groupBy: vi.fn(async () => staged) },
  };
}

const upload = (over: Record<string, unknown>) => ({
  id: 'u1',
  category: 'Mobile Combustion',
  fileName: 'cards.xlsx',
  createdAt: new Date('2026-12-01T10:00:00Z'),
  uploadedBy: ME,
  state: 'sent',
  status: 'processing',
  fuelBatches: [],
  ...over,
});

describe('recent uploads ("Son yüklemeler")', () => {
  it('reads only the caller\'s own uploads under its current membership unless the role reads every import, leaving discarded ones out', async () => {
    const db = fakeDb([]);
    // The latest page's reads (the caller's open uploads are read beside each: below).
    const latestWhere = (i: number) =>
      (db.importBatch.findMany.mock.calls as unknown as [{ where: Record<string, unknown> }][])
        .map(([a]) => a.where).filter((w) => !JSON.stringify(w).includes('completed'))[i]!;
    const inCompany = { ...user('standard_user'), membership: { kind: 'company', subsidiaryId: OTHER } } as RequestUser;
    await listRecentUploads(db as never, inCompany, 'Mobile Combustion');
    // Its uploads under this membership, and those from before the membership was kept (review F2).
    expect(db.importBatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organisationId: ORG, source: 'bulk', category: 'Mobile Combustion', state: { in: ['draft', 'sent'] },
          uploadedBy: ME, OR: [{ membershipKey: OTHER }, { membershipKey: null }],
        },
        take: RECENT_UPLOADS_LIMIT,
      }),
    );
    const asReporter = { ...user('standard_user'), membership: { kind: 'central_reporter' } } as RequestUser;
    await listRecentUploads(db as never, asReporter, 'Mobile Combustion');
    expect(latestWhere(1)).toMatchObject({
      uploadedBy: ME, OR: [{ membershipKey: 'central_reporter' }, { membershipKey: null }],
    });
    await listRecentUploads(db as never, user('masterkey'), 'Mobile Combustion');
    const all = latestWhere(2);
    expect(all).not.toHaveProperty('uploadedBy');
    expect(all).not.toHaveProperty('OR');
  });

  it('marks a draft, a sent upload with work left as unfinished, and a settled one completed', async () => {
    const db = fakeDb(
      [
        upload({ id: 'd', state: 'draft', createdAt: new Date('2026-12-01T10:00:03Z') }),
        upload({ id: 'u', createdAt: new Date('2026-12-01T10:00:02Z'), fuelBatches: [{ id: 'b1', subsidiaryId: 's1', locationId: null, status: 'draft' }] }),
        upload({ id: 'c', status: 'completed', uploadedBy: OTHER, createdAt: new Date('2026-12-01T10:00:01Z') }),
      ],
      [{ importBatchId: 'u', _count: { _all: 4 } }],
    );
    const list = await listRecentUploads(db as never, user('masterkey'), 'Mobile Combustion');
    expect(list.map((u) => [u.id, u.status, u.stagedRows, u.mine, u.uploaderName])).toEqual([
      ['d', 'draft', 0, true, 'Me'],
      ['u', 'unfinished', 4, true, 'Me'],
      ['c', 'completed', 0, false, 'Other'],
    ]);
    expect(list[1]!.packages).toEqual([{ fuelBatchId: 'b1', subsidiaryId: 's1', locationId: null, status: 'draft' }]);
  });

  it('always lists the caller\'s draft and unfinished uploads, however many newer ones came after — newest first (owner review P2)', async () => {
    // 25 completed uploads newer than an interrupted send and a draft: the
    // latest page alone would hide both, and the send could not be resumed.
    const newer = Array.from({ length: 25 }, (_, i) =>
      upload({ id: `c${i}`, status: 'completed', createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, 59 - i)) }));
    const open = [
      upload({ id: 'interrupted', status: 'processing', createdAt: new Date('2026-11-02T10:00:00Z') }),
      upload({ id: 'old-draft', state: 'draft', createdAt: new Date('2026-11-01T10:00:00Z') }),
    ];
    const findMany = vi.fn(async (args: { where: Record<string, unknown>; take: number }) => {
      // The open uploads' read names the caller's own; the latest page does not narrow by state beyond draft/sent.
      if (JSON.stringify(args.where).includes('completed')) return open;
      return newer.slice(0, args.take);
    });
    const db = { ...fakeDb([]), importBatch: { findMany } };
    for (const who of [user('standard_user'), user('masterkey')]) {
      findMany.mockClear();
      const list = await listRecentUploads(db as never, who, 'Mobile Combustion');
      expect(list.map((u) => u.id)).toEqual([...newer.slice(0, RECENT_UPLOADS_LIMIT).map((u) => u.id), 'interrupted', 'old-draft']);
      expect(list.slice(-2).map((u) => u.status)).toEqual(['unfinished', 'draft']);
      // The open uploads read is the caller's own under its membership, whatever its role reads otherwise.
      const openRead = findMany.mock.calls.map(([a]) => a).find((a) => JSON.stringify(a.where).includes('completed'));
      expect(openRead?.where).toMatchObject({ organisationId: ORG, source: 'bulk', category: 'Mobile Combustion', uploadedBy: ME });
    }
  });

  it('lists an open upload already on the latest page once', async () => {
    const both = upload({ id: 'u', status: 'processing' });
    const db = { ...fakeDb([]), importBatch: { findMany: vi.fn(async () => [both]) } };
    expect((await listRecentUploads(db as never, user('standard_user'), 'Mobile Combustion')).map((u) => u.id)).toEqual(['u']);
  });

  it('answers an empty list without further reads', async () => {
    const db = fakeDb([]);
    expect(await listRecentUploads(db as never, user('standard_user'), 'Mobile Combustion')).toEqual([]);
    expect(db.profile.findMany).not.toHaveBeenCalled();
  });
});
