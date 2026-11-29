import { IsNumber, IsPositive, Max } from 'class-validator';
import type { PutNetworkGasCompositionInput } from '@tonyai/shared-types';

/**
 * Body of PUT /subsidiaries/:id/network-gas-compositions/:year
 * (calc-engine-v2-1-conformance; specification v2.1 §2.4). The bounds are the
 * ones the table's CHECK holds: a density above zero, a methane share above
 * zero and at most 1 (a share written as 92 is refused, never read as 0.92).
 * No plausibility range: the documents give observed values, not limits.
 */
export class PutNetworkGasCompositionDto implements PutNetworkGasCompositionInput {
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  densityKgPerSm3!: number;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  @Max(1)
  methaneShare!: number;
}
