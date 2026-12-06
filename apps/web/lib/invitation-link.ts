import type { MarkerStorage } from "./email-link-marker";

/**
 * phase3-round2-access-tree-and-upload (items 19, 22): an invitation's
 * application link, `/invitation#token=…`. The secret rides in the fragment —
 * never sent to a server — and is kept in this tab only until the invitation
 * is accepted (or found no longer valid), across the sign-in or password step
 * that may come between opening the link and accepting it.
 */
const KEY = "tonyai.invitationToken";

/** A link secret's shape (32 random bytes, base64url); anything else is no link. */
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** The secret a link's fragment carries, or null for a missing or malformed one. */
export function invitationTokenFromHash(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token");
  return token && SECRET_SHAPE.test(token) ? token : null;
}

export function storeInvitationToken(storage: MarkerStorage | null, token: string): void {
  try {
    storage?.setItem(KEY, token);
  } catch {
    /* a full or blocked store: the link is opened again from the email */
  }
}

export function readInvitationToken(storage: MarkerStorage | null): string | null {
  try {
    const token = storage?.getItem(KEY) ?? null;
    return token && SECRET_SHAPE.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function clearInvitationToken(storage: MarkerStorage | null): void {
  try {
    storage?.removeItem(KEY);
  } catch {
    /* nothing kept */
  }
}
