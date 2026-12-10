import { createHash, randomBytes } from 'node:crypto';
import { Prisma } from '@tonyai/db';
import { INVITATION_VALIDITY_DAYS, type InvitationAudience } from '@tonyai/shared-types';

/** Follow this specific issuance through resends to its original invitation. */
export function isBootstrapGeneration(id: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (
    WITH RECURSIVE lineage(id, predecessor, bootstrap) AS (
      SELECT id, supersedes_id, is_bootstrap FROM invitation_issuances WHERE id = ${id}
      UNION
      SELECT p.id, p.supersedes_id, p.is_bootstrap FROM invitation_issuances p
        JOIN lineage child ON child.predecessor = p.id
    ) SELECT FROM lineage WHERE bootstrap)`;
}

/**
 * phase3-round2-access-tree-and-upload (design Decision 3, tasks 1.3 and
 * 2.1): the API is the one writer of `invitation_issuances` — the bridge from
 * the legacy `invitations` row is retired and that table frozen.
 *
 * A generation binds one membership (person × organisation), its recipient
 * address, its issuer and its audience. A new one is dated from its issuance
 * on the database's clock and expires `INVITATION_VALIDITY_DAYS` later; its
 * link is an opaque application secret whose SHA-256 alone is stored, replaced
 * by each delivery attempt (only the email holds the secret). At most one
 * generation of a membership is open (`open_key`, unique); every state change
 * locks it first, so two resends, a resend and an acceptance, or an
 * acceptance and a cancellation of one generation commit one outcome.
 *
 * A legacy generation (`expiry_basis = 'auth_link'`) keeps its Auth link's
 * own lifetime and never gains an application link (CHECK).
 */

/** What a generation is opened by. */
export type GenerationOrigin = 'invitation' | 'resend';

export interface OpenGenerationInput {
  profileId: string;
  organisationId: string;
  recipientEmail: string;
  /** Null for a self-registration or the operator (D18). */
  issuedBy: string | null;
  audience: InvitationAudience;
  language: string;
  /** The inviter's own spelling of the invited person's name (shown until acceptance). */
  invitedName?: string | null;
  origin: GenerationOrigin;
  isBootstrap?: boolean;
  /** The generation a resend replaces (closed by the caller in the same transaction). */
  supersedesId?: string | null;
}

/** An open generation as its writers read it, locked. */
export interface OpenGeneration {
  id: string;
  profileId: string;
  organisationId: string;
  recipientEmail: string;
  issuedBy: string | null;
  issuedAt: Date;
  expiryBasis: 'auth_link' | 'issuance';
  expiresAt: Date | null;
  audience: InvitationAudience;
  language: string | null;
  invitedName: string | null;
}

/** A membership's open key, as the CHECK spells it. */
export function openKeyOf(profileId: string, organisationId: string): string {
  return `${profileId}:${organisationId}`;
}

/** A fresh one-use link secret and the digest stored for it. */
export function newInvitationSecret(): { secret: string; digest: string } {
  const secret = randomBytes(32).toString('base64url');
  return { secret, digest: invitationDigest(secret) };
}

/** The stored form of a link secret (SHA-256, hex). */
export function invitationDigest(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** A link secret's shape: 32 random bytes, base64url — anything else is no link. */
export function isInvitationSecret(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Opens a generation dated by its issuance, on the database's clock. */
export async function openGeneration(tx: Prisma.TransactionClient, input: OpenGenerationInput): Promise<{ id: string; expiresAt: Date }> {
  const [row] = await tx.$queryRaw<{ id: string; expiresAt: Date }[]>`
    INSERT INTO invitation_issuances
      (profile_id, organisation_id, recipient_email, issued_by, issued_at, expiry_basis, expires_at,
       origin, supersedes_id, open_key, audience, language, invited_name, is_bootstrap)
    VALUES (${input.profileId}::uuid, ${input.organisationId}::uuid, ${input.recipientEmail}, ${input.issuedBy}::uuid,
            transaction_timestamp(), 'issuance', transaction_timestamp() + make_interval(days => ${INVITATION_VALIDITY_DAYS}::int),
            ${input.origin}, ${input.supersedesId ?? null}::uuid, ${openKeyOf(input.profileId, input.organisationId)},
            ${input.audience}, ${input.language}, ${input.invitedName ?? null}, ${input.isBootstrap ?? false})
    RETURNING id::text AS id, expires_at AS "expiresAt"`;
  return row!;
}

/** The membership's open generation, locked FOR UPDATE; null when none is open. */
export async function lockOpenGeneration(
  tx: Prisma.TransactionClient,
  profileId: string,
  organisationId: string,
): Promise<OpenGeneration | null> {
  const [row] = await tx.$queryRaw<OpenGeneration[]>`
    SELECT id::text AS id, profile_id::text AS "profileId", organisation_id::text AS "organisationId",
           recipient_email AS "recipientEmail", issued_by::text AS "issuedBy", issued_at AS "issuedAt",
           expiry_basis AS "expiryBasis", expires_at AS "expiresAt", audience, language, invited_name AS "invitedName"
      FROM invitation_issuances
     WHERE open_key = ${openKeyOf(profileId, organisationId)}
       FOR UPDATE`;
  return row ?? null;
}

/** The membership's most recent generation (open or closed), unlocked. */
export async function latestGeneration(
  tx: Prisma.TransactionClient,
  profileId: string,
  organisationId: string,
): Promise<{ id: string; issuedBy: string | null; audience: string; language: string | null; invitedName: string | null; open: boolean } | null> {
  const row = await tx.invitationIssuance.findFirst({
    where: { profileId, organisationId },
    orderBy: [{ issuedAt: 'desc' }, { createdAt: 'desc' }],
    select: { id: true, issuedBy: true, audience: true, language: true, invitedName: true, openKey: true },
  });
  return row
    ? { id: row.id, issuedBy: row.issuedBy, audience: row.audience, language: row.language, invitedName: row.invitedName, open: row.openKey !== null }
    : null;
}

/** Closes an open generation; false when it was no longer open. */
export async function closeGeneration(
  tx: Prisma.TransactionClient,
  id: string,
  how: 'used' | 'cancelled' | 'superseded',
): Promise<boolean> {
  const column = how === 'used' ? 'usedAt' : how === 'cancelled' ? 'cancelledAt' : 'supersededAt';
  const { count } = await tx.invitationIssuance.updateMany({
    where: { id, openKey: { not: null } },
    data: { [column]: new Date(), openKey: null },
  });
  return count === 1;
}

/**
 * A resend: the open generation (pending or expired by time) is superseded and
 * a new one opened that names it; with none open (cancelled, used never — the
 * caller refuses an accepted membership), a new one is opened on its own.
 * Keeps the previous generation's audience and language.
 */
export async function reissue(
  tx: Prisma.TransactionClient,
  input: {
    profileId: string;
    organisationId: string;
    recipientEmail: string;
    issuedBy: string | null;
    audience: InvitationAudience;
    language: string;
    invitedName?: string | null;
  },
): Promise<{ id: string; expiresAt: Date; supersededId: string | null }> {
  const open = await lockOpenGeneration(tx, input.profileId, input.organisationId);
  if (open) await closeGeneration(tx, open.id, 'superseded');
  const opened = await openGeneration(tx, {
    ...input,
    audience: (open?.audience ?? input.audience) as InvitationAudience,
    language: open?.language ?? input.language,
    invitedName: open?.invitedName ?? input.invitedName ?? null,
    origin: 'resend',
    supersedesId: open?.id ?? null,
  });
  return { ...opened, supersededId: open?.id ?? null };
}

/**
 * Records a membership's acceptance (once): `invitation` when through a
 * generation. A membership accepted before keeps its first acceptance.
 */
export async function markMembershipAccepted(
  tx: Prisma.TransactionClient,
  profileId: string,
  organisationId: string,
): Promise<boolean> {
  const { count } = await tx.organisationMembership.updateMany({
    where: { profileId, organisationId, acceptedAt: null },
    data: { acceptedAt: new Date(), acceptance: 'invitation' },
  });
  return count === 1;
}

/**
 * Opens the profile insert of an invited person as a PENDING membership: the
 * `profiles_home_membership` trigger reads this setting for the transaction.
 */
export async function markNextMembershipPending(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT set_config('tonyai.membership_pending', 'on', true)`;
}
