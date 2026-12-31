import { expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import { AnnualWaterController } from './annual-water';

it('refreshes a revoked super administrator grant before any declaration lookup', async () => {
  const user: RequestUser = { id: 'user', role: 'super_admin', email: '', fullName: '', organisationId: 'org',
    accessibleSubsidiaryIds: ['a'], membership: { kind: 'company', subsidiaryId: 'a', authorityRootId: 'a' } };
  const tx = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    profile: { findUnique: vi.fn().mockResolvedValue({
      disabledAt: null, subsidiaryAccess: [],
      organisationMemberships: [{ role: 'super_admin', acceptedAt: new Date(), removedAt: null, organisation: { offboardedAt: null } }],
    }) },
    subsidiary: { findFirst: vi.fn() },
    boundaryDeclaration: { findUnique: vi.fn() },
    boundaryDeclarationEntity: { findFirst: vi.fn() },
  };
  const prisma = { $transaction: vi.fn(fn => fn(tx)) };
  const audit = { record: vi.fn() };
  const controller = new AnnualWaterController(prisma as unknown as PrismaService, audit as unknown as AuditService);
  const edit = { selected: true, expectedSelected: null };
  await expect(controller.put(user, 2026, 'inaccessible', edit)).rejects.toMatchObject({ status: 404 });
  await expect(controller.put({ ...user, viewSubsidiaryId: 'b' }, 2026, 'a', edit)).rejects.toMatchObject({ status: 404 });
  expect(prisma.$transaction).not.toHaveBeenCalled();
  await expect(controller.put(user, 2026, 'a', edit)).rejects.toMatchObject({ status: 403 });
  expect(tx.profile.findUnique).toHaveBeenCalledOnce();
  expect(tx.subsidiary.findFirst).not.toHaveBeenCalled();
  expect(tx.$queryRaw).not.toHaveBeenCalled();
  expect(tx.boundaryDeclaration.findUnique).not.toHaveBeenCalled();
  expect(tx.boundaryDeclarationEntity.findFirst).not.toHaveBeenCalled();
  expect(audit.record).not.toHaveBeenCalled();
});

it('recounts only non-voided Water in scope before accepting the exclusion', async () => {
  const user: RequestUser = { id: 'user', role: 'masterkey', email: '', fullName: '', organisationId: 'org',
    accessibleSubsidiaryIds: ['a'] };
  const tx = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ declarationId: 'declaration', before: true }]),
    profile: { findUnique: vi.fn().mockResolvedValue({
      disabledAt: null, subsidiaryAccess: [],
      organisationMemberships: [{ role: 'masterkey', acceptedAt: new Date(), removedAt: null, organisation: { offboardedAt: null } }],
    }) },
    subsidiary: { findFirst: vi.fn().mockResolvedValue({ nodeType: 'company', control: 'controlled' }) },
    reportingYearClosure: { findFirst: vi.fn() },
    activityRecord: { count: vi.fn().mockResolvedValue(1) },
    boundaryDeclarationEntity: { update: vi.fn() },
  };
  const prisma = { $transaction: vi.fn(fn => fn(tx)) };
  const audit = { record: vi.fn() };
  const controller = new AnnualWaterController(prisma as unknown as PrismaService, audit as unknown as AuditService);
  const edit = { selected: false, expectedSelected: true };
  await expect(controller.put(user, 2026, 'a', { ...edit, confirmAffectedRecords: 2 })).resolves.toMatchObject({
    status: 'confirmation_required', affectedRecords: 1,
  });
  expect(tx.activityRecord.count).toHaveBeenCalledWith({ where: {
    subsidiaryId: 'a', reportingYear: 2026, category: 'Water', status: { not: 'voided' },
    subsidiary: { organisationId: 'org' }, AND: [{ subsidiaryId: { in: ['a'] } }],
  } });
  expect(tx.boundaryDeclarationEntity.update).not.toHaveBeenCalled();
  expect(audit.record).not.toHaveBeenCalled();
  await expect(controller.put(user, 2026, 'a', { ...edit, confirmAffectedRecords: 1 })).resolves.toMatchObject({ status: 'applied' });
  expect(tx.activityRecord.count).toHaveBeenCalledTimes(2);
  expect(audit.record).toHaveBeenCalledOnce();
});
