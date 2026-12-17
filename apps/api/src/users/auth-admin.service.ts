import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { AUTH_HOLD } from './auth-hold';

/**
 * A failed Supabase Auth step, as the onboarding state records it — a short
 * code, never the provider's message (which can echo the address).
 */
export class AuthAdminError extends Error {
  constructor(readonly code: 'email_unavailable' | 'auth_user_mismatch' | 'auth_unavailable' | 'auth_user_missing' | 'activation_hold') {
    super(`Supabase Auth step failed: ${code}`);
    this.name = 'AuthAdminError';
  }
}

/** Ten years and then some: "banned" in GoTrue is a time, not a flag. */
const BAN_DURATION = '876000h';

/**
 * A password nobody holds — 256 random bits — with one character of every
 * class appended, so it passes any password policy Auth can be set to
 * (S9 today: 12 characters, no composition rules). It travels in the same
 * call as the ban, and a refused password would drop the ban with it.
 */
function unusablePassword(): string {
  return `${randomBytes(32).toString('base64url')}Aa1!`;
}

/**
 * The Supabase Auth admin calls onboarding makes (service-role key, server
 * only). Each is idempotent, so a half-done step completes on a retry:
 * every behaviour below was measured against the local stack's GoTrue
 * (LP4-01 PR B) — a second `createUser` answers `email_exists`, a re-minted
 * invitation link voids the previous one, a ban refuses the next refresh
 * (`user_banned`), banning an unknown id answers 404.
 */
@Injectable()
export class AuthAdminService {
  private client: SupabaseClient | null = null;

  private admin() {
    if (!this.client) {
      const url = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!url || !key) throw new AuthAdminError('auth_unavailable');
      this.client = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    }
    return this.client.auth.admin;
  }

  /**
   * The Auth user for `profileId` — created with the profile's own id, so the
   * profile written first (the database before Auth, K4) and the Auth user
   * name each other without a lookup. An address that already belongs to
   * another Auth user is `email_unavailable`.
   *
   * Born banned: only the Auth sync, applying the profile's state, lifts the
   * ban. A creation whose answer is lost, or a process that stops right after
   * it, leaves a user nobody can sign in as — never an unbanned user for an
   * account disabled meanwhile, which no flag would point to (Codex
   * re-review, finding 2). Answers whether the user is banned now — a new one
   * always is.
   */
  async ensureUser(profileId: string, email: string): Promise<{ banned: boolean }> {
    const admin = this.admin();
    const created = await admin.createUser({ id: profileId, email, email_confirm: false, ban_duration: BAN_DURATION });
    if (!created.error) return { banned: true };
    if (created.error.code !== 'email_exists') throw new AuthAdminError('auth_unavailable');
    const existing = await admin.getUserById(profileId);
    if (existing.data.user) {
      if (existing.data.user.email?.toLowerCase() !== email.toLowerCase()) throw new AuthAdminError('auth_user_mismatch');
      const until = existing.data.user.banned_until;
      return { banned: Boolean(until) && new Date(until!).getTime() > Date.now() };
    }
    throw new AuthAdminError('email_unavailable');
  }

  async hasVerifiedEmail(profileId: string, email: string): Promise<boolean> {
    const { data, error } = await this.admin().getUserById(profileId);
    if (error && error.code !== 'user_not_found') throw new AuthAdminError('auth_unavailable');
    const user = data.user;
    return Boolean(user && user.id === profileId && user.email_confirmed_at && user.email?.toLowerCase() === email);
  }

  /** A fresh invitation token for `email` (voids the last one). */
  async inviteToken(profileId: string, email: string): Promise<string> {
    return this.token('invite', profileId, email);
  }

  /** A fresh recovery token for `email`. */
  async recoveryToken(profileId: string, email: string): Promise<string> {
    return this.token('recovery', profileId, email);
  }

  /**
   * PR2: a short-lived sign-in handoff for an invitation generation's new
   * account, minted when its application link is opened — an Auth invite
   * token while the Auth user is unconfirmed, else (the invitee confirmed on
   * an earlier opening and did not finish) a magic-link token. Either has
   * Auth's own short lifetime; the invitation's validity extends neither.
   */
  async handoffToken(profileId: string, email: string): Promise<{ tokenHash: string; type: 'invite' | 'email' }> {
    try {
      return { tokenHash: await this.token('invite', profileId, email), type: 'invite' };
    } catch (error) {
      if (!(error instanceof AuthAdminError) || error.code !== 'email_unavailable') throw error;
      return { tokenHash: await this.token('magiclink', profileId, email), type: 'email' };
    }
  }

  // GoTrue may serialize the same UTC instant with an offset or fractional seconds.
  // Only the owner activation transaction can remove the transfer hold.
  async isHeld(profileId: string): Promise<boolean> {
    const { data, error } = await this.admin().getUserById(profileId).catch(() => {
      throw new AuthAdminError('auth_unavailable');
    });
    if (error?.code === 'user_not_found') throw new AuthAdminError('auth_user_missing');
    if (error || data.user?.id !== profileId) throw new AuthAdminError('auth_unavailable');
    const until = data.user.banned_until;
    if (until == null) return false;
    const instant = Date.parse(until);
    if (!Number.isFinite(instant)) throw new AuthAdminError('auth_unavailable');
    return instant === Date.parse(AUTH_HOLD);
  }

  private async token(type: 'invite' | 'recovery' | 'magiclink', profileId: string, email: string): Promise<string> {
    if (await this.isHeld(profileId)) throw new AuthAdminError('activation_hold');
    const { data, error } = await this.admin().generateLink({ type, email });
    if (error) {
      if (error.code === 'email_exists') throw new AuthAdminError('email_unavailable');
      if (error.code === 'user_not_found') throw new AuthAdminError('auth_user_missing');
      throw new AuthAdminError('auth_unavailable');
    }
    // The link must belong to the profile it is sent for — never mail a token
    // for another account that happens to hold the address.
    if (data.user?.id !== profileId) throw new AuthAdminError('auth_user_mismatch');
    return data.properties.hashed_token;
  }

  /**
   * Bans or unbans the Auth user (D19): no refresh, no sign-in. Both also
   * replace the password with one nobody holds: GoTrue revokes every session
   * (and every pending link) on a password change, and a ban alone does not —
   * lifted, it would bring back every session that existed when the account
   * was disabled (`security-rls` P2-2, measured; decision R3). The unban
   * rotates it too, because an enable can reach Auth before the disable's own
   * call ever did (a failed call, a restart) — then no earlier rotation
   * happened (`security-rls` re-review P3-1). A re-enabled account therefore
   * signs in again through "Forgot your password?". An id Auth does not know
   * (an invitation whose Auth step never ran) has nothing to ban.
   */
  async setBanned(profileId: string, banned: boolean): Promise<void> {
    // AuthSyncService owns TAUS throughout this read and the subsequent write.
    // A held account already has no usable password or session. Both directions
    // are successful no-ops so the pending generation can be acknowledged.
    try {
      if (await this.isHeld(profileId)) return;
    } catch (error) {
      if (error instanceof AuthAdminError && error.code === 'auth_user_missing') return;
      throw error;
    }
    const { error } = await this.admin().updateUserById(profileId, {
      ban_duration: banned ? BAN_DURATION : 'none',
      password: unusablePassword(),
    });
    if (error && error.code !== 'user_not_found') throw new AuthAdminError('auth_unavailable');
  }
}
