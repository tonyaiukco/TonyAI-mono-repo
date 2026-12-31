import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DEFAULT_PAGE_LIMIT, dashboardObligationKey } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import { detailPage, type Outstanding } from './dashboard-details';
import { DashboardService } from './dashboard.service';
import type { Obligation } from './dashboard-obligations';

const subsidiaryId = 'plant';
const context = { year: 2025 };
const selection = { rowId: subsidiaryId, rowKind: 'company', displayCategory: 'Electricity' } as const;
const actor: RequestUser = {
  id: 'actor', email: '', fullName: '', role: 'standard_user', organisationId: 'org',
  membership: { kind: 'company', subsidiaryId, authorityRootId: subsidiaryId }, accessibleSubsidiaryIds: [subsidiaryId],
  categoryGrants: { [subsidiaryId]: ['Electricity', 'Fuel'] },
};
const target: Obligation['target'] = {
  subsidiaryId, subsidiaryName: 'Plant', reportingYear: 2025, category: 'Electricity', kind: 'location_month',
  locationId: null, locationName: null, period: 'January', activityType: null, reason: 'no_record', entry: 'eligible',
};

function build(closures: Array<{ subsidiaryId: string | null }> = []) {
  const tx = {
    subsidiary: { findMany: async () => [{ id: subsidiaryId, parentId: null, legalName: 'Plant',
      nodeType: 'company', control: 'controlled', retiredAt: null }] },
    boundaryDeclaration: { findUnique: async () => ({ reportingYear: 2025, sources: [],
      entities: [{ subsidiaryId, locationId: null, location: null, firstMonth: 1, lastMonth: 12 }],
      cells: ['Electricity', 'Fuel'].map(category => ({ category, subsidiaryId, locationId: null, applicability: 'included' })) }) },
    location: { findMany: async () => [] },
    periodLock: { findMany: async () => [] },
    reportingYearClosure: { findMany: async () => closures.map(c => ({ ...c, closedAt: new Date() })) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const prisma = { $transaction: vi.fn(fn => fn(tx)) };
  return new DashboardService(prisma as unknown as PrismaService, { today: () => '2026-01-15' });
}

it('respects a central closure even when the company grant still includes the category', async () => {
  const service = build();
  const user = { ...actor, closedCategories: { [subsidiaryId]: ['Electricity'] } } satisfies RequestUser;
  const { summary } = await service.read(user, context);
  expect(summary.rows[0].cells.map(c => c.displayCategory)).toEqual(['Fuel']);
  expect(summary.totals.expectedYear).toBe(1);
  expect((await service.read(user, context, selection)).details).toMatchObject({ missing: [], pending: [] });
});

it.each([null, subsidiaryId])('marks authorable gaps read-only when the year is closed for %s', async scope => {
  const open = await build().read(actor, context, selection);
  expect(open.details?.missing[0]).toMatchObject({ entry: 'eligible' });
  const closed = await build([{ subsidiaryId: scope }]).read(actor, context, selection);
  expect(closed.details?.missing).toHaveLength(12);
  for (const row of closed.details!.missing) expect(row.entry).toBe('read_only');
});

it('binds a cursor independently to membership and view even with identical visible rows', () => {
  const rows: Outstanding[] = Array.from({ length: DEFAULT_PAGE_LIMIT + 1 }, (_, i) => ({
    date: '2025-02-15', pending: false, item: { ...target, locationId: String(i), locationName: 'Site ' + i },
  }));
  const check = (user: RequestUser, changed: RequestUser) => {
    const cursor = detailPage(user, context, selection, rows).nextCursor!;
    const next = { ...selection, cursor };
    expect(detailPage(user, context, next, rows).missing).toHaveLength(1);
    expect(() => detailPage(changed, context, next, rows)).toThrow(expect.objectContaining({
      status: 400, response: expect.objectContaining({ code: 'dashboard_cursor_stale' }),
    }));
  };
  check(actor, { ...actor, membership: { kind: 'central_reporter' } });
  const admin: RequestUser = { ...actor, role: 'masterkey', membership: { kind: 'organisation', subsidiaryId: null } };
  check(admin, { ...admin, viewSubsidiaryId: subsidiaryId });
});

it('keeps the cursor of the previous release: the authority root is not part of the binding', () => {
  const rows: Outstanding[] = Array.from({ length: DEFAULT_PAGE_LIMIT + 1 }, (_, i) => ({
    date: '2025-02-15', pending: false, item: { ...target, locationId: String(i).padStart(3, '0'), locationName: 'Site ' + i },
  }));
  const cursor = detailPage(actor, context, selection, rows).nextCursor!;
  // The binding as the previous release wrote it: the membership had two fields.
  const binding = JSON.stringify([1, 'org', 'actor', 'standard_user', { kind: 'company', subsidiaryId }, undefined, context, selection]);
  const keys = rows.map(row => createHash('sha256').update(binding).update(dashboardObligationKey(row.item)).digest('base64url'));
  expect(keys).toContain(cursor);
});
