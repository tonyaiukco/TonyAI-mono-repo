import type { RequestUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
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
 * The uncovered companies and their locations, by id: what a file's answer may
 * name. The retired are among them, as the register is not.
 */
export async function uncoveredEntities(prisma: ReaderClient & Pick<PrismaService, 'location'>, user: RequestUser): Promise<ReadonlySet<string>> {
  const companies = [...await uncoveredCompanies(prisma, user)];
  if (companies.length === 0) return new Set();
  const locations = await prisma.location.findMany({ where: { subsidiaryId: { in: companies } }, select: { id: true } });
  return new Set([...companies, ...locations.map((l) => l.id)]);
}

/**
 * Refuses a plan in which a row is, at the authority root, of an uncovered
 * company, or a question the selected company turns into a skip. The rows are
 * planned again at the root rather than read off the plan: a row skipped here
 * names no company, and an answer saved for a name — another company, or out of
 * scope — stands in here for the company that name is at the root. A row given
 * an uncovered entity the register no longer holds (retired) — by the answer
 * saved for its name, the one given now or the file's own — is a skip at the
 * root too, but that skip is the root's to make. Only an id says so: a name
 * that is merely a retired company's stays a question.
 */
export function assertPlanCovered(plan: Plan, input: PlanInput, uncovered: ReadonlySet<string>): void {
  if (uncovered.size === 0) return;
  const atRoot = planRows({ ...input, authorised: new Set([...input.authorised, ...uncovered]) });
  const givenUncovered = (name: string | null) => {
    const given = name === null ? input.fileValues.entity
      : plan.entityValues.get(name)?.decision.mark === 'unknown' ? input.answers.entities.get(name) : input.saved.entities.get(name);
    return typeof given === 'object' && uncovered.has(given.entityKey);
  };
  if (atRoot.rows.some((row, i) => (row.subsidiaryId !== null && uncovered.has(row.subsidiaryId))
    || (plan.rows[i]!.reason === 'outside_access' && (row.reason !== 'outside_access' || givenUncovered(row.valueKeys.entity))))) {
    throw bulkErrors.outsideSelectedCompany();
  }
}

/** Refuses a step on an upload any of whose staged rows is of an uncovered company. */
export async function assertStagedCovered(
  prisma: ReaderClient & Pick<PrismaService, 'bulkRow'>,
  user: RequestUser,
  upload: { id: string; organisationId: string },
): Promise<void> {
  const uncovered = [...await uncoveredCompanies(prisma, user)];
  if (uncovered.length === 0) return;
  const row = await prisma.bulkRow.findFirst({
    where: { organisationId: upload.organisationId, importBatchId: upload.id, state: 'staged', subsidiaryId: { in: uncovered } },
    select: { id: true },
  });
  if (row) throw bulkErrors.outsideSelectedCompany();
}
