import type { CursorPageParams } from './bounded-access';
/**
 * Central reporting (inc26-central-reporter-onboarding, INC-2.6 Rev.3 §4): a
 * record's owning and reporting entity, the central reporter grant, and the
 * single-entry rule between a company's own standard users and a central
 * reporter. The API, the database triggers (TA024–TA026) and the web share
 * these rules, so the preview, the screens and the stored value agree.
 *
 * No runtime import from `./index`: `index.ts` re-exports this module.
 */
import type { Category, CompanyRole, ReportingYear, UserAccessGrantDTO } from './index';

/**
 * What an access row is (design D3): an `assigned` company — a super_admin's
 * company, or a standard user's main company — or a company of a standard
 * user's central reporter grant. Stored in `user_subsidiary_access.kind`.
 */
export const GRANT_KINDS = ['assigned', 'central_reporter'] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];

export function isGrantKind(value: unknown): value is GrantKind {
  return typeof value === 'string' && (GRANT_KINDS as readonly string[]).includes(value);
}

/**
 * The READ shape of an access row: what the user row (`GET /users`) and
 * `AuthUser.access` (`GET /me`) answer. The write shape stays
 * `UserAccessGrantDTO` (no `kind`): every company an invitation or
 * `PUT /users/:id/access` names is an `assigned` one, so an earlier client's
 * body means what it always meant. A grant is written only through
 * `PUT /users/:id/central-reporter-grant`.
 */
export interface UserAccessRowDTO extends UserAccessGrantDTO {
  kind: GrantKind;
}

/** The access rows a rule reads: a write-shape row with no `kind` is assigned. */
type AccessRowLike = Pick<UserAccessGrantDTO, 'subsidiaryId' | 'categories'> & { kind?: GrantKind };

const kindOf = (row: AccessRowLike): GrantKind => row.kind ?? 'assigned';


/** A central reporter grant as one value: its companies and its one category list. */
export interface CentralReporterGrant {
  subsidiaryIds: string[];
  categories: Category[];
}

/**
 * The account's central reporter grant, or `null` when it holds none. The
 * grant has one category list (§4.1, an API invariant: the grant write gives
 * every row the same list); should rows ever differ, the union is answered,
 * in the order the rows give them, so nothing held is hidden.
 */
export function centralReporterGrantOf(access: readonly AccessRowLike[]): CentralReporterGrant | null {
  const rows = access.filter((row) => kindOf(row) === 'central_reporter');
  if (rows.length === 0) return null;
  const categories: Category[] = [];
  for (const row of rows) {
    for (const category of row.categories) if (!categories.includes(category)) categories.push(category);
  }
  return { subsidiaryIds: rows.map((row) => row.subsidiaryId), categories };
}


/**
 * Which party already entered a category for a period, the sentence selector
 * of `single_entry_period_conflict`: the company's own standard users, or a
 * central reporter.
 */
export const SINGLE_ENTRY_SIDES = ['company_users', 'central_reporter'] as const;
export type SingleEntrySide = (typeof SINGLE_ENTRY_SIDES)[number];


/** The two parties of the single-entry rule (§5.3). */
export const RECORD_PARTIES = ['central_reporter', 'company_user'] as const;
export type RecordParty = (typeof RECORD_PARTIES)[number];


/** PUT /api/v1/users/:id/central-reporter-grant — the whole grant, masterkey
 *  only (`central_reporter.grant`). No company withdraws the grant; companies
 *  with no category are refused as invalid input. */
export interface CentralReporterGrantInput extends HandoverOptions {
  /** The eligible rows the administrator reviewed for this reporting year.
   * The writer independently derives the rows and compares them as sets. */
  preview?: {
    reportingYear: ReportingYear;
    eligibleRows: Pick<UserAccessGrantDTO, 'subsidiaryId' | 'categories'>[];
    /** Explicit selections within eligibleRows. An expanded declaration alone grants nothing. */
    selectedRows: Pick<UserAccessGrantDTO, 'subsidiaryId' | 'categories'>[];
  };
  subsidiaryIds: string[];
  categories: Category[];
  /** The role the grant names (phase3 design D8): super_admin or standard
   *  user. It gives entry of the grant's categories and nothing more. */
  role: CompanyRole;
}


/** A preview addresses an existing target even before its assignment row exists. */
export interface HandoverTarget {
  kind: 'record' | 'package';
  id: string;
}

export interface ImmediateHandoverAssignment {
  target: HandoverTarget;
  recipientId: string;
}

export interface HandoverOptions {
  assignments?: ImmediateHandoverAssignment[];
}

export interface HandoverScopeOutcome {
  existingCompanyRecords?: number;
  subsidiaryId: string;
  category: Category;
  entryParty: RecordParty;
  editableRecords: number;
  editablePackages: number;
}

interface HandoverDescription {
  label?: string | null;
  period?: { value: string; year: number } | null;
}

export interface HandoverPreviewItem extends HandoverDescription {
  target: HandoverTarget;
  subsidiaryId: string;
  category: Category;
  recipients: HandoverRecipientDTO[];
}

export interface HandoverImpactDTO {
  items: HandoverPreviewItem[];
  scopes: HandoverScopeOutcome[];
}

export type HandoverImpactRequest =
  | { action: 'disable' }
  | { action: 'replace_grant'; grant: Omit<CentralReporterGrantInput, 'assignments'> };

export interface AssignedHandoverListParams extends CursorPageParams {
  subsidiaryId?: string;
}

export interface HandoverItemDTO extends HandoverDescription {
  reviewNote?: string | null;
  status?: 'draft' | 'rejected';
  periods?: { value: string; year: number }[];
  id: string;
  target: HandoverTarget;
  subsidiaryId: string;
  categories: Category[];
  createdBy: string;
  assigneeId: string | null;
  revision: number;
}

export interface HandoverRecipientDTO {
  id: string;
  displayName: string;
}

export interface HandoverResultDTO {
  scopes: HandoverScopeOutcome[];
  assignments: Array<{
    target: HandoverTarget;
    outcome: 'assigned' | 'awaiting_assignment';
  }>;
}

export interface AssignHandoverRequest {
  recipientId: string;
  revision: number;
}

/**
 * The `params` of a 409 `handover_revision_conflict` when the refusal knows the
 * assignment's current revision; absent otherwise (`API_ERROR_OPTIONAL_PARAMS`).
 */
export interface HandoverVersionConflict {
  currentRevision?: number;
}

/**
 * central-reporter-work-handover (D-20261206-06 (3)): a central record or
 * whole package no transfer covers, in a period and year open now, in a
 * company and category no central grant covers, whose author holds no grant
 * for it any more. `GET /work-handovers/transferable`, masterkey only.
 */
export interface TransferableItemDTO extends HandoverDescription {
  target: HandoverTarget;
  subsidiaryId: string;
  categories: Category[];
  status: 'draft' | 'rejected' | 'approved';
  createdBy: string;
  /**
   * `assignable`: a draft or rejected record or package; the transfer opens a
   * work item awaiting assignment. `coverage_only`: an approved record; the
   * transfer only opens the period for the company's other sites.
   */
  completion: 'assignable' | 'coverage_only';
}

/** `POST /work-handovers/transfers` — the masterkey's reasoned transfer of one item. */
export interface ReasonedTransferRequest {
  target: HandoverTarget;
  /** Why the item is transferred; kept on the transfer and in the audit trail. */
  reason: string;
}

export interface ReasonedTransferResultDTO {
  target: HandoverTarget;
  /** The new transfer's generation for the company and category. */
  generation: number;
  /** The work item opened for assignment; null for `coverage_only`. */
  itemId: string | null;
}

/**
 * Why a reasoned transfer is refused (409 `handover_transfer_refused`, param
 * `cause`). The author's own current grant is a central grant, so
 * `central_grant_remains` answers it too.
 */
export const HANDOVER_TRANSFER_REFUSALS = [
  'central_grant_remains',
  'period_closed',
  'not_transferable',
] as const;
export type HandoverTransferRefusal = (typeof HANDOVER_TRANSFER_REFUSALS)[number];
