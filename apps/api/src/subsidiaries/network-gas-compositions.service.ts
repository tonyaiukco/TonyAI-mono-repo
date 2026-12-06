import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, type NetworkGasComposition } from '@tonyai/db';
import {
  can, declarationSelection,
  selectableReportingYears,
  type NetworkGasCompositionDTO,
  type NetworkGasCompositionsDTO,
  type PutNetworkGasCompositionInput,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { CalculationsService } from '../calculations/calculations.service';
import { GasCompositionOutsideBoundaryError, ReportingYearClosedError } from '../inventory-boundary/errors';
import { ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { lockNetworkGasComposition } from '../calculations/network-gas-lock';
import { lockCompanyInOrganisation } from '../central-reporting/record-entities';
import { lockAndReadActor } from '../auth/access-admin.service';

/** Annual network leakage settings. Only an explicit selection affects new calculations. */
@Injectable()
export class NetworkGasCompositionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calculations: CalculationsService,
    private readonly audit: AuditService,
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

  async put(
    user: RequestUser,
    subsidiaryId: string,
    reportingYear: number,
    input: PutNetworkGasCompositionInput,
  ): Promise<NetworkGasCompositionDTO> {
    this.assertCanWrite(user);
    const subsidiary = await this.subsidiaryInScope(user, subsidiaryId);
    try {
      return await this.write(user, subsidiary, subsidiaryId, reportingYear, input);
    } catch (error) {
      // Two first writes of one year raced: the loser's insert met the unique
      // key and rolled back whole. Once more, it finds the row and replaces it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return this.write(user, subsidiary, subsidiaryId, reportingYear, input);
      }
      throw error;
    }
  }

  private async write(
    user: RequestUser,
    subsidiary: { organisationId: string },
    subsidiaryId: string,
    reportingYear: number,
    input: PutNetworkGasCompositionInput,
  ): Promise<NetworkGasCompositionDTO> {
    return this.prisma.$transaction(async (tx) => {
      const key = { subsidiaryId_reportingYear: { subsidiaryId, reportingYear } };
      // The company stays in the caller's organisation while this writes (a
      // move waits), and one write per company and year at a time, its row
      // there or not yet: a concurrent change waits, and its audit row's
      // "before" is this one's "after" (reviews of 3547cd7e).
      await this.lockCompany(tx, user, subsidiaryId, reportingYear);
      await lockNetworkGasComposition(tx, subsidiaryId, reportingYear, 'exclusive');
      const before = await tx.networkGasComposition.findUnique({ where: key });
      if (before?.active && before.densityKgPerSm3 === input.densityKgPerSm3 && before.methaneShare === input.methaneShare) return toDTO(before);
      const values = { active: true, densityKgPerSm3: input.densityKgPerSm3, methaneShare: input.methaneShare };
      const row = before
        ? await tx.networkGasComposition.update({ where: key, data: { ...values, updatedBy: user.id } })
        : await tx.networkGasComposition.create({
            data: {
              organisationId: subsidiary.organisationId,
              subsidiaryId,
              reportingYear,
              ...values,
              createdBy: user.id,
              updatedBy: user.id,
            },
          });
      await this.audit.record(
        user,
        {
          action: before ? 'update' : 'create',
          entity: 'network_gas_composition',
          entityId: row.id,
          diff: { subsidiaryId, reportingYear, before: before ? valuesOf(before) : null, after: valuesOf(row) },
        },
        tx,
      );
      return toDTO(row);
    });
  }

  /** Withdraw a year: it returns to the default. A year with nothing stored is a no-op, with no audit row. */
  async remove(user: RequestUser, subsidiaryId: string, reportingYear: number): Promise<void> {
    this.assertCanWrite(user);
    await this.subsidiaryInScope(user, subsidiaryId);
    await this.prisma.$transaction(async (tx) => {
      const key = { subsidiaryId_reportingYear: { subsidiaryId, reportingYear } };
      await this.lockCompany(tx, user, subsidiaryId, reportingYear);
      await lockNetworkGasComposition(tx, subsidiaryId, reportingYear, 'exclusive');
      const before = await tx.networkGasComposition.findUnique({ where: key });
      if (!before?.active) return;
      const row = await tx.networkGasComposition.update({ where: key, data: { active: false, updatedBy: user.id } });
      await this.audit.record(
        user,
        {
          action: 'update',
          entity: 'network_gas_composition',
          entityId: before.id,
          diff: { subsidiaryId, reportingYear, before: valuesOf(before), after: valuesOf(row) },
        },
        tx,
      );
    });
  }

  private assertCanWrite(user: RequestUser): void {
    if (!can(user.role, 'network_gas_composition.write')) {
      throw new ForbiddenException('Only a masterkey may set a company\'s gas composition');
    }
  }

  /**
   * The actor as it stands now, under the organisation's administrative lock
   * (`lockAndReadActor`): a role or grant withdrawn while the request waited
   * no longer writes (review of 75f16994). Then the company, locked FOR KEY
   * SHARE in the organisation — a move waits — or answered as unknown.
   */
  private async lockCompany(tx: Prisma.TransactionClient, user: RequestUser, subsidiaryId: string, reportingYear: number): Promise<void> {
    if (!user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
    const actor = await lockAndReadActor(tx, user, user.organisationId, 'network_gas_composition.write');
    if (actor.scope !== null && !actor.scope.has(subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
    // Share the year with concurrent record decisions. Declaration edits and closure take it exclusively.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtext('tonyai.year:' || ${user.organisationId}::text), ${reportingYear}::integer)`;
    if (!(await lockCompanyInOrganisation(tx, subsidiaryId, user.organisationId))) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    const organisationId = user.organisationId;
    if (await tx.reportingYearClosure.findFirst({ where: { organisationId, reportingYear, OR: [{ scope: 'organisation' }, { scope: 'company', subsidiaryId }], reopenedAt: null } })) {
      throw new ReportingYearClosedError();
    }
    const filter = { subsidiaryId, category: 'Fugitive Gas' };
    const declaration = await tx.boundaryDeclaration.findUnique({
      where: { organisationId_reportingYear: { organisationId, reportingYear } },
      select: {
        cells: { where: filter, select: { subsidiaryId: true, locationId: true, category: true, applicability: true } },
        sources: { where: filter, select: { subsidiaryId: true, mapping: true, category: true, applicability: true } },
      },
    });
    if (!declaration || declarationSelection(declaration, subsidiaryId, 'Fugitive Gas') !== 'included') throw new GasCompositionOutsideBoundaryError();
  }

  /**
   * The company, if the caller reaches it and it is in the caller's
   * organisation (a company moved to another one since the caller's grants
   * were read answers as unknown); otherwise unknown, without a query.
   */
  private async subsidiaryInScope(user: RequestUser, subsidiaryId: string) {
    // Never an unset organisation in the filter: Prisma drops it and reads any company.
    if (!user.organisationId || (user.viewSubsidiaryId && user.viewSubsidiaryId !== subsidiaryId) || !user.accessibleSubsidiaryIds.includes(subsidiaryId)) {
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

const valuesOf = (row: Pick<NetworkGasComposition, 'active' | 'densityKgPerSm3' | 'methaneShare'>) => ({
  active: row.active,
  densityKgPerSm3: row.densityKgPerSm3,
  methaneShare: row.methaneShare,
});

function toDTO(row: NetworkGasComposition): NetworkGasCompositionDTO {
  return {
    active: row.active,
    subsidiaryId: row.subsidiaryId,
    reportingYear: row.reportingYear,
    densityKgPerSm3: row.densityKgPerSm3,
    methaneShare: row.methaneShare,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}
