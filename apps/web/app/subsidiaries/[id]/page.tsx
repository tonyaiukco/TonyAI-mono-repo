"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { Sidebar } from "@/components/dashboard/sidebar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ArrowLeft, Building2, Lock, MapPin, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { useAuthStore } from "@/lib/store";
import { LocationsPanel } from "@/components/subsidiaries/locations-panel";
import { PeriodLocksDrawer } from "@/components/subsidiaries/period-locks-drawer";
import { can, WRITABLE_SUBSIDIARY_STATUSES, type WritableSubsidiaryStatus } from "@/lib/types";
import { usePricedGeographies } from "@/lib/use-priced-geographies";
import type {
  LocationDTO,
  SubsidiaryDTO,
  SubsidiarySummaryDTO,
} from "@/lib/types";
import { CompanyLogo } from "@/components/subsidiaries/company-logo";
import { CompanyUsersCard } from "@/components/subsidiaries/company-users-card";
import { CompanyBoundaryCard } from "@/components/inventory-boundary/company-boundary-card";
import { showErrorToast, useDescribeError } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { blockerLines, deletableNote, subsidiaryError } from "@/lib/subsidiaries-view";
import { GroupTreeCard } from "@/components/subsidiaries/group-tree-card";
import { GasCompositionCard } from "@/components/subsidiaries/gas-composition-card";
import { geographyLabel } from "@/lib/vocabulary";

const statusClass: Record<string, string> = {
  active: "bg-emerald-500/15 text-emerald-600 border-emerald-500/30",
  pending: "bg-amber-500/15 text-amber-600 border-amber-500/30",
  inactive: "bg-red-500/15 text-red-600 border-red-500/30",
};

type Form = {
  legalName: string;
  tradingName: string;
  location: string;
  geographyCode: string;
  sector: string;
  businessArea: string;
  reportingStatus: WritableSubsidiaryStatus;
  designatedPerson: string;
  contactEmail: string;
  contactPhone: string;
};

function toForm(s: SubsidiaryDTO): Form {
  return {
    legalName: s.legalName,
    tradingName: s.tradingName ?? "",
    location: s.location ?? "",
    geographyCode: s.geographyCode,
    sector: s.sector ?? "",
    businessArea: s.businessArea ?? "",
    // `pending` is no longer stored (Phase 3, item 08); read as active.
    reportingStatus: s.reportingStatus === "inactive" ? "inactive" : "active",
    designatedPerson: s.designatedPerson ?? "",
    contactEmail: s.contactEmail ?? "",
    contactPhone: s.contactPhone ?? "",
  };
}

/** Empty string means "cleared" to a user and `null` to the API — the column
 *  distinguishes null from '' and the DTO's transform collapses blanks, so send
 *  null explicitly rather than relying on that. */
const orNull = (v: string) => (v.trim().length > 0 ? v.trim() : null);

export default function SubsidiaryDetailPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const { user, setUser } = useAuthStore();
  const t = useTranslations("subsidiaries");
  const tStatus = useTranslations("subsidiaryStatus");
  const tGeography = useTranslations("geography");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const describe = useDescribeError();
  // Branch on the status, the way `/emissions` does (`subsidiaryError`).
  const errWords = useCallback((e: unknown) => subsidiaryError(e, { t, locale }, describe), [t, locale, describe]);

  const [subsidiary, setSubsidiary] = useState<SubsidiaryDTO | null>(null);
  const [locations, setLocations] = useState<LocationDTO[]>([]);
  const [summary, setSummary] = useState<SubsidiarySummaryDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // The cause, worded at render — so a language switch re-words it.
  const [loadError, setLoadError] = useState<unknown>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);
  const [geoConfirm, setGeoConfirm] = useState<{ from: string; to: string } | null>(
    null,
  );
  const [locksOpen, setLocksOpen] = useState(false);
  // Only what the factor library prices, plus what the company holds (D10).
  const pricedGeographies = usePricedGeographies();

  // The capability table (design Decision 3): the company itself and its
  // period locks are the masterkey's; facilities a super_admin's too, in the
  // companies granted them (the only ones this page can read for them).
  const canManage = can(user?.role, "company.write");
  const canManageLocations = can(user?.role, "location.write");
  const canLockPeriods = can(user?.role, "period_lock.write");

  const load = useCallback(
    async (resetForm: boolean) => {
      setLoadError(null);
      try {
        const [s, locs, sum] = await Promise.all([
          api.getSubsidiary(id),
          api.listLocations(id),
          api.getSubsidiarySummary(id),
        ]);
        setSubsidiary(s);
        setLocations(locs);
        setSummary(sum);
        if (resetForm) setForm(toForm(s));
      } catch (e) {
        // A subsidiary outside the caller's scope answers 404, never 403 — the
        // project-wide rule, so this covers "gone" and "never yours" alike.
        if (e instanceof ApiError && e.status === 404) setNotFound(true);
        else {
          // Not just a toast: without this the render falls back to the
          // loading branch and an expired session looks like a spinner that
          // never resolves. The page has to say what happened.
          setLoadError(e ?? new Error("unknown"));
          showErrorToast(errWords(e));
        }
      } finally {
        setLoading(false);
      }
    },
    [id, errWords],
  );

  useEffect(() => {
    // Reset per-id, not just on first mount. Without this a nav from a bad id
    // to a good one keeps the not-found screen, and panel→panel renders the
    // previous subsidiary as the new one until the fetch lands. Latent today —
    // no in-app link does either — but this is the repo's first dynamic route
    // and the next one will be copied from it.
    setNotFound(false);
    setLoadError(null);
    setLoading(true);
    api
      .me()
      .then(setUser)
      .catch((e) => showErrorToast(errWords(e)));
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const dirty =
    !!form && !!subsidiary && JSON.stringify(form) !== JSON.stringify(toForm(subsidiary));

  async function handleSave() {
    if (!form || !subsidiary) return;
    if (form.legalName.trim().length < 2) {
      toast.error(t("fields.legalNameMissing"));
      return;
    }
    // Same reason as the register dialog: the geography decides which factor set
    // FUTURE records here resolve against, so it is confirmed rather than saved
    // silently (`functional_requirements.md` §3.3).
    if (subsidiary.geographyCode !== form.geographyCode) {
      setGeoConfirm({ from: subsidiary.geographyCode, to: form.geographyCode });
      return;
    }
    await persist();
  }

  async function persist() {
    if (!form) return;
    setSaving(true);
    try {
      await api.updateSubsidiary(id, {
        legalName: form.legalName.trim(),
        tradingName: orNull(form.tradingName),
        location: orNull(form.location),
        geographyCode: form.geographyCode,
        sector: orNull(form.sector),
        businessArea: orNull(form.businessArea),
        reportingStatus: form.reportingStatus,
        designatedPerson: orNull(form.designatedPerson),
        contactEmail: orNull(form.contactEmail),
        contactPhone: orNull(form.contactPhone),
      });
      // The register page's exact wording — the same event, so the same words.
      toast.success(t("detail.saved"));
      setGeoConfirm(null);
      await load(true);
    } catch (e) {
      showErrorToast(errWords(e));
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    if (subsidiary) setForm(toForm(subsidiary));
    setGeoConfirm(null);
  }

  if (notFound) {
    return (
      <div className="min-h-screen bg-background">
        <Sidebar />
        <main className="pl-[280px] transition-all duration-300">
          <div className="space-y-4 p-6">
            <h1 className="text-2xl font-semibold">{t("detail.notFoundTitle")}</h1>
            <p className="text-sm text-muted-foreground">
              {t("detail.notFoundBody")}
            </p>
            <Button variant="outline" onClick={() => router.push("/subsidiaries")}>
              <ArrowLeft className="h-4 w-4" /> {t("detail.backToList")}
            </Button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className="pl-[280px] transition-all duration-300">
        <div className="space-y-6 p-6">
          <div className="flex items-start justify-between">
            <div className="space-y-1">
              <Link
                href="/subsidiaries"
                className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="h-4 w-4" /> {t("detail.back")}
              </Link>
              <h1 className="flex items-center gap-3 text-2xl font-semibold text-foreground">
                {subsidiary ? (
                  <CompanyLogo
                    subsidiaryId={subsidiary.id}
                    shortName={subsidiary.tradingName}
                    legalName={subsidiary.legalName}
                    canManage={canManage}
                    size={40}
                  />
                ) : (
                  <Building2 className="h-5 w-5 text-primary" />
                )}
                {loading ? tCommon("loading") : (subsidiary?.legalName ?? "")}
              </h1>
              {subsidiary && (
                <p className="text-sm text-muted-foreground">
                  {subsidiary.sector
                    ? t("detail.titleLine", { geography: geographyLabel(subsidiary.geographyCode, tGeography), sector: subsidiary.sector })
                    : geographyLabel(subsidiary.geographyCode, tGeography)}
                </p>
              )}
            </div>
            {subsidiary && (
              <Badge
                variant="outline"
                className={statusClass[subsidiary.reportingStatus]}
              >
                {tStatus(subsidiary.reportingStatus)}
              </Badge>
            )}
          </div>

          {!canManage && !loading && (
            <p className="rounded-lg border border-border bg-muted/60 p-3 text-sm text-muted-foreground">
              {t("detail.readOnly")}
            </p>
          )}

          {loadError ? (
            <div className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4">
              <p className="text-sm font-medium text-destructive">
                {t("detail.loadFailed")}
              </p>
              <p className="text-sm text-muted-foreground">{errWords(loadError).title}</p>
              <Button variant="outline" onClick={() => void load(true)}>
                {t("detail.tryAgain")}
              </Button>
            </div>
          ) : loading || !form || !subsidiary ? (
            <p className="text-sm text-muted-foreground">{t("detail.loading")}</p>
          ) : (
            <>
              <Card>
                <CardHeader>
                  <CardTitle>{t("detail.details")}</CardTitle>
                </CardHeader>
                <CardContent className="grid gap-4 md:grid-cols-2">
                  <Field label={t("fields.legalNameRequired")}>
                    <Input
                      aria-label={t("fields.legalName")}
                      value={form.legalName}
                      disabled={!canManage}
                      onChange={(e) => setForm({ ...form, legalName: e.target.value })}
                    />
                  </Field>
                  <Field label={t("fields.tradingName")}>
                    <Input
                      aria-label={t("fields.tradingName")}
                      value={form.tradingName}
                      disabled={!canManage}
                      onChange={(e) => setForm({ ...form, tradingName: e.target.value })}
                    />
                  </Field>
                  <Field label={t("fields.location")}>
                    <Input
                      aria-label={t("fields.location")}
                      value={form.location}
                      disabled={!canManage}
                      onChange={(e) => setForm({ ...form, location: e.target.value })}
                    />
                  </Field>
                  {/* Labelled "Reporting geography", not "Geography": the
                      locations panel below has its own `Geography *`, and a
                      label-scoped selector matching both would be ambiguous. */}
                  <Field label={t("fields.reportingGeography")}>
                    {/* A sector group's is its parent's (D10): shown, never changed. */}
                    <Select
                      value={form.geographyCode}
                      disabled={!canManage || subsidiary.nodeType === "sector_group"}
                      onValueChange={(v) => setForm({ ...form, geographyCode: v })}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {/* An existing company: priced geographies, and
                            the one it already holds (D10). */}
                        {pricedGeographies.choices(subsidiary.geographyCode).map((code) => (
                          <SelectItem key={code} value={code}>
                            {geographyLabel(code, tGeography)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label={t("fields.sector")}>
                    <Input
                      aria-label={t("fields.sector")}
                      value={form.sector}
                      disabled={!canManage}
                      onChange={(e) => setForm({ ...form, sector: e.target.value })}
                    />
                  </Field>
                  {/* Neither of these has ever had a UI, despite round-tripping
                      through the API since WP1. */}
                  <Field label={t("fields.businessArea")}>
                    <Input
                      aria-label={t("fields.businessArea")}
                      value={form.businessArea}
                      disabled={!canManage}
                      onChange={(e) => setForm({ ...form, businessArea: e.target.value })}
                    />
                  </Field>
                  <Field label={t("fields.reportingStatus")}>
                    <Select
                      value={form.reportingStatus}
                      disabled={!canManage}
                      onValueChange={(v) =>
                        setForm({ ...form, reportingStatus: v as Form["reportingStatus"] })
                      }
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WRITABLE_SUBSIDIARY_STATUSES.map((s) => (
                          <SelectItem key={s} value={s}>
                            {tStatus(s)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label={t("fields.scopes")}>
                    <p className="pt-2 text-sm text-muted-foreground">
                      {subsidiary.includedScopes.join(", ")}
                    </p>
                  </Field>
                </CardContent>
              </Card>

              {/* Its place in the group tree (inc26-group-tree). */}
              <GroupTreeCard subsidiary={subsidiary} canManage={canManage} onSaved={() => load(true)} />

              {/* Its network gas composition per year (calc-engine-v2-1-conformance). */}
              <GasCompositionCard subsidiaryId={subsidiary.id} role={user?.role} />

              <Card>
                <CardHeader>
                  <CardTitle>{t("detail.contact")}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    {t.rich("detail.contactHint", { strong: (chunks) => <strong>{chunks}</strong> })}
                  </p>
                  <div className="grid gap-4 md:grid-cols-3">
                    <Field label={t("detail.person")}>
                      <Input
                        aria-label={t("detail.person")}
                        value={form.designatedPerson}
                        disabled={!canManage}
                        placeholder={t("detail.personPlaceholder")}
                        onChange={(e) =>
                          setForm({ ...form, designatedPerson: e.target.value })
                        }
                      />
                    </Field>
                    <Field label={t("detail.email")}>
                      <Input
                        aria-label={t("detail.email")}
                        type="email"
                        value={form.contactEmail}
                        disabled={!canManage}
                        placeholder={t("detail.emailPlaceholder")}
                        onChange={(e) =>
                          setForm({ ...form, contactEmail: e.target.value })
                        }
                      />
                    </Field>
                    <Field label={t("detail.phone")}>
                      <Input
                        aria-label={t("detail.phone")}
                        value={form.contactPhone}
                        disabled={!canManage}
                        placeholder={t("detail.phonePlaceholder")}
                        onChange={(e) =>
                          setForm({ ...form, contactPhone: e.target.value })
                        }
                      />
                    </Field>
                  </div>
                </CardContent>
              </Card>

              {canManage && (
                <div className="flex items-center gap-3">
                  <Button onClick={handleSave} disabled={saving || !dirty}>
                    {saving ? tCommon("saving") : t("detail.save")}
                  </Button>
                  {/* A page has no Cancel-to-close, so discarding is explicit.
                      The register dialog's Cancel was the only way to prove a
                      declined edit never reached the server. */}
                  <Button
                    variant="outline"
                    onClick={discard}
                    disabled={saving || !dirty}
                  >
                    {t("detail.discard")}
                  </Button>
                  {dirty && (
                    <span className="text-xs text-muted-foreground">
                      {t("detail.unsaved")}
                    </span>
                  )}
                </div>
              )}

              <Card>
                <CardHeader className="flex flex-row items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    <MapPin className="h-4 w-4 text-primary" />
                    {t("detail.locations")}
                  </CardTitle>
                  <Button variant="outline" size="sm" onClick={() => setLocksOpen(true)}>
                    <Lock className="h-4 w-4" /> {t("detail.periods")}
                  </Button>
                </CardHeader>
                <CardContent>
                  <LocationsPanel
                    subsidiary={subsidiary}
                    locations={locations}
                    canManage={canManageLocations}
                    onChanged={() => load(false)}
                  />
                </CardContent>
              </Card>

              <CompanyBoundaryCard subsidiary={subsidiary} role={user?.role} />

              {can(user?.role, "users.list") && <CompanyUsersCard subsidiaryId={subsidiary.id} />}

              {summary && <DependentsCard summary={summary} />}
            </>
          )}
        </div>
      </main>

      <PeriodLocksDrawer
        subsidiary={locksOpen ? subsidiary : null}
        canManage={canLockPeriods}
        onClose={() => {
          setLocksOpen(false);
          void load(false);
        }}
      />

      <AlertDialog
        open={!!geoConfirm}
        onOpenChange={(open) => !open && setGeoConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("geographyChange.title", { from: geoConfirm?.from ?? "", to: geoConfirm?.to ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("geographyChange.body")}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="rounded-lg bg-muted/60 p-3 text-sm text-muted-foreground">
            {t("geographyChange.subsidiaryNote")}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={persist}>{t("geographyChange.continue")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * What is under this subsidiary, and — when it cannot be deleted — why.
 *
 * The sentences come from the API, composed by the same function that writes
 * the 409. Restating them here would have been the drift the shared counter was
 * extracted to prevent, one level up.
 */
function DependentsCard({ summary }: { summary: SubsidiarySummaryDTO }) {
  const t = useTranslations("subsidiaries");
  const locale = useLocale();
  const rows: [string, number][] = [
    [t("dependents.locations"), summary.locations],
    // Matches the API's own refusal sentence. `terminalRecords` counts
    // everything that can never be deleted, and voided rows are in it — a
    // label naming only two of the three states put a mislabelled count
    // directly above a blocker sentence naming all three.
    [t("dependents.terminalRecords"), summary.terminalRecords],
    [t("dependents.reviewRecords"), summary.reviewRecords],
    [t("dependents.openRecords"), summary.openRecords],
    [t("dependents.periodLocks"), summary.periodLocks],
    [t("dependents.targets"), summary.targets],
    [t("dependents.denominators"), summary.denominators],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("dependents.title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-x-6 gap-y-2 md:grid-cols-2">
          {rows.map(([label, n]) => (
            <div key={label} className="flex justify-between border-b border-border/60 py-1">
              <dt className="text-sm text-muted-foreground">{label}</dt>
              <dd className="font-mono text-sm">{formatNumber(n, locale)}</dd>
            </div>
          ))}
        </dl>
        {summary.hasBlockingDependents ? (
          <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
            <p className="flex items-center gap-2 text-sm font-medium text-amber-700">
              <ShieldAlert className="h-4 w-4" />
              {t("dependents.blocked")}
            </p>
            <ul className="list-inside list-disc space-y-1 text-sm text-muted-foreground">
              {blockerLines(summary, { t, locale }).map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {deletableNote({ t, locale })}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      {children}
    </div>
  );
}
