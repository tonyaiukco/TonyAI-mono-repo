import { can } from '@tonyai/shared-types';
import type { Prisma } from '@tonyai/db';
import type { Category, CentralReporterGrantInput, HandoverImpactDTO, HandoverRecipientDTO } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { lockAndReadActor } from '../auth/access-admin.service';
import { ResourceNotFoundError } from '../common/api-error';
import { affectedTargets, changedScopes } from './apply-work-transfer';

export async function readHandoverImpact(
  tx: Prisma.TransactionClient, user: RequestUser, reporter: string, proposed?: CentralReporterGrantInput,
): Promise<HandoverImpactDTO> {
  const organisationId = user.organisationId!;
  const actor = await lockAndReadActor(tx, user, organisationId, proposed ? 'central_reporter.grant' : 'users.disable');
  const profile = await tx.profile.findFirst({
    where: { id: reporter, organisationId }, select: { subsidiaryAccess: { where: { kind: 'central_reporter' } } },
  });
  if (!profile) throw new ResourceNotFoundError('user_not_found');
  const previous = new Map(profile.subsidiaryAccess.map(r => [r.subsidiaryId, r]));
  const companies = new Set([...(proposed?.subsidiaryIds ?? []), ...previous.keys()]);
  if (proposed?.subsidiaryIds.length) {
    const ids = [...new Set(proposed.subsidiaryIds)];
    if (await tx.subsidiary.count({ where: { organisationId, id: { in: ids } } }) !== ids.length) {
      throw new ResourceNotFoundError('subsidiary_not_found');
    }
  }
  const changes = [...companies].map(subsidiaryId => ({
    subsidiaryId, before: previous.get(subsidiaryId) ?? null,
    after: proposed?.subsidiaryIds.includes(subsidiaryId) ? proposed : null,
  }));
  const response: HandoverImpactDTO = { scopes: [], items: [] };
  const seen = new Set<string>();
  const peopleByScope = new Map<string, HandoverRecipientDTO[]>();
  for (const { subsidiaryId, category, removed } of changedScopes(changes)) {
    if (actor.scope && !actor.scope.has(subsidiaryId)) continue;
    const others = await tx.userSubsidiaryAccess.findMany({
      where: { organisationId, subsidiaryId, userId: { not: reporter }, kind: 'central_reporter', profile: { disabledAt: null } },
      select: { categories: true },
    });
    const coverage = new Set(others.flatMap(r => r.categories));
    if (proposed?.subsidiaryIds.includes(subsidiaryId)) for (const c of proposed.categories) coverage.add(c);
    const entryParty = coverage.has(category) ? 'central_reporter' : 'company_user';
    const rows = removed ? await affectedTargets(tx, subsidiaryId, category, reporter) : [];
    const editable = rows.filter(r => r.editable);
    let companyRecords = 0;
    if (!removed) {
      const [count] = await tx.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS total FROM activity_records r
        WHERE r.subsidiary_id = ${subsidiaryId}::uuid AND r.category = ${category}
          AND r.entry_party = 'company_user' AND r.status NOT IN ('voided','locked')
          AND NOT EXISTS (SELECT FROM period_locks p WHERE (p.subsidiary_id,p.reporting_year,p.reporting_period,p.period_value)
            = (r.subsidiary_id,r.reporting_year,r.reporting_period,r.period_value))`;
      companyRecords = count.total;
    }
    response.scopes.push({
      ...(companyRecords ? { existingCompanyRecords: companyRecords } : {}),
      subsidiaryId, category, entryParty, editableRecords: editable.filter(r => !r.package_id).length,
      editablePackages: editable.filter(r => r.package_id).length,
    });
    if (!can(actor.role, 'handover.read')) continue;
    for (const row of editable) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const categories = row.package_id ? [...new Set((await tx.activityRecord.findMany({
        where: { fuelBatchId: row.package_id, status: { not: 'voided' } }, select: { category: true }, distinct: ['category'],
      })).map(r => r.category))] : [category];
      const central = categories.every(c => coverage.has(c));
      const mixed = !central && categories.some(c => coverage.has(c));
      const key = JSON.stringify([subsidiaryId, [...categories].sort(), central, mixed]);
      let recipients = peopleByScope.get(key);
      if (!recipients) {
        const eligible: Prisma.ProfileWhereInput = {
          organisationId, disabledAt: null, OR: [{ invitation: null }, { invitation: { status: 'accepted' } }],
          ...(central || !proposed ? { id: { not: reporter } } : {}),
          subsidiaryAccess: { some: { organisationId, subsidiaryId, categories: { hasEvery: categories },
            ...(central ? { kind: 'central_reporter' } : { kind: 'assigned', role: 'standard_user' }),
          } },
        };
        const candidates = mixed ? [] : await tx.profile.findMany({
          where: eligible, select: { id: true, fullName: true }, orderBy: { id: 'asc' },
        });
        recipients = candidates.map(p => ({ id: p.id, displayName: p.fullName }));
        peopleByScope.set(key, recipients);
      }
      response.items.push({ target: { id: row.id, kind: row.package_id ? 'package' : 'record' },
        label: row.label, period: row.period ? { value: row.period, year: row.year } : null,
        category: category as Category, subsidiaryId, recipients });
    }
  }
  return response;
}
