import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { Prisma, type SubsidiaryDenominator } from '@tonyai/db';
import { GROUP_INTENSITY_METRICS, can } from '@tonyai/shared-types';
import type {
  CursorPage,
  ReportingContext,
  ReportingIntensityResponse,
  ReportingIntensityData,
  ReportingIntensityMetric,
  DenominatorDTO,
  IntensityMetricKey,
  IntensityResponseDTO,
} from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { HOLDS_RECORDS_WHERE } from '../subsidiaries/reporting-set';
import type { RequestUser } from '../auth/auth.types';
import { AuditService } from '../audit/audit.service';
import { EmissionsService } from '../emissions/emissions.service';
import { CreateDenominatorDto } from './dto/create-denominator.dto';
import { UpdateDenominatorDto } from './dto/update-denominator.dto';
import { DenominatorPageQueryDto } from './dto/denominator-page-query.dto';
import {
  cursorBinding,
  decodeCursor,
  keysetOrderBy,
  keysetWhere,
  pageLimit,
  toCursorPage,
  type KeysetSort,
} from '../common/keyset-cursor';
import { scopedSubsidiaryIds, viewedSubsidiaryIds } from '../common/page-filters';
import { readRuntimeConfig } from '../common/runtime-config';

/** GET /denominators: newest year first, then by metric code, the id breaking ties. */
export const DENOMINATOR_SORT: KeysetSort = {
  endpoint: 'denominators',
  table: 'subsidiary_denominators',
  name: 'default',
  keys: [
    { field: 'year', kind: 'int', direction: 'desc' },
    { field: 'metric', kind: 'text', direction: 'asc' },
    { field: 'id', kind: 'uuid', direction: 'asc' },
  ],
};

const hasSelectedSubsidiary = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

@Injectable()
export class IntensityService {
  private readonly limits = readRuntimeConfig();

  constructor(
    private readonly prisma: PrismaService,
    private readonly emissions: EmissionsService,
    private readonly audit: AuditService,
  ) {}

  private toDTO(d: SubsidiaryDenominator): DenominatorDTO {
    return {
      id: d.id,
      subsidiaryId: d.subsidiaryId,
      year: d.year,
      metric: d.metric as IntensityMetricKey,
      value: d.value,
      unit: d.unit,
      createdBy: d.createdBy,
      createdAt: d.createdAt.toISOString(),
    };
  }

  /** Denominators are org configuration — a masterkey only (perm §5.3; INC-2.6 ruling R4). */
  private assertCanManage(user: RequestUser): void {
    if (!can(user.role, 'intensity.write')) {
      throw new ForbiddenException('Only a masterkey may manage intensity denominators');
    }
  }

  /**
   * The intensity's companies: the caller's access narrowed to the company a
   * masterkey or an auditor selected (phase3 design D3, owner review P2), as
   * the emissions numerator (`EmissionsService.summary`) narrows it — so the
   * denominator never sums companies the numerator leaves out. A company
   * named outside the selection reads nothing.
   */
  private scopeIds(user: RequestUser, subsidiaryId?: string): string[] {
    const viewed = viewedSubsidiaryIds(user);
    if (hasSelectedSubsidiary(subsidiaryId)) {
      return viewed.includes(subsidiaryId) ? [subsidiaryId] : [];
    }
    return viewed;
  }

  /**
   * Whether the intensity reads ONE selected company, so its physical metrics
   * apply (D14: they need an explicitly selected company): named in the
   * request, selected in the picker by a masterkey or an auditor
   * (`viewSubsidiaryId`; owner review 2, P2), or — phase3-follow-ups-group-a,
   * D6 — the company of the company membership the person works in, picked or
   * held alone. Keyed on the membership's kind, never on the accessible set's
   * size: a central reporter's grant and the whole organisation keep the group
   * rule (revenue only).
   */
  private selectsOneCompany(user: RequestUser, subsidiaryId?: string): boolean {
    return hasSelectedSubsidiary(subsidiaryId) || hasSelectedSubsidiary(user.viewSubsidiaryId) || (user.membership?.kind === 'company' && (user.role !== 'super_admin' || user.accessibleSubsidiaryIds.length === 1));
  }

  // --- Denominator CRUD -----------------------------------------------------

  /** One `CursorPage` of denominators, inside the caller's current access. */
  async listDenominatorPage(
    user: RequestUser,
    query: DenominatorPageQueryDto,
  ): Promise<CursorPage<DenominatorDTO>> {
    const limit = pageLimit(query.limit);
    const binding = cursorBinding(DENOMINATOR_SORT, { subsidiaryId: query.subsidiaryId, year: query.year });
    const after = query.cursor !== undefined ? decodeCursor(DENOMINATOR_SORT, binding, query.cursor) : null;
    // The company screen's list (phase3 D3; owner review 2, P2): the company
    // selected in the picker, as the intensity beside it reads — never another
    // company's figures and delete buttons. Reads and writes by id are not
    // narrowed by the view.
    const ids = scopedSubsidiaryIds(user, query.subsidiaryId, { applyView: true });
    if (ids.length === 0) return { items: [], limit, nextCursor: null };
    const where: Prisma.SubsidiaryDenominatorWhereInput = {
      subsidiaryId: { in: ids },
      ...(query.year !== undefined ? { year: query.year } : {}),
    };
    const rows = await this.prisma.subsidiaryDenominator.findMany({
      where: after ? { AND: [where, keysetWhere(DENOMINATOR_SORT, after) as Prisma.SubsidiaryDenominatorWhereInput] } : where,
      orderBy: keysetOrderBy(DENOMINATOR_SORT) as Prisma.SubsidiaryDenominatorOrderByWithRelationInput[],
      take: limit + 1,
    });
    return toCursorPage(rows, limit, DENOMINATOR_SORT, binding, (d) => [d.year, d.metric, d.id], (d) => this.toDTO(d));
  }

  async createDenominator(
    user: RequestUser,
    dto: CreateDenominatorDto,
  ): Promise<DenominatorDTO> {
    this.assertCanManage(user);
    if (!user.accessibleSubsidiaryIds.includes(dto.subsidiaryId)) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.subsidiaryDenominator.create({
          data: {
            subsidiaryId: dto.subsidiaryId,
            year: dto.year,
            metric: dto.metric,
            value: dto.value,
            unit: dto.unit,
            createdBy: user.id,
          },
        });
        await this.audit.record(
          user,
          {
            action: 'create',
            entity: 'denominator',
            entityId: row.id,
            diff: { denominator: this.toDTO(row) },
          },
          tx,
        );
        return row;
      });
      return this.toDTO(created);
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException(
          errorBody('denominator_duplicate', 'A denominator for this subsidiary, year and metric already exists.'),
        );
      }
      throw e;
    }
  }

  async updateDenominator(
    user: RequestUser,
    id: string,
    dto: UpdateDenominatorDto,
  ): Promise<DenominatorDTO> {
    this.assertCanManage(user);
    const existing = await this.prisma.subsidiaryDenominator.findUnique({
      where: { id },
    });
    if (
      !existing ||
      !user.accessibleSubsidiaryIds.includes(existing.subsidiaryId)
    ) {
      throw new ResourceNotFoundError('denominator_not_found');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.subsidiaryDenominator.update({
        where: { id },
        data: { value: dto.value, unit: dto.unit },
      });
      await this.audit.record(
        user,
        {
          action: 'update',
          entity: 'denominator',
          entityId: row.id,
          diff: { before: this.toDTO(existing), after: this.toDTO(row) },
        },
        tx,
      );
      return row;
    });
    return this.toDTO(updated);
  }

  async removeDenominator(
    user: RequestUser,
    id: string,
  ): Promise<{ id: string; deleted: true }> {
    this.assertCanManage(user);
    const existing = await this.prisma.subsidiaryDenominator.findUnique({
      where: { id },
    });
    if (
      !existing ||
      !user.accessibleSubsidiaryIds.includes(existing.subsidiaryId)
    ) {
      throw new ResourceNotFoundError('denominator_not_found');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.subsidiaryDenominator.delete({ where: { id } });
      await this.audit.record(
        user,
        {
          action: 'delete',
          entity: 'denominator',
          entityId: id,
          diff: { denominator: this.toDTO(existing) },
        },
        tx,
      );
    });
    return { id, deleted: true };
  }

  // --- Intensity computation ------------------------------------------------

  /**
   * Emissions intensity for a year: per configured metric, divide the emissions
   * of the subsidiaries that HAVE that denominator by the sum of those
   * denominators (honest — a metric only appears when it is configured, and its
   * emissions numerator is scoped to exactly those subsidiaries). Returns no
   * metrics when nothing is configured, so the Absolute/Intensity toggle stays
   * gated (docs/architecture/data-model.md, `subsidiary_denominators`: only a
   * metric with a configured value is shown).
   */
  async intensity(
    user: RequestUser,
    year?: number,
    subsidiaryId?: string,
  ): Promise<IntensityResponseDTO> {
    if (year === undefined) return { year: null, metrics: [] };
    const data = await this.computeIntensity(user, {
      year,
      ...(hasSelectedSubsidiary(subsidiaryId) ? { subsidiaryId } : {}),
    });
    return {
      year,
      // This response has no field to tell a measurement from records waiting for a figure.
      metrics: data.metrics
        .filter((m) => m.calculatedRecordCount > 0)
        .map(({ metric, unit, emissionsTotal, denominatorTotal, intensity }) =>
          ({ metric, unit, emissionsTotal, denominatorTotal, intensity })),
    };
  }

  async contextIntensity(
    user: RequestUser,
    context: ReportingContext,
  ): Promise<ReportingIntensityResponse> {
    return { context, data: await this.computeIntensity(user, context) };
  }

  private async computeIntensity(
    user: RequestUser,
    context: ReportingContext,
  ): Promise<ReportingIntensityData> {
    // The reporting set (inc26-group-tree): a sector group or an associate is
    // neither in the numerator nor the denominator, nor counted as a company
    // whose denominator is missing — the screen's coverage ratio reads this
    // list (owner review of WP7, P2).
    const scoped = [...new Set(this.scopeIds(user, context.subsidiaryId))];
    const open = scoped.length === 0
      ? []
      : await this.prisma.subsidiary.findMany({ where: { id: { in: scoped }, ...HOLDS_RECORDS_WHERE }, select: { id: true } });
    const selectedSubsidiaryIds = open.map((r) => r.id).sort();
    const empty = { selectedSubsidiaryIds, metrics: [] };
    if (selectedSubsidiaryIds.length === 0) return empty;
    const denoms = await this.prisma.subsidiaryDenominator.findMany({
      where: {
        subsidiaryId: { in: selectedSubsidiaryIds },
        // The reporting set (inc26-group-tree): a sector group or an associate
        // adds nothing to the numerator, so its revenue or headcount must not
        // enter the denominator either (architect review, P2-1).
        subsidiary: HOLDS_RECORDS_WHERE,
        year: context.year,
        ...(!this.selectsOneCompany(user, context.subsidiaryId) ? { metric: { in: [...GROUP_INTENSITY_METRICS] } } : {}),
      },
      orderBy: [{ metric: 'asc' }, { unit: 'asc' }, { subsidiaryId: 'asc' }],
    });
    if (denoms.length === 0) return empty;

    // Group by metric AND unit — summing different units for the same metric
    // (e.g. "M EUR" + "M USD") would produce a meaningless intensity, so mixed
    // units become separate honest entries rather than one wrong number.
    const byMetricUnit = new Map<
      string,
      { metric: string; unit: string; denominatorTotal: number; subIds: Set<string> }
    >();
    for (const d of denoms) {
      const key = `${d.metric}|${d.unit}`;
      const e = byMetricUnit.get(key) ?? {
        metric: d.metric,
        unit: d.unit,
        denominatorTotal: 0,
        subIds: new Set<string>(),
      };
      e.denominatorTotal += d.value;
      e.subIds.add(d.subsidiaryId);
      byMetricUnit.set(key, e);
    }

    // One summary per subsidiary, however many metrics it has a denominator
    // for, each bounded like a report's (LP4-05 PR C): a subsidiary-year past
    // REPORT_RECORD_LIMIT is 422 query_too_broad for the whole answer, never an
    // intensity computed from part of its records.
    const summaries = new Map<string, Awaited<ReturnType<EmissionsService['summary']>>>();
    const summaryOf = async (sid: string) => {
      let summary = summaries.get(sid);
      if (!summary) {
        summary = await this.emissions.summary(user, { ...context, subsidiaryId: sid }, this.limits.REPORT_RECORD_LIMIT);
        summaries.set(sid, summary);
      }
      return summary;
    };
    const metrics: ReportingIntensityMetric[] = [];
    for (const e of byMetricUnit.values()) {
      // Emissions numerator: only the subsidiaries that have this denominator.
      let emissionsTotal = 0;
      let uncalculatedRecordCount = 0;
      let calculatedRecordCount = 0;
      let nonAuthoritativeRecordCount = 0;
      let contributingWithFigureCount = 0;
      for (const sid of e.subIds) {
        const summary = await summaryOf(sid);
        const scope3 = summary.scope3Records;
        emissionsTotal += summary.totals.total;
        uncalculatedRecordCount += summary.uncalculatedRecordCount - scope3.uncalculatedRecordCount;
        calculatedRecordCount += summary.calculatedRecordCount - scope3.calculatedRecordCount;
        nonAuthoritativeRecordCount += summary.nonAuthoritativeRecordCount - scope3.nonAuthoritativeRecordCount;
        if (summary.calculatedRecordCount - scope3.calculatedRecordCount > 0) contributingWithFigureCount += 1;
      }
      // Nothing to compare and nothing to disclose: a Scope 3 only selection, or
      // no record at all. Records waiting for a figure keep their card, which
      // states them, and the panel reads no intensity from it.
      if (calculatedRecordCount === 0 && uncalculatedRecordCount === 0) continue;
      metrics.push({
        contributingSubsidiaryIds: [...e.subIds].sort(),
        uncalculatedRecordCount,
        calculatedRecordCount,
        nonAuthoritativeRecordCount,
        contributingWithFigureCount,
        metric: e.metric as IntensityMetricKey,
        unit: e.unit,
        emissionsTotal,
        denominatorTotal: e.denominatorTotal,
        intensity:
          e.denominatorTotal > 0 ? emissionsTotal / e.denominatorTotal : 0,
      });
    }
    return { selectedSubsidiaryIds, metrics };
  }

}
