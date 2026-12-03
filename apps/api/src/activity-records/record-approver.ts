import { ForbiddenException } from '@nestjs/common';
import { InvitationStatus, Prisma } from '@tonyai/db';
import {
  can,
  mayDecideRecord,
  recordApprover,
  type RecordApprover,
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
 * gives entry only), not disabled, with an accepted invitation — or none, for
 * an account that was never invited (seeded or provisioned).
 */
export const ACTIVE_ACCOUNT: Prisma.ProfileWhereInput = {
  disabledAt: null,
  OR: [{ invitation: null }, { invitation: { status: InvitationStatus.accepted } }],
};
const SUPER_ADMIN_ROW = { kind: 'assigned', role: 'super_admin' } as const;

/** The companies among `subsidiaryIds` that have an active super_admin — one query. */
export async function companiesWithActiveSuperAdmin(db: Db, subsidiaryIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(subsidiaryIds)];
  if (!ids.length) return new Set();
  const rows = await db.userSubsidiaryAccess.findMany({
    where: { subsidiaryId: { in: ids }, ...SUPER_ADMIN_ROW, profile: ACTIVE_ACCOUNT },
    select: { subsidiaryId: true },
    distinct: ['subsidiaryId'],
  });
  return new Set(rows.map((r) => r.subsidiaryId));
}

/** A handed-over submission cannot be decided by its creator if they now supervise the company. */
async function staffedForDelegation(db: Db, refs: readonly Pick<PendingRef, 'createdBy' | 'submittedBy' | 'subsidiaryId'>[]) {
  const companies = [...new Set(refs.filter(r => r.submittedBy && r.submittedBy !== r.createdBy).map(r => r.subsidiaryId))];
  if (!companies.length) return new Map<string, Set<string>>();
  const rows = await db.userSubsidiaryAccess.findMany({
    where: { subsidiaryId: { in: companies }, ...SUPER_ADMIN_ROW, profile: ACTIVE_ACCOUNT },
    select: { subsidiaryId: true, userId: true },
  });
  const result = new Map(companies.map(id => [id, new Set<string>()]));
  for (const row of rows) result.get(row.subsidiaryId)?.add(row.userId);
  return result;
}

function independentlyStaffed(
  supervisors: Map<string, Set<string>>, ref: Pick<PendingRef, 'subsidiaryId' | 'createdBy' | 'submittedBy'>,
  staffed: Set<string>,
): boolean {
  const people = supervisors.get(ref.subsidiaryId);
  if (!ref.submittedBy || ref.submittedBy === ref.createdBy || !people) return staffed.has(ref.subsidiaryId);
  return [...people].some(id => id !== ref.createdBy && id !== ref.submittedBy);
}

interface PendingRef {
  id: string;
  status: string;
  createdBy: string | null;
  submittedBy?: string | null;
  subsidiaryId: string;
}

/**
 * Each author's role as the approver rule reads it (design D6): an
 * organisation-wide role, else the role of the author's company row in the
 * record's company — a role held in another company, or a central reporter's
 * grant row, counts for nothing. Keyed `author|company`.
 */
async function authorRolesIn(
  db: Db,
  refs: readonly { createdBy: string | null; subsidiaryId: string }[],
): Promise<{ roleOf: (ref: { createdBy: string | null; subsidiaryId: string }) => string | null; disabled: (id: string | null) => boolean }> {
  const authorIds = [...new Set(refs.map((r) => r.createdBy).filter((id): id is string => !!id))];
  const companies = [...new Set(refs.map((r) => r.subsidiaryId))];
  const [profiles, rows] = authorIds.length
    ? await Promise.all([
        db.profile.findMany({ where: { id: { in: authorIds } }, select: { id: true, role: true, disabledAt: true } }),
        db.userSubsidiaryAccess.findMany({
          where: { userId: { in: authorIds }, subsidiaryId: { in: companies }, kind: 'assigned' },
          select: { userId: true, subsidiaryId: true, role: true },
        }),
      ])
    : [[], []];
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const rowRole = new Map(rows.map((r) => [`${r.userId}|${r.subsidiaryId}`, r.role as string]));
  return {
    roleOf: (ref) => {
      const author = ref.createdBy ? byId.get(ref.createdBy) : undefined;
      if (!author) return null;
      if (can(author.role, 'scope.organisation')) return author.role;
      return rowRole.get(`${ref.createdBy}|${ref.subsidiaryId}`) ?? null;
    },
    // A profile that is gone cannot sign in: it routes like a disabled one.
    disabled: (id) => {
      const author = id ? byId.get(id) : undefined;
      return author ? author.disabledAt !== null : true;
    },
  };
}

/**
 * Each pending record's approver, for a page of records: one query each for
 * the page's authors, their company rows and its companies, never one per row.
 * A record in any other status maps to null.
 */
export async function approversFor(db: Db, records: readonly PendingRef[]): Promise<Map<string, RecordApprover | null>> {
  const out = new Map<string, RecordApprover | null>();
  const pending = records.filter((r) => isPending(r.status));
  for (const r of records) if (!isPending(r.status)) out.set(r.id, null);
  if (!pending.length) return out;
  const routing = pending.map(r => ({ ...r, createdBy: r.submittedBy ?? r.createdBy }));
  const [authors, staffed, supervisors] = await Promise.all([
    authorRolesIn(db, routing),
    companiesWithActiveSuperAdmin(db, pending.map((r) => r.subsidiaryId)),
    staffedForDelegation(db, pending),
  ]);
  for (const [index, r] of routing.entries()) {
    out.set(
      r.id,
      recordApprover({
        authorRole: authors.roleOf(r),
        authorDisabled: authors.disabled(r.createdBy),
        companyHasActiveSuperAdmin: independentlyStaffed(supervisors, pending[index]!, staffed),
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
 * role, or the role of its company row in the record's company under the
 * request's company membership), its disabled state, the author's role in the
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
  record: Pick<PendingRef, 'createdBy' | 'submittedBy' | 'subsidiaryId'>,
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
export async function deciderFor(
  tx: Db,
  user: RequestUser,
  record: Pick<PendingRef, 'createdBy' | 'submittedBy' | 'subsidiaryId'>,
  kind: DecisionKind,
): Promise<RequestUser> {
  const { deciderRole } = await checkRecordApprover(tx, user, record, kind);
  return deciderRole === user.role ? user : { ...user, role: deciderRole };
}

async function checkRecordApprover(
  tx: Db,
  user: RequestUser,
  record: Pick<PendingRef, 'createdBy' | 'submittedBy' | 'subsidiaryId'>,
  kind: DecisionKind,
): Promise<{ approver: RecordApprover; deciderRole: RequestUser['role'] }> {
  const sender = { ...record, createdBy: record.submittedBy ?? record.createdBy };
  const [decider, authors, staffed, supervisors] = await Promise.all([
    tx.profile.findUnique({
      where: { id: user.id },
      select: {
        role: true,
        disabledAt: true,
        subsidiaryAccess: { where: { subsidiaryId: record.subsidiaryId, kind: 'assigned' }, select: { role: true } },
      },
    }),
    authorRolesIn(tx, [sender]),
    companiesWithActiveSuperAdmin(tx, [record.subsidiaryId]),
    staffedForDelegation(tx, [record]),
  ]);
  if (!decider || decider.disabledAt) throw new AccountDisabledError();
  let deciderRole: RequestUser['role'];
  if (can(decider.role, 'scope.organisation')) {
    deciderRole = decider.role;
  } else {
    // Under the central reporter membership a person decides nothing, whatever
    // role the grant names (design D3); under a company membership, with the
    // role of its row in the record's company, which must still exist.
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
  const isAuthor = record.createdBy === user.id || record.submittedBy === user.id;
  if (isAuthor && deciderRole !== 'masterkey') {
    if (kind === 'review') throw new SelfReviewRefusedError();
    if (kind === 'approve') throw new SelfApprovalRefusedError();
  }
  const approver = recordApprover({
    authorRole: authors.roleOf(sender),
    authorDisabled: authors.disabled(sender.createdBy),
    companyHasActiveSuperAdmin: independentlyStaffed(supervisors, record, staffed),
  });
  if ((isAuthor && deciderRole !== 'masterkey') || !mayDecideRecord({ id: user.id, role: deciderRole }, record, approver)) {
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
export async function awaitingDecisionWhere(db: Db, user: RequestUser): Promise<Prisma.ActivityRecordWhereInput | null> {
  if (!can(user.role, 'record.decide') || !user.organisationId) return null;
  const organisationId = user.organisationId;
  const [masterkeys, superAdminRows] = await Promise.all([
    db.profile.findMany({ where: { organisationId, role: 'masterkey', disabledAt: null }, select: { id: true } }),
    db.userSubsidiaryAccess.findMany({
      where: { organisationId, ...SUPER_ADMIN_ROW, profile: { disabledAt: null } },
      select: { userId: true, subsidiaryId: true, profile: { select: { disabledAt: true, invitation: { select: { status: true } } } } },
    }),
  ]);
  const masterkeyIds = masterkeys.map((m) => m.id);
  // Authors who are super_admins of the record's company (their records go to
  // the masterkeys while they are not disabled, whether or not they accepted).
  const senderIs = (ids: string[]): Prisma.ActivityRecordWhereInput => ({
    OR: [{ submittedBy: { not: null, in: ids } }, { submittedBy: null, createdBy: { in: ids } }],
  });
  const bySuperAdmin: Prisma.ActivityRecordWhereInput[] = superAdminRows.map((r) => ({
    ...senderIs([r.userId]), subsidiaryId: r.subsidiaryId,
  }));
  // Companies staffed by an ACTIVE super_admin (an accepted invitation or none).
  const staffed = [...new Set(superAdminRows
    .filter((r) => r.profile.invitation === null || r.profile.invitation.status === InvitationStatus.accepted)
    .map((r) => r.subsidiaryId))];
  const pending: Prisma.ActivityRecordWhereInput = { status: { in: [...PENDING_STATUSES] } };
  const activeByCompany = new Map<string, string[]>();
  for (const r of superAdminRows) {
    if (r.profile.invitation && r.profile.invitation.status !== InvitationStatus.accepted) continue;
    const ids = activeByCompany.get(r.subsidiaryId) ?? [];
    ids.push(r.userId);
    activeByCompany.set(r.subsidiaryId, ids);
  }
  const onlyCreator = [...activeByCompany].flatMap(([subsidiaryId, ids]) =>
    ids.length === 1 ? [{ subsidiaryId, createdBy: ids[0], submittedBy: { not: null } }] : [],
  );
  const toMasterkeys: Prisma.ActivityRecordWhereInput[] = [
    ...onlyCreator,
    ...(masterkeyIds.length ? [senderIs(masterkeyIds)] : []),
    ...bySuperAdmin,
    { subsidiaryId: { notIn: staffed } },
  ];
  if (user.role === 'masterkey') return { ...pending, OR: toMasterkeys };
  // A super_admin: the records of its companies routed to their super_admin.
  const mine = user.accessibleSubsidiaryIds.filter((id) => staffed.includes(id));
  return { ...pending, AND: [{ subsidiaryId: { in: mine } }, { NOT: { OR: toMasterkeys } },
    { OR: [{ submittedBy: null }, { createdBy: { not: user.id } }] }] };
}
