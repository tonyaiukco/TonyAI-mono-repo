import type { Prisma } from '@tonyai/db';
import type { AuditService } from '../audit/audit.service';
import { lockTenantAdmin } from '../auth/access-admin.service';
import { lockReportedCategoriesForGrant } from './record-entities';

interface Candidate {
  id: string;
  packageId: string | null;
  status: string;
  creator: string;
  createdAt: Date;
}

/** Process one organisation under the same locks as an online grant change.
 * Only stored central provenance plus a dated withdrawal of this category
 * identify historical work. An absent access row alone is insufficient. */
export async function reconcileHandovers(tx: Prisma.TransactionClient, audit: AuditService, organisationId: string, apply: boolean) {
  const report = { events: 0, covered: 0, items: 0, ambiguous: [] as string[] };
  await lockTenantAdmin(tx, organisationId);
  const scopes = await tx.$queryRaw<{ subsidiaryId: string; category: string }[]>`
    SELECT DISTINCT r.subsidiary_id::text AS "subsidiaryId", r.category
    FROM activity_records r JOIN subsidiaries s ON s.id = r.subsidiary_id
    WHERE s.organisation_id = ${organisationId}::uuid AND r.entry_party = 'central_reporter'
      AND r.status NOT IN ('locked','voided') ORDER BY 1,2`;
  await lockReportedCategoriesForGrant(tx, scopes);
  const seen = new Set<string>();
  for (const { subsidiaryId, category } of scopes) {
    const rows = await tx.$queryRaw<Candidate[]>`
      SELECT r.id::text, r.fuel_batch_id::text AS "packageId", COALESCE(b.status,r.status::text) AS status,
        r.created_by::text AS creator, r.created_at AS "createdAt"
      FROM activity_records r LEFT JOIN fuel_batches b ON b.id = r.fuel_batch_id
      WHERE r.subsidiary_id = ${subsidiaryId}::uuid AND r.category = ${category} AND r.entry_party = 'central_reporter'
        AND r.status NOT IN ('locked','voided')
        AND NOT EXISTS (SELECT FROM period_locks p WHERE (p.subsidiary_id,p.reporting_year,p.reporting_period,p.period_value)
          = (r.subsidiary_id,r.reporting_year,r.reporting_period,r.period_value))
        AND NOT EXISTS (SELECT FROM user_subsidiary_access g JOIN profiles p ON p.id = g.user_id WHERE g.user_id = r.created_by
          AND g.subsidiary_id = r.subsidiary_id AND g.kind = 'central_reporter' AND r.category = ANY(g.categories) AND p.disabled_at IS NULL)
      ORDER BY r.id`;
    if (!rows.length) continue;
    const history = await tx.auditLog.findMany({
      where: { organisationId, entity: 'subsidiary_access', entityId: { in: [...new Set(rows.map(r => r.creator))] },
        diff: { path: ['subsidiaryId'], equals: subsidiaryId } },
      select: { id: true, entityId: true, action: true, diff: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const changes = new Map<string, { id: string; at: Date; removed: boolean }>();
    const includes = (state: Prisma.JsonValue | undefined) => {
      if (!state || Array.isArray(state) || typeof state !== 'object') return false;
      return state.kind === 'central_reporter' && Array.isArray(state.categories) && state.categories.includes(category);
    };
    for (const entry of history) {
      if (!entry.entityId || changes.has(entry.entityId)) continue;
      const diff = entry.diff;
      if (!diff || Array.isArray(diff) || typeof diff !== 'object') continue;
      const before = includes(entry.action === 'delete' ? diff : diff.before);
      const after = includes(entry.action === 'create' ? diff : diff.after);
      if (before !== after) changes.set(entry.entityId, { id: entry.id, at: entry.createdAt, removed: before });
    }
    const known = rows.flatMap(row => {
      const fact = changes.get(row.creator);
      if (fact?.removed && fact.at >= row.createdAt) return [{ ...row, withdrawal: fact.id }];
      report.ambiguous.push(row.id);
      return [];
    });
    if (!known.length) continue;
    const scope = { subsidiaryId, organisationId, category };
    const active = await tx.userSubsidiaryAccess.count({ where: { organisationId, subsidiaryId, kind: 'central_reporter',
      categories: { has: category }, profile: { disabledAt: null } } });
    if (!active) {
      let event = await tx.workTransferEvent.findFirst({ where: scope, orderBy: { generation: 'desc' } });
      if (event?.entryParty !== 'company_user') {
        report.events++;
        if (apply) {
          event = await tx.workTransferEvent.create({ data: { ...scope, entryParty: 'company_user',
            generation: (event?.generation ?? 0) + 1, reason: 'historical grant reconciliation' } });
          await audit.recordSystem({ organisationId, action: 'update', entity: 'subsidiary', entityId: subsidiaryId,
            diff: { operation: 'handover_authority', category, reason: event.reason, generation: event.generation,
              before: { entryParty: 'central_reporter' }, after: { entryParty: 'company_user' } } }, tx);
        } else event = null;
      }
      const existing = event ? await tx.workTransferCoverage.findMany({ where: { transferId: event.id }, select: { recordId: true } }) : [];
      const covered = new Set(existing.map(r => r.recordId));
      const missing = known.filter(r => !covered.has(r.id));
      report.covered += missing.length;
      if (apply && event && missing.length) {
        await tx.workTransferCoverage.createMany({ data: missing.map(r => ({ recordId: r.id, organisationId, subsidiaryId, transferId: event!.id })) });
      }
    }
    for (const r of known) {
      const id = r.packageId ?? r.id;
      if (seen.has(id) || !['draft','rejected','submitted','under_review'].includes(r.status)) continue;
      seen.add(id);
      const target = r.packageId ? { packageId: id } : { recordId: id };
      if (await tx.workHandoverItem.findUnique({ where: target, select: { id: true } })) continue;
      report.items++;
      if (apply) {
        await tx.workHandoverItem.create({ data: { organisationId, subsidiaryId, ...target } });
        await audit.recordSystem({ organisationId, action: 'update', entity: r.packageId ? 'fuel_batch' : 'activity_record', entityId: id,
          diff: { operation: 'handover_opened', reason: 'historical grant reconciliation', withdrawal: r.withdrawal,
            after: { assigneeId: null, revision: 1 } } }, tx);
      }
    }
  }
  return report;
}
