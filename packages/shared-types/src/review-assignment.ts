/**
 * phase3-round2-foundation — the review queue of one submission attempt
 * (Round 2 items 26, 27; `review_assignments`). Written in the submit
 * transaction by PR1; since PR2 the queue list, its counts and the decision
 * check read it together (no submission notice exists). Contract:
 * docs/api/endpoints.md "Round 2 access, tree and upload".
 */
import { authorIsOrganisationReviewer, recordApprover, type RecordApprover, type RecordApproverFacts } from './index';

/**
 * The queue an attempt waits in: the owning company's super_admins, or the
 * organisation's masterkeys (the fallback and the reviewers' own entries).
 */
export const REVIEW_ASSIGNMENT_QUEUES = ['company_super_admins', 'organisation_masterkeys'] as const;
export type ReviewAssignmentQueue = (typeof REVIEW_ASSIGNMENT_QUEUES)[number];

/**
 * Why: the author is an active masterkey or super_admin (`recordApprover`'s
 * first rule); the company has an active super_admin; or it has none.
 */
export const REVIEW_ASSIGNMENT_REASONS = ['author_is_organisation_reviewer', 'company_super_admin', 'no_active_company_super_admin'] as const;
export type ReviewAssignmentReason = (typeof REVIEW_ASSIGNMENT_REASONS)[number];

export interface ReviewAssignmentRoute {
  queue: ReviewAssignmentQueue;
  reason: ReviewAssignmentReason;
}

/** The route of an attempt, from the same facts and the same rule as `recordApprover`. */
export function reviewAssignmentRoute(facts: RecordApproverFacts): ReviewAssignmentRoute {
  const approver = recordApprover(facts);
  if (approver === 'super_admin') return { queue: 'company_super_admins', reason: 'company_super_admin' };
  return { queue: 'organisation_masterkeys', reason: authorIsOrganisationReviewer(facts) ? 'author_is_organisation_reviewer' : 'no_active_company_super_admin' };
}

/** The approver a queue stands for (`mayDecideRecord` still checks the decider's current role). */
export function approverOfQueue(queue: ReviewAssignmentQueue): RecordApprover {
  return queue === 'company_super_admins' ? 'super_admin' : 'masterkey';
}

/**
 * One attempt's assignment. `submissionCount` is the attempt's identity (the
 * one the decisions' `seenSubmittedAt` checks already pin); a record of a
 * package carries its package's assignment id. A legacy pending item has no
 * assignment (`unassigned`) and keeps today's review path until an audited
 * reconciliation; an assignment never grants anything by itself.
 */
export interface ReviewAssignmentDTO {
  id: string;
  organisationId: string;
  subsidiaryId: string;
  /** Effective company destination. Older API versions omit this field. */
  receivingSubsidiaryId?: string | null;
  subject: 'record' | 'package';
  activityRecordId: string | null;
  fuelBatchId: string | null;
  packageAssignmentId: string | null;
  submissionCount: number;
  submittedAt: string;
  submittedBy: string;
  queue: ReviewAssignmentQueue;
  reason: ReviewAssignmentReason;
}

/**
 * A pending item's routing (PR2): on `ActivityRecordDTO` and `FuelBatchDTO`
 * as an optional `routing` field, set on pending items only; the queue's
 * `awaitingMyDecision` reads the same stored route for assigned items.
 */
export type PendingRouting =
  | { kind: 'assigned'; assignment: ReviewAssignmentDTO }
  /** Submitted before the foundation: the current rule still routes it. */
  | { kind: 'unassigned' };
