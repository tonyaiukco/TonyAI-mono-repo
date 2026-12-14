import { expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import { AnnualWaterController } from './annual-water';

it('refreshes a revoked super administrator grant before any declaration lookup', async () => {
  const user: RequestUser = { id: 'user', role: 'super_admin', email: '', fullName: '', organisationId: 'org',
    accessibleSubsidiaryIds: ['a'], membership: { kind: 'company', subsidiaryId: 'a' } };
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
