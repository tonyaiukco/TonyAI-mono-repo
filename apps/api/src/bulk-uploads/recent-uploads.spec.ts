import { describe, expect, it, vi } from 'vitest';
import { BULK_OPEN_UPLOADS_FIRST_PAGE, BULK_RECENT_UPLOADS_LIMIT } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { listOpenUploads, listRecentUploads } from './recent-uploads';

const ORG = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const user = (role: RequestUser['role']): RequestUser => ({ id: ME, organisationId: ORG, role }) as RequestUser;
const refused = expect.objectContaining({ response: expect.objectContaining({ code: 'validation_failed' }) });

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
  membershipKey: null,
  organisationId: ORG,
  source: 'bulk',
  state: 'sent',
  status: 'processing',
  fuelBatches: [],
  ...over,
});
type Row = ReturnType<typeof upload>;

/**
 * Evaluates the Prisma `where` fragments the list writes, its `orderBy` and
 * `take`, over rows in memory — so a page is what the database would answer.
 */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Record<string, unknown>[]).every((w) => matches(row, w));
    if (key === 'OR') return (cond as Record<string, unknown>[]).some((w) => matches(row, w));
    const value = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      const cmp = (x: unknown) => (value instanceof Date ? value.getTime() - (x as Date).getTime() : String(value) < String(x) ? -1 : String(value) > String(x) ? 1 : 0);
      if ('in' in c) return (c.in as unknown[]).includes(value);
      if ('not' in c) return value !== c.not;
      if ('lt' in c) return cmp(c.lt) < 0;
      if ('gt' in c) return cmp(c.gt) > 0;
      throw new Error(`unhandled condition ${JSON.stringify(c)}`);
    }
    return cond instanceof Date ? (value as Date).getTime() === cond.getTime() : value === cond;
  });
}
function memoryDb(rows: Row[]) {
  const findMany = vi.fn(async (args: { where: Record<string, unknown>; orderBy: Record<string, 'asc' | 'desc'>[]; take: number }) => {
    const sorted = rows.filter((r) => matches(r, args.where)).sort((a, b) => {
      for (const order of args.orderBy) {
        const [field, direction] = Object.entries(order)[0]!;
        const x = (a as Record<string, unknown>)[field]; const y = (b as Record<string, unknown>)[field];
        const d = x instanceof Date ? x.getTime() - (y as Date).getTime() : String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
        if (d !== 0) return direction === 'asc' ? d : -d;
      }
      return 0;
    });
    return sorted.slice(0, args.take);
  });
  return { ...fakeDb([]), importBatch: { findMany } };
}
const uuid = (i: number) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`;

describe('recent uploads ("Son yüklemeler")', () => {
  it('reads only the caller\'s own uploads under its current membership unless the role reads every import, leaving discarded ones out', async () => {
    const db = fakeDb([]);
    // The latest page's reads (the caller's open uploads are read beside each: below).
    const latestWhere = (i: number) =>
      (db.importBatch.findMany.mock.calls as unknown as [{ where: Record<string, unknown> }][])
        .map(([a]) => a.where).filter((w) => !JSON.stringify(w).includes('completed'))[i]!;
    const inCompany = { ...user('standard_user'), membership: { kind: 'company', subsidiaryId: OTHER, authorityRootId: OTHER } } as RequestUser;
    await listRecentUploads(db as never, inCompany, 'Mobile Combustion');
    // Its uploads under this membership, and those from before the membership was kept (review F2).
    expect(db.importBatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organisationId: ORG, source: 'bulk', category: 'Mobile Combustion', state: { in: ['draft', 'sent'] },
          uploadedBy: ME, OR: [{ membershipKey: OTHER }, { membershipKey: null }],
        },
        take: BULK_RECENT_UPLOADS_LIMIT,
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
    const { items: list } = await listRecentUploads(db as never, user('masterkey'), 'Mobile Combustion');
    expect(list.map((u) => [u.id, u.status, u.stagedRows, u.mine, u.uploaderName])).toEqual([
      ['d', 'draft', 0, true, 'Me'],
      ['u', 'unfinished', 4, true, 'Me'],
      ['c', 'completed', 0, false, 'Other'],
    ]);
    expect(list[1]!.packages).toEqual([{ fuelBatchId: 'b1', subsidiaryId: 's1', locationId: null, status: 'draft' }]);
  });

  it('shows a caller working below its authority root the packages of the selected branch only', async () => {
    const batch = (id: string, subsidiaryId: string) => ({ id, subsidiaryId, locationId: null, status: 'draft' });
    const db = fakeDb([upload({ id: 'u', fuelBatches: [batch('b1', 's1'), batch('b2', 's2')] })]);
    const shown = async (subsidiaryId: string, accessibleSubsidiaryIds: string[]) => {
      const me = { ...user('super_admin'), accessibleSubsidiaryIds, membership: { kind: 'company', subsidiaryId, authorityRootId: 'root' } } as RequestUser;
      return (await listRecentUploads(db as never, me, 'Mobile Combustion')).items.map((u) => [u.status, u.packages.map((p) => p.fuelBatchId)]);
    };
    expect(await shown('s1', ['s1'])).toEqual([['unfinished', ['b1']]]);
    expect(await shown('root', ['root', 's1', 's2'])).toEqual([['unfinished', ['b1', 'b2']]]);
  });

  it('names to a role lowered since the send only the packages it may still open, and counts them all (Codex F4)', async () => {
    const batch = (id: string, subsidiaryId: string, over = {}) => ({ id, subsidiaryId, locationId: null, status: 'draft', category: 'Mobile Combustion', createdBy: OTHER, ...over });
    const batches = [batch('granted', 'root'), batch('below', 's1'), batch('own-below', 's1', { createdBy: ME }), batch('other-category', 'root', { category: 'Water' }), batch('own-category', 'root', { category: 'Water', createdBy: ME })];
    const lowered = {
      ...user('standard_user'), accessibleSubsidiaryIds: ['root'], categoryGrants: { root: ['Mobile Combustion'] },
      membership: { kind: 'company', subsidiaryId: 'root', authorityRootId: 'root' },
    } as RequestUser;
    for (const membershipKey of ['root', null]) {
      const db = fakeDb([upload({ id: 'u', membershipKey, fuelBatches: batches })], [{ importBatchId: 'u', _count: { _all: 2 } }]);
      const [listed] = (await listRecentUploads(db as never, lowered, 'Mobile Combustion')).items;
      expect([listed!.status, listed!.stagedRows, listed!.packages.map((p) => p.fuelBatchId)]).toEqual(['unfinished', 2, ['granted', 'own-category']]);
    }
  });

  it('always lists the caller\'s draft and unfinished uploads, however many newer ones came after — newest first (owner review P2)', async () => {
    // 25 completed uploads newer than an interrupted send and a draft: the
    // latest page alone would hide both, and the send could not be resumed.
    const newer = Array.from({ length: 25 }, (_, i) =>
      upload({ id: uuid(100 + i), status: 'completed', createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, 59 - i)) }));
    const open = [
      upload({ id: uuid(1), status: 'processing', createdAt: new Date('2026-11-02T10:00:00Z') }),
      upload({ id: uuid(2), state: 'draft', createdAt: new Date('2026-11-01T10:00:00Z') }),
    ];
    const db = memoryDb([...newer, ...open]);
    for (const who of [user('standard_user'), user('masterkey')]) {
      db.importBatch.findMany.mockClear();
      const { items: list, openNextCursor } = await listRecentUploads(db as never, who, 'Mobile Combustion');
      expect(list.map((u) => u.id)).toEqual([...newer.slice(0, BULK_RECENT_UPLOADS_LIMIT).map((u) => u.id), uuid(1), uuid(2)]);
      expect(list.slice(-2).map((u) => u.status)).toEqual(['unfinished', 'draft']);
      expect(openNextCursor).toBeNull();
      // The open uploads read is the caller's own under its membership, whatever its role reads otherwise.
      const openRead = db.importBatch.findMany.mock.calls.map(([a]) => a).find((a) => JSON.stringify(a.where).includes('completed'));
      expect(openRead?.where).toMatchObject({ organisationId: ORG, source: 'bulk', category: 'Mobile Combustion', uploadedBy: ME });
    }
  });

  it('keeps an older unfinished send in reach behind more newer open drafts than one page holds: the open uploads page on (owner review 2, P2)', async () => {
    // 250 newer open drafts, all the caller's, then the interrupted send.
    const drafts = Array.from({ length: 250 }, (_, i) =>
      upload({ id: uuid(1_000 + i), state: 'draft', createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, 0) - i * 1000) }));
    // Two sharing one millisecond: the id orders them, none is skipped or repeated.
    const tie = new Date(Date.UTC(2026, 10, 1, 9, 0, 0));
    const interrupted = upload({ id: uuid(2), status: 'processing', createdAt: tie });
    const sibling = upload({ id: uuid(3), state: 'draft', createdAt: tie });
    // Not the caller's open uploads: another's, a completed one, another membership's, a discarded one.
    const noise = [
      upload({ id: uuid(4), uploadedBy: OTHER, state: 'draft' }),
      upload({ id: uuid(5), status: 'completed' }),
      upload({ id: uuid(6), state: 'draft', membershipKey: 'central_reporter' }),
      upload({ id: uuid(7), state: 'discarded' }),
    ];
    const db = memoryDb([...drafts, interrupted, sibling, ...noise]);
    const me = { ...user('standard_user'), membership: { kind: 'company', subsidiaryId: OTHER, authorityRootId: OTHER } } as RequestUser;

    const first = await listRecentUploads(db as never, me, 'Mobile Combustion');
    // The latest page brings the completed one; the open uploads' first page fifty drafts, not the send.
    const open = first.items.filter((u) => u.status !== 'completed');
    expect(first.items.filter((u) => u.status === 'completed').map((u) => u.id)).toEqual([uuid(5)]);
    expect(open).toHaveLength(BULK_OPEN_UPLOADS_FIRST_PAGE);
    expect(open.map((u) => u.id)).not.toContain(uuid(2));
    expect(first.openNextCursor).toEqual(expect.any(String));

    const seen = open.map((u) => u.id);
    let cursor: string | null = first.openNextCursor;
    let pages = 0;
    while (cursor) {
      const page = await listOpenUploads(db as never, me, 'Mobile Combustion', { cursor, limit: 100 });
      expect(page.limit).toBe(100);
      seen.push(...page.items.map((u) => u.id));
      cursor = page.nextCursor;
      pages += 1;
    }
    expect(pages).toBe(3); // 202 left after the first 50: 100, 100, 2
    // Every open upload once, newest first, the tie by id descending; nothing else.
    expect(seen).toEqual([...drafts.map((u) => u.id), uuid(3), uuid(2)]);
    expect(new Set(seen).size).toBe(seen.length);
    const last = await listOpenUploads(db as never, me, 'Mobile Combustion', {});
    expect(last.limit).toBe(BULK_OPEN_UPLOADS_FIRST_PAGE);
  });

  it('refuses a cursor of another category, a forged one, or one written for another list', async () => {
    const drafts = Array.from({ length: 3 }, (_, i) => upload({ id: uuid(10 + i), state: 'draft', createdAt: new Date(Date.UTC(2026, 11, 1) - i) }));
    const db = memoryDb(drafts);
    const page = await listOpenUploads(db as never, user('standard_user'), 'Mobile Combustion', { limit: 1 });
    expect(page.nextCursor).toEqual(expect.any(String));
    await expect(listOpenUploads(db as never, user('standard_user'), 'Stationary Combustion', { cursor: page.nextCursor! })).rejects.toEqual(refused);
    await expect(listOpenUploads(db as never, user('standard_user'), 'Mobile Combustion', { cursor: 'not-a-cursor' })).rejects.toEqual(refused);
  });

  it('lists an open upload already on the latest page once', async () => {
    const both = upload({ id: 'u', status: 'processing' });
    const db = { ...fakeDb([]), importBatch: { findMany: vi.fn(async () => [both]) } };
    expect((await listRecentUploads(db as never, user('standard_user'), 'Mobile Combustion')).items.map((u) => u.id)).toEqual(['u']);
  });

  it('answers an empty list without further reads', async () => {
    const db = fakeDb([]);
    expect(await listRecentUploads(db as never, user('standard_user'), 'Mobile Combustion')).toEqual({ items: [], openNextCursor: null });
    expect(db.profile.findMany).not.toHaveBeenCalled();
  });
});
