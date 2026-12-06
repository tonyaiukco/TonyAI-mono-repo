import { ForbiddenException, Injectable } from '@nestjs/common';
import type { NetworkGasComposition } from '@tonyai/db';
import {
  can,
  selectableReportingYears,
  type NetworkGasCompositionDTO,
  type NetworkGasCompositionsDTO,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { CalculationsService } from '../calculations/calculations.service';
import { ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';

/** Scoped history of retired company gas composition settings. */
@Injectable()
export class NetworkGasCompositionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calculations: CalculationsService,
  ) {}

  async list(user: RequestUser, subsidiaryId: string): Promise<NetworkGasCompositionsDTO> {
    if (!can(user.role, 'network_gas_composition.read')) {
      throw new ForbiddenException('Your role may not read gas compositions');
    }
    const subsidiary = await this.subsidiaryInScope(user, subsidiaryId);
    // The organisation in the query that returns the values, not only in the
    // company's read before it: a company moved meanwhile returns nothing of
    // the other organisation (review of 75f16994).
    const rows = await this.prisma.networkGasComposition.findMany({
      where: { subsidiaryId, organisationId: subsidiary.organisationId },
      orderBy: { reportingYear: 'desc' },
    });
    const years = [...new Set([...selectableReportingYears(), ...rows.map((r) => r.reportingYear)])].sort((a, b) => b - a);
    return {
      subsidiaryId,
      compositions: rows.map(toDTO),
      defaults: await this.calculations.networkGasDefaults(subsidiary.geographyCode, years),
    };
  }

  /**
   * The company, if the caller reaches it and it is in the caller's
   * organisation (a company moved to another one since the caller's grants
   * were read answers as unknown); otherwise unknown, without a query.
   */
  private async subsidiaryInScope(user: RequestUser, subsidiaryId: string) {
    // Never an unset organisation in the filter: Prisma drops it and reads any company.
    if (!user.organisationId || !user.accessibleSubsidiaryIds.includes(subsidiaryId)) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    const subsidiary = await this.prisma.subsidiary.findFirst({
      where: { id: subsidiaryId, organisationId: user.organisationId },
      select: { id: true, organisationId: true, geographyCode: true },
    });
    if (!subsidiary) throw new ResourceNotFoundError('subsidiary_not_found');
    return subsidiary;
  }
}

function toDTO(row: NetworkGasComposition): NetworkGasCompositionDTO {
  return {
    subsidiaryId: row.subsidiaryId,
    reportingYear: row.reportingYear,
    densityKgPerSm3: row.densityKgPerSm3,
    methaneShare: row.methaneShare,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}
