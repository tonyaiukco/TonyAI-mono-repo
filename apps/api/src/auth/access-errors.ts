import { ConflictException, ForbiddenException, GoneException, HttpException, UnauthorizedException } from '@nestjs/common';
import { errorBody } from '../common/api-error';

/**
 * The coded refusals of the user lifecycle (LP1-03's mutation boundary and
 * LP4-01's onboarding). Each is a screen's to word (`localise-ui`, recipe B);
 * `message` is the English sentence an untranslated reader shows.
 */

/** D19: the account — or its organisation, offboarded — is disabled. 401, so
 *  the web signs the session out; refused on the next request whatever token
 *  it carries. */
export class AccountDisabledError extends UnauthorizedException {
  constructor() {
    super(errorBody('account_disabled', 'This account is disabled. Ask your administrator.'));
  }
}

/** The access token predates the account's session revocation (a disable):
 *  a fresh sign-in is needed, even if the account was re-enabled since. */
export class SessionRevokedError extends UnauthorizedException {
  constructor() {
    super(errorBody('session_revoked', 'This session has ended. Sign in again.'));
  }
}

export class ReporterGrantReviewRequiredError extends ConflictException {
  constructor() {
    super(errorBody('reporter_grant_review_required', 'Refresh the assignment and review the eligible companies and categories for the reporting year.'));
  }
}

/**
 * 409 `last_masterkey` (Phase 3, Bug Report v5 item 02): the change would leave
 * the organisation with no active masterkey. Given in place of
 * `own_account_forbidden` when both apply.
 */
export class LastMasterkeyError extends ConflictException {
  constructor() {
    super(errorBody('last_masterkey', 'The parent company must keep one masterkey. Add another masterkey first.'));
  }
}

/** An administrator acting on their own account. */
export class OwnAccountError extends ForbiddenException {
  constructor(what: 'role' | 'disable') {
    super(
      errorBody(
        'own_account_forbidden',
        what === 'role'
          ? 'You cannot change your own role; ask another masterkey.'
          : 'You cannot disable your own account; ask another masterkey.',
      ),
    );
  }
}

/** Company grants belong to super_admin and standard_user accounts, and
 *  categories to a standard user's (INC-2.6 §1). */
export class AccessRoleMismatchError extends ConflictException {
  constructor() {
    super(
      errorBody(
        'access_role_mismatch',
        'Only super_admin and standard_user accounts are granted companies, and only a standard user\'s grant names categories; the other roles read their whole organisation.',
      ),
    );
  }
}

/**
 * `pre-g5-security-hardening`: the inviting organisation met its bound of
 * refused invitations (`INVITE_REFUSALS_PER_HOUR`). 429 with its own code, so
 * a screen can tell it from the runtime's capacity refusals, and `Retry-After`
 * until the oldest refusal of the hour ages out (the exception filter sets it).
 */
export class InviteRefusalsExhaustedError extends HttpException {
  constructor(readonly retryAfter: number) {
    super(
      errorBody('invite_refusals_exhausted', 'Too many invitations went to addresses that already have an account. Try again later.'),
      429,
    );
  }
}

/** The address already has an account, here or in another organisation (D17). */
export class EmailUnavailableError extends ConflictException {
  constructor() {
    super(errorBody('email_unavailable', 'This email address already has an account.'));
  }
}

/** Self-service registration: the code is not the environment's. Worded on
 *  purpose — the code says nothing about any address. */
export class RegistrationCodeInvalidError extends ForbiddenException {
  constructor() {
    super(errorBody('registration_code_invalid', 'The registration code is not valid.'));
  }
}

export class InvitationClosedError extends ConflictException {
  constructor() {
    super(errorBody('invitation_closed', 'This invitation is no longer open.'));
  }
}

export class UserDisabledError extends ConflictException {
  constructor() {
    // One sentence for both refusals: an invitation re-sent, and a central
    // reporter grant given (phase3-follow-ups-group-a, D8).
    super(errorBody('user_disabled', 'This account is disabled; enable it first.'));
  }
}

/** 409 `company_selection_required` (phase3 design D3): a person with several
 *  memberships sent a request that names none. Nothing was read or written. */
export class CompanySelectionRequiredError extends ConflictException {
  constructor() {
    super(errorBody('company_selection_required', 'Choose the company to work with first.'));
  }
}

/** 409 `organisation_selection_required` (phase3-round2-foundation): a person
 *  with several active organisation memberships sent a tenant request that
 *  names none in `X-TonyAI-Organisation`. Nothing was read or written. */
export class OrganisationSelectionRequiredError extends ConflictException {
  constructor() {
    super(errorBody('organisation_selection_required', 'Choose the organisation to work in first.'));
  }
}

/** 409 `account_in_another_organisation` (phase3-round2-foundation): the
 *  account-wide disable of a person who holds an active membership of another
 *  organisation is refused — one organisation's administrator may not lock
 *  them out of another. Nothing changed. */
export class AccountInAnotherOrganisationError extends ConflictException {
  constructor() {
    super(errorBody('account_in_another_organisation', 'This person also belongs to another organisation; their account cannot be disabled from here.'));
  }
}

/** 410 `invitation_no_longer_valid` (phase3-round2-foundation, item 19): one
 *  answer for a used, cancelled, superseded or expired link. Thrown by PR2's
 *  acceptance once issuances decide it. */
export class InvitationNoLongerValidError extends GoneException {
  constructor() {
    super(errorBody('invitation_no_longer_valid', 'This invitation is no longer valid. Ask the person who invited you for a new one.'));
  }
}

/** 409 `non_authoritative_approval_refused` (phase3-round2-foundation, item 21):
 *  a figure resting on a non-authoritative factor release is not approved.
 *  Thrown by PR3's approval gate for a record and a package alike. */
export class NonAuthoritativeApprovalRefusedError extends ConflictException {
  constructor() {
    super(errorBody('non_authoritative_approval_refused', 'This figure was calculated with a non-authoritative emission factor and cannot be approved.'));
  }
}

/** 409 `membership_role_conflict` (phase3 design D5): the invited person holds
 *  another role in the named company, or an organisation-wide role; `role` is
 *  the role held. Replaced only on a masterkey's confirmation. */
export class MembershipRoleConflictError extends ConflictException {
  constructor(role: string) {
    super(errorBody('membership_role_conflict', `This person already holds the role ${role}; confirm to replace it.`, { role }));
  }
}

/** 409 `membership_exists` (phase3 design D5): the invited person already holds
 *  the named role in the named company. Nothing was written. */
export class MembershipExistsError extends ConflictException {
  constructor(role: string) {
    super(errorBody('membership_exists', `This person already holds the role ${role} in this company.`, { role }));
  }
}

/** 409 `access_restore_incomplete` (PR2, item 22): a kept withdrawal that does
 *  not record its kind, role or categories, not supplied by the request. */
export class AccessRestoreIncompleteError extends ConflictException {
  constructor() {
    super(errorBody('access_restore_incomplete', 'This removal does not record everything a restore needs. Choose the missing role, kind or categories, then restore.'));
  }
}

/** 409 `access_restore_superseded` (PR2 review, N2): a later withdrawal of the
 *  same company and kind exists — only the latest is given back. Nothing
 *  changed. No params. */
export class AccessRestoreSupersededError extends ConflictException {
  constructor() {
    super(errorBody('access_restore_superseded', 'A later removal of this access replaced this one. Reload the page and restore the latest removal instead.'));
  }
}

/** 409 `access_changed` (PR2 review, P1): the access a save was based on
 *  (`expectedAccess`) is no longer what the person holds within the caller's
 *  view. Nothing changed. No params. */
export class AccessChangedError extends ConflictException {
  constructor() {
    super(errorBody('access_changed', "Access is being updated or has changed. Refresh and try again."));
  }
}
