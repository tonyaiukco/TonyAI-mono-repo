import { holdsRecords, type SubsidiaryDTO } from '@/lib/types';
import { reportingCompanies } from './dashboard-view';
import { companiesInView } from './select-company-view';

/**
 * The companies the reporting filter offers on Emissions and Reports
 * (phase3-follow-ups-group-a, item 26; design D7), as the dashboard's: with a
 * company selected in the picker (`viewedId`), that company alone; at the root
 * (or for a central reporter, whose `viewedId` is null), every company that
 * holds records. Only the bar's options narrow: the page keeps its whole list,
 * so a link naming another company is still named — and shown unavailable by
 * the bar, with none of its data.
 */
export function reportingFilterOptions<S extends Parameters<typeof reportingCompanies>[0][number] & { id: string }>(
  subsidiaries: readonly S[],
  viewedId: string | null,
): S[] {
  return companiesInView(reportingCompanies(subsidiaries), viewedId);
}

/**
 * Whether a reporting selection's company is one the filter offers: `true`
 * for "all accessible subsidiaries", `null` while the list loads, otherwise
 * whether `offered` (what the bar is given) holds it as a company that holds
 * records (group B of the phase3 follow-ups, item 28; design D5). A link
 * naming a company outside the selected one, or outside the reader's access,
 * is unavailable. The bar's notice, the reports header and the reports export
 * all read this one answer, so they cannot disagree.
 */
export function reportingSelectionAvailable(
  context: { subsidiaryId?: string },
  offered: readonly Pick<SubsidiaryDTO, 'id' | 'nodeType' | 'control'>[] | null,
): boolean | null {
  if (context.subsidiaryId === undefined) return true;
  if (offered === null) return null;
  return offered.some((s) => s.id === context.subsidiaryId && holdsRecords(s));
}
