import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Prisma } from '@tonyai/db';
import type { RequestUser } from '../auth/auth.types';
import type { AuditService } from '../audit/audit.service';

/**
 * The length of an organisation's dedupe key (inc28-fuel-bulk D5, revised by
 * the owner 2026-11-27): 32 random bytes in `fuel_dedupe_keys`, which only the
 * API's role may read or write. Created on the organisation's first keyed
 * write, then only read; never updated or deleted, so a key once read keys
 * every later upload the same way. The key itself is never logged, audited or
 * sent: it is the one thing that keeps a stored digest from being reversed.
 */
export const FUEL_DEDUPE_KEY_BYTES = 32;

/** Rows are stored but their key is gone: a new key would match none of them. */
export class FuelDedupeKeyLostError extends Error {
  constructor() {
    super('The organisation holds fuel rows but no fuel dedupe key; a new key would store every re-uploaded row again.');
  }
}

/**
 * A bulk row's repeat key, keyed (phase3 design D9, D11): `dedupe_digest =
 * HMAC-SHA256(the organisation's key, sha256('bulk' | category | key))`. The
 * key is the organisation's (`fuel_dedupe_keys`, no client grant), the one the
 * retired fuel upload keyed its rows with; the `bulk` prefix keeps a bulk
 * row's digest apart from any fuel row's. A plate, a time
 * and a quantity are personal data together, so an unkeyed hash of them is
 * never stored.
 */
export function bulkDigest(key: Buffer, category: string, repeatKey: string): string {
  const inner = createHash('sha256').update(`bulk\u001f${category}\u001f${repeatKey}`, 'utf8').digest();
  return createHmac('sha256', key).update(inner).digest('hex');
}

type KeyReader = Pick<Prisma.TransactionClient, 'fuelDedupeKey'>;

/** The organisation's key when it has one; a preview never creates it (it writes nothing). */
export async function readDedupeKey(client: KeyReader, organisationId: string): Promise<Buffer | null> {
  const row = await client.fuelDedupeKey.findUnique({ where: { organisationId }, select: { secret: true } });
  if (!row) return null;
  const key = Buffer.from(row.secret);
  if (key.length !== FUEL_DEDUPE_KEY_BYTES) throw new Error('The organisation’s dedupe key is malformed.');
  return key;
}

/**
 * The organisation's key inside the send's transaction, created on its first
 * keyed write (audited, never the key). Rows stored with no key mean the key
 * was lost: a fresh one would store each re-sent row again, so the send is
 * refused instead (`FuelDedupeKeyLostError`).
 */
export async function dedupeKeyInTransaction(
  tx: Pick<Prisma.TransactionClient, 'fuelDedupeKey' | 'fuelRow' | 'bulkRow' | 'auditLog'>,
  audit: Pick<AuditService, 'record'>,
  user: RequestUser,
): Promise<Buffer> {
  const organisationId = user.organisationId!;
  const created = await tx.fuelDedupeKey.createMany({
    data: [{ organisationId, secret: randomBytes(FUEL_DEDUPE_KEY_BYTES) }],
    skipDuplicates: true,
  });
  if (created.count > 0) {
    const stored =
      (await tx.fuelRow.findFirst({ where: { organisationId }, select: { id: true } })) ??
      (await tx.bulkRow.findFirst({ where: { organisationId, dedupeDigest: { not: null } }, select: { id: true } }));
    if (stored) throw new FuelDedupeKeyLostError();
    await audit.record(user, { action: 'create', entity: 'fuel_dedupe_key', entityId: organisationId, diff: { fuelDedupeKey: 'created' } }, tx);
  }
  const key = await readDedupeKey(tx, organisationId);
  if (!key) throw new Error('The organisation’s dedupe key could not be read after it was created.');
  return key;
}
