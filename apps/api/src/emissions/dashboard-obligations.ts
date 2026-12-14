import type { Prisma } from '@tonyai/db';
import {
  DASHBOARD_OBLIGATION_KINDS, PERIOD_VALUES, declarationSelection,
  type DashboardLocation, type DashboardObligation,
} from '@tonyai/shared-types';

const yearInIstanbul = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Istanbul', year: 'numeric' });

export async function readDashboardDeclaration(tx: Pick<Prisma.TransactionClient, 'boundaryDeclaration' | 'location' | 'reportingYearClosure'>,
  organisationId: string, reportingYear: number, companies: string[]) {
  const where = { organisationId, subsidiaryId: { in: companies } };
  const declaration = await tx.boundaryDeclaration.findUnique({
    where: { organisationId_reportingYear: { organisationId, reportingYear } },
    select: {
      reportingYear: true,
      cells: { where, select: { subsidiaryId: true, locationId: true, category: true, applicability: true } },
      sources: { where, select: { subsidiaryId: true, category: true, mapping: true, applicability: true } },
      entities: { where, select: {
        subsidiaryId: true, locationId: true, waterSelected: true, firstMonth: true, lastMonth: true,
        location: { select: { name: true, retiredAt: true, lastOperatingMonth: true } },
      } },
    },
  });
  if (!declaration) return null;
  // A checkbox declaration creates only a company entity. Its sites inherit
  // the declared window unless a site has its own explicit months.
  const windows = new Map(declaration.entities.filter(e => !e.locationId).map(e => [e.subsidiaryId, e]));
  const declared = new Set(declaration.entities.map(e => e.locationId));
  // Both reads use the same snapshot and the first still-active closure.
  // Site creation is a database event, not an operational opening date.
  const closures = await tx.reportingYearClosure.findMany({
    where: { organisationId, reportingYear, reopenedAt: null,
      OR: [{ subsidiaryId: null }, { subsidiaryId: { in: companies } }] },
    select: { subsidiaryId: true, closedAt: true },
  });
  const earliest = new Map<string | null, number>();
  for (const { subsidiaryId, closedAt } of closures) {
    earliest.set(subsidiaryId, Math.min(earliest.get(subsidiaryId) ?? Infinity, closedAt.getTime()));
  }
  const orgCutoff = earliest.get(null) ?? Infinity;
  const closedCompanies = new Set(companies.filter(id => earliest.has(null) || earliest.has(id)));
  const sites = await tx.location.findMany({
    where: { subsidiaryId: { in: [...windows.keys()] }, subsidiary: { organisationId } },
    select: { id: true, subsidiaryId: true, createdAt: true, name: true, retiredAt: true, lastOperatingMonth: true },
  });
  const inactiveSites = new Set<string>();
  for (const { id, subsidiaryId, createdAt, ...location } of sites) {
    if (declared.has(id) || createdAt.getTime() > Math.min(orgCutoff, earliest.get(subsidiaryId) ?? Infinity)) continue;
    // A previously retired site is not a site-less company. Keep it out of
    // the count without creating a replacement company target.
    if (!location.lastOperatingMonth && location.retiredAt && Number(yearInIstanbul.format(location.retiredAt)) < reportingYear) {
      inactiveSites.add(id);
    }
    const company = windows.get(subsidiaryId);
    if (company) declaration.entities.push({
      ...company, locationId: id, location, waterSelected: null,
    });
  }
  return { ...declaration, inactiveSites, closedCompanies };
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
  sources: readonly Source[], editable: boolean, canReopen = false) {
  const obligations: Obligation[] = [];
  const unconfirmed = new Map<string, DashboardLocation>();
  if (!declaration) return { obligations, unconfirmed };
  const { reportingYear } = declaration;
  const entities = declaration.entities.filter(e => e.subsidiaryId === company.id);
  const own = entities.filter(e => e.locationId === null);
  const sites = entities.filter(e => e.locationId !== null);
  for (const category of sources) {
    if (category === 'Water' ? own[0]?.waterSelected !== true
      : declarationSelection(declaration, company.id, category) !== 'included') continue;
    const selected = DASHBOARD_OBLIGATION_KINDS[category] === 'location_month' && sites.length ? sites : own;
    const excluded = new Set(declaration.cells.filter(c => c.subsidiaryId === company.id
      && c.category === category && c.applicability === 'excluded').map(c => c.locationId));
    const before = obligations.length;
    const legacy: DashboardLocation[] = [];
    for (const { locationId, location, firstMonth, lastMonth } of selected) {
      if (locationId && (!location || excluded.has(locationId))) continue;
      if (locationId && location && declaration.inactiveSites.has(locationId)) {
        legacy.push({
          subsidiaryId: company.id, subsidiaryName: company.name, locationId, locationName: location.name,
        });
        continue;
      }
      const cutoff = location?.lastOperatingMonth;
      const end = cutoff ? Math.min(lastMonth, (cutoff.getUTCFullYear() - reportingYear) * 12 + cutoff.getUTCMonth() + 1) : lastMonth;
      if (end < firstMonth) continue;
      const parent = { subsidiaryId: company.id, subsidiaryName: company.name };
      if (locationId && location?.retiredAt && !cutoff) {
        unconfirmed.set(locationId, { ...parent, locationId, locationName: location.name });
      }
      const entry = !editable || (location?.retiredAt && !canReopen) ? 'read_only' : location?.retiredAt ? 'reopen_required' : 'eligible';
      const base = { ...parent, reportingYear, entry, reason: 'no_record',
        ...(locationId && location ? { locationId, locationName: location.name } : { locationId: null, locationName: null }) } as const;
      if (category === 'Fuel' || category === 'Refrigerants' || category === 'Fire Suppression' || category === 'Fugitive Gas') {
        const target = { ...base, locationId: null, locationName: null, kind: 'company_year', period: 'Annual',
          ...(category === 'Fugitive Gas' ? { category, activityType: 'gas_network_leakage' } as const : { category, activityType: null }) } as const;
        obligations.push({ target, firstMonth, lastMonth: end });
      } else {
        for (const period of PERIOD_VALUES.monthly.slice(firstMonth - 1, end)) {
          const target = { ...base, activityType: null, period,
            ...(category === 'Mobile Combustion' ? { category, locationId: null, locationName: null, kind: DASHBOARD_OBLIGATION_KINDS[category] } as const
              : { category, kind: DASHBOARD_OBLIGATION_KINDS[category] } as const) };
          obligations.push({ target, firstMonth, lastMonth: end });
        }
      }
    }
    // A confirmed site clipped out of this year cannot suppress a legacy warning.
    if (obligations.length === before) {
      for (const site of legacy) unconfirmed.set(site.locationId, site);
    }
  }
  return { obligations, unconfirmed };
}
