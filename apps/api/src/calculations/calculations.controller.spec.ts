import { describe, expect, it, vi } from 'vitest';
import type { RequestUser } from '../auth/auth.types';
import { ResourceNotFoundError } from '../common/api-error';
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
