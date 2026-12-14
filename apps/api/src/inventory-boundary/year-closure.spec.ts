import { expect, it, vi } from 'vitest';
import { makeMasterkey } from '../../test/helpers';
import type { AuditService } from '../audit/audit.service';
import type { CalculationsService } from '../calculations/calculations.service';
import type { PrismaService } from '../prisma/prisma.service';
import { YearClosureController } from './year-closure';

const closedAt = new Date('2026-12-01T00:00:00Z');
const body = { scope: 'organisation', reportingYear: 2024, exclusions: [] } as const;

function setup(changed: boolean) {
  const tx = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(async (sql: TemplateStringsArray, ..._params: unknown[]) =>
      sql.join('?').includes('transaction_timestamp()') ? [{ changed }] : []),
    profile: { findUnique: vi.fn().mockResolvedValue({
      disabledAt: null, subsidiaryAccess: [],
      organisationMemberships: [{ role: 'masterkey', acceptedAt: new Date(), removedAt: null, organisation: { offboardedAt: null } }],
    }) },
    reportingYearClosure: {
      findUnique: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: 'closure', closedAt }),
    },
    subsidiary: { findMany: vi.fn().mockResolvedValue([]) },
    boundaryDeclaration: { findUnique: vi.fn().mockResolvedValue({
      entities: ['gas', 'water', 'fuel'].map(subsidiaryId => ({ subsidiaryId, waterSelected: subsidiaryId === 'water' })),
      cells: [
        { subsidiaryId: 'gas', category: 'Natural Gas', locationId: null, applicability: 'included' },
        { subsidiaryId: 'fuel', category: 'Fuel', locationId: null, applicability: 'included' },
      ],
      sources: [],
    }) },
  };
  const prisma = { $transaction: vi.fn(fn => fn(tx)) };
  const audit = { record: vi.fn() };
  const calculations = { coverage: vi.fn().mockResolvedValue({ entries: [] }) };
  const controller = new YearClosureController(prisma as unknown as PrismaService, calculations as unknown as CalculationsService,
    audit as unknown as AuditService);
  return { tx, audit, close: () => controller.close(makeMasterkey(), { ...body, exclusions: [] }) };
}

it('refuses a backdated closure when a covered site arrived during lock acquisition', async () => {
  const { tx, audit, close } = setup(true);
  await expect(close()).rejects.toMatchObject({ status: 409, response: { code: 'conflict' } });
  expect(tx.boundaryDeclaration.findUnique.mock.calls[0][0].where).toEqual({
    organisationId_reportingYear: { organisationId: 'org-1', reportingYear: 2024 },
  });
  const queries = tx.$queryRaw.mock.calls.map(([sql]) => sql.join('?'));
  const lock = queries.findIndex(q => q.includes('pg_advisory_xact_lock('));
  expect(lock).toBeGreaterThanOrEqual(0);
  const guard = queries.findIndex(q => q.includes('transaction_timestamp()'));
  expect(guard).toBeGreaterThan(lock);
  expect(queries[guard]).toContain('clock_timestamp()');
  expect(tx.$queryRaw.mock.calls[guard].slice(1)).toEqual(['org-1', ['gas', 'water']]);
  expect(tx.reportingYearClosure.create).not.toHaveBeenCalled();
  expect(audit.record).not.toHaveBeenCalled();
});

it('leaves closed_at to the database and audits its persisted value', async () => {
  const { tx, audit, close } = setup(false);
  const result = await close();
  expect(tx.reportingYearClosure.create.mock.calls[0][0].data).not.toHaveProperty('closedAt');
  expect(result.closedAt).toBe(closedAt.toISOString());
  expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ diff: result }), tx);
});
