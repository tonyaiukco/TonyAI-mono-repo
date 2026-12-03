import { handoverActors } from '../activity-records/record-trail';
import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  mayReadFuelBatchTrail,
  RECORD_TRAIL_MAX_EVENTS,
  type FuelBatchAuditTrailDTO,
} from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestUser } from '../auth/auth.types';
import { FuelBatchesService } from './fuel-batches.service';
import { buildFuelBatchTrail } from './fuel-batch-trail';

export const FUEL_BATCH_TRAIL_REFUSAL = 'You can read the history only of fuel batches you formed.';

/**
 * One fuel batch's history (`GET /fuel-batches/:id/audit-trail`; INC-2.6 §1.2,
 * Decisions 2026-11-28 (fourth)): the record's trail at package level, so the
 * super_admin who decides a batch reads its story as an auditor does.
 *
 * The API runs as the runtime role, which bypasses RLS, so this service is the
 * whole of the read's confinement, as `RecordAuditTrailService` is:
 *
 * 1. The batch is loaded through the same scoped read as `GET /:id`
 *    (`fuelBatchScopeWhere`), so a batch the caller cannot read is refused
 *    exactly as its read is (404).
 * 2. `mayReadFuelBatchTrail` (shared-types, the web reads it too): the
 *    organisation-wide roles and the deciders any batch they can read; a
 *    standard user only a batch they formed. A standard user can already read
 *    a colleague's batch in a granted category, so the 403 reveals nothing.
 * 3. The audit rows are keyed by the batch AND the caller's organisation, and
 *    a file is named only from its own upload's row in that organisation.
 *
 * The answer is built from an allow-list (`buildFuelBatchTrail`). Reading
 * writes nothing.
 */
@Injectable()
export class FuelBatchAuditTrailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly batches: FuelBatchesService,
  ) {}

  async read(user: RequestUser, id: string): Promise<FuelBatchAuditTrailDTO> {
    const batch = await this.batches.visible(user, id);
    if (!user.organisationId || !mayReadFuelBatchTrail(user, batch)) {
      throw new ForbiddenException(FUEL_BATCH_TRAIL_REFUSAL);
    }
    const organisationId = user.organisationId;

    // The newest rows first, one more than the cap to know whether any were
    // left out; on the existing (entity, entity_id) index.
    // Any spelling of the id: a step called with an upper-case path id
    // stored it as sent before 2026-11-28. Still keyed by the organisation.
    const batchRows = { entity: 'fuel_batch', entityId: { equals: batch.id, mode: 'insensitive' as const }, organisationId };
    const newest = await this.prisma.auditLog.findMany({
      where: batchRows,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RECORD_TRAIL_MAX_EVENTS + 1,
      select: { id: true, action: true, userId: true, role: true, diff: true, createdAt: true },
    });
    const truncated = newest.length > RECORD_TRAIL_MAX_EVENTS;
    const rows = newest.slice(0, RECORD_TRAIL_MAX_EVENTS).reverse();

    // A trail cut at the cap: the submits older than its first row, so a submit
    // row written before its number was stored (before 2026-11-28) is numbered
    // after them, never from 1. The rows are append-only, so this count of
    // older ones cannot move between the two reads.
    const first = rows[0];
    const priorSubmissions =
      truncated && first
        ? await this.prisma.auditLog.count({
            where: {
              ...batchRows,
              action: 'submit',
              OR: [{ createdAt: { lt: first.createdAt } }, { createdAt: first.createdAt, id: { lt: first.id } }],
            },
          })
        : 0;

    const userIds = [...new Set(rows.flatMap((r) => [r.userId, ...handoverActors(r.diff)]).filter((u): u is string => !!u))];
    const evidenceIds = new Set<string>();
    for (const r of rows) {
      const diff = r.diff as { evidenceId?: unknown } | null;
      if ((r.action === 'attach' || r.action === 'detach') && typeof diff?.evidenceId === 'string') {
        evidenceIds.add(diff.evidenceId.toLowerCase());
      }
    }

    const [profiles, uploads, organisation] = await Promise.all([
      userIds.length
        ? this.prisma.profile.findMany({
            where: { id: { in: userIds }, organisationId },
            select: { id: true, fullName: true },
          })
        : Promise.resolve<Array<{ id: string; fullName: string }>>([]),
      // A file's name as its upload recorded it: the file itself may be gone
      // (a detach that left it unlinked deletes it), its upload row never is.
      evidenceIds.size
        ? this.prisma.auditLog.findMany({
            where: { entity: 'evidence', action: 'create', entityId: { in: [...evidenceIds] }, organisationId },
            select: { entityId: true, diff: true },
          })
        : Promise.resolve<Array<{ entityId: string | null; diff: unknown }>>([]),
      this.prisma.organisation.findUnique({ where: { id: organisationId }, select: { roleModelChangedAt: true } }),
    ]);

    const files = new Map<string, string>();
    for (const upload of uploads) {
      const after = (upload.diff as { after?: { fileName?: unknown } } | null)?.after;
      if (upload.entityId && typeof after?.fileName === 'string' && after.fileName !== '') {
        files.set(upload.entityId.toLowerCase(), after.fileName);
      }
    }

    return {
      batchId: batch.id,
      events: buildFuelBatchTrail(rows, {
        names: new Map(profiles.map((p) => [p.id, p.fullName])),
        files,
        cutOver: organisation?.roleModelChangedAt ?? null,
        priorSubmissions,
      }),
      truncated,
    };
  }
}
