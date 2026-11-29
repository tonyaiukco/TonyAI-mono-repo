import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, type NetworkGasComposition } from '@tonyai/db';
import {
  can,
  selectableReportingYears,
  type NetworkGasCompositionDTO,
  type NetworkGasCompositionsDTO,
  type PutNetworkGasCompositionInput,
} from '@tonyai/shared-types';
import { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { CalculationsService } from '../calculations/calculations.service';
import { ResourceNotFoundError } from '../common/api-error';
import { PrismaService } from '../prisma/prisma.service';
import { lockNetworkGasComposition } from '../calculations/network-gas-lock';
import { lockCompanyInOrganisation } from '../central-reporting/record-entities';
import { lockAndReadActor } from '../auth/access-admin.service';

/**
 * A company's network gas composition per reporting year
 * (calc-engine-v2-1-conformance; specification v2.1 §1 row 4, §2.4; design
 * decisions 4 and 5). Its TR leakage of that year is priced with it; a year
 * with none uses the release's default.
 *
 * Read by `network_gas_composition.read` (the masterkey and auditors their
 * organisation, a super_admin its granted companies); written and withdrawn
 * by `network_gas_composition.write` (a super_admin, its granted companies).
 * Either is confined by `accessibleSubsidiaryIds`: a company outside it
 * answers as unknown, asked only after the role, so a standard user learns
 * nothing about which companies exist. Every write and withdrawal writes one
 * audit row with the values before and after. No record's figure changes: an
 * open record priced with the earlier values is stale until saved again.
 */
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
      await this.lockCompany(tx, user, subsidiaryId);
      await lockNetworkGasComposition(tx, subsidiaryId, reportingYear, 'exclusive');
      const before = await tx.networkGasComposition.findUnique({ where: key });
      const values = { densityKgPerSm3: input.densityKgPerSm3, methaneShare: input.methaneShare };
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
      await this.lockCompany(tx, user, subsidiaryId);
      await lockNetworkGasComposition(tx, subsidiaryId, reportingYear, 'exclusive');
      const before = await tx.networkGasComposition.findUnique({ where: key });
      if (!before) return;
      await tx.networkGasComposition.delete({ where: key });
      await this.audit.record(
        user,
        {
          action: 'delete',
          entity: 'network_gas_composition',
          entityId: before.id,
          diff: { subsidiaryId, reportingYear, before: valuesOf(before), after: null },
        },
        tx,
      );
    });
  }

  private assertCanWrite(user: RequestUser): void {
    if (!can(user.role, 'network_gas_composition.write')) {
      throw new ForbiddenException('Only a super_admin may set a company\'s gas composition');
    }
  }

  /**
   * The actor as it stands now, under the organisation's administrative lock
   * (`lockAndReadActor`): a role or grant withdrawn while the request waited
   * no longer writes (review of 75f16994). Then the company, locked FOR KEY
   * SHARE in the organisation — a move waits — or answered as unknown.
   */
  private async lockCompany(tx: Prisma.TransactionClient, user: RequestUser, subsidiaryId: string): Promise<void> {
    if (!user.organisationId) throw new ResourceNotFoundError('subsidiary_not_found');
    const actor = await lockAndReadActor(tx, user, user.organisationId, 'network_gas_composition.write');
    if (actor.scope !== null && !actor.scope.has(subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
    if (!(await lockCompanyInOrganisation(tx, subsidiaryId, user.organisationId))) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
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

const valuesOf = (row: Pick<NetworkGasComposition, 'densityKgPerSm3' | 'methaneShare'>) => ({
  densityKgPerSm3: row.densityKgPerSm3,
  methaneShare: row.methaneShare,
});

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
