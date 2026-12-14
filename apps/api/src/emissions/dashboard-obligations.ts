import type { Prisma } from '@tonyai/db';
import {
  DASHBOARD_OBLIGATION_KINDS, PERIOD_VALUES, declarationSelection,
  type DashboardLocation, type DashboardObligation,
} from '@tonyai/shared-types';

export function readDashboardDeclaration(tx: Pick<Prisma.TransactionClient, 'boundaryDeclaration'>,
  organisationId: string, reportingYear: number, companies: string[]) {
  const where = { organisationId, subsidiaryId: { in: companies } };
  return tx.boundaryDeclaration.findUnique({
    where: { organisationId_reportingYear: { organisationId, reportingYear } },
    select: {
      reportingYear: true,
      policies: { where, select: { subsidiaryId: true, category: true, level: true } },
      cells: { where, select: { subsidiaryId: true, locationId: true, category: true, applicability: true } },
      sources: { where, select: { subsidiaryId: true, category: true, mapping: true, applicability: true } },
      entities: { where, select: {
        subsidiaryId: true, locationId: true, waterSelected: true, firstMonth: true, lastMonth: true,
        location: { select: { name: true, retiredAt: true, lastOperatingMonth: true } },
      } },
    },
  });
}

export type DashboardDeclaration = Awaited<ReturnType<typeof readDashboardDeclaration>>;
type Source = DashboardObligation['category'];
export interface Obligation {
  target: Extract<DashboardObligation, { reason: 'no_record' }>;
  firstMonth: number;
  lastMonth: number;
}

/** Only the supplied, authorised sources may generate obligations or site warnings. */
export function generateObligations(declaration: DashboardDeclaration, company: { id: string; name: string },
  sources: readonly Source[], editable: boolean) {
  const obligations: Obligation[] = [];
  const unconfirmed = new Map<string, DashboardLocation>();
  if (!declaration) return { obligations, unconfirmed };
  const { reportingYear } = declaration;
  const entities = declaration.entities.filter(e => e.subsidiaryId === company.id);
  const own = entities.filter(e => e.locationId === null);
  const sites = entities.filter(e => e.locationId !== null);
  for (const category of sources) {
    let selected: typeof entities;
    if (category === 'Water') {
      if (own[0]?.waterSelected !== true) continue;
      selected = sites.length ? sites : own;
    } else {
      if (declarationSelection(declaration, company.id, category) !== 'included') continue;
      const policy = declaration.policies.find(p => p.subsidiaryId === company.id && p.category === category);
      selected = policy?.level === 'sites' ? sites : policy?.level === 'company' ? own : [];
    }
    for (const { locationId, location, firstMonth, lastMonth } of selected) {
      if (locationId && !location) continue;
      const cutoff = location?.lastOperatingMonth;
      const end = cutoff ? Math.min(lastMonth, (cutoff.getUTCFullYear() - reportingYear) * 12 + cutoff.getUTCMonth() + 1) : lastMonth;
      if (end < firstMonth) continue;
      const parent = { subsidiaryId: company.id, subsidiaryName: company.name };
      if (locationId && location?.retiredAt && !cutoff) {
        unconfirmed.set(locationId, { ...parent, locationId, locationName: location.name });
      }
      const entry = !editable ? 'read_only' : location?.retiredAt ? 'reopen_required' : 'eligible';
      const base = { ...parent, reportingYear, entry, reason: 'no_record',
        ...(locationId && location ? { locationId, locationName: location.name } : { locationId: null, locationName: null }) } as const;
      if (category === 'Fuel' || category === 'Refrigerants' || category === 'Fire Suppression' || category === 'Fugitive Gas') {
        const target = { ...base, kind: 'company_year', period: 'Annual',
          ...(category === 'Fugitive Gas' ? { category, activityType: 'gas_network_leakage' } as const : { category, activityType: null }) } as const;
        obligations.push({ target, firstMonth, lastMonth: end });
      } else {
        for (const period of PERIOD_VALUES.monthly.slice(firstMonth - 1, end)) {
          const target = { ...base, activityType: null, period,
            ...(category === 'Mobile Combustion' ? { category, kind: DASHBOARD_OBLIGATION_KINDS[category] } as const
              : { category, kind: DASHBOARD_OBLIGATION_KINDS[category] } as const) };
          obligations.push({ target, firstMonth, lastMonth: end });
        }
      }
    }
  }
  return { obligations, unconfirmed };
}
