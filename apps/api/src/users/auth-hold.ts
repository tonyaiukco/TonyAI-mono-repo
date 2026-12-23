import { createHash } from 'node:crypto';

// Legacy hold. The production transfer refuses it.
export const AUTH_HOLD = '9999-12-31T00:00:00Z';
export const AUTH_SYNC_LOCK_NAMESPACE = 0x54415553; // TAUS

export function authSyncLockKey(profileId: string): number {
  return createHash('sha256').update(profileId.toLowerCase()).digest().readInt32BE(0);
}
