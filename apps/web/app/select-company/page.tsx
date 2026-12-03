"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "use-intl";
import { Check, Leaf, Loader2, Network } from "lucide-react";
import { useGateAccount } from "@/components/auth/onboarding-gate";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";
import { membershipTiles, type MembershipTile } from "@/lib/select-company-view";
import { useAuthStore, useReportingContextStore } from "@/lib/store";
import { useSignOut } from "@/lib/use-sign-out";
import { cn } from "@/lib/utils";

/**
 * "Hangi şirketle çalışmak istiyorsunuz?" (phase3 design D4; spec
 * `company-selection`): one tile per membership — the company's logo or its
 * initial, its short name and the role held there; the central reporter
 * membership as its own tile. Choosing one stores it for this session, reads
 * the account again under it (the role may change with the company) and opens
 * the dashboard. `OnboardingGate` brings a person with several memberships
 * here before any other screen, and "Şirket değiştir" brings them back.
 */
export default function SelectCompanyPage() {
  const t = useTranslations("companySelection");
  const tUsers = useTranslations("users");
  const router = useRouter();
  const signOut = useSignOut();
  const showError = useErrorToast();
  const stored = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const gateAccount = useGateAccount();
  const account = stored ?? gateAccount;
  const [opening, setOpening] = useState<string | null>(null);

  const tiles = useMemo(
    () => (account ? membershipTiles(account, (role) => tUsers(`roles.${role}`), { t }) : []),
    [account, tUsers, t],
  );

  async function choose(tile: MembershipTile) {
    if (!account || opening) return;
    setOpening(tile.key);
    const store = useReportingContextStore.getState();
    store.selectMembership(account.id, tile.key);
    try {
      // The role and the scope are the selected company's: read them before
      // any screen opens, so no screen shows the previous company's.
      setUser(await api.me());
      const afterOnboarding = new URLSearchParams(window.location.search).get("after") === "onboarding";
      router.replace(afterOnboarding ? "/subsidiaries" : "/");
    } catch (e) {
      store.forgetMembership();
      showError(e);
      setOpening(null);
    }
  }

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
          <SignOutButton onClick={() => void signOut()} />
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-8 py-12">
        <h1 className="text-2xl font-semibold tracking-tight" data-testid="select-company-title">
          {t("title")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>

        <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="select-company-tiles">
          {tiles.map((tile) => (
            <li key={tile.key}>
              <button
                type="button"
                onClick={() => void choose(tile)}
                disabled={opening !== null}
                aria-busy={opening === tile.key}
                data-testid={`membership-tile-${tile.key}`}
                className={cn(
                  "group flex w-full items-center gap-4 rounded-xl border bg-card p-4 text-left shadow-sm transition-all",
                  "hover:border-primary hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  "disabled:cursor-not-allowed disabled:opacity-60",
                  tile.current && "border-primary ring-1 ring-primary/30",
                )}
              >
                <MembershipMark tile={tile} alt={t("logoAlt", { name: tile.name })} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold text-foreground" data-testid="membership-tile-name">
                    {tile.name}
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge variant="secondary" className="font-medium" data-testid="membership-tile-role">
                      {tile.role}
                    </Badge>
                    {tile.note && <span className="text-xs text-muted-foreground">{tile.note}</span>}
                  </span>
                </span>
                {opening === tile.key ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-label={t("opening")} />
                ) : tile.current ? (
                  <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
                    <Check className="h-3.5 w-3.5" />
                    {t("current")}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      </main>
    </div>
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
