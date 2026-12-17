import { createHash } from 'node:crypto';

// Owner activation in production_qualification_activation.py takes the same
// PostgreSQL two-int transaction lock as AuthSyncService before reading HOLD.
export const AUTH_HOLD = '9999-12-31T00:00:00Z';
export const AUTH_SYNC_LOCK_NAMESPACE = 0x54415553; // TAUS

export function authSyncLockKey(profileId: string): number {
  return createHash('sha256').update(profileId.toLowerCase()).digest().readInt32BE(0);
}
