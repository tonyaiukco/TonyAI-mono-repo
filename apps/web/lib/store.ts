import { create } from "zustand";
import type { AuthUser, ReportingContext } from "@tonyai/shared-types";

interface AuthState {
  user: AuthUser | null;
  loaded: boolean;
  setUser: (user: AuthUser | null) => void;
  clear: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  loaded: false,
  // A late `/me` read under a previous selection never replaces the account
  // of the one made since (phase3-round2 task 3.1; LP4-10, change 01).
  setUser: (user) => {
    if (user && !answersSelection(user, useReportingContextStore.getState().membership)) return;
    set({ user, loaded: true });
  },
  clear: () => set({ user: null, loaded: true }),
}));

/** The membership a signed-in person works under (phase3 design D3): the
 *  `MembershipDTO.key` sent as `X-TonyAI-Membership`, kept with its user. */
export interface SelectedMembership {
  userId: string;
  /** Null while an organisation is chosen and none of its memberships yet
   *  (phase3-round2 task 3.1: the picker's first step for a person in several
   *  organisations); no `X-TonyAI-Membership` is sent then. */
  key: string | null;
  /** phase3-round2-foundation: the organisation the key belongs to, sent as
   *  `X-TonyAI-Organisation`; left out by a selection made before Round 2,
   *  which the API reads in the person's one organisation. */
  organisationId?: string;
  /** The person's company left their access (`GET /me` no longer knew it): with
   *  no key, until they choose again. Kept with the selection, so neither the
   *  gate nor a reload opens another company in its place (LP4-10, change 01). */
  dropped?: true;
}

/**
 * Where the selection outlives a reload of this tab, and nothing else: the
 * tab's own `sessionStorage`. A reload or a full navigation (a direct link)
 * keeps the company; signing out, the idle sign-out and the next sign-in clear
 * it with the store, so the picker returns (spec "The picker returns after the
 * session ends").
 */
export const MEMBERSHIP_STORAGE_KEY = "tonyai.selectedMembership";

function tabStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null; // storage refused (a privacy mode): the selection lives in memory only
  }
}

function droppedMembership(userId: string, organisationId?: string): SelectedMembership {
  return organisationId ? { userId, key: null, organisationId, dropped: true } : { userId, key: null, dropped: true };
}

function readStoredMembership(): SelectedMembership | null {
  try {
    const raw = tabStorage()?.getItem(MEMBERSHIP_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") {
      const { userId, key, organisationId, dropped } = parsed as Record<string, unknown>;
      const org = typeof organisationId === "string" && organisationId ? organisationId : null;
      if (typeof userId === "string" && userId && typeof key === "string" && key) {
        return org ? { userId, key, organisationId: org } : { userId, key };
      }
      if (typeof userId === "string" && userId && key === null && dropped === true) return droppedMembership(userId, org ?? undefined);
      // An organisation chosen before any of its memberships.
      if (typeof userId === "string" && userId && key === null && org) return { userId, key: null, organisationId: org };
    }
  } catch {
    /* unreadable: no selection */
  }
  return null;
}

function writeStoredMembership(membership: SelectedMembership | null): void {
  try {
    const storage = tabStorage();
    if (!storage) return;
    if (membership) storage.setItem(MEMBERSHIP_STORAGE_KEY, JSON.stringify(membership));
    else storage.removeItem(MEMBERSHIP_STORAGE_KEY);
  } catch {
    /* storage full or refused: the in-memory selection still holds */
  }
}

interface ReportingContextState {
  /** The last reporting context a signed-in user resolved (LP3-02 N1). In
   * memory only: a reload is the URL's job, and nothing outlives the tab. Kept
   * per user, and cleared at every sign-in, so one person's selection never
   * narrows the next person's screens in the same tab. */
  remembered: { userId: string; context: ReportingContext } | null;
  /** The selected membership (phase3 design D3, D4), per user like the
   * context, and cleared with it: at every sign-in, sign-out and idle sign-out. */
  membership: SelectedMembership | null;
  /**
   * phase3-round2 (task 3.1): counts every change of the selected organisation
   * (a switch, a forgotten selection, a sign-out) in this tab. A screen
   * captures it before a request and drops the answer when it moved on
   * (`isCurrentOrganisationGeneration`), so a slow response read in the
   * previous organisation never lands in the next one.
   */
  generation: number;
  remember: (userId: string, context: ReportingContext) => void;
  /** Choose a membership (inside an organisation, from Round 2): the previous company's remembered context goes with it. */
  selectMembership: (userId: string, key: string, organisationId?: string) => void;
  /** Choose an organisation before any of its memberships (phase3-round2 task
   *  3.1): its companies are read next, under `X-TonyAI-Organisation` alone. */
  selectOrganisation: (userId: string, organisationId: string) => void;
  /** The selected company, or with none named its whole organisation, left the
   *  person's access: none is selected, and the picker says so. */
  dropMembership: (userId: string, organisationId?: string) => void;
  /** Put back the selection a failed choice replaced. */
  restoreMembership: (membership: SelectedMembership | null) => void;
  /** Drop the selection alone (a `company_selection_required` answer). */
  forgetMembership: () => void;
  /** Drop everything: the context and the selection. */
  clear: () => void;
}

/** The generation after `next` replaces `previous`: moved on when the organisation (or its owner) differs. */
function nextGeneration(state: Pick<ReportingContextState, "membership" | "generation">, next: SelectedMembership | null): number {
  const before = state.membership;
  const same = before !== null && next !== null && before.userId === next.userId && (before.organisationId ?? null) === (next.organisationId ?? null);
  return same ? state.generation : state.generation + 1;
}

export const useReportingContextStore = create<ReportingContextState>((set, get) => ({
  remembered: null,
  membership: readStoredMembership(),
  generation: 0,
  remember: (userId, context) => set({ remembered: { userId, context } }),
  selectMembership: (userId, key, organisationId) => {
    const membership: SelectedMembership = organisationId ? { userId, key, organisationId } : { userId, key };
    writeStoredMembership(membership);
    set({ membership, remembered: null, generation: nextGeneration(get(), membership) });
  },
  selectOrganisation: (userId, organisationId) => {
    const membership: SelectedMembership = { userId, key: null, organisationId };
    writeStoredMembership(membership);
    set({ membership, remembered: null, generation: nextGeneration(get(), membership) });
  },
  dropMembership: (userId, organisationId) => {
    const membership = droppedMembership(userId, organisationId);
    writeStoredMembership(membership);
    set({ membership, remembered: null, generation: nextGeneration(get(), membership) });
  },
  restoreMembership: (membership) => {
    writeStoredMembership(membership);
    set({ membership, remembered: null, generation: nextGeneration(get(), membership) });
  },
  forgetMembership: () => {
    writeStoredMembership(null);
    set({ membership: null, generation: nextGeneration(get(), null) });
  },
  clear: () => {
    writeStoredMembership(null);
    set({ remembered: null, membership: null, generation: nextGeneration(get(), null) });
  },
}));

/** The organisation generation now (`ReportingContextState.generation`). */
export function organisationGeneration(): number {
  return useReportingContextStore.getState().generation;
}

/** Whether an answer requested at `generation` still belongs to the selected organisation. */
export function isCurrentOrganisationGeneration(generation: number): boolean {
  return useReportingContextStore.getState().generation === generation;
}

/**
 * Whether an account read answers the tab's selection: always, unless the
 * selection names an organisation or a membership for this person and the
 * answer was read in another one (a response that arrived after a switch).
 */
export function answersSelection(
  user: Pick<AuthUser, "id"> & Partial<Pick<AuthUser, "selectedOrganisationId" | "selectedMembership">>,
  membership: SelectedMembership | null,
): boolean {
  if (!membership || membership.userId !== user.id) return true;
  if (membership.organisationId && user.selectedOrganisationId !== undefined && user.selectedOrganisationId !== membership.organisationId) return false;
  return membership.key === null || user.selectedMembership === undefined || user.selectedMembership === membership.key;
}

/** Whether two selections name the same membership of the same person. */
export function sameSelection(a: SelectedMembership | null, b: SelectedMembership | null): boolean {
  return a === b || (a !== null && b !== null && a.userId === b.userId && a.key === b.key
    && (a.organisationId ?? null) === (b.organisationId ?? null) && a.dropped === b.dropped);
}

/** The selected organisation, only for the user it belongs to (phase3-round2-foundation). */
export function organisationIdFor(membership: SelectedMembership | null, userId: string | undefined): string | null {
  return membership?.organisationId && userId !== undefined && membership.userId === userId ? membership.organisationId : null;
}

/** The selected membership's key, only for the user it belongs to. */
export function membershipKeyFor(membership: SelectedMembership | null, userId: string | undefined): string | null {
  return membership && userId !== undefined && membership.userId === userId ? membership.key : null;
}

/** Whether this person's selected company was dropped and none chosen since. */
export function membershipDroppedFor(membership: SelectedMembership | null, userId: string | undefined): boolean {
  return membership?.dropped === true && userId !== undefined && membership.userId === userId;
}

/** A Supabase auth event in this tab — including another tab's sign-in or
 * sign-out on the shared session — drops a remembered selection (the context
 * and the selected membership) that belongs
 * to anyone but the session's user (`security-rls` P3-3), and the signed-in
 * user too when the session ends or is now someone else's (pre-pilot defects). */
export function forgetOnSessionChange(event: string, sessionUserId: string | undefined): void {
  const { remembered, membership, clear } = useReportingContextStore.getState();
  const foreign = (owner: { userId: string } | null) => owner !== null && (event === "SIGNED_OUT" || sessionUserId !== owner.userId);
  if (foreign(remembered) || foreign(membership)) clear();
  const auth = useAuthStore.getState();
  // A session with no user (signed out, or none at start) is not this user's either.
  if (auth.user && (event === "SIGNED_OUT" || sessionUserId !== auth.user.id)) {
    auth.clear();
  }
}

/** The remembered context, only for the user it belongs to. */
export function rememberedContextFor(
  remembered: ReportingContextState["remembered"],
  userId: string | undefined,
): ReportingContext | null {
  return remembered && userId !== undefined && remembered.userId === userId ? remembered.context : null;
}

/**
 * Forget the signed-in person in this tab: their account and everything kept
 * for them — the remembered reporting context and the selected membership.
 * Called at every sign-in (before the new account is read), at sign-out and at
 * the idle sign-out, so a person with several memberships meets the picker
 * again (phase3 spec "The picker returns after the session ends").
 */
export function forgetSignedInUser(): void {
  useReportingContextStore.getState().clear();
  useAuthStore.getState().clear();
}
