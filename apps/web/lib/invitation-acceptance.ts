import { api, ApiError } from "./api";
import { tabStorage } from "./email-link-marker";
import { clearInvitationToken, readInvitationToken } from "./invitation-link";
import { repeatQuietly } from "./auth-view";

/** How long a caller waits for a bounded call before going on; the call itself goes on. */
export const BOUNDED_CALL_WAIT_MS = 5_000;
/** The acceptance's wait: the same bound. */
export const ACCEPT_WAIT_MS = BOUNDED_CALL_WAIT_MS;

/**
 * Runs `call` with `accessToken` — the token of the session the initiating Auth
 * operation returned or the screen checked — quietly and with repeats
 * (`repeatQuietly`), every repeat with that same token. The browser's shared
 * session is never read again: another tab that signs someone else in
 * meanwhile can neither redirect the call to that person nor stop it (Codex
 * reviews of #350 and of `pre-g5-security-hardening`). Answers whether it went
 * through, within `waitAtMost`: a hung API never holds the page (false then,
 * while the call goes on).
 */
export async function callWithTokenQuietly(
  accessToken: string | undefined,
  call: (accessToken: string) => Promise<unknown>,
  waitAtMost = BOUNDED_CALL_WAIT_MS,
): Promise<boolean> {
  if (!accessToken) return false;
  const done = repeatQuietly(() => call(accessToken));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), waitAtMost);
  });
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Accepts the open invitation of the session `accessToken` belongs to
 * (`callWithTokenQuietly`).
 *
 * Called by the email link, after the password is chosen, and after every
 * password sign-in, each with its own Auth operation's token. The last one is
 * the reconciliation: an acceptance that failed through every repeat, with the
 * API down while Auth was up, closes at the next sign-in instead of staying
 * `sent`. A no-op on the server for anyone with nothing open.
 */
export async function acceptOwnInvitation(accessToken: string | undefined, waitAtMost = ACCEPT_WAIT_MS): Promise<boolean> {
  // PR2: an invitation link opened in this tab is accepted with its secret
  // — exactly its membership — then forgotten; a link found no longer valid
  // is forgotten too, and the call goes on as a legacy acceptance.
  const storage = tabStorage();
  const invitationToken = readInvitationToken(storage);
  return callWithTokenQuietly(accessToken, async (token) => {
    try {
      const accepted = await api.acceptInvitation(token, invitationToken);
      if (invitationToken) clearInvitationToken(storage);
      return accepted;
    } catch (error) {
      if (invitationToken && error instanceof ApiError && error.status === 410) {
        clearInvitationToken(storage);
        return api.acceptInvitation(token);
      }
      throw error;
    }
  }, waitAtMost);
}
