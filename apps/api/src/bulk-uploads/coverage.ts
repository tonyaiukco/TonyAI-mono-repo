import type { RequestUser } from '../auth/auth.types';
import { rootCompanies, type ReaderClient } from './current-reader';
import { authorisedCompanies, type EntityRegister } from './entities';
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

/** The companies the uploader could enter `category` for at its authority root and cannot at the selected company. */
export async function uncoveredCompanies(
  prisma: ReaderClient,
  user: RequestUser,
  category: string,
  register: EntityRegister,
  authorised: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const reached = await rootCompanies(prisma, user);
  if (!reached) return new Set();
  const atRoot = authorisedCompanies({ ...user, accessibleSubsidiaryIds: [...reached] }, category, register);
  return new Set([...atRoot].filter((id) => !authorised.has(id)));
}

/**
 * Refuses a plan that skips as outside access a row the authority root could
 * take. The rows are planned again at the root rather than read off the plan:
 * a skipped row names no company, and a name shared by two companies the
 * selected one does not reach is a question at the root, not a skip.
 */
export function assertPlanCovered(plan: Plan, input: PlanInput, uncovered: ReadonlySet<string>): void {
  if (uncovered.size === 0 || !plan.rows.some((row) => row.reason === 'outside_access')) return;
  const atRoot = planRows({ ...input, authorised: new Set([...input.authorised, ...uncovered]) });
  if (plan.rows.some((row, i) => row.reason === 'outside_access' && atRoot.rows[i]!.reason !== 'outside_access')) {
    throw bulkErrors.outsideSelectedCompany();
  }
}

/** Refuses a step on staged rows any of which is of an uncovered company. */
export function assertGroupsCovered(groups: readonly { subsidiaryId: string }[], uncovered: ReadonlySet<string>): void {
  if (groups.some((group) => uncovered.has(group.subsidiaryId))) throw bulkErrors.outsideSelectedCompany();
}
