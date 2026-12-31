import type { Category, GrantKind, UserRole } from '@tonyai/shared-types';

/**
 * The membership a request acts under (phase3 design D3), resolved by the
 * guard from `X-TonyAI-Membership`: a company role, the central reporter
 * membership, or an organisation-wide role viewing one company (null: the
 * whole organisation).
 */
export type RequestMembership =
  | {
      kind: 'company';
      /** The company worked in: the reading and writing scope starts here. */
      subsidiaryId: string;
      /**
       * The company of the stored assignment that gives the authority: the
       * same company for a role held there, an assigned company above it for a
       * super admin's inherited one (`company-authority.ts`). Look up the
       * person's access row here, and never widen a scope by it.
       */
      authorityRootId: string;
    }
  | { kind: 'central_reporter' }
  | { kind: 'organisation'; subsidiaryId: string | null };

/**
 * The authenticated caller, built once per request by the auth guard.
 *
 * Carries PII since `fullName` was added, which makes a habit load-bearing that
 * used to be style: the logger, the exception filter, the Sentry scope and the
 * audit writer each PICK the fields they need and none of them spreads this
 * object. Keep it that way — a spread is how a display name reaches a log line
 * or an append-only row that has no correction path.
 */
export interface RequestUser {
  id: string;
  email: string;
  /** The caller's display name, already loaded by the guard. Carried so a write
   *  path can name its own actor without a second query — `created_by` on a
   *  create is always the caller. `profiles.full_name` is NOT NULL. */
  fullName: string;
  role: UserRole;
  organisationId: string | null;
  /** The companies the caller works in: every subsidiary of the organisation
   *  for a masterkey and an auditor, the same-organisation grants for a
   *  super_admin and a standard user (INC-2.6 §1). Every read is scoped by it. */
  accessibleSubsidiaryIds: string[];
  /**
   * A standard user's ticked categories per granted company (`subsidiaryId →
   * categories`), set by the guard for every caller (empty for the other
   * roles, which categories never narrow). Optional only so hand-built test
   * users compile: a standard user WITHOUT it is narrowed to nothing but its
   * own records — the read scope fails closed (`recordScopeWhere`).
   */
  categoryGrants?: Readonly<Record<string, readonly Category[]>>;
  /**
   * The kind of each granted company (`subsidiaryId → kind`): `assigned`, or
   * `central_reporter` for a company of a standard user's central reporter
   * grant (inc26-central-reporter-onboarding D3). Set by the guard for the
   * granted roles; a company absent here is `assigned`. Read only to answer
   * `GET /me` — scope and categories never depend on it.
   */
  grantKinds?: Readonly<Record<string, GrantKind>>;
  /**
   * The membership the request acts under (phase3 design D3), or null for a
   * person with no membership, or with several and none named on a route that
   * allows it (`AllowUnselected`). `role`, `accessibleSubsidiaryIds`,
   * `categoryGrants` and `grantKinds` are already narrowed to it. Optional
   * only so hand-built test users compile.
   */
  membership?: RequestMembership | null;
  /**
   * For a masterkey or an auditor who selected a company: that company, which
   * the company screens' list reads show (dashboard, records, reports, users,
   * the company review queue). Null for the root company or no selection — the
   * whole organisation. Single reads, writes, decisions, the company register
   * and the masterkey queue ignore it. Never set for a company role, whose
   * scope is already the one company.
   */
  viewSubsidiaryId?: string | null;
  /**
   * Under a standard user's company membership: the ticked categories a
   * central reporter enters for that company, taken out of `categoryGrants`
   * (phase3 design D7). A write in one is refused
   * `category_entered_by_central_reporter`.
   */
  closedCategories?: Readonly<Record<string, readonly Category[]>>;
}
