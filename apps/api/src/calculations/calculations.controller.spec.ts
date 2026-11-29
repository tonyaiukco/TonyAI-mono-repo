import { describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import { ResourceNotFoundError } from '../common/api-error';
import { ActivityTypeRequiredError } from './errors';
import { CategoryNotGrantedError } from '../activity-records/record-scope';
import { makeStandardUser } from '../../test/helpers';
import { CalculationsController } from './calculations.controller';
import type { CalculationsService } from './calculations.service';
import type { CalculationInputDto } from './dto/calculation-input.dto';

/**
 * calc-engine-v2-1-conformance (task 3.4): a preview that names a company is
 * priced with that company's gas composition, so it names only a company the
 * caller reaches; any other answers as an unknown company and prices nothing.
 */
describe('CalculationsController.preview — the named company', () => {
  const user = { accessibleSubsidiaryIds: ['own-company'] } as unknown as RequestUser;
  const leakage = (subsidiaryId?: string) =>
    ({ category: 'Fugitive Gas', geographyCode: 'TR', reportingYear: 2025, value: 100, unit: 'standard_cubic_metres', subsidiaryId }) as CalculationInputDto;

  it('prices a preview of the caller\'s own company, or of none', async () => {
    const compute = vi.fn(async () => ({ kgCo2e: 1 }));
    const controller = new CalculationsController({ compute } as unknown as CalculationsService);
    await controller.preview(user, leakage('own-company'));
    await controller.preview(user, leakage());
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('answers a company the caller cannot reach as unknown, and prices nothing', () => {
    const compute = vi.fn();
    const controller = new CalculationsController({ compute } as unknown as CalculationsService);
    expect(() => controller.preview(user, leakage('another-organisations-company'))).toThrow(ResourceNotFoundError);
    expect(compute).not.toHaveBeenCalled();
  });
});

// Review of 3547cd7e: the category a standard user may enter, and an upper-case id.
describe('CalculationsController.preview — a standard user\'s categories', () => {
  const OWN = '22222222-2222-2222-2222-222222220001';
  const entry = makeStandardUser({ accessibleSubsidiaryIds: [OWN], categoryGrants: { [OWN]: ['Electricity'] } });
  const leakage = (subsidiaryId?: string) =>
    ({ category: 'Fugitive Gas', geographyCode: 'TR', reportingYear: 2025, value: 100, unit: 'standard_cubic_metres', subsidiaryId }) as CalculationInputDto;

  it('refuses a company-bound preview of a category not ticked on its grant, and prices nothing', () => {
    const compute = vi.fn();
    const controller = new CalculationsController({ compute } as unknown as CalculationsService);
    expect(() => controller.preview(entry, leakage(OWN))).toThrow(CategoryNotGrantedError);
    expect(compute).not.toHaveBeenCalled();
  });

  it('prices a ticked category, and reads an upper-case company id as the same company', async () => {
    const compute = vi.fn(async () => ({ kgCo2e: 1 }));
    const controller = new CalculationsController({ compute } as unknown as CalculationsService);
    const electricity = { ...leakage(OWN.toUpperCase()), category: 'Electricity', unit: 'kWh' } as CalculationInputDto;
    await controller.preview(entry, electricity);
    expect(compute).toHaveBeenCalledWith(expect.objectContaining({ subsidiaryId: OWN }), expect.anything());
  });
});

// Review of 75f16994: the 422 for an untyped Türkiye mobile record is the
// preview's, so a pre-LP3-03 draft may still be edited untyped.
describe('CalculationsController.preview — a Türkiye mobile record without its vehicle mode', () => {
  const mobile = (geographyCode: string) =>
    ({ category: 'Mobile Combustion', geographyCode, reportingYear: 2025, value: 100, unit: 'litres' }) as CalculationInputDto;
  it('answers 422 activity_type_required before pricing, and only in Türkiye', async () => {
    const compute = vi.fn(async () => ({ kgCo2e: 1 }));
    const controller = new CalculationsController({ compute } as unknown as CalculationsService);
    const user = { accessibleSubsidiaryIds: [] } as unknown as RequestUser;
    const refused = (() => { try { controller.preview(user, mobile('TR')); return null; } catch (e) { return e; } })();
    expect(refused).toBeInstanceOf(ActivityTypeRequiredError);
    expect((refused as ActivityTypeRequiredError).getStatus()).toBe(422);
    expect(compute).not.toHaveBeenCalled();
    await controller.preview(user, mobile('UK'));
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('passes the caller\'s organisation with a named company, never one a client sent', async () => {
    const compute = vi.fn(async (..._args: unknown[]) => ({ kgCo2e: 1 }));
    const controller = new CalculationsController({ compute } as unknown as CalculationsService);
    const user = { accessibleSubsidiaryIds: ['own-company'], organisationId: 'org-1', role: 'masterkey' } as unknown as RequestUser;
    await controller.preview(user, { ...mobile('UK'), category: 'Electricity', unit: 'kWh', subsidiaryId: 'own-company' } as CalculationInputDto);
    expect(compute).toHaveBeenCalledWith(expect.objectContaining({ subsidiaryId: 'own-company' }), { organisationId: 'org-1' });
    expect(compute.mock.calls[0][0]).not.toHaveProperty('organisationId');
  });
});

// Review of fbe36698: the save's order — the company, the category, then the mode.
describe('CalculationsController.preview — the order of its refusals', () => {
  const OWN = '22222222-2222-2222-2222-222222220001';
  const untypedMobile = (subsidiaryId: string) =>
    ({ category: 'Mobile Combustion', geographyCode: 'TR', reportingYear: 2025, value: 100, unit: 'litres', subsidiaryId }) as CalculationInputDto;
  const controller = new CalculationsController({ compute: vi.fn() } as unknown as CalculationsService);
  const refusalOf = (user: RequestUser, dto: CalculationInputDto) => { try { controller.preview(user, dto); return null; } catch (e) { return e; } };

  it('answers an unreachable company 404 before the missing mode', () => {
    const user = makeStandardUser({ accessibleSubsidiaryIds: [OWN] });
    expect(refusalOf(user, untypedMobile('99999999-0000-0000-0000-000000000001'))).toBeInstanceOf(ResourceNotFoundError);
  });

  it('answers an unticked category 403 before the missing mode', () => {
    const user = makeStandardUser({ accessibleSubsidiaryIds: [OWN], categoryGrants: { [OWN]: ['Electricity'] } });
    expect(refusalOf(user, untypedMobile(OWN))).toBeInstanceOf(CategoryNotGrantedError);
  });

  it('answers the missing mode 422 once the company and the category are the caller\'s', () => {
    const user = makeStandardUser({ accessibleSubsidiaryIds: [OWN] });
    expect(refusalOf(user, untypedMobile(OWN))).toBeInstanceOf(ActivityTypeRequiredError);
  });
});
