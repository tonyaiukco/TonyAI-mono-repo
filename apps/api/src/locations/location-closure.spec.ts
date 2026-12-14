import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAuditor, makeLocation, makeMasterkey } from '../../test/helpers';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { LocationClosureController } from './location-closure';

const user = makeMasterkey();
const legacy = { retiredAt: new Date('2025-04-03T00:00:00Z'), retiredBy: 'original' };
const closed = { ...legacy, lastOperatingMonth: new Date('2025-03-01T00:00:00Z') };

function setup(overrides: Parameters<typeof makeLocation>[0] = {}) {
  const site = {
    ...makeLocation({ id: 'site', createdAt: new Date('2025-01-31T21:00:00Z'), lastOperatingMonth: null, ...overrides }),
    subsidiary: { retiredAt: null, reportingStatus: 'active', nodeType: 'company', control: 'controlled' },
  };
  const tx = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ id: site.id }]),
    profile: { findUnique: vi.fn().mockResolvedValue({
      disabledAt: null, subsidiaryAccess: [],
      organisationMemberships: [{ role: 'masterkey', acceptedAt: new Date(), removedAt: null, organisation: { offboardedAt: null } }],
    }) },
    location: {
      findFirst: vi.fn().mockResolvedValue(site),
      update: vi.fn(async ({ data }) => ({ ...site, ...data })),
    },
    reportingYearClosure: { findMany: vi.fn().mockResolvedValue([]) },
    boundaryDeclarationEntity: { findMany: vi.fn() },
  };
  const prisma = { $transaction: vi.fn(fn => fn(tx)) };
  const audit = { record: vi.fn() };
  const controller = new LocationClosureController(prisma as unknown as PrismaService, audit as unknown as AuditService);
  return { tx, audit, controller, prisma };
}

describe('location closure', () => {
  beforeEach(() => { vi.useFakeTimers().setSystemTime(new Date('2025-05-31T21:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('checks the capability before the transaction and refreshes it before looking up the site', async () => {
    const { controller, prisma, tx } = setup();
    const input = { lastOperatingMonth: '2025-02' };
    await expect(controller.close(makeAuditor(), 'site', input)).rejects.toMatchObject({ status: 403 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    tx.profile.findUnique.mockResolvedValue(null);
    await expect(controller.close(user, 'site', input)).rejects.toMatchObject({ status: 403 });
    expect(tx.location.findFirst).not.toHaveBeenCalled();
  });

  it('scopes the lookup before taking site locks', async () => {
    const { controller, tx } = setup();
    tx.location.findFirst.mockResolvedValue(null);
    await expect(controller.close(user, 'site', { lastOperatingMonth: '2025-03' })).rejects.toMatchObject({ status: 404 });
    expect(tx.location.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'site', subsidiaryId: { in: user.accessibleSubsidiaryIds }, subsidiary: { organisationId: user.organisationId } },
    }));
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(['2025-02', '2025-06'])('accepts the inclusive Istanbul month boundary %s', async lastOperatingMonth => {
    const { controller, tx, audit } = setup();
    const result = await controller.close(user, 'site', { lastOperatingMonth });
    expect(result.closure).toMatchObject({ state: 'closed', retiredBy: user.id, lastOperatingMonth, actions: ['reopen'] });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ id: user.id }), expect.objectContaining({
      action: 'retire', entityId: 'site', diff: { transition: 'close', before: expect.objectContaining({ state: 'open' }),
        after: { ...result.closure, actions: [] } },
    }), tx);
  });

  it.each(['2025-01', '2025-07'])('refuses out-of-range month %s without a write', async lastOperatingMonth => {
    const { controller, tx, audit } = setup();
    await expect(controller.close(user, 'site', { lastOperatingMonth })).rejects.toMatchObject({
      response: { code: 'location_operating_month_invalid' },
    });
    expect(tx.location.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('confirms legacy retirement only through its original month and keeps the original actor', async () => {
    const { controller, tx } = setup(legacy);
    await expect(controller.confirm(user, 'site', { lastOperatingMonth: '2025-05' })).rejects.toMatchObject({ status: 400 });
    const result = await controller.confirm(user, 'site', { lastOperatingMonth: '2025-04' });
    expect(tx.location.update).toHaveBeenCalledOnce();
    expect(tx.location.update).toHaveBeenCalledWith({
      where: { id: 'site' }, data: { lastOperatingMonth: new Date('2025-04-01T00:00:00Z') },
    });
    expect(result.closure).toMatchObject({ retiredBy: 'original', retiredAt: legacy.retiredAt.toISOString(), state: 'closed' });
  });

  it('rejects stale transitions and reopens only the observed closure', async () => {
    const { controller, tx, audit } = setup(closed);
    await expect(controller.close(user, 'site', { lastOperatingMonth: '2025-03' })).rejects.toMatchObject({ status: 409 });
    await expect(controller.confirm(user, 'site', { lastOperatingMonth: '2025-03' })).rejects.toMatchObject({ status: 409 });
    await expect(controller.reopen(user, 'site', { expectedLastOperatingMonth: null })).rejects.toMatchObject({ status: 409 });
    expect(tx.location.update).not.toHaveBeenCalled();
    const result = await controller.reopen(user, 'site', { expectedLastOperatingMonth: '2025-03' });
    expect(result.closure).toEqual({ state: 'open', retiredAt: null, retiredBy: null, lastOperatingMonth: null, actions: ['close'] });
    expect(audit.record).toHaveBeenCalledOnce();
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      diff: expect.objectContaining({ transition: 'reopen', before: expect.objectContaining({ retiredBy: 'original' }) }),
    }), tx);
  });

  it.each(['Electricity', 'Natural Gas', 'Water'])('protects an inherited %s window without an explicit site entity', async category => {
    const { controller, tx, audit } = setup();
    tx.reportingYearClosure.findMany.mockResolvedValue([{ reportingYear: 2026, closedAt: new Date('2026-04-01') }]);
    tx.boundaryDeclarationEntity.findMany.mockResolvedValue([{ locationId: null, waterSelected: category === 'Water',
      declaration: { cells: [{ subsidiaryId: 'sub-1', locationId: null, category, applicability: 'included' }], sources: [] },
    }]);
    await expect(controller.close(user, 'site', { lastOperatingMonth: '2025-03' })).rejects.toMatchObject({
      response: { code: 'reporting_year_closed' },
    });
    expect(tx.boundaryDeclarationEntity.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      organisationId: 'org-1', subsidiaryId: 'sub-1',
      OR: [{ locationId: 'site', declaration: { reportingYear: { in: [2026] } } },
        { locationId: null, declaration: { reportingYear: { in: [2026] } } }],
    } }));
    expect(tx.location.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('reopens a legacy site without changing coverage in its retirement year or earlier', async () => {
    const { controller, tx } = setup(legacy);
    await expect(controller.reopen(user, 'site', { expectedLastOperatingMonth: null })).resolves.toMatchObject({
      closure: { state: 'open' },
    });
    expect(tx.reportingYearClosure.findMany.mock.calls[0][0].where.reportingYear).toEqual({ gte: 2026 });
  });

  it.each([
    { retiredAt: new Date('2024-12-31T21:00:00Z'), lastOperatingMonth: null, year: 2026, expected: null },
    { ...closed, year: 2025, expected: '2025-03' },
  ])('takes shared locks for reopening starting at $year', async ({ year, expected, ...site }) => {
    const { controller, tx } = setup({ ...site, createdAt: new Date('2024-01-01') });
    await controller.reopen(user, 'site', { expectedLastOperatingMonth: expected });
    const shared = tx.$executeRaw.mock.calls.find(([sql]) => sql.join('?').includes('pg_advisory_xact_lock_shared'));
    expect(shared?.slice(1)).toEqual(['org-1', year, 2100]);
    expect(shared?.[0].join('?')).toContain('ORDER BY y');
    expect(tx.reportingYearClosure.findMany.mock.calls[0][0].where.reportingYear).toEqual({ gte: year });
  });

  it.each([true, false])('guards only explicit declarations after the earliest cutoff (explicit = %s)', async explicit => {
    const { controller, tx } = setup();
    tx.reportingYearClosure.findMany.mockResolvedValue([
      { reportingYear: 2025, closedAt: new Date('2025-01-01') },
      { reportingYear: 2025, closedAt: new Date('2025-05-01') },
    ]);
    tx.boundaryDeclarationEntity.findMany.mockResolvedValue(explicit ? [{ locationId: 'site' }] : []);
    const close = controller.close(user, 'site', { lastOperatingMonth: '2025-03' });
    if (explicit) await expect(close).rejects.toMatchObject({ response: { code: 'reporting_year_closed' } });
    else await expect(close).resolves.toMatchObject({ closure: { state: 'closed' } });
    expect(tx.boundaryDeclarationEntity.findMany.mock.calls[0][0].where.OR).toEqual([
      { locationId: 'site', declaration: { reportingYear: { in: [2025] } } },
      { locationId: null, declaration: { reportingYear: { in: [] } } },
    ]);
  });

  it('limits confirmation checks after retirement to explicit site declarations', async () => {
    const { controller, tx } = setup(legacy);
    tx.reportingYearClosure.findMany.mockResolvedValue([{ reportingYear: 2026, closedAt: new Date('2026-04-01') }]);
    tx.boundaryDeclarationEntity.findMany.mockResolvedValue([]);
    await expect(controller.confirm(user, 'site', { lastOperatingMonth: '2025-03' })).resolves.toMatchObject({
      closure: { state: 'closed' },
    });
    expect(tx.boundaryDeclarationEntity.findMany.mock.calls[0][0].where.OR).toEqual([
      { locationId: 'site', declaration: { reportingYear: { in: [2026] } } }, { locationId: null, declaration: { reportingYear: { in: [] } } },
    ]);
  });

  it('protects a later inherited year when an unconfirmed legacy site reopens', async () => {
    const { controller, tx } = setup(legacy);
    tx.reportingYearClosure.findMany.mockResolvedValue([{ reportingYear: 2026, closedAt: new Date('2026-04-01') }]);
    tx.boundaryDeclarationEntity.findMany.mockResolvedValue([{ locationId: null, waterSelected: true }]);
    await expect(controller.reopen(user, 'site', { expectedLastOperatingMonth: null })).rejects.toMatchObject({
      response: { code: 'reporting_year_closed' },
    });
    expect(tx.location.update).not.toHaveBeenCalled();
  });

  it('does not block a closure for a later closed year with only company obligations', async () => {
    const { controller, tx } = setup();
    tx.reportingYearClosure.findMany.mockResolvedValue([{ reportingYear: 2026, closedAt: new Date('2026-04-01') }]);
    tx.boundaryDeclarationEntity.findMany.mockResolvedValue([{ locationId: null, waterSelected: false, declaration: {
      cells: [{ subsidiaryId: 'sub-1', locationId: null, category: 'Electricity', applicability: 'excluded' },
        { subsidiaryId: 'sub-1', locationId: null, category: 'Fuel', applicability: 'included' }],
      sources: [{ subsidiaryId: 'sub-1', mapping: 'mapped', category: 'Electricity', applicability: 'included' }],
    } }]);
    await expect(controller.close(user, 'site', { lastOperatingMonth: '2025-03' })).resolves.toMatchObject({
      closure: { state: 'closed' },
    });
  });

  it.each([2025, 2026])('protects closed year %i affected by the cutoff', async reportingYear => {
    const { controller, tx, audit } = setup();
    tx.reportingYearClosure.findMany.mockResolvedValue([{ reportingYear, closedAt: new Date('2026-04-01') }]);
    tx.boundaryDeclarationEntity.findMany.mockResolvedValue([{ locationId: 'site' }]);
    await expect(controller.close(user, 'site', { lastOperatingMonth: '2025-03' })).rejects.toMatchObject({
      response: { code: 'reporting_year_closed' },
    });
    expect(tx.location.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});
