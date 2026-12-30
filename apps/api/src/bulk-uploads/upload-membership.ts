import type { Prisma } from '@tonyai/db';
import { can } from '@tonyai/shared-types';
import type { RequestUser } from '../auth/auth.types';
import { membershipKey } from '../auth/auth.guard';
import { bulkErrors } from './errors';

/**
 * The membership a bulk upload belongs to (security review 11.3, F2). An
 * upload's rows are judged by its uploader's authority under ONE membership
 * (design D3, D10) and its records take that membership's entry party (D7),
 * so the upload is kept with the membership it was made under
 * (`import_batches.membership_key`) and its steps run under that membership
 * only. Before, a person holding two memberships could resume an upload under
 * the other one: its rows outside that membership's companies were skipped as
 * `outside_access` for good, and the same file could not be sent again.
 *
 * - A company role: the company of the stored assignment (the authority
 *   root), so an upload is resumed from any company selected below it
 *   (LP4-10, change 01) — `uncoveredCompanies` then refuses a step whose rows
 *   the selected company does not reach. For a role held at the selected
 *   company the two are the same.
 * - The central reporter membership: `central_reporter`.
 * - A masterkey or an auditor: null. Its authority is the organisation's
 *   whatever company it views (`viewSubsidiaryId` narrows list reads only).
 * - A caller built without a membership (a hand-built test user): null.
 */
export function uploadMembershipKey(user: RequestUser): string | null {
  if (can(user.role, 'scope.organisation')) return null;
  if (!user.membership || user.membership.kind === 'organisation') return null;
  if (user.membership.kind === 'company') return user.membership.authorityRootId;
  return membershipKey(user.membership) ?? null;
}

/**
 * Refuses a step on `upload` under a membership other than the one it was
 * made under: 409 `bulk_upload_other_membership`. An upload stored before the
 * membership was kept (null) is allowed under any membership of its uploader
 * — the authority re-read at send and at each formation step still judges
 * every row, as it did before.
 */
export function assertUploadMembership(user: RequestUser, upload: { membershipKey?: string | null }): void {
  if (upload.membershipKey === null || upload.membershipKey === undefined) return;
  if (uploadMembershipKey(user) !== upload.membershipKey) throw bulkErrors.otherMembership();
}

/**
 * Whether a caller working in a company below its authority root is shown a
 * package of its upload: the upload belongs to the root, so it may hold
 * packages of companies the selected one does not reach, which every package
 * route then answers as unknown. The upload's own status still counts them.
 */
export function showsPackageOf(user: RequestUser, subsidiaryId: string): boolean {
  const membership = user.membership;
  if (membership?.kind !== 'company' || membership.authorityRootId === membership.subsidiaryId) return true;
  return user.accessibleSubsidiaryIds.includes(subsidiaryId);
}

/**
 * The uploads a caller lists as its own under its current membership: those
 * made under it, and those stored before the membership was kept.
 */
export function ownUploadsUnderMembership(user: RequestUser): Prisma.ImportBatchWhereInput {
  return { uploadedBy: user.id, OR: [{ membershipKey: uploadMembershipKey(user) }, { membershipKey: null }] };
}
