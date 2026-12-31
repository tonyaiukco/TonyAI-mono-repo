"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "use-intl";
import { Building2, Check, Leaf, Loader2, Network, ShieldQuestion } from "lucide-react";
import { useGateAccount } from "@/components/auth/onboarding-gate";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import {
  crossesOrganisation,
  membershipAfterOrganisation,
  membershipTiles,
  organisationGroups,
  pickerIsEmpty,
  selectionDropped,
  tileDestination,
  type MembershipTile,
  type OrganisationGroup,
} from "@/lib/select-company-view";
import { isCurrentOrganisationGeneration, membershipDroppedFor, membershipKeyFor, organisationGeneration, useAuthStore, useReportingContextStore, type SelectedMembership } from "@/lib/store";
import type { AuthUser, SelectorTarget } from "@/lib/types";
import { useSignOut } from "@/lib/use-sign-out";
import { cn } from "@/lib/utils";

/**
 * "Hangi şirketle çalışmak istiyorsunuz?" (phase3 design D4; spec
 * `company-selection`): one picker for sign-in, Companies and "Switch
 * company". One tile per membership — the company's logo or its initial, its
 * short name and the role held there; the central reporter membership as its
 * own tile. phase3-round2 (task 3.1): with several organisations the tiles are
 * grouped by organisation; another organisation is one tile that selects it
 * and reads its companies.
 * Opening it reads the account again, then the person's hidden entries, so a
 * company added to, moved in or taken out of the tree since is shown as it
 * stands (LP4-10, change 01); nothing is listed before both answered.
 * Choosing a tile stores it for this session, reads the account again under it
 * and opens its screen — Companies for an administrator or auditor, the
 * dashboard for a standard user, data entry for the central reporter. Leaving
 * for another organisation is a full navigation, so nothing read in the
 * previous one survives. `OnboardingGate` brings a person here before any
 * other screen when a choice is needed.
 */
export default function SelectCompanyPage() {
  const t = useTranslations("companySelection");
  const tUsers = useTranslations("users");
  const router = useRouter();
  const signOut = useSignOut();
  const showError = useStableErrorToast();
  const stored = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const gateAccount = useGateAccount();
  const account = stored ?? gateAccount;
  const [opening, setOpening] = useState<string | null>(null);
  const [staffId, setStaffId] = useState<string | null>(null);
  const accountId = account?.id;
  const staffRead = useRef<{ id: string; promise: ReturnType<typeof api.listStaffOrganisations> } | null>(null);
  useEffect(() => {
    if (!accountId) return;
    let active = true;
    if (staffRead.current?.id !== accountId) {
      staffRead.current = { id: accountId, promise: api.listStaffOrganisations() };
    }
    staffRead.current.promise.then(() => { if (active) setStaffId(accountId); }, () => { if (active) setStaffId(null); });
    return () => { active = false; };
  }, [accountId]);
  const [preferences, setPreferences] = useState<{ userId: string; hidden: SelectorTarget[] } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  // The selected company is no longer the person's: said until the next choice.
  const dropped = useReportingContextStore(s => membershipDroppedFor(s.membership, accountId));
  const [hiddenViewUser, setHiddenViewUser] = useState<string | null>(null);
  const showHidden = !!accountId && hiddenViewUser === accountId;
  const [saving, setSaving] = useState(false);
  const screenRead = useRef<{
    id: string;
    attempt: number;
    selected: string | null;
    account: ReturnType<typeof api.me>;
    preferences: ReturnType<typeof api.listSelectorPreferences>;
  } | null>(null);
  useEffect(() => {
    if (!accountId) return;
    let active = true;
    setReadError(null);
    if (screenRead.current?.id !== accountId || screenRead.current.attempt !== readAttempt) {
      // The account first: it drops a selection the API no longer knows, which
      // the preferences would be refused under.
      const selected = membershipKeyFor(useReportingContextStore.getState().membership, accountId);
      const me = api.me();
      screenRead.current = { id: accountId, attempt: readAttempt, selected, account: me, preferences: me.then(() => api.listSelectorPreferences()) };
    }
    const read = screenRead.current;
    read.account.then(
      me => {
        if (!active || me.id !== accountId) return;
        // Unless a tile was chosen while it was read.
        const store = useReportingContextStore.getState();
        if (selectionDropped(read.selected, me) && membershipKeyFor(store.membership, me.id) === read.selected) {
          store.dropMembership(me.id, me.selectedOrganisationId ?? undefined);
        }
        setUser(me);
      },
      () => undefined, // reported with the preferences, which wait for it
    );
    read.preferences.then(
      ({ hidden }) => { if (active) setPreferences({ userId: accountId, hidden }); },
      error => { if (active) { setReadError(accountId); showError(error); } },
    );
    return () => { active = false; };
  }, [accountId, readAttempt, setUser, showError]);

  function isHidden(target: SelectorTarget) {
    return preferences?.userId === accountId && preferences?.hidden.some(item =>
      item.organisationId === target.organisationId && item.kind === target.kind &&
      (target.kind === "organisation" || (item.kind === "company" && item.subsidiaryId === target.subsidiaryId)));
  }

  async function changeVisibility(target: SelectorTarget, hidden: boolean) {
    if (!accountId || saving) return;
    setSaving(true);
    try {
      const result = await api.setSelectorVisibility(target, hidden);
      setPreferences({ userId: accountId, hidden: result.hidden });
    } catch (error) {
      showError(error);
    } finally {
      setSaving(false);
    }
  }

  function visibilityMenu(target: SelectorTarget, name: string) {
    if (preferences?.userId !== accountId || !accountId) return null;
    return (
      <details className="text-sm">
        <summary className="cursor-pointer" aria-label={t("visibility.actions", { name })}>•••</summary>
        <button type="button" className="p-2 underline" disabled={saving}
          onClick={() => void changeVisibility(target, !isHidden(target))}>
          {t(isHidden(target) ? "visibility.restore" : "visibility.hide")}
        </button>
      </details>
    );
  }
  // The organisation the session worked in when the picker opened: leaving
  // for another one reloads the page from scratch.
  const startedIn = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (startedIn.current === undefined && account) startedIn.current = account.selectedOrganisationId ?? null;
  }, [account]);

  const roleLabel = useMemo(() => (role: AuthUser["role"]) => tUsers(`roles.${role}`), [tUsers]);
  const groups = useMemo(() => (account ? organisationGroups(account, roleLabel, { t }) : null), [account, roleLabel, t]);
  const tiles = useMemo(() => (account && !groups ? membershipTiles(account, roleLabel, { t }) : []), [account, groups, roleLabel, t]);
  const empty = account ? pickerIsEmpty(account) : false;

  const selectedId = account?.selectedOrganisationId;
  const selectedTiles = groups?.find(group => group.current)?.tiles ?? tiles;
  const hasHiddenEntry = groups?.some(group => !group.current && isHidden({ kind: "organisation", organisationId: group.organisationId }))
    || selectedId && selectedTiles.some(tile => tile.subsidiaryId && isHidden({ kind: "company", organisationId: selectedId, subsidiaryId: tile.subsidiaryId }));

  function open(destination: string, organisationId: string | null | undefined) {
    if (crossesOrganisation(startedIn.current, organisationId)) window.location.assign(destination);
    else router.replace(destination);
  }

  /**
   * Back to the selection a failed choice replaced. What was found gone
   * meanwhile stays said when there is none to go back to: no company was
   * selected before, or it is the very one found gone. Else a reload would
   * open the one company left as if nothing had happened.
   */
  function undoChoice(from: AuthUser, previous: SelectedMembership | null, chosen: string | undefined) {
    const store = useReportingContextStore.getState();
    const now = store.membership;
    // A central reporter's key is the same in every organisation.
    const itself = chosen !== undefined && previous?.key === chosen
      && (!previous.organisationId || previous.organisationId === now?.organisationId);
    if (now?.dropped && (!previous?.key || itself)) store.dropMembership(from.id, from.selectedOrganisationId ?? undefined);
    else store.restoreMembership(previous);
  }

  async function choose(tile: MembershipTile) {
    if (!account || opening) return;
    setOpening(tile.key);
    const store = useReportingContextStore.getState();
    const organisationId = account.selectedOrganisationId ?? undefined;
    const previous = store.membership;
    store.selectMembership(account.id, tile.key, organisationId);
    const generation = organisationGeneration();
    try {
      // The role and the scope are the selected company's: read them before
      // any screen opens, so no screen shows the previous company's.
      const me = await api.me();
      if (me.id !== account.id) {
        // Another person signed in meanwhile: nothing here was theirs.
        setUser(me);
        setOpening(null);
        return;
      }
      if (selectionDropped(tile.key, me)) {
        store.dropMembership(me.id, me.selectedOrganisationId ?? undefined);
        setUser(me);
        setOpening(null);
        return;
      }
      setUser(me);
      if (!isCurrentOrganisationGeneration(generation)) {
        // The organisation is gone, and one that is left has a tile of the same
        // key (a central reporter's): that one was not chosen.
        setOpening(null);
        return;
      }
      open(tileDestination({ kind: tile.kind, role: tile.roleKey }, after()), me.selectedOrganisationId ?? organisationId);
    } catch (e) {
      // The account on screen is still the previous selection's — unless the
      // session or the organisation went meanwhile, which nothing brings back.
      if (isCurrentOrganisationGeneration(generation)) undoChoice(account, previous, tile.key);
      showError(e);
      setOpening(null);
    }
  }

  async function chooseOrganisation(group: OrganisationGroup) {
    if (!account || opening) return;
    setOpening(group.organisationId);
    const store = useReportingContextStore.getState();
    const previous = store.membership;
    store.selectOrganisation(account.id, group.organisationId);
    const generation = organisationGeneration();
    let only: ReturnType<typeof membershipAfterOrganisation> = null;
    try {
      const me = await api.me();
      setUser(me);
      if (!isCurrentOrganisationGeneration(generation)) {
        // The organisation left the person's access meanwhile: `me` answers
        // what remains, and the picker says so.
        setOpening(null);
        return;
      }
      if (me.onboardingPending) {
        // A masterkey of an unfinished setup: that organisation's wizard.
        window.location.assign("/onboarding");
        return;
      }
      only = membershipAfterOrganisation(me);
      if (!only) {
        // Its companies are on screen now: the person chooses one.
        setOpening(null);
        return;
      }
      store.selectMembership(me.id, only.key, group.organisationId);
      const settled = await api.me();
      const current = isCurrentOrganisationGeneration(generation);
      if (current && selectionDropped(only.key, settled)) store.dropMembership(settled.id, group.organisationId);
      setUser(settled);
      if (!current || selectionDropped(only.key, settled)) {
        setOpening(null);
        return;
      }
      open(tileDestination(only, after()), group.organisationId);
    } catch (e) {
      if (isCurrentOrganisationGeneration(generation)) {
        // Back to the selection and the account the choice started from.
        undoChoice(account, previous, only?.key);
        useAuthStore.setState({ user: account, loaded: true });
      }
      showError(e);
      setOpening(null);
    }
  }

  const tileList = (list: MembershipTile[], testId: string, organisationId = account?.selectedOrganisationId) => (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid={testId}>
      {list.map((tile) => {
        const target: SelectorTarget | null = organisationId && tile.subsidiaryId
          ? { kind: "company", organisationId, subsidiaryId: tile.subsidiaryId } : null;
        if (Boolean(target && isHidden(target)) !== showHidden) return null;
        return (
        <li key={tile.key}>
          <TileButton
            onClick={() => void choose(tile)}
            disabled={opening !== null}
            busy={opening === tile.key}
            current={tile.current && !dropped}
            testId={`membership-tile-${tile.key}`}
            mark={<MembershipMark tile={tile} alt={t("logoAlt", { name: tile.name })} />}
            name={tile.name}
            role={tile.role}
            note={tile.note}
            openingLabel={t("opening")}
            currentLabel={t("current")}
          />
          {target && visibilityMenu(target, tile.name)}
        </li>
        );
      })}
    </ul>
  );

  return (
    <div className="min-h-screen bg-background">
      <header className="flex items-center justify-between border-b px-8 py-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1B5E3B] shadow-sm">
            <Leaf className="h-5 w-5 text-white" />
          </div>
          <span className="text-lg font-bold text-[#1D1D1F]">TonyAI</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-44">
            <LanguageSwitcher collapsed={false} />
          </div>
          {account && staffId === account.id && <Link href="/staff/organisations" className="text-sm underline">{t("staff.title")}</Link>}
          <SignOutButton onClick={() => void signOut()} />
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-8 py-12">
        <h1 className="text-2xl font-semibold tracking-tight" data-testid="select-company-title">
          {t("title")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>

        {dropped && (
          <p role="alert" className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" data-testid="select-company-dropped">
            {t(empty ? "droppedNoneLeft" : "dropped")}
          </p>
        )}

        {account && readError === account.id ? (
          <Button variant="outline" onClick={() => setReadAttempt(n => n + 1)}>{t("deletion.retry")}</Button>
        ) : !account || preferences?.userId !== account.id ? (
          <p className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("opening")}
          </p>
        ) : empty ? (
          <div className="mt-8 flex items-start gap-4 rounded-xl border border-dashed bg-card p-6" data-testid="select-company-empty">
            <ShieldQuestion className="mt-0.5 h-6 w-6 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-semibold text-foreground">{t("empty.title")}</p>
              <p className="mt-1 text-sm text-muted-foreground">{t("empty.body")}</p>
            </div>
          </div>
        ) : showHidden && !hasHiddenEntry ? (
          <p className="mt-8 text-sm text-muted-foreground">{t("visibility.empty")}</p>
        ) : groups ? (
          <div className="mt-8 space-y-8" data-testid="select-company-organisations">
            {groups.filter(group => group.current || Boolean(isHidden({ kind: "organisation", organisationId: group.organisationId })) === showHidden).map((group) => (
              <section key={group.organisationId} data-testid={`organisation-group-${group.organisationId}`} aria-label={group.name}>
                <div className="mb-3 flex items-center gap-2">
                  <Building2 className="h-4 w-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">{group.name}</h2>
                  <Badge variant="outline" className="font-medium">{group.role}</Badge>
                  {!group.current && visibilityMenu({ kind: "organisation", organisationId: group.organisationId }, group.name)}
                  {group.current && (
                    <span className="flex items-center gap-1 text-xs font-medium text-primary">
                      <Check className="h-3.5 w-3.5" />
                      {t("currentOrganisation")}
                    </span>
                  )}
                </div>
                {group.tiles ? (
                  group.tiles.length > 0 ? (
                    tileList(group.tiles, group.current ? "select-company-tiles" : `organisation-tiles-${group.organisationId}`)
                  ) : (
                    <p className="text-sm text-muted-foreground" data-testid="select-company-empty">{t("empty.body")}</p>
                  )
                ) : (
                  <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    <li>
                      <TileButton
                        onClick={() => void chooseOrganisation(group)}
                        disabled={opening !== null}
                        busy={opening === group.organisationId}
                        current={false}
                        testId={`organisation-tile-${group.organisationId}`}
                        mark={
                          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-border bg-primary/10 text-lg font-semibold text-primary" aria-hidden>
                            {group.initials}
                          </div>
                        }
                        name={group.name}
                        role={group.role}
                        note={t("openOrganisation")}
                        openingLabel={t("opening")}
                        currentLabel={t("current")}
                      />
                    </li>
                  </ul>
                )}
              </section>
            ))}
          </div>
        ) : (
          <div className="mt-8">{tileList(tiles, "select-company-tiles")}</div>
        )}
        {account && preferences?.userId === account.id && (
          <button type="button" className="mt-4 text-sm underline" onClick={() => setHiddenViewUser(showHidden ? null : account.id)}>
            {t(showHidden ? "visibility.visible" : "visibility.hidden")}
          </button>
        )}
      </main>

    </div>
  );
}

function after(): string | null {
  return new URLSearchParams(window.location.search).get("after");
}

/** One tile: a company (or the central reporter), or another organisation. */
function TileButton({
  onClick,
  disabled,
  busy,
  current,
  testId,
  mark,
  name,
  role,
  note,
  openingLabel,
  currentLabel,
}: {
  onClick: () => void;
  disabled: boolean;
  busy: boolean;
  current: boolean;
  testId: string;
  mark: React.ReactNode;
  name: string;
  role: string;
  note: string | null;
  openingLabel: string;
  currentLabel: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-busy={busy}
      aria-current={current ? "true" : undefined}
      data-testid={testId}
      className={cn(
        "group flex w-full items-center gap-4 rounded-xl border bg-card p-4 text-left shadow-sm transition-all",
        "hover:border-primary hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        "disabled:cursor-not-allowed disabled:opacity-60",
        current && "border-primary ring-1 ring-primary/30",
      )}
    >
      {mark}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-semibold text-foreground" data-testid="membership-tile-name">
          {name}
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" className="font-medium" data-testid="membership-tile-role">
            {role}
          </Badge>
          {note && <span className="text-xs text-muted-foreground">{note}</span>}
        </span>
      </span>
      {busy ? (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-label={openingLabel} />
      ) : current ? (
        <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
          <Check className="h-3.5 w-3.5" />
          {currentLabel}
        </span>
      ) : null}
    </button>
  );
}

/**
 * A tile's mark: the company's logo, read under the tile's own membership (a
 * person with company roles reads only the selected company otherwise), or
 * the initial of its short name; an icon for the central reporter.
 */
function MembershipMark({ tile, alt }: { tile: MembershipTile; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!tile.hasLogo || !tile.subsidiaryId) return;
    let live = true;
    api
      .getSubsidiaryLogo(tile.subsidiaryId, tile.key)
      .then((res) => live && setUrl(res.url))
      // An unreadable logo is shown as the initial; nothing to act on.
      .catch(() => live && setUrl(null));
    return () => {
      live = false;
    };
  }, [tile.hasLogo, tile.subsidiaryId, tile.key]);

  const box = "flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-border";
  if (tile.kind === "central_reporter") {
    return (
      <div className={cn(box, "bg-primary/10 text-primary")} role="img" aria-label={alt} data-testid="membership-tile-reporter">
        <Network className="h-6 w-6" />
      </div>
    );
  }
  if (url) {
    // A short-lived signed URL, as the company page shows it.
    return <img src={url} alt={alt} className={cn(box, "bg-white object-contain p-1")} data-testid="membership-tile-logo" />;
  }
  return (
    <div className={cn(box, "bg-primary/10 text-lg font-semibold text-primary")} role="img" aria-label={alt} data-testid="membership-tile-initials">
      {tile.initials}
    </div>
  );
}
