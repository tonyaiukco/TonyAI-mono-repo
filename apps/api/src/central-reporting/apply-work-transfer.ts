import { can } from '@tonyai/shared-types';
import { Prisma } from '@tonyai/db';
import type { Category, HandoverOptions, HandoverResultDTO, RecordParty } from '@tonyai/shared-types';
import type { AuditService } from '../audit/audit.service';
import type { RequestUser } from '../auth/auth.types';
import { describeItem, itemDetails, lockEditableTarget, recipientFilter, setOperator } from './handover-items';

interface GrantDelta {
  subsidiaryId: string;
  before: { categories: readonly string[] } | null;
  after: { categories: readonly string[] } | null;
}

export function changedScopes(changes: GrantDelta[]) {
  return changes.flatMap(c => {
    const before = new Set(c.before?.categories);
    const after = new Set(c.after?.categories);
    return [...new Set([...before, ...after])].filter(k => before.has(k) !== after.has(k))
      .map(category => ({ subsidiaryId: c.subsidiaryId, category: category as Category, removed: before.has(category) }));
  }).sort((a, b) => a.subsidiaryId.localeCompare(b.subsidiaryId) || a.category.localeCompare(b.category));
}

export function affectedTargets(tx: Prisma.TransactionClient, subsidiaryId: string, category: string, reporter: string) {
  return tx.$queryRaw<{ id: string; package_id: string | null; editable: boolean; label: string | null; period: string | null; year: number }[]>`
        SELECT DISTINCT COALESCE(r.fuel_batch_id,r.id)::text AS id, r.fuel_batch_id::text AS package_id,
          CASE WHEN b.id IS NULL THEN l.name ELSE b.invoice_ref END AS label,
          CASE WHEN b.id IS NULL THEN r.period_value END AS period, CASE WHEN b.id IS NULL THEN r.reporting_year END AS year,
          COALESCE(b.status, r.status::text) IN ('draft','rejected')
          AND NOT EXISTS (SELECT FROM activity_records child WHERE child.fuel_batch_id = b.id
            AND child.status <> 'voided' AND (child.status NOT IN ('draft','rejected')
              OR EXISTS (SELECT FROM period_locks p WHERE
                (p.subsidiary_id,p.reporting_year,p.reporting_period,p.period_value) =
                (child.subsidiary_id,child.reporting_year,child.reporting_period,child.period_value)))) AS editable
        FROM activity_records r LEFT JOIN fuel_batches b ON b.id = r.fuel_batch_id LEFT JOIN locations l ON l.id = r.location_id
        WHERE r.subsidiary_id = ${subsidiaryId}::uuid AND r.category = ${category} AND r.created_by = ${reporter}::uuid
          AND r.entry_party = 'central_reporter' AND r.status IN ('draft','rejected','submitted','under_review')
          AND NOT EXISTS (SELECT FROM period_locks p WHERE
            (p.subsidiary_id,p.reporting_year,p.reporting_period,p.period_value) =
            (r.subsidiary_id,r.reporting_year,r.reporting_period,r.period_value))
        ORDER BY id`;
}

export async function clearIneligibleOperators(
  tx: Prisma.TransactionClient, audit: AuditService, actor: RequestUser,
  where: Prisma.WorkHandoverItemWhereInput,
) {
  const items = await tx.workHandoverItem.findMany({
    where: { AND: [{ organisationId: actor.organisationId!, assigneeId: { not: null } }, where] },
    include: itemDetails, orderBy: { id: 'asc' },
  });
  for (const item of items) {
    if (!['draft', 'rejected', 'submitted', 'under_review'].includes((item.record ?? item.package!).status)) continue;
    const eligible = await recipientFilter(tx, item.organisationId, item.subsidiaryId, describeItem(item).categories);
    if (!await tx.profile.count({ where: { AND: [eligible, { id: item.assigneeId! }] } })) {
      await setOperator(tx, audit, actor, item, null, 'operator access changed');
    }
  }
}

/** Called under the organisation admin lock and the changed categories' exclusive locks. */
export async function applyWorkTransfer(
  tx: Prisma.TransactionClient, audit: AuditService, actor: RequestUser, reporter: string,
  changes: GrantDelta[], reason: string, options: HandoverOptions = {},
): Promise<HandoverResultDTO> {
  const organisationId = actor.organisationId!;
  const result: HandoverResultDTO = { scopes: [], assignments: [] };
  const handled = new Set<string>();
  for (const { subsidiaryId, category, removed } of changedScopes(changes)) {
    const scope = { organisationId, subsidiaryId, category };
    const central = await tx.userSubsidiaryAccess.count({
      where: { organisationId, subsidiaryId, kind: 'central_reporter', categories: { has: category }, profile: { disabledAt: null } },
    });
    const entryParty: RecordParty = central ? 'central_reporter' : 'company_user';
    const last = await tx.workTransferEvent.findFirst({ where: scope, orderBy: { generation: 'desc' } });
    const switched = removed && !central || !removed && last?.entryParty === 'company_user';
    if (switched && last?.entryParty !== entryParty) {
      const event = await tx.workTransferEvent.create({ data: {
        ...scope, generation: (last?.generation ?? 0) + 1, entryParty, actorId: actor.id, reason,
      } });
      if (!central) {
        await tx.$executeRaw`
          INSERT INTO work_transfer_coverage (transfer_id, record_id, subsidiary_id, organisation_id)
          SELECT ${event.id}::uuid, r.id, r.subsidiary_id, ${organisationId}::uuid
          FROM activity_records r WHERE r.subsidiary_id = ${subsidiaryId}::uuid AND r.category = ${category}
            AND r.entry_party = 'central_reporter' AND r.status NOT IN ('voided', 'locked')
            AND NOT EXISTS (SELECT FROM period_locks p WHERE
              (p.subsidiary_id,p.reporting_year,p.reporting_period,p.period_value) =
              (r.subsidiary_id,r.reporting_year,r.reporting_period,r.period_value))
          ON CONFLICT DO NOTHING`;
      }
      await audit.record(actor, { action: 'update', entity: 'subsidiary', entityId: subsidiaryId,
        diff: { operation: 'handover_authority', category, reason, generation: event.generation,
          before: { entryParty: central ? 'company_user' : 'central_reporter' }, after: { entryParty } },
      }, tx);
    }
    let editableRecords = 0;
    let editablePackages = 0;
    if (removed) {
      const rows = await affectedTargets(tx, subsidiaryId, category, reporter);
      for (const row of rows) {
        if (row.editable) {
          if (row.package_id) editablePackages++; else editableRecords++;
        }
        const key = (row.package_id ? 'package:' : 'record:') + row.id;
        if (handled.has(key)) continue;
        handled.add(key);
        const target = row.package_id ? { packageId: row.id } : { recordId: row.id };
        let item = await tx.workHandoverItem.findUnique({ where: target, include: itemDetails });
        if (!item) {
          item = await tx.workHandoverItem.create({ data: { organisationId, subsidiaryId, ...target }, include: itemDetails });
          await audit.record(actor, { action: 'update', entity: row.package_id ? 'fuel_batch' : 'activity_record', entityId: row.id,
            diff: { operation: 'handover_opened', reason, createdBy: reporter, after: { assigneeId: null, revision: 1 } },
          }, tx);
        }
        if (!row.editable) continue;
        const description = describeItem(item);
        const choice = options.assignments?.find(a => a.target.kind === description.target.kind && a.target.id === row.id);
        if (choice && can(actor.role, 'handover.assign') && await lockEditableTarget(tx, item)) {
          const eligible = await recipientFilter(tx, organisationId, subsidiaryId, description.categories);
          if (await tx.profile.count({ where: { AND: [eligible, { id: choice.recipientId }] } })) {
            await setOperator(tx, audit, actor, item, choice.recipientId, reason);
            result.assignments.push({ target: description.target, outcome: 'assigned' });
          } else {
            await setOperator(tx, audit, actor, item, null, reason);
            result.assignments.push({ target: description.target, outcome: 'awaiting_assignment' });
          }
        }
      }
    }
    result.scopes.push({ subsidiaryId, category, entryParty, editableRecords, editablePackages });
    await clearIneligibleOperators(tx, audit, actor, { subsidiaryId });
  }
  return result;
}
