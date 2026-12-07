import { describe, expect, it, vi } from 'vitest';
import { companyDeclaration } from '../../test/fixtures/company-declaration';
import type { RequestUser } from '../auth/auth.types';
import { CurrentDeclarationController } from './current-declaration';
import { categoryIncluded, recordIncluded } from './entry-eligibility';

const company = 'company';
const target = { subsidiaryId: company, locationId: 'site', category: 'Mobile Combustion', activityType: 'on_road_diesel',
  reportingYear: 2026, reportingPeriod: 'monthly', periodValue: 'March' };

describe('annual entry eligibility', () => {
  it('inherits company ticks at sites and respects retained named exclusions', () => {
    const declaration = companyDeclaration(2026, [company]);
    expect(recordIncluded(declaration, target)).toBe(true);
    const partial = { ...declaration, entities: [{ subsidiaryId: company, locationId: null, firstMonth: 2, lastMonth: 5 }] };
    expect(recordIncluded(partial, target)).toBe(true);
    expect(recordIncluded(partial, { ...target, periodValue: 'January' })).toBe(false);
    expect(recordIncluded(partial, { ...target, reportingPeriod: 'annual', periodValue: 'Annual' })).toBe(false);
    const source = { ...target, mapping: 'mapped', applicability: 'excluded' };
    const site = { ...declaration, policies: [{ subsidiaryId: company, category: target.category, level: 'sites' }],
      entities: [...declaration.entities, { subsidiaryId: company, locationId: target.locationId, firstMonth: 2, lastMonth: 5 }],
      cells: [...declaration.cells, { subsidiaryId: company, locationId: target.locationId, category: target.category, applicability: 'included' }] };
    expect(recordIncluded({ ...site, sources: [source] }, target)).toBe(false);
    const included = { ...site, sources: [{ ...source, applicability: 'included' }] };
    expect(recordIncluded(included, target)).toBe(true);
    expect(recordIncluded({ ...site, sources: [{ ...source, locationId: null, applicability: 'included' }] }, target)).toBe(false);
    expect(recordIncluded(included, { ...target, periodValue: 'January' })).toBe(false);
    expect(recordIncluded(included, { ...target, reportingPeriod: 'annual', periodValue: 'Annual' })).toBe(false);
    expect(recordIncluded(undefined, target)).toBe(false);
    expect(categoryIncluded(undefined, company, 'Business Travel')).toBe(true);
  });

  it.each(['company', 'central_reporter'])('intersects the %s membership with that year’s decision', async kind => {
    const tx = {
      subsidiary: { findFirst: vi.fn().mockResolvedValue({ nodeType: 'company', control: 'controlled' }) },
      boundaryDeclaration: { findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([companyDeclaration(2026, [company])]) },
    };
    const controller = new CurrentDeclarationController({ $transaction: (run: (value: typeof tx) => unknown) => run(tx) } as never);
    const user = { organisationId: 'org', role: 'standard_user', membership: { kind }, accessibleSubsidiaryIds: [company],
      categoryGrants: { [company]: ['Mobile Combustion', 'Waste'] } } as unknown as RequestUser;
    expect((await controller.entryCategories(user, 2025, company)).categories).toEqual(['Waste']);
    expect((await controller.entryCategories(user, 2026, company)).categories).toEqual(['Mobile Combustion', 'Waste']);
    expect(tx.boundaryDeclaration.findMany.mock.calls.map(c => c[0].where)).toEqual([2025, 2026].map(y =>
      ({ organisationId: 'org', reportingYear: { in: [y] } })));
    await expect(controller.entryCategories(user, 2026, 'foreign')).rejects.toMatchObject({ status: 404 });
    tx.subsidiary.findFirst.mockResolvedValueOnce(null);
    await expect(controller.entryCategories(user, 2026, company)).rejects.toMatchObject({ status: 404 });
    expect(tx.subsidiary.findFirst.mock.lastCall?.[0].where).toEqual({ organisationId: 'org', id: company, retiredAt: null });
  });
});
