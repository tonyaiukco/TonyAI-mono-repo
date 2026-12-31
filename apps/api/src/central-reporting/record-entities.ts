import { lockedSelectedBranch } from '../auth/company-branch';
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import {
  can,
  isCategory,
  mayAuthorRecords,
  type Category,
  type RecordParty,
  type SingleEntrySide,
  type UserAccessRowDTO,
} from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { lockMembership } from '../auth/organisation-membership';
import { ResourceNotFoundError } from '../common/api-error';
import { CategoryEnteredByCentralReporterError, CategoryNotGrantedError } from '../activity-records/record-scope';
import { ActivityTypeSlotConflictError, CreateRoleRefusedError, DuplicateActivityRecordError } from '../activity-records/errors';
import { SingleEntryPeriodConflictError } from './central-reporting-errors';

type Db = Prisma.TransactionClient;

/**
 * A record's entry party on the API's record paths (phase3 design D7). The
 * database works it out from the author's access and freezes it (TA025) and
 * holds the period rule on it (TA026); these helpers give the preview and the
 * write the same answers first, and re-read the author's access inside the
 * write (C10).
 */

/** Whether the caller writes for `subsidiaryId` under a central reporter grant. */
export function writesAsCentralReporter(user: RequestUser, subsidiaryId: string): boolean {
  if (user.membership !== undefined) return user.membership?.kind === 'central_reporter';
  return user.grantKinds?.[subsidiaryId] === 'central_reporter';
}

/**
 * The entry party a new record by the caller for `subsidiaryId` is stored
 * with (TA025): a central reporter's under the central reporter membership,
 * whatever role the grant names; the company's own user's for a standard
 * user's company role; none otherwise (a super_admin's, a masterkey's).
 */
export function entryPartyOf(user: RequestUser, subsidiaryId: string): RecordParty | null {
  if (writesAsCentralReporter(user, subsidiaryId)) return 'central_reporter';
  return user.role === 'standard_user' ? 'company_user' : null;
}

/** A stored entry party as the period rule reads it. */
export function storedParty(entryParty: string | null): RecordParty | null {
  return entryParty === 'central_reporter' || entryParty === 'company_user' ? entryParty : null;
}

/** The refusal's side: the party that already entered. */
const otherSideOf = (party: RecordParty): SingleEntrySide => (party === 'central_reporter' ? 'company_users' : 'central_reporter');

export interface PeriodSlot {
  subsidiaryId: string;
  category: string;
  reportingYear: number;
  reportingPeriod: string;
  periodValue: string;
}

/** A month's quarter, in SQL (calendar quarters, as TA026 maps them). */
const quarterOf = (month: Prisma.Sql) => Prisma.sql`CASE WHEN ${month} IN ('January', 'February', 'March') THEN 'Q1'
  WHEN ${month} IN ('April', 'May', 'June') THEN 'Q2'
  WHEN ${month} IN ('July', 'August', 'September') THEN 'Q3'
  WHEN ${month} IN ('October', 'November', 'December') THEN 'Q4' END`;

/**
 * Whether two periods of one year overlap, in SQL, as trigger TA026 judges it
 * (migration `20261128200000_single_entry_overlapping_periods`): the same
 * period, the year with any of its periods, a month with its quarter. One
 * fragment for the API's check and the operator's overlap read.
 */
export function periodsOverlap(a: { period: Prisma.Sql; value: Prisma.Sql }, b: { period: Prisma.Sql; value: Prisma.Sql }): Prisma.Sql {
  return Prisma.sql`(
    (${a.period} = ${b.period} AND ${a.value} = ${b.value})
    OR ${a.period} = 'annual'
    OR ${b.period} = 'annual'
    OR (${a.period} = 'monthly' AND ${b.period} = 'quarterly' AND ${quarterOf(a.value)} = ${b.value})
    OR (${a.period} = 'quarterly' AND ${b.period} = 'monthly' AND ${quarterOf(b.value)} = ${a.value})
  )`;
}

/** A (company, category, year): TA026's lock key since migration `20261128200000`. */
export interface SingleEntryYear {
  subsidiaryId: string;
  category: string;
  reportingYear: number;
}

/**
 * Takes TA026's advisory lock for every (company, category, year) a step will
 * write, once each and in one fixed order, before its first insert. The
 * trigger takes the same lock at each insert, and a transaction re-taking a
 * lock it holds does not wait — so a step writing records of two years (a
 * December and a January) never holds one year's lock while waiting on the
 * other's held by a step writing them the other way round (40P01; review of
 * the single-entry fix, 2026-11-28). The key is computed in SQL exactly as the
 * trigger computes it.
 */
export async function lockSingleEntryYears(db: Db, years: readonly SingleEntryYear[]): Promise<void> {
  const distinct = new Map<string, SingleEntryYear>();
  for (const y of years) distinct.set(`${y.subsidiaryId}|${y.category}|${y.reportingYear}`, y);
  for (const [, y] of [...distinct.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    await db.$executeRaw`SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('tonyai.single_entry_period'),
      pg_catalog.hashtext(pg_catalog.concat_ws('|', ${y.subsidiaryId}::uuid, ${y.category}::text, ${y.reportingYear}::int)))`;
  }
}

/** A (company, category) a central reporter's grant may close for the company's standard users (design D7). */
export interface ReportedCategory {
  subsidiaryId: string;
  category: string;
}

/**
 * The (company, category) lock between a standard user's record write and a
 * central reporter grant that closes the category for the company (owner
 * review of phase3, P1). The closed mask is read from grant rows, and a grant
 * given for the first time has no row a record write could lock, so both
 * writes meet on this advisory lock instead: SHARED by a record write before
 * it reads the mask (`lockAuthorAccess`), EXCLUSIVE by a grant write for each
 * (company, category) it adds, before it writes a row. A record write that
 * took it first commits in the category, and the grant waits for it; one that
 * comes after the grant reads the committed grant and is refused
 * `category_entered_by_central_reporter`.
 *
 * Order: a grant write takes these after its organisation's administrative
 * lock and its target's profile, before any access row, once each and in one
 * fixed order; a record write after the author's profile, companies and rows,
 * and while holding them it waits only on a grant write, which holds no lock
 * on any of them.
 */
async function lockReportedCategories(db: Pick<Db, '$executeRaw'>, keys: readonly ReportedCategory[], mode: 'shared' | 'exclusive'): Promise<void> {
  const distinct = new Map<string, ReportedCategory>();
  for (const k of keys) distinct.set(`${k.subsidiaryId}|${k.category}`, k);
  for (const [, k] of [...distinct.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (mode === 'shared') {
      await db.$executeRaw`SELECT pg_catalog.pg_advisory_xact_lock_shared(
        pg_catalog.hashtext('tonyai.reported_category'),
        pg_catalog.hashtext(pg_catalog.concat_ws('|', ${k.subsidiaryId}::uuid, ${k.category}::text)))`;
    } else {
      await db.$executeRaw`SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('tonyai.reported_category'),
        pg_catalog.hashtext(pg_catalog.concat_ws('|', ${k.subsidiaryId}::uuid, ${k.category}::text)))`;
    }
  }
}

/** A grant write's side of {@link lockReportedCategories}: every (company, category) it adds. */
export function lockReportedCategoriesForGrant(db: Db, added: readonly ReportedCategory[]): Promise<void> {
  return lockReportedCategories(db, added, 'exclusive');
}

/**
 * Whether a central reporter enters the category for the company, held as read
 * until the write commits: a grant adding it waits for the lock, one dropping
 * it for its row. After the company, `FOR KEY SHARE`, as a company delete
 * locks it before its rows.
 */
async function lockReportedCategory(tx: Pick<Db, '$queryRaw' | '$executeRaw'>, subsidiaryId: string, category: string): Promise<boolean> {
  await lockReportedCategories(tx, [{ subsidiaryId, category }], 'shared');
  const reported = await tx.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found
      FROM user_subsidiary_access g
     WHERE g.subsidiary_id = ${subsidiaryId}::uuid
       AND g.kind = 'central_reporter'
       AND ${category}::text = ANY (g.categories)
     ORDER BY g.user_id
       FOR SHARE`;
  return reported.length > 0;
}

/**
 * {@link lockReportedCategory} for a step that judges a file of a company's
 * standard user. The organisation first: a delete locks it before the company
 * (`inspectNode`), and what the step stores next refers to it.
 */
export async function holdReportedCategory(tx: Pick<Db, '$queryRaw' | '$executeRaw'>, organisationId: string, subsidiaryId: string, category: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM organisations WHERE id = ${organisationId}::uuid FOR KEY SHARE`;
  await tx.$queryRaw`SELECT 1 FROM subsidiaries WHERE id = ${subsidiaryId}::uuid FOR KEY SHARE`;
  await lockReportedCategory(tx, subsidiaryId, category);
}

/**
 * Single entry, what is entered (§4.2, §5.3; design D5): refuses a record of
 * `party` when a record of the other party, not voided, exists for the same
 * company, category and an overlapping period (the same one, the year with any
 * of its periods, a month with its quarter) — whatever its facility or activity type, and
 * whoever may read it (the answer names only the side and the request's own
 * values). `excludeId`: the record being edited. TA026 holds the same rule,
 * under its own lock, for every writer and for two writes racing.
 */
export async function assertSingleEntryPeriod(
  db: Db,
  party: RecordParty | null,
  slot: PeriodSlot,
  excludeId: string | null = null,
): Promise<void> {
  if (party === null) return;
  const rows = await db.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found
      FROM activity_records r
     WHERE r.subsidiary_id = ${slot.subsidiaryId}::uuid
       AND r.category = ${slot.category}
       AND r.reporting_year = ${slot.reportingYear}
       -- The same period or one that overlaps it, as TA026 judges it: the year
       -- with any of its periods, a month with its quarter.
       AND ${periodsOverlap(
         { period: Prisma.sql`r.reporting_period`, value: Prisma.sql`r.period_value` },
         { period: Prisma.sql`${slot.reportingPeriod}::text`, value: Prisma.sql`${slot.periodValue}::text` },
       )}
       AND r.status::text <> 'voided'
       AND (${excludeId}::uuid IS NULL OR r.id <> ${excludeId}::uuid)
       -- The other party, as stored on each record (TA025, TA026).
       AND r.entry_party IS NOT NULL
       AND r.entry_party <> ${party}::text
     LIMIT 1`;
  if (rows.length > 0) {
    throw new SingleEntryPeriodConflictError(otherSideOf(party), {
      category: slot.category as Category,
      reportingYear: slot.reportingYear,
      periodValue: slot.periodValue,
    });
  }
}

/**
 * The author's standing as it is committed now, read inside the write's
 * transaction (C10), and locked until the write commits: a withdrawal or a
 * role change either committed before this read — and the write follows it —
 * or waits for the write.
 *
 * - The author's profile, `FOR SHARE`: an account disabled, moved, or made
 *   organisation-wide (or no longer so) since the request writes nothing.
 * - The access row the request acts under (phase3 design D3), `FOR SHARE`:
 *   the company role's row in the record's company, which must still hold the
 *   request's role; or the central reporter row there. Gone, the company
 *   answers as unknown; a role changed, the role's refusal; a category no
 *   longer granted, `category_not_granted`; a standard user's category now
 *   entered by a central reporter, `category_entered_by_central_reporter`
 *   (judged under the (company, category) lock a grant adding it takes, so a
 *   grant given meanwhile — a first one included — waits or is seen; the
 *   grant rows naming it are locked too). A masterkey's scope is its organisation, which the profile
 *   read already judged.
 *
 * Order — the profile, then companies `FOR KEY SHARE`, then the rows: every
 * access write to an existing account locks its profile before its rows
 * (`AccessAdminService`'s `findMember`), a company delete locks the company
 * before its rows and never a profile, so neither can hold a lock this write
 * waits for while waiting for one it holds.
 *
 * A locking read that waited on a row deleted and inserted again (a role
 * replaced) skips it, and its snapshot predates the new one: when the row
 * looks missing the companies and then the rows are taken once more.
 */
export async function lockAuthorAccess(
  tx: Db,
  user: RequestUser,
  subsidiaryId: string,
  category: string,
  action: 'create' | 'edit',
): Promise<void> {
  // Every caller is an authoring write: a role that may not author records
  // (an auditor, or an author since made one) is refused here as well as at
  // the request, so no path that reaches a record core through another entry
  // — a fuel batch's step or formation — writes as a read-only role.
  if (!user.organisationId || !mayAuthorRecords(user)) throw authorRefusal(action);
  // phase3-round2-foundation: the author's membership of the organisation the
  // request acts in, with the profile, both FOR SHARE (the profile first) —
  // its role there, never the profile's, which mirrors another organisation
  // for a person who belongs to several.
  const author = await lockMembership(tx, user.id, user.organisationId);
  const organisationWide = can(user.role, 'scope.organisation');
  if (
    !author || author.disabled || !author.active ||
    (organisationWide ? author.role !== user.role : can(author.role, 'scope.organisation'))
  ) {
    throw authorRefusal(action);
  }
  // After the profile: an access change that held it has committed, so the
  // companies its rows now name are among those locked. The record's company
  // must still be in the author's organisation, judged under the lock, which a
  // move to another organisation (a key change) waits for.
  if (!(await lockAuthorCompanies(tx, user.id, subsidiaryId, user.organisationId))) {
    throw new ResourceNotFoundError('subsidiary_not_found');
  }
  if (organisationWide) return;
  // The person's row stands at the authority root; the record's company must be
  // in the selected company's branch, which may be narrower than the root's.
  const company = user.membership?.kind === 'company' ? user.membership : null;
  const root = company?.authorityRootId ?? subsidiaryId;
  if (user.role === 'super_admin' && company && (root !== subsidiaryId || company.subsidiaryId !== subsidiaryId)) {
    const branch = await lockedSelectedBranch(tx, user.organisationId, company);
    if (!branch.includes(subsidiaryId)) throw new ResourceNotFoundError('subsidiary_not_found');
  } else if (user.role === 'standard_user' && root !== subsidiaryId) {
    throw new ResourceNotFoundError('subsidiary_not_found');
  }
  const kind = writesAsCentralReporter(user, subsidiaryId) ? 'central_reporter' : 'assigned';
  let row = (await readLockedAccess(tx, user.id, user.organisationId)).find((r) => r.subsidiaryId === root && r.kind === kind);
  if (!row) {
    await lockAuthorCompanies(tx, user.id, subsidiaryId, user.organisationId);
    row = (await readLockedAccess(tx, user.id, user.organisationId)).find((r) => r.subsidiaryId === root && r.kind === kind);
  }
  if (!row) throw new ResourceNotFoundError('subsidiary_not_found');
  // A grant row gives entry whatever role it names; a company row must still
  // hold the role the request acts with.
  if (kind === 'assigned' && row.role !== user.role) throw authorRefusal(action);
  if (kind === 'assigned' && !can(row.role, 'scope.categories')) return;
  if (!(row.categories as readonly string[]).includes(category)) throw new CategoryNotGrantedError(category);
  if (kind === 'assigned') {
    // Before the mask is read: a grant closing the category either committed
    // (and is read below) or waits for this write (`lockReportedCategories`).
    if (await lockReportedCategory(tx, subsidiaryId, category)) throw new CategoryEnteredByCentralReporterError(category);
  }
}

/** The refusal for an author whose standing changed after the request was authorised. */
function authorRefusal(action: 'create' | 'edit'): Error {
  return action === 'create'
    ? new CreateRoleRefusedError()
    : new ForbiddenException('Your role may not modify activity records');
}

/**
 * The record's company and every company the author's access rows name,
 * `FOR KEY SHARE`, in id order. Answers whether the record's company, as
 * locked, is in `organisationId`.
 */
async function lockAuthorCompanies(tx: Db, userId: string, subsidiaryId: string, organisationId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string; organisationId: string }[]>`
    SELECT s.id::text AS id, s.organisation_id::text AS "organisationId"
      FROM subsidiaries s
     WHERE s.id = ${subsidiaryId}::uuid
        OR s.id IN (SELECT u.subsidiary_id FROM user_subsidiary_access u WHERE u.user_id = ${userId}::uuid)
     ORDER BY s.id
       FOR KEY SHARE`;
  return rows.some((r) => r.id === subsidiaryId && r.organisationId === organisationId);
}

async function readLockedAccess(tx: Db, userId: string, organisationId: string): Promise<(Omit<UserAccessRowDTO, 'role'> & { role: string })[]> {
  const rows = await tx.$queryRaw<{ subsidiaryId: string; kind: string; role: string; categories: string[] }[]>`
    SELECT subsidiary_id::text AS "subsidiaryId", kind, role::text AS role, categories
      FROM user_subsidiary_access
     WHERE user_id = ${userId}::uuid AND organisation_id = ${organisationId}::uuid
     ORDER BY subsidiary_id, kind
       FOR SHARE`;
  return rows.map((r) => ({
    subsidiaryId: r.subsidiaryId,
    categories: r.categories.filter(isCategory),
    kind: r.kind === 'central_reporter' ? ('central_reporter' as const) : ('assigned' as const),
    role: r.role,
  }));
}

/** A record's full identity: the stored uniqueness key (company, facility, period, category, activity type). */
export interface RecordSlot extends PeriodSlot {
  locationId: string | null;
  activityType: string | null;
  /**
   * The fuel batch the record is (to be) in; absent or null for a manual
   * record (inc28-fuel-bulk D2). The exact repeat is looked for within the
   * same batch only — each batch holds one record per slot and type — while
   * the slot-kind look stays slot-wide, batches included.
   */
  fuelBatchId?: string | null;
}

/**
 * An exact repeat of a live record answers as the duplicate it is — and a slot
 * holding the other kind (typed / untyped) as TA002's conflict — before the
 * period half of single entry (owner review of WP8, P2; spec "an exact repeat
 * is a duplicate, whoever entered it"): the bulk upload answers
 * `duplicate_existing` for the same row, and the two paths must not classify
 * one record two ways. The same key the unique index holds, voided records
 * aside. `excludeId`: the record being edited.
 */
export async function assertNotExactDuplicate(db: Db, slot: RecordSlot, excludeId: string | null = null): Promise<void> {
  // The slot-kind rule too (TA002): a typed record where an untyped one stands,
  // or the reverse, answers the record service's own conflict — the bulk
  // upload's `duplicate_existing` for the same row (QA review).
  const fuelBatchId = slot.fuelBatchId ?? null;
  const rows = await db.$queryRaw<{ exact: boolean }[]>`
    SELECT (r.activity_type IS NOT DISTINCT FROM ${slot.activityType}::text
            AND r.fuel_batch_id IS NOT DISTINCT FROM ${fuelBatchId}::uuid) AS exact
      FROM activity_records r
     WHERE r.subsidiary_id = ${slot.subsidiaryId}::uuid
       AND r.location_id IS NOT DISTINCT FROM ${slot.locationId}::uuid
       AND r.reporting_year = ${slot.reportingYear}
       AND r.reporting_period = ${slot.reportingPeriod}
       AND r.period_value = ${slot.periodValue}
       AND r.category = ${slot.category}
       AND ((r.activity_type IS NOT DISTINCT FROM ${slot.activityType}::text
             AND r.fuel_batch_id IS NOT DISTINCT FROM ${fuelBatchId}::uuid)
            OR (r.activity_type IS NULL) <> (${slot.activityType}::text IS NULL))
       AND r.status::text <> 'voided'
       AND (${excludeId}::uuid IS NULL OR r.id <> ${excludeId}::uuid)
     ORDER BY 1 DESC
     LIMIT 1`;
  if (rows.length === 0) return;
  if (rows[0]!.exact) throw new DuplicateActivityRecordError();
  throw new ActivityTypeSlotConflictError(slot.activityType !== null);
}

/**
 * The name of each record's reporting entity, resolved by id within the
 * reader's organisation — not through the reader's company scope (C4): the
 * owning company's approver reads the trace of a company it is not granted.
 * One query per page.
 */
export async function reportingNamesFor(
  db: Db,
  organisationId: string | null,
  records: readonly { subsidiaryId: string; reportedBySubsidiaryId: string | null }[],
): Promise<Map<string, string>> {
  const ids = [...new Set(records.map((r) => r.reportedBySubsidiaryId ?? r.subsidiaryId))];
  if (ids.length === 0 || !organisationId) return new Map();
  const rows = await db.subsidiary.findMany({
    where: { id: { in: ids }, organisationId },
    select: { id: true, tradingName: true, legalName: true },
  });
  return new Map(rows.map((s) => [s.id, s.tradingName || s.legalName]));
}

/**
 * A record's company, locked `FOR KEY SHARE` — a move to another organisation
 * is a key update of `subsidiaries (id, organisation_id)`, so it waits for the
 * caller's write — and whether it is in `organisationId` (security review of
 * the owner's fourth round of WP8): every lifecycle step on a record asks it
 * under the record's row lock.
 */
export async function lockCompanyInOrganisation(tx: Db, subsidiaryId: string, organisationId: string | null): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string; organisationId: string }[]>`
    SELECT s.id::text AS id, s.organisation_id::text AS "organisationId"
      FROM subsidiaries s
     WHERE s.id = ${subsidiaryId}::uuid
       FOR KEY SHARE`;
  return rows.some((r) => r.id === subsidiaryId && r.organisationId === organisationId);
}
