import { GROUP_INTENSITY_METRICS, can, type UserRole } from '@/lib/types';
import { companiesInView } from './select-company-view';

/**
 * The intensity panel's company scope (owner review 3), out of the component
 * so a spec pins it (`intensity-view.spec.ts`). The screen's effective
 * company is the one selected in the company picker (`viewedCompanyId`) or
 * the one chosen in the report filter; the API's reads follow the same scope.
 */

/**
 * The companies the "add denominator" form offers (P2): the company selected
 * in the picker alone, so a denominator is never saved to a company the list
 * beside it does not show; at the root (no company selected) every company
 * the screen lists, as before.
 */
export function denominatorCompanyOptions<S extends { id: string }>(companies: readonly S[], viewedId: string | null): S[] {
  return companiesInView(companies, viewedId);
}

/**
 * The form's company when it opens: the only one offered, else the report
 * filter's company when the form offers it, else none (the person picks).
 */
export function initialDenominatorCompany(
  options: readonly { id: string }[],
  filterCompanyId: string | undefined,
): string {
  if (options.length === 1) return options[0]!.id;
  return filterCompanyId !== undefined && options.some((o) => o.id === filterCompanyId) ? filterCompanyId : '';
}

/**
 * Whether the intensity figures are one company's (P3), so its physical
 * metrics (headcount, production) are shown beside revenue — the API's rule
 * (`IntensityService.selectsOneCompany`): a company named in the request (the
 * report filter), or, for an organisation-wide reader (masterkey, auditor),
 * a company selected in the picker. A company role's one company comes from
 * its membership, not a view, so it reads revenue only until the filter
 * names the company.
 */
export function intensityReadsOneCompany(
  role: UserRole | null | undefined,
  viewedId: string | null,
  filterCompanyId: string | undefined,
): boolean {
  return filterCompanyId !== undefined || (viewedId !== null && can(role, 'scope.organisation'));
}

/** Whether a saved denominator of `metric` yields a figure in this scope (the empty state's choice). */
export function denominatorYieldsFigure(metric: string, readsOneCompany: boolean): boolean {
  return readsOneCompany || (GROUP_INTENSITY_METRICS as readonly string[]).includes(metric);
}
