/**
 * phase3-round2-foundation — organisation memberships (Round 2 items 18, 19,
 * 22, 23). One identity (`profiles.id`, the Auth subject) may belong to several
 * independent organisations; each request acts inside ONE of them. This module
 * holds the published contracts: the selector header and the selection
 * bootstrap (implemented in PR1), and the membership, invitation, restore and
 * notice contracts PR2 and PR3 implement. Contract and availability:
 * docs/api/endpoints.md "Organisation selection".
 */
import type { Category, CompanyRole, ConsentKind, Locale, UserRole } from './index';

/**
 * The request header naming the organisation a request acts in. Resolved
 * before `MEMBERSHIP_HEADER`, whose company or central reporter key is then
 * looked up inside that organisation only. Left out, a person with exactly one
 * active membership acts in it (every client before Round 2); with several,
 * a tenant route answers 409 `organisation_selection_required`. An
 * organisation the person holds no active membership of — removed, offboarded
 * or unrelated alike — answers 404 `organisation_not_found`.
 */
export const ORGANISATION_HEADER = 'X-TonyAI-Organisation';

/** One organisation the signed-in person may select (`GET /me` `organisations`). */
export interface OrganisationContextDTO {
  organisationId: string;
  legalName: string;
  tradingName: string | null;
  /** The person's organisation-wide role there, or the role derived from their company roles. */
  role: UserRole;
  /** Whether this answer was read inside it. */
  selected: boolean;
}

// ---------------------------------------------------------------------------
// Membership states (item 22)
// ---------------------------------------------------------------------------

/**
 * A company membership's state as the Users screen shows it (PR2): active;
 * invited and the link still valid; invited and the link expired; or access
 * removed (the restore details kept, `AccessRemovalDTO`).
 */
export const MEMBERSHIP_STATES = ['active', 'invitation_pending', 'invitation_expired', 'access_removed'] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

/**
 * What decides a membership's state, read from the stored facts, for one
 * person at one node of the Users tree: the organisation (an organisation-wide
 * role) or one company (a company row or grant).
 */
export interface MembershipStateFacts {
  /**
   * Authority held there now: at the organisation, an active organisation
   * membership with an organisation-wide role; at a company, an effective
   * company row or grant (inside an active organisation membership).
   */
  effective: boolean;
  /** The person's open or last invitation in this organisation, if any. */
  invitation: Pick<InvitationIssuanceDTO, 'state'> | null;
  /** At a company: a withdrawn row of this company and kind is kept. */
  removed: boolean;
  /** The organisation membership itself ended (`organisation_memberships.removed_at`). */
  membershipRemoved: boolean;
}

/**
 * The state of one membership. An invited person holds their role from the
 * invitation on, so effective authority with the link still open is pending,
 * with the link expired is expired, and otherwise active. With no effective
 * authority, an ended organisation membership or a kept withdrawal is
 * removed. Null when nothing is held or removed.
 */
export function membershipStateOf(facts: MembershipStateFacts): MembershipState | null {
  if (facts.effective && !facts.membershipRemoved) {
    if (facts.invitation?.state === 'open') return 'invitation_pending';
    if (facts.invitation?.state === 'expired') return 'invitation_expired';
    return 'active';
  }
  return facts.removed || facts.membershipRemoved ? 'access_removed' : null;
}

/**
 * `GET /users/memberships` (PR2, item 22): one row per person and node the
 * caller administers — the organisation for organisation-wide roles, each
 * company otherwise — with its state and, when removed, what a restore offers.
 * Scope: a masterkey the organisation, a super_admin its companies' standard
 * users (`users.list`). Paged like `GET /users`.
 */
export interface MembershipRowDTO {
  profileId: string;
  fullName: string;
  email: string;
  /** Null at the organisation level. */
  subsidiaryId: string | null;
  /**
   * The role held (or, for `access_removed`, the role the kept withdrawal
   * records). PR2: null only for a legacy withdrawal that named no role —
   * never a role made up to fill the field; its restore asks for one.
   */
  role: UserRole | null;
  /** PR2: a company row (`assigned`) or a central reporter grant's row; null at the organisation level or when not recorded. */
  kind: 'assigned' | 'central_reporter' | null;
  /** For an accepted company role with subsidiaryId null, active describes only the
   * organisation membership. Render no company access for this placeholder. */
  state: MembershipState;
  /** For `invitation_pending` / `invitation_expired`: the issuance shown beside it. */
  invitation: Pick<InvitationIssuanceDTO, 'id' | 'state' | 'expiresAt' | 'expiryBasis' | 'issuedBy'> | null;
  /** For `access_removed`: the latest kept withdrawal and its restore plan. */
  removal: (AccessRemovalDTO & { plan: AccessRestorePlan | null }) | null;
}

/**
 * `POST /users/:id/access/restore` (PR2, item 22): one removal restored as it
 * was, or with what the plan asked for. Refusals: 404 `user_not_found` /
 * `subsidiary_not_found` outside the caller's scope, 409 `access_restore_incomplete` (a code PR2 registers)
 * when a missing kind, role or categories is not supplied, 409 `membership_exists`
 * when the access is held again. Audited as a `restore` of `subsidiary_access`
 * naming the removal; the removal's `restoredAt` set in the same transaction.
 */
export interface RestoreAccessRequest {
  removalId: string;
  /** Required when the plan misses it: the administrator's explicit choice. */
  kind?: 'assigned' | 'central_reporter';
  role?: CompanyRole;
  categories?: Category[];
}

/**
 * `POST /users/:id/invitation/resend` (exists; PR2 moves it onto issuances)
 * and `POST /users/:id/invitation/cancel` (PR2): a masterkey for every
 * invitation of the organisation, a super_admin for the ones it issued. A
 * resend supersedes the open generation with one valid for seven days; a
 * cancel ends it. Both answer the member's `UserSummaryDTO` (as `GET /users`
 * shows them); an invitation not open is 409 `invitation_closed`.
 */
export type InvitationActionRequest = Record<string, never>;

// ---------------------------------------------------------------------------
// Withdrawn access and its restore (item 22)
// ---------------------------------------------------------------------------

/**
 * A withdrawn company role or grant (`membership_access_removals`). `kind`,
 * `role` and `categories` are null when the legacy audit row the removal was
 * read from did not record them: unknown, never "none". Nothing is granted by
 * a removal; PR2's restore (`POST /users/:id/access/restore`) re-creates the grant through the access writer.
 */
export interface AccessRemovalDTO {
  id: string;
  subsidiaryId: string;
  kind: 'assigned' | 'central_reporter' | null;
  role: CompanyRole | null;
  /** Sorted; null when not recorded (a super_admin's row records `[]`: every category). */
  categories: Category[] | null;
  removedAt: string;
  /** Null when the writer named no actor (a legacy removal without one, or an operator's). */
  removedBy: string | null;
  source: 'removal' | 'audit_backfill';
  restoredAt: string | null;
}

/** What PR2's "restore access" needs before it may offer one click. */
export type AccessRestorePlan =
  | { ready: true; grant: { subsidiaryId: string; kind: 'assigned' | 'central_reporter'; role: CompanyRole; categories: Category[] } }
  | { ready: false; missing: Array<'kind' | 'role' | 'categories'> };

/**
 * The restore preconditions: a removal already restored offers nothing; a
 * known kind, role and category list restore exactly as they were — a
 * recorded empty list included (a standard user with no category ticked);
 * what the legacy row did not record (`null`) is asked for again, never
 * guessed; a super_admin's company row needs no categories.
 */
export function accessRestorePlan(removal: Pick<AccessRemovalDTO, 'subsidiaryId' | 'kind' | 'role' | 'categories' | 'restoredAt'>): AccessRestorePlan | null {
  if (removal.restoredAt) return null;
  const missing: Array<'kind' | 'role' | 'categories'> = [];
  if (removal.kind === null) missing.push('kind');
  if (removal.role === null) missing.push('role');
  const needsCategories = !(removal.kind === 'assigned' && removal.role === 'super_admin');
  if (needsCategories && removal.categories === null) missing.push('categories');
  if (missing.length || removal.kind === null || removal.role === null) return { ready: false, missing };
  return { ready: true, grant: { subsidiaryId: removal.subsidiaryId, kind: removal.kind, role: removal.role, categories: removal.categories ?? [] } };
}

// ---------------------------------------------------------------------------
// Invitation issuances (item 19)
// ---------------------------------------------------------------------------

/** A new or reissued invitation is valid for seven days once PR2 enables it (item 19). */
export const INVITATION_VALIDITY_DAYS = 7;

/**
 * How an issuance's validity is bounded: `auth_link` — the one-time Auth
 * link's own lifetime, every issuance before PR2 (no stored expiry, nothing
 * extended by the migration); `issuance` — its own `expiresAt`.
 */
export type InvitationExpiryBasis = 'auth_link' | 'issuance';

export const INVITATION_ISSUANCE_STATES = ['open', 'expired', 'used', 'cancelled', 'superseded'] as const;
export type InvitationIssuanceState = (typeof INVITATION_ISSUANCE_STATES)[number];

/**
 * Who an invitation is for: a person with no account yet (onboarding, the
 * link sets a password), or an identity that already signs in and is invited
 * into another organisation (the link only accepts). PR2 stores it with each
 * issuance; every issuance before PR2 is `new_account`.
 */
export type InvitationAudience = 'new_account' | 'existing_identity';

/** One issued invitation link, bound to its organisation, recipient and issuer. */
export interface InvitationIssuanceDTO {
  id: string;
  organisationId: string;
  profileId: string;
  recipientEmail: string;
  audience: InvitationAudience;
  issuedBy: string | null;
  issuedAt: string;
  expiryBasis: InvitationExpiryBasis;
  /** For `issuance`: the end of its validity; null for `auth_link`. */
  expiresAt: string | null;
  state: InvitationIssuanceState;
  /** The generation this one replaced (a resend). */
  supersedesId: string | null;
}

/** The stored facts an issuance's state is read from. */
export interface InvitationIssuanceFacts {
  expiryBasis: InvitationExpiryBasis;
  issuedAt: Date;
  expiresAt: Date | null;
  usedAt: Date | null;
  cancelledAt: Date | null;
  supersededAt: Date | null;
}

/**
 * An issuance's state at `now`. Terminal markers win; an open `issuance` is
 * expired from its `expiresAt`; an open `auth_link` one is expired once the
 * Auth link's lifetime (`authLinkTtlSeconds`, the environment's OTP expiry)
 * has passed since it was issued — a bound the link itself already enforces.
 */
export function invitationIssuanceState(facts: InvitationIssuanceFacts, now: Date, authLinkTtlSeconds: number): InvitationIssuanceState {
  if (facts.usedAt) return 'used';
  if (facts.cancelledAt) return 'cancelled';
  if (facts.supersededAt) return 'superseded';
  const end = facts.expiryBasis === 'issuance'
    ? facts.expiresAt
    : new Date(facts.issuedAt.getTime() + authLinkTtlSeconds * 1000);
  return end && now.getTime() >= end.getTime() ? 'expired' : 'open';
}

/** The end of a new or reissued invitation's validity (PR2's `issuance` basis). */
export function invitationExpiresAt(issuedAt: Date): Date {
  return new Date(issuedAt.getTime() + INVITATION_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Only an open issuance may be accepted; every other state answers the same
 * refusal (item 19's one plain sentence, no code shown on screen),
 * `invitation_no_longer_valid` (PR2).
 */
export function mayAcceptInvitation(state: InvitationIssuanceState): boolean {
  return state === 'open';
}

/**
 * PR2: what opening an invitation link answers (`POST /invitations/open`,
 * public; nothing is consumed). A new account also receives a short-lived
 * Auth handoff to sign in with (`verifyOtp({ token_hash, type })`), then sets
 * a password and accepts; an existing identity signs in with its own
 * credentials and accepts. Every closed, expired or unknown link answers 410
 * `invitation_no_longer_valid`.
 */
export interface InvitationOpenDTO {
  audience: InvitationAudience;
  /** The inviting organisation's short name, as the email names it. */
  organisationName: string;
  /** The recipient address the link is bound to. */
  email: string;
  expiresAt: string;
  handoff: { tokenHash: string; type: 'invite' | 'email' } | null;
}

/** `POST /invitations/open` body. */
export interface InvitationOpenRequest {
  token: string;
}

/**
 * `POST /invitations/accept` body (PR2): the link's secret accepts exactly its
 * generation's membership for the signed-in recipient. Without a token, only
 * a legacy (pre-PR2) invitation of the caller is accepted, as before.
 */
export interface AcceptInvitationRequest {
  token?: string;
}

/** The organisation whose membership was accepted (null: nothing to accept, a legacy no-op). */
export interface AcceptInvitationResponse {
  organisationId: string | null;
}

// ---------------------------------------------------------------------------
// Versioned notices and their receipts (item 18)
// ---------------------------------------------------------------------------

/**
 * What a receipt records the person did: acknowledged a notice they were
 * shown (the KVKK disclosure notice), or gave a separate consent
 * (only once its legal meaning is defined; never merged with an
 * acknowledgement).
 */
export const NOTICE_PURPOSES = ['acknowledgement', 'consent'] as const;
export type NoticePurpose = (typeof NOTICE_PURPOSES)[number];

/** Each stored receipt kind (`CONSENT_KINDS`) and its purpose: a new kind does not compile until it has one. */
export const NOTICE_KIND_PURPOSE: Readonly<Record<ConsentKind, NoticePurpose>> = Object.freeze({ kvkk_registration: 'acknowledgement', kvkk_disclosure: 'acknowledgement', kvkk_explicit_consent: 'consent' });
export type NoticeKind = ConsentKind;

/** One receipt as stored (`consents`): unique per person, kind and version. */
export interface NoticeReceiptDTO {
  kind: NoticeKind;
  purpose: NoticePurpose;
  version: string;
  language: Locale;
  acceptedAt: string;
}

/** The notice currently in force for a kind (PR3 publishes the reviewed text). */
export interface CurrentNoticeDTO {
  kind: NoticeKind;
  purpose: NoticePurpose;
  version: string;
  /** Whether the signed-in person still has to accept this version. */
  pending: boolean;
}

/** A reviewed edition. Text and publication metadata belong to the same immutable version. */
export interface PublishedNoticeDTO extends CurrentNoticeDTO {
  kind: 'kvkk_disclosure' | 'kvkk_explicit_consent';
  publishedAt: string;
  text: Record<Locale, string>;
}

export interface AcceptNoticeRequest {
  kind: PublishedNoticeDTO['kind'];
  version: string;
  language: Locale;
  accepted: true;
}

/**
 * The receipt that answers `notice`, if the person holds one: the same kind
 * and the same version only. A receipt of another version (the placeholder)
 * or of another kind or purpose answers nothing; a repeated acceptance of the
 * same kind and version is the receipt already held (idempotent).
 */
export function receiptFor<R extends Pick<NoticeReceiptDTO, 'kind' | 'version'>>(
  receipts: readonly R[],
  notice: Pick<CurrentNoticeDTO, 'kind' | 'version'>,
): R | null {
  return receipts.find((r) => r.kind === notice.kind && r.version === notice.version) ?? null;
}
