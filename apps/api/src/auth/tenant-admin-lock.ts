import { createHash } from 'node:crypto';
import type { Prisma } from '@tonyai/db';

// The first key of the two-int advisory-lock form, so these locks share no key
// with the lifecycle protocol's period locks ("TPLK") — "TADM".
const TENANT_ADMIN_LOCK_NAMESPACE = 0x5441444d;

/** An organisation's advisory-lock key: 32 bits of a SHA-256 of its id. */
export function tenantAdminLockKey(organisationId: string): number {
  // Lowercased here too: every caller must reach the same key for one
  // organisation, whatever spelling of its id it holds (`architect` re-review).
  return createHash('sha256').update(organisationId.toLowerCase()).digest().readInt32BE(0);
}

/**
 * The organisation's administrative lock, held until the transaction ends.
 * Every change through this service takes it, and so does the operator's
 * offboarding (LP4-01), so an invitation or an enable cannot slip past an
 * offboarding that is disabling everyone.
 */
export async function lockTenantAdmin(tx: Prisma.TransactionClient, organisationId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TENANT_ADMIN_LOCK_NAMESPACE}::int4, ${tenantAdminLockKey(organisationId)}::int4)`;
}

/** Take the shared side before locking central records, packages or evidence.
 * Grant removal can insert a coverage FK referencing the same record. A writer
 * must finish before the administrator locks its profile, or see the change. */
export async function lockHandoverWriter(tx: Prisma.TransactionClient, organisationId: string | null) {
  if (organisationId) await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${TENANT_ADMIN_LOCK_NAMESPACE}::int4, ${tenantAdminLockKey(organisationId)}::int4)`;
}
