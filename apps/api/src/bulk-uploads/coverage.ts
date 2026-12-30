import type { RequestUser } from '../auth/auth.types';
import { rootCompanies, type ReaderClient } from './current-reader';
import { bulkErrors } from './errors';
import { planRows, type Plan, type PlanInput } from './plan';

/**
 * Whether a company selected below the authority root covers an upload's rows
 * (LP4-10, change 01). An upload belongs to the root, so it may be opened
 * under a narrower company; its rows outside that company would then be
 * skipped as `outside_access` for good. Every step that stores, skips or
 * releases rows refuses instead (`bulk_upload_outside_selected_company`). A
 * company outside the root as well keeps the skip.
 */

/**
 * The companies the caller's authority root reaches and the selected company
 * does not, by the tree alone: a retired company below the root is still one
 * of them, so its waiting rows are not changed from a sibling. 403 when the
 * assignment at the root no longer stands.
 */
export async function uncoveredCompanies(prisma: ReaderClient, user: RequestUser): Promise<ReadonlySet<string>> {
  const reached = await rootCompanies(prisma, user);
  if (!reached) return new Set();
  const here = new Set(user.accessibleSubsidiaryIds);
  return new Set([...reached].filter((id) => !here.has(id)));
}

/**
 * Refuses a plan in which a row is, at the authority root, of an uncovered
 * company, or a question the selected company turns into a skip. The rows are
 * planned again at the root rather than read off the plan: a row skipped here
 * names no company, and an answer saved for a name — another company, or out of
 * scope — stands in here for the company that name is at the root. A name saved
 * for an uncovered company the register no longer holds (retired) is a skip at
 * the root too, but that skip is the root's to make.
 */
export function assertPlanCovered(plan: Plan, input: PlanInput, uncovered: ReadonlySet<string>): void {
  if (uncovered.size === 0) return;
  const atRoot = planRows({ ...input, authorised: new Set([...input.authorised, ...uncovered]) });
  const savedUncovered = (key: string | null) => {
    const saved = key === null ? undefined : input.saved.entities.get(key);
    return typeof saved === 'object' && saved.subsidiaryId !== undefined && uncovered.has(saved.subsidiaryId);
  };
  if (atRoot.rows.some((row, i) => (row.subsidiaryId !== null && uncovered.has(row.subsidiaryId))
    || (plan.rows[i]!.reason === 'outside_access' && (row.reason !== 'outside_access' || savedUncovered(row.valueKeys.entity))))) {
    throw bulkErrors.outsideSelectedCompany();
  }
}

/** Refuses a step on staged rows any of which is of an uncovered company. */
export function assertGroupsCovered(groups: readonly { subsidiaryId: string }[], uncovered: ReadonlySet<string>): void {
  if (groups.some((group) => uncovered.has(group.subsidiaryId))) throw bulkErrors.outsideSelectedCompany();
}
