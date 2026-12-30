import { lockReviewAuthority } from '../auth/access-admin.service';
import { lockedSelectedBranch } from '../auth/company-branch';
import { ForbiddenException } from '@nestjs/common';
import { Prisma, type ReviewAssignment } from '@tonyai/db';
import {
  can,
  mayDecideRecord,
  recordApprover,
  reviewAssignmentRoute,
  type PendingRouting,
  type RecordApprover,
  type ReviewAssignmentDTO,
} from '@tonyai/shared-types';
import { AccountDisabledError } from '../auth/access-errors';
import type { RequestUser } from '../auth/auth.types';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { SelfApprovalRefusedError, SelfReviewRefusedError } from './errors';

/**
 * Who decides a pending record (INC-2.6 §1.1; inc26-roles-approval-chain,
 * design Decision 7). Never stored: worked out from the author's CURRENT role
 * and the company's active super_admins each time it is needed, by the one
 * pure rule in `@tonyai/shared-types` (`recordApprover`).
 */

type Db = Prisma.TransactionClient;

/** The statuses a record waits for a decision in. */
export const PENDING_STATUSES = ['submitted', 'under_review'] as const;
export function isPending(status: string): boolean {
  return (PENDING_STATUSES as readonly string[]).includes(status);
}

const ROLE_WORD: Record<RecordApprover, string> = {
  super_admin: 'a super_admin of its company',
  masterkey: 'a masterkey',
};

/** 403 `not_record_approver`: a decider who is not this record's approver. */
export class NotRecordApproverError extends ForbiddenException {
  constructor(approver: RecordApprover) {
    super(
      errorBody(
        'not_record_approver',
        `This record is decided by ${ROLE_WORD[approver]}.`,
        { approver },
      ),
    );
  }
}

/**
 * "An active super_admin" of a company (ruling R3; phase3 design D6): an
 * account holding a super_admin's company row there (never a grant row, which
 * gives entry only), not disabled, whose membership of the company's
 * organisation stands and was accepted (PR2: acceptance is the membership's —
 * an invitation pending in another organisation, or accepted there, says
 * nothing here; a seeded or provisioned account is accepted at creation).
 */
export const ACTIVE_ACCOUNT: Prisma.ProfileWhereInput = { disabledAt: null };
export const ACCEPTED_MEMBERSHIP: Prisma.OrganisationMembershipWhereInput = { removedAt: null, acceptedAt: { not: null } };
const SUPER_ADMIN_ROW = { kind: 'assigned', role: 'super_admin' } as const;

/** The companies among `subsidiaryIds` that have an active super_admin — one query. */
export async function companiesWithActiveSuperAdmin(db: Db, subsidiaryIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(subsidiaryIds)];
  if (!ids.length) return new Set();
  const rows = await db.userSubsidiaryAccess.findMany({
    // phase3-round2-foundation: and a membership of its organisation that
    // stands; PR2: and was accepted.
    where: { subsidiaryId: { in: ids }, ...SUPER_ADMIN_ROW, profile: ACTIVE_ACCOUNT, membership: ACCEPTED_MEMBERSHIP },
    select: { subsidiaryId: true },
    distinct: ['subsidiaryId'],
  });
  return new Set(rows.map((r) => r.subsidiaryId));
}

/**
 * The active super_admins of each company among `subsidiaryIds` — one query
 * (the same reading as `companiesWithActiveSuperAdmin`, keeping who they are).
 */
export async function activeSuperAdminsOf(db: Db, subsidiaryIds: readonly string[]): Promise<Map<string, Set<string>>> {
  const ids = [...new Set(subsidiaryIds)];
  const out = new Map<string, Set<string>>();
  if (!ids.length) return out;
  const rows = await db.userSubsidiaryAccess.findMany({
    where: { subsidiaryId: { in: ids }, ...SUPER_ADMIN_ROW, profile: ACTIVE_ACCOUNT, membership: ACCEPTED_MEMBERSHIP },
    select: { subsidiaryId: true, userId: true },
  });
  for (const r of rows) {
    const set = out.get(r.subsidiaryId) ?? new Set<string>();
    set.add(r.userId);
    out.set(r.subsidiaryId, set);
  }
  return out;
}

/**
 * PR2 (item 27): whether a routed company queue still has someone to decide
 * it — an active super_admin of the company OTHER THAN the item's author, who
 * may never decide their own item. An author promoted since the submission to
 * the company's only super_admin leaves the queue unstaffed, so the masterkeys
 * decide it (spec submission-review, "Fallback and self-review").
 */
export function staffedBesidesAuthor(superAdmins: ReadonlySet<string> | undefined, author: string | null): boolean {
  if (!superAdmins) return false;
  for (const id of superAdmins) if (id !== author) return true;
  return false;
}

interface PendingRef {
  id: string;
  status: string;
  createdBy: string | null;
  subsidiaryId: string;
  /** PR2: the attempt whose stored route applies (absent: the live rule). */
  submissionCount?: number;
}

/** What is reviewed: a record, or a fuel package (its records carry its route). */
export type ReviewSubject = 'record' | 'package';

/** A stored route as the queues read it (PR2, task 4.2). */
export type CurrentAssignment = Pick<
  ReviewAssignment,
  'id' | 'organisationId' | 'subsidiaryId' | 'receivingSubsidiaryId' | 'subject' | 'activityRecordId' | 'fuelBatchId' | 'packageAssignmentId' | 'submissionCount' | 'submittedAt' | 'submittedBy' | 'queue' | 'reason'
>;

/**
 * phase3-round2-access-tree-and-upload (item 27, task 4.2): the stored route
 * of each pending item's CURRENT attempt (`submissionCount`) — one query. An
 * item with none is a legacy attempt (submitted before the foundation): the
 * live rule still routes it until an audited reconciliation gives it one.
 */
export async function currentAssignments(
  db: Db,
  subject: ReviewSubject,
  refs: readonly { id: string; status: string; submissionCount?: number }[],
): Promise<Map<string, CurrentAssignment>> {
  const pending = refs.filter((r) => isPending(r.status) && r.submissionCount !== undefined);
  const out = new Map<string, CurrentAssignment>();
  if (!pending.length) return out;
  const ids = pending.map((r) => r.id);
  const rows = await db.reviewAssignment.findMany({
    where: subject === 'record' ? { activityRecordId: { in: ids } } : { fuelBatchId: { in: ids }, subject: 'package' },
    select: {
      id: true, organisationId: true, subsidiaryId: true, receivingSubsidiaryId: true, subject: true, activityRecordId: true, fuelBatchId: true,
      packageAssignmentId: true, submissionCount: true, submittedAt: true, submittedBy: true, queue: true, reason: true,
    },
  });
  const attempt = new Map(pending.map((r) => [r.id, r.submissionCount]));
  for (const row of rows) {
    const itemId = subject === 'record' ? row.activityRecordId : row.fuelBatchId;
    if (itemId && attempt.get(itemId) === row.submissionCount) out.set(itemId, row);
  }
  return out;
}

/**
 * The approver of an attempt with a stored route: its queue's — the
 * masterkeys, or the owning company's super_admins. When the company has no
 * active super_admin other than the item's author any more (one withdrawn
 * since the submission, or the author promoted to its only one —
 * `staffedBesidesAuthor`), the masterkeys decide it, the fallback the rule has
 * always had; the route itself never moves (its row is not rewritten).
 */
export function routedApprover(queue: string, companyStaffedNow: boolean): RecordApprover {
  return queue === 'company_super_admins' && companyStaffedNow ? 'super_admin' : 'masterkey';
}

/** A pending item's routing for its DTO (PR2): its stored route, or none (legacy). */
export function routingOf(assignment: CurrentAssignment | undefined): PendingRouting {
  if (!assignment) return { kind: 'unassigned' };
  return {
    kind: 'assigned',
    assignment: {
      id: assignment.id,
      organisationId: assignment.organisationId,
      subsidiaryId: assignment.subsidiaryId,
      receivingSubsidiaryId: assignment.queue === 'company_super_admins' ? assignment.receivingSubsidiaryId ?? assignment.subsidiaryId : null,
      subject: assignment.subject === 'package' ? 'package' : 'record',
      activityRecordId: assignment.activityRecordId,
      fuelBatchId: assignment.fuelBatchId,
      packageAssignmentId: assignment.packageAssignmentId,
      submissionCount: assignment.submissionCount,
      submittedAt: assignment.submittedAt.toISOString(),
      submittedBy: assignment.submittedBy,
      queue: assignment.queue === 'company_super_admins' ? 'company_super_admins' : 'organisation_masterkeys',
      reason: assignment.reason as ReviewAssignmentDTO['reason'],
    },
  };
}

/**
 * Each author's role as the approver rule reads it (design D6): an
 * organisation-wide role, else the role of the author's company row in the
 * record's company — a role held in another company, or a central reporter's
 * grant row, counts for nothing. phase3-round2-foundation: the
 * organisation-wide role is the author's membership role in `organisationId`,
 * the organisation the records belong to (every caller reads records of its
 * one selected organisation) — never the profile's, which mirrors the home
 * membership — and an author whose membership there ended routes like a
 * disabled one.
 * Keyed `author|company`.
 */
async function authorRolesIn(
  db: Db,
  organisationId: string | null,
  refs: readonly { createdBy: string | null; subsidiaryId: string }[],
): Promise<{
  roleOf: (ref: { createdBy: string | null; subsidiaryId: string }) => string | null;
  disabled: (ref: { createdBy: string | null; subsidiaryId: string }) => boolean;
}> {
  const authorIds = [...new Set(refs.map((r) => r.createdBy).filter((id): id is string => !!id))];
  const companies = [...new Set(refs.map((r) => r.subsidiaryId))];
  const [profiles, rows] = authorIds.length && organisationId
    ? await Promise.all([
        db.profile.findMany({
          where: { id: { in: authorIds } },
          select: { id: true, disabledAt: true, organisationMemberships: { where: { organisationId }, select: { organisationId: true, role: true, removedAt: true } } },
        }),
        db.userSubsidiaryAccess.findMany({
          where: { userId: { in: authorIds }, subsidiaryId: { in: companies }, kind: 'assigned' },
          select: { userId: true, subsidiaryId: true, role: true },
        }),
      ])
    : [[], []];
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const rowRole = new Map(rows.map((r) => [`${r.userId}|${r.subsidiaryId}`, r.role as string]));
  const membershipOf = (ref: { createdBy: string | null; subsidiaryId: string }) => {
    const author = ref.createdBy ? byId.get(ref.createdBy) : undefined;
    return author?.organisationMemberships.find((m) => m.organisationId === organisationId);
  };
  return {
    roleOf: (ref) => {
      const membership = membershipOf(ref);
      if (!membership) return null;
      if (can(membership.role, 'scope.organisation')) return membership.role;
      return rowRole.get(`${ref.createdBy}|${ref.subsidiaryId}`) ?? null;
    },
    // A profile that is gone cannot sign in: it routes like a disabled one, as
    // does an author whose membership of the record's organisation ended.
    disabled: (ref) => {
      const author = ref.createdBy ? byId.get(ref.createdBy) : undefined;
      const membership = membershipOf(ref);
      return !author || author.disabledAt !== null || !membership || membership.removedAt !== null;
    },
  };
}

/**
 * Each pending record's approver, for a page of records: one query each for
 * the page's authors, their company rows and its companies, never one per row.
 * A record in any other status maps to null.
 */
export async function approversFor(
  db: Db,
  records: readonly PendingRef[],
  organisationId: string | null,
  subject: ReviewSubject = 'record',
  assignments?: Map<string, CurrentAssignment>,
): Promise<Map<string, RecordApprover | null>> {
  const out = new Map<string, RecordApprover | null>();
  const pending = records.filter((r) => isPending(r.status));
  for (const r of records) if (!isPending(r.status)) out.set(r.id, null);
  if (!pending.length) return out;
  const routed = assignments ?? await currentAssignments(db, subject, pending);
  const [authors, superAdmins] = await Promise.all([
    authorRolesIn(db, organisationId, pending),
    activeSuperAdminsOf(db, pending.map(r => routed.get(r.id)?.receivingSubsidiaryId ?? r.subsidiaryId)),
  ]);
  const staffed = new Set(superAdmins.keys());
  for (const r of pending) {
    // PR2: the current attempt's stored route; the live rule for a legacy one.
    const assignment = routed.get(r.id);
    if (assignment) {
      out.set(r.id, routedApprover(assignment.queue, staffedBesidesAuthor(superAdmins.get(assignment.receivingSubsidiaryId ?? r.subsidiaryId), r.createdBy)));
      continue;
    }
    out.set(
      r.id,
      recordApprover({
        authorRole: authors.roleOf(r),
        authorDisabled: authors.disabled(r),
        companyHasActiveSuperAdmin: staffed.has(r.subsidiaryId),
      }),
    );
  }
  return out;
}

export type DecisionKind = 'review' | 'reject' | 'approve';

/**
 * The approver check of a decision, inside `withLockedRecord` AFTER the
 * re-gate (so a stale submission answers `record_changed` first): re-reads,
 * in the decision's own transaction, the decider's role (its organisation-wide
 * role, or the role of its company row at the authority root of the request's
 * company membership), its disabled state, the author's role in the
 * record's company, and whether the company has an active super_admin — so a
 * role or row changed since the request was authenticated cannot be used.
 * Refusals, in order:
 *  1. a decider under the central reporter membership → forbidden; a scoped
 *     decider holding no company row in the record's company → as an
 *     unknown record;
 *  2. the decider's role (re-read) no longer decides → forbidden (the role
 *     gate's answer);
 *  3. the decider created the record and is not a masterkey →
 *     `self_review_forbidden` (review) or `self_approval_forbidden` (approve);
 *  4. not this record's approver → `not_record_approver`.
 * Returns the approver it worked out.
 */
export async function assertRecordApprover(
  tx: Db,
  user: RequestUser,
  record: DecidedItem,
  kind: DecisionKind,
): Promise<RecordApprover> {
  return (await checkRecordApprover(tx, user, record, kind)).approver;
}

/**
 * `assertRecordApprover`, answering the decider as verified in the
 * transaction: the caller with the role just re-read, so the decision's audit
 * row names the role that authorised it, not the one the request was
 * authenticated with.
 */
/**
 * What a decision reads of the item decided: its author and company and, for
 * PR2's stored route, its id and current attempt (`subject` 'package' for a
 * fuel package). Without an attempt the live rule decides (a legacy caller).
 */
export interface DecidedItem {
  createdBy: string | null;
  subsidiaryId: string;
  id?: string;
  submissionCount?: number;
  status?: string;
  subject?: ReviewSubject;
}

export async function deciderFor(
  tx: Db,
  user: RequestUser,
  record: DecidedItem,
  kind: DecisionKind,
): Promise<RequestUser> {
  if (!user.organisationId) throw new ResourceNotFoundError('record_not_found');
  await lockReviewAuthority(tx, user.organisationId);
  const { deciderRole } = await checkRecordApprover(tx, user, record, kind);
  return deciderRole === user.role ? user : { ...user, role: deciderRole };
}

async function checkRecordApprover(
  tx: Db,
  user: RequestUser,
  record: DecidedItem,
  kind: DecisionKind,
): Promise<{ approver: RecordApprover; deciderRole: RequestUser['role'] }> {
  const routed = record.id && record.submissionCount !== undefined
    ? await currentAssignments(tx, record.subject ?? 'record', [{ id: record.id, status: record.status ?? 'submitted', submissionCount: record.submissionCount }])
    : new Map<string, CurrentAssignment>();
  const assignment = record.id ? routed.get(record.id) : undefined;
  const receiver = assignment?.receivingSubsidiaryId ?? record.subsidiaryId;
  // The decider's authority is its row at the authority root; what it may
  // decide on is the selected company's branch.
  const company = user.membership?.kind === 'company' ? user.membership : null;
  const root = company?.authorityRootId ?? record.subsidiaryId;
  const [decider, authors, superAdmins] = await Promise.all([
    tx.profile.findUnique({
      where: { id: user.id },
      select: {
        disabledAt: true,
        subsidiaryAccess: { where: { subsidiaryId: root, kind: 'assigned' }, select: { role: true } },
        // phase3-round2-foundation: the decider's membership of the organisation
        // the request acts in — its role there, never the profile's.
        organisationMemberships: { where: { organisationId: user.organisationId ?? undefined }, select: { role: true, removedAt: true, acceptedAt: true, organisation: { select: { offboardedAt: true } } } },
      },
    }),
    authorRolesIn(tx, user.organisationId, [record]),
    activeSuperAdminsOf(tx, [receiver]),
  ]);
  if (!decider || decider.disabledAt) throw new AccountDisabledError();
  const membership = user.organisationId ? decider.organisationMemberships[0] : undefined;
  if (!membership || membership.organisation?.offboardedAt || membership.removedAt || !membership.acceptedAt) throw new ForbiddenException('Only a masterkey or a super_admin may decide records');
  let deciderRole: RequestUser['role'];
  if (can(membership.role, 'scope.organisation')) {
    deciderRole = membership.role;
  } else {
    // Under the central reporter membership a person decides nothing, whatever
    // role the grant names (design D3); under a company membership, with the
    // role of its row at the authority root, which must still exist.
    if (user.membership?.kind === 'central_reporter') {
      throw new ForbiddenException('Only a masterkey or a super_admin may decide records');
    }
    const row = decider.subsidiaryAccess[0];
    if (!row) throw new ResourceNotFoundError('record_not_found');
    deciderRole = row.role as RequestUser['role'];
  }
  if (!can(deciderRole, 'record.decide')) {
    throw new ForbiddenException('Only a masterkey or a super_admin may decide records');
  }
  const isAuthor = record.createdBy === user.id;
  if (isAuthor && deciderRole !== 'masterkey') {
    if (kind === 'review') throw new SelfReviewRefusedError();
    if (kind === 'approve') throw new SelfApprovalRefusedError();
  }
  // PR2: the current attempt's stored route, re-read in the decision's own
  // transaction; the live rule for a legacy attempt. The decider's current
  // authority is checked either way (above and `mayDecideRecord`).
  const companySuperAdmins = superAdmins.get(receiver);
  const approver = assignment
    ? routedApprover(assignment.queue, staffedBesidesAuthor(companySuperAdmins, record.createdBy))
    : recordApprover({
        authorRole: authors.roleOf(record),
        authorDisabled: authors.disabled(record),
        companyHasActiveSuperAdmin: !!companySuperAdmins?.size,
      });
  if (deciderRole === 'super_admin') {
    if (!user.accessibleSubsidiaryIds.includes(record.subsidiaryId)) throw new ResourceNotFoundError('record_not_found');
    if (company && (root !== record.subsidiaryId || company.subsidiaryId !== record.subsidiaryId) && (!user.organisationId ||
      !(await lockedSelectedBranch(tx, user.organisationId, company)).includes(record.subsidiaryId))) {
      throw new ResourceNotFoundError('record_not_found');
    }
    if (receiver !== root) throw new NotRecordApproverError(approver);
  }
  if (!mayDecideRecord({ id: user.id, role: deciderRole }, record, approver)) {
    throw new NotRecordApproverError(approver);
  }
  return { approver, deciderRole };
}

/**
 * The review queue's "awaiting my decision" view as a filter the database
 * applies, so paging stays correct (design Decision 7; phase3 D6): the pending
 * records whose approver is the caller, from the same facts `recordApprover`
 * reads. A masterkey gets every record routed to the masterkeys, across the
 * organisation (its company queue narrows this to the viewed company; the
 * masterkey queue does not). A super_admin gets the records of its companies
 * routed to their super_admin. Null when the caller decides nothing.
 *
 * Routed to the masterkeys: a record by an active masterkey; a record by an
 * active super_admin of its own company; any record of a company with no
 * active super_admin. The pairs (author, company) of active super_admin rows
 * are read once; an organisation holds few.
 */
export async function awaitingDecisionWhere(
  db: Db,
  user: RequestUser,
  subject: ReviewSubject = 'record',
): Promise<Prisma.ActivityRecordWhereInput | null> {
  if (!can(user.role, 'record.decide') || !user.organisationId) return null;
  const organisationId = user.organisationId;
  const [masterkeys, superAdminRows] = await Promise.all([
    // phase3-round2-foundation: the organisation's masterkey memberships.
    db.organisationMembership.findMany({
      where: { organisationId, role: 'masterkey', removedAt: null, profile: { disabledAt: null } },
      select: { profileId: true },
    }),
    db.userSubsidiaryAccess.findMany({
      where: { organisationId, ...SUPER_ADMIN_ROW, profile: { disabledAt: null }, membership: { removedAt: null } },
      select: { userId: true, subsidiaryId: true, membership: { select: { acceptedAt: true } } },
    }),
  ]);
  const masterkeyIds = masterkeys.map((m) => m.profileId);
  // Authors who are super_admins of the record's company (their records go to
  // the masterkeys while they are not disabled, whether or not they accepted).
  const bySuperAdmin: Prisma.ActivityRecordWhereInput[] = superAdminRows.map((r) => ({ createdBy: r.userId, subsidiaryId: r.subsidiaryId }));
  // Companies staffed by an ACTIVE super_admin (an accepted membership), and
  // who staffs them (a routed item's author never counts for its own queue).
  const activeRows = superAdminRows.filter((r) => r.membership.acceptedAt !== null);
  const staffed = [...new Set(activeRows.map((r) => r.subsidiaryId))];
  const superAdminsByCompany = new Map<string, Set<string>>();
  for (const r of activeRows) {
    const set = superAdminsByCompany.get(r.subsidiaryId) ?? new Set<string>();
    set.add(r.userId);
    superAdminsByCompany.set(r.subsidiaryId, set);
  }
  const pending: Prisma.ActivityRecordWhereInput = { status: { in: [...PENDING_STATUSES] } };
  const toMasterkeys: Prisma.ActivityRecordWhereInput[] = [
    ...(masterkeyIds.length ? [{ createdBy: { in: masterkeyIds } }] : []),
    ...bySuperAdmin,
    { subsidiaryId: { notIn: staffed } },
  ];
  // The live rule: legacy attempts, which have no stored route.
  let legacy: Prisma.ActivityRecordWhereInput;
  if (user.role === 'masterkey') {
    legacy = { ...pending, OR: toMasterkeys };
  } else {
    // A super_admin: the records of its companies routed to their super_admin.
    // Such a record waits on its own company's reviewer, so under a company
    // selected below the authority root none is the caller's.
    const reviewed = user.membership?.kind === 'company' ? [user.membership.authorityRootId] : user.accessibleSubsidiaryIds;
    const mine = reviewed.filter((id) => staffed.includes(id) && user.accessibleSubsidiaryIds.includes(id));
    legacy = { ...pending, AND: [{ subsidiaryId: { in: mine } }, { NOT: { OR: toMasterkeys } }] };
  }
  // PR2 (item 27, task 4.2): every pending item of the organisation whose
  // CURRENT attempt has a stored route, read once; the queue is the route's.
  const routed = subject === 'record'
    ? await db.$queryRaw<{ id: string; subsidiaryId: string; createdBy: string | null; queue: string; receiver: string | null }[]>`
        SELECT r.id::text AS id, r.subsidiary_id::text AS "subsidiaryId", r.created_by::text AS "createdBy", a.queue, a.receiving_subsidiary_id AS receiver
          FROM activity_records r
          JOIN subsidiaries s ON s.id = r.subsidiary_id
          JOIN review_assignments a ON a.activity_record_id = r.id AND a.submission_count = r.submission_count
         WHERE s.organisation_id = ${organisationId}::uuid AND r.status IN ('submitted', 'under_review')`
    : await db.$queryRaw<{ id: string; subsidiaryId: string; createdBy: string | null; queue: string; receiver: string | null }[]>`
        SELECT b.id::text AS id, b.subsidiary_id::text AS "subsidiaryId", b.created_by::text AS "createdBy", a.queue, a.receiving_subsidiary_id AS receiver
          FROM fuel_batches b
          JOIN review_assignments a ON a.fuel_batch_id = b.id AND a.submission_count = b.submission_count AND a.subject = 'package'
         WHERE b.organisation_id = ${organisationId}::uuid AND b.status IN ('submitted', 'under_review')`;
  const scope = new Set(user.accessibleSubsidiaryIds);
  const awaiting = routed.filter((r) => {
    const receiver = r.receiver ?? r.subsidiaryId;
    const approver = routedApprover(r.queue, staffedBesidesAuthor(superAdminsByCompany.get(receiver), r.createdBy));
    if (user.role === 'masterkey') return approver === 'masterkey';
    // A super_admin of the company, who is not its author (never a self-decision).
    return approver === 'super_admin' && (user.membership?.kind !== 'company' || user.membership.authorityRootId === receiver) && scope.has(r.subsidiaryId) && r.createdBy !== user.id;
  }).map((r) => r.id);
  const assigned = routed.map((r) => r.id);
  if (!assigned.length) return legacy;
  return {
    OR: [
      ...(awaiting.length ? [{ id: { in: awaiting } }] : []),
      assigned.length ? { AND: [legacy, { id: { notIn: assigned } }] } : legacy,
    ],
  };
}

/**
 * PR2 (task 4.3): the route the live rule gives an item NOW, from the same
 * facts `recordReviewAssignment` reads — for the operator's reconciliation,
 * which writes it only when nothing that decides it has changed since the
 * submission (`OnboardingOperator.routing`).
 */
export async function liveRouteOf(
  db: Db,
  organisationId: string,
  item: { createdBy: string | null; subsidiaryId: string },
): Promise<{ queue: string; reason: string }> {
  const [authors, staffed] = await Promise.all([
    authorRolesIn(db, organisationId, [item]),
    companiesWithActiveSuperAdmin(db, [item.subsidiaryId]),
  ]);
  return reviewAssignmentRoute({
    authorRole: authors.roleOf(item),
    authorDisabled: authors.disabled(item),
    companyHasActiveSuperAdmin: staffed.has(item.subsidiaryId),
  });
}

/**
 * phase3-round2-foundation (items 26, 27): the queue of one submission
 * attempt, stored in the submit's own transaction — a rollback leaves none,
 * and a retry of the same attempt (`submissionCount`) finds the row already
 * there and adds nothing (the unique key). The route is the one the approver
 * rule gives at this moment, from the same facts (`reviewAssignmentRoute`),
 * so a later role change leaves the attempt's queue as it was. It grants
 * nothing: every decision still checks the decider's current authority. A
 * package's records carry the package's assignment.
 */
export async function recordReviewAssignment(
  tx: Db,
  attempt: {
    subject: 'record' | 'package';
    id: string;
    subsidiaryId: string;
    createdBy: string | null;
    submissionCount: number;
    submittedAt: Date;
    submittedBy: string;
    packageAssignmentId?: string | null;
  },
): Promise<string> {
  const key = attempt.subject === 'record' ? { activityRecordId: attempt.id } : { fuelBatchId: attempt.id, subject: 'package' };
  const existing = await tx.reviewAssignment.findFirst({ where: { ...key, submissionCount: attempt.submissionCount }, select: { id: true } });
  if (existing) return existing.id;
  const company = await tx.subsidiary.findUniqueOrThrow({ where: { id: attempt.subsidiaryId }, select: { organisationId: true } });
  // A record inside a package attempt takes the package's route, decided once
  // for the attempt: never a second reading of the staffing in between.
  const packageRoute = attempt.subject === 'record' && attempt.packageAssignmentId
    ? await tx.reviewAssignment.findUniqueOrThrow({ where: { id: attempt.packageAssignmentId }, select: { queue: true, reason: true, receivingSubsidiaryId: true } })
    : null;
  const route = packageRoute ?? await newSubmissionRoute(tx, company.organisationId, attempt);
  const created = await tx.reviewAssignment.create({
    data: {
      organisationId: company.organisationId,
      subsidiaryId: attempt.subsidiaryId,
      subject: attempt.subject,
      ...key,
      packageAssignmentId: attempt.subject === 'record' ? (attempt.packageAssignmentId ?? null) : null,
      submissionCount: attempt.submissionCount,
      submittedAt: attempt.submittedAt,
      submittedBy: attempt.submittedBy,
      queue: route.queue,
      reason: route.reason,
      receivingSubsidiaryId: route.receivingSubsidiaryId,
    },
    select: { id: true },
  });
  return created.id;
}

/** Read author authority and nearest staffing from a single submission-time snapshot. */
async function newSubmissionRoute(tx: Db, organisationId: string, item: { subsidiaryId: string; createdBy: string | null }) {
  if (process.env.REVIEW_ANCESTOR_ROUTING !== 'true') {
    return { ...await liveRouteOf(tx, organisationId, item), receivingSubsidiaryId: null };
  }
  const [facts] = await tx.$queryRaw<{ reviewerAuthor: boolean; receiver: string | null }[]>`
    WITH RECURSIVE path AS (
      SELECT s.id, s.parent_id, ARRAY[s.id] AS visited
      FROM subsidiaries s WHERE s.id = ${item.subsidiaryId}::uuid AND s.organisation_id = ${organisationId}::uuid
      UNION ALL
      SELECT s.id, s.parent_id, p.visited || s.id FROM path p
      JOIN subsidiaries s ON s.id = p.parent_id AND s.organisation_id = ${organisationId}::uuid
      WHERE NOT s.id = ANY(p.visited)
    ), members AS (
      SELECT m.profile_id, m.role FROM organisation_memberships m
      JOIN profiles p ON p.id = m.profile_id
      WHERE m.organisation_id = ${organisationId}::uuid AND m.accepted_at IS NOT NULL
        AND m.removed_at IS NULL AND p.disabled_at IS NULL
    ), reviewers AS (
      SELECT a.user_id, a.subsidiary_id FROM user_subsidiary_access a JOIN members m ON m.profile_id = a.user_id
      WHERE a.organisation_id = ${organisationId}::uuid AND a.kind = 'assigned' AND a.role = 'super_admin'
    )
    SELECT (EXISTS (SELECT 1 FROM members WHERE profile_id = ${item.createdBy}::uuid AND role = 'masterkey')
         OR EXISTS (SELECT 1 FROM reviewers WHERE user_id = ${item.createdBy}::uuid)) AS "reviewerAuthor",
      (SELECT p.id FROM path p WHERE EXISTS (SELECT 1 FROM reviewers r WHERE r.subsidiary_id = p.id)
       ORDER BY cardinality(p.visited) LIMIT 1) AS receiver`;
  if (!facts) throw new Error('Submission routing facts are unavailable');
  const route = reviewAssignmentRoute({
    authorRole: facts.reviewerAuthor ? 'super_admin' : 'standard_user',
    authorDisabled: false,
    companyHasActiveSuperAdmin: facts.receiver !== null,
  });
  return { ...route, receivingSubsidiaryId: route.queue === 'company_super_admins' ? facts.receiver : null };
}
