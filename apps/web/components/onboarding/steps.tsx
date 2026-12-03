import { rememberedContextFor, useAuthStore, useReportingContextStore } from "@/lib/store";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";

import { Input } from "@/components/ui/input";
import { LOGO_ACCEPT } from "@/lib/company-logo-view";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { CompanyFields } from "@/components/subsidiaries/company-fields";
import { CompanyLogo } from "@/components/subsidiaries/company-logo";
import { LocationsPanel } from "@/components/subsidiaries/locations-panel";
import { BoundaryTable, type BoundaryTableHandle } from "@/components/inventory-boundary/boundary-table";
import { InviteDialog } from "@/components/users/invite-dialog";
import { companyCreateBody, EMPTY_COMPANY_FORM, parentCompanyChoices, sectorChoices, type CompanyFormValues } from "@/lib/company-form";
import { tableCompanies } from "@/lib/boundary-table";

import { CentralReporterDialog } from "@/components/users/central-reporter-dialog";
import { ReportingContextBar, ReportingContextInvalid } from "@/components/reporting-context/reporting-context-bar";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";

import {
  approachWrite,
  companiesOf,
  organisationAction,
  type RootRefusal,
  derivedAffiliated,
  rootOf,
  sectorGroupsOf,
  unusedSuggestions,
  type SectorGroupSuggestion,
} from "@/lib/onboarding-view";

import { usePricedGeographies } from "@/lib/use-priced-geographies";
import { boundaryCalls } from "@/lib/use-boundary-calls";
import { useReportingContext } from "@/lib/use-reporting-context";
import { assignableCompanies, invitableRoles } from "@/lib/users-view";
import { assignedReporters } from "@/lib/central-reporter-assignment-view";
import { everyUser } from "@/lib/every-user";
import {
  CONSOLIDATION_APPROACHES,
  DEFAULT_REPORTING_YEAR,
  can,
  UPCOMING_CONSOLIDATION_APPROACHES,
  type ConsolidationApproach,
  type CreateSubsidiaryInput,
  type FactorCoverageEntry,
  type LocationDTO,
  type InventoryBoundaryVersionDTO,
  type Locale,
  type SubsidiaryDTO,
  type UserSummaryDTO,
} from "@/lib/types";

/**
 * The setup wizard's steps (inc26-central-reporter-onboarding, INC-2.6 §7.1;
 * design D10): each a view over endpoints that already exist. A step reads
 * what is stored when it opens and writes nothing unless the masterkey adds
 * or changes something (C8). `onNext` moves on; a step that must be passed
 * first (the holding) calls it only once passed.
 */

export interface StepProps {
  nodes: SubsidiaryDTO[];
  reload: () => Promise<SubsidiaryDTO[]>;
  onNext: () => void;
  footer: (next: { label?: string; onClick: () => void; busy?: boolean; disabled?: boolean }) => React.ReactNode;
  /** Step 1's answer to "Do you have affiliated companies?", held by the wizard (never stored, design D4). */
  affiliated: "yes" | "no" | null;
  setAffiliated: (answer: "yes" | "no") => void;
}

// --- Step 1: the organisation ---------------------------------------------------------

export function OrganisationStep({ nodes, reload, onNext, footer, affiliated, setAffiliated }: StepProps) {
  const t = useTranslations("onboarding");
  const showError = useErrorToast();
  const pricedGeos = usePricedGeographies();
  const root = rootOf(nodes);
  // Yes once a company other than the root exists, and No is then not offered (design D4).
  const derived = derivedAffiliated(nodes);
  const answer = derived ?? affiliated;
  const [edits, setEdits] = useState<Partial<CompanyFormValues>>({});
  const options = sectorChoices(nodes, (key) => t(`sectorGroups.suggestions.${key}`));
  const labels = new Set(options.map((option) => option.label));
  if (root?.sector) labels.add(root.sector);
  const sectors = Array.from(labels, (label) => ({ label, value: label, groupId: null }));
  const geographies = pricedGeos.choices(root?.geographyCode);
  const form = {
    ...EMPTY_COMPANY_FORM,
    legalName: root?.legalName ?? "",
    tradingName: root?.tradingName ?? "",
    sector: root?.sector ?? "",
    geographyCode: root?.geographyCode || (geographies.length === 1 ? geographies[0]! : ""),
    naceCode: root?.naceCode ?? "",
    ...edits,
  };
  const [missing, setMissing] = useState<RootRefusal | "affiliated" | null>(null);
  const [busy, setBusy] = useState(false);
  // Chosen with the names when the organisation has no company yet; set on
  // the company it creates (review P3).
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const tSubsidiaries = useTranslations("subsidiaries");
  async function next() {
    const action = organisationAction(root, form, geographies);
    if (action.kind === "invalid") return setMissing(action.missing);
    if (!answer) return setMissing("affiliated");
    setBusy(true);
    try {
      if (action.kind === "create") {
        // C11: the organisation's own company, its root, with both names.
        const body: CreateSubsidiaryInput = {
          ...action.fields,
          nodeType: "holding",
          locations: [],
        };
        const created = await api.createSubsidiary(body);
        // The company exists whatever the logo's answer: a refused logo is
        // said, and can be set again on this step.
        if (logoFile) await api.uploadSubsidiaryLogo(created.id, logoFile).catch(showError);
      } else if (action.kind === "update") {
        await api.updateSubsidiary(action.id, action.changes);
      }
      await reload();
      onNext();
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("organisation.description")}</p>
      <CompanyFields
        rootCompany
        form={form}
        sectors={sectors}
        parents={[]}
        geographyChoices={() => geographies}
        geographyFailed={pricedGeos.failed}
        idPrefix="onboarding"
        onChange={(nextForm) => {
          // Keep only user edits so delayed coverage can still supply the default.
          const changed = (Object.keys(nextForm) as (keyof CompanyFormValues)[]).find((key) => nextForm[key] !== form[key]);
          if (changed) setEdits((previous) => ({ ...previous, [changed]: nextForm[changed] }));
          setMissing(null);
        }}
      />
      <div className="space-y-2">
        <Label>{t("organisation.logo")}</Label>
        {root ? (
          <CompanyLogo subsidiaryId={root.id} shortName={root.tradingName} legalName={root.legalName} canManage />
        ) : (
          <>
            <Input
              type="file"
              accept={LOGO_ACCEPT}
              onChange={(e) => setLogoFile(e.target.files?.[0] ?? null)}
              data-testid="onboarding-logo-input"
            />
            <p className="text-xs text-muted-foreground">{logoFile ? logoFile.name : tSubsidiaries("logo.hint")}</p>
          </>
        )}
      </div>
      <div className="space-y-2" data-testid="onboarding-affiliated">
        <p className="text-sm font-medium">{t("organisation.affiliated")}</p>
        <RadioGroup
          value={answer ?? ""}
          onValueChange={(v) => {
            setAffiliated(v as "yes" | "no");
            setMissing(null);
          }}
          className="flex gap-4"
        >
          {derived === null && (
            <label className="flex items-center gap-2 text-sm">
              <RadioGroupItem value="no" aria-label={t("organisation.no")} />
              {t("organisation.no")}
            </label>
          )}
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="yes" aria-label={t("organisation.yes")} disabled={derived !== null} />
            {t("organisation.yes")}
          </label>
        </RadioGroup>
        {derived !== null && <p className="text-xs text-muted-foreground">{t("organisation.affiliatedFixed")}</p>}
      </div>
      {missing && (
        <p className="text-xs text-destructive" data-testid="onboarding-organisation-missing">
          {missing === "affiliated" ? t("organisation.affiliatedMissing") : tSubsidiaries(`form.${missing}`)}
        </p>
      )}
      {footer({ onClick: next, busy })}
    </div>
  );
}

// --- Step 2: the consolidation approach --------------------------------------------

export function ApproachStep({ onNext, footer }: StepProps) {
  const t = useTranslations("onboarding");
  const showError = useErrorToast();
  const [stored, setStored] = useState<ConsolidationApproach | null>(null);
  const [chosen, setChosen] = useState<ConsolidationApproach | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.getOrganisation().then((o) => {
      setStored(o.consolidationApproach);
      setChosen(o.consolidationApproach);
    }, showError);
  }, [showError]);

  async function next() {
    if (!stored || !chosen) return;
    const write = approachWrite(stored, chosen);
    setBusy(true);
    try {
      if (write) await api.setConsolidationApproach({ consolidationApproach: write });
      onNext();
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("approach.description")}</p>
      <RadioGroup value={chosen ?? undefined} onValueChange={(v) => setChosen(v as ConsolidationApproach)} data-testid="onboarding-approach">
        {CONSOLIDATION_APPROACHES.map((a) => (
          <label key={a} className="flex items-center gap-2 text-sm">
            <RadioGroupItem value={a} id={`approach-${a}`} />
            {t(`approach.options.${a}`)}
          </label>
        ))}
        {UPCOMING_CONSOLIDATION_APPROACHES.map((a) => (
          <label key={a} className="flex items-center gap-2 text-sm text-muted-foreground">
            <RadioGroupItem value={a} id={`approach-${a}`} disabled />
            {t(`approach.options.${a}`)} · {t("approach.comingSoon")}
          </label>
        ))}
      </RadioGroup>
      {footer({ onClick: next, busy, disabled: chosen === null })}
    </div>
  );
}

// --- Step 3: sector groups -----------------------------------------------------------

export function SectorGroupsStep({ nodes, reload, onNext, footer }: StepProps) {
  const t = useTranslations("onboarding");
  const locale = useLocale();
  const showError = useErrorToast();
  const root = rootOf(nodes);
  const groups = sectorGroupsOf(nodes);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const suggestion = (key: SectorGroupSuggestion) => t(`sectorGroups.suggestions.${key}`);

  async function add(groupName: string) {
    if (!root || groupName.trim().length < 2) return;
    setBusy(true);
    try {
      await api.createSubsidiary({ legalName: groupName.trim(), nodeType: "sector_group", parentId: root.id, locations: [] });
      setName("");
      await reload();
      toast.success(t("sectorGroups.created"));
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("sectorGroups.description")}</p>
      <div className="flex flex-wrap gap-2" data-testid="onboarding-sector-suggestions">
        {unusedSuggestions(nodes, suggestion, locale).map((key) => (
          <Button key={key} variant="outline" size="sm" disabled={busy} onClick={() => void add(suggestion(key))}>
            <Plus className="mr-1 h-3 w-3" />
            {suggestion(key)}
          </Button>
        ))}
      </div>
      <div className="flex gap-2">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("sectorGroups.nameLabel")}
          aria-label={t("sectorGroups.nameLabel")}
          data-testid="onboarding-sector-name"
        />
        <Button disabled={busy || name.trim().length < 2} onClick={() => void add(name)}>
          {t("sectorGroups.add")}
        </Button>
      </div>
      <NodeList title={t("sectorGroups.list")} empty={t("sectorGroups.none")} names={groups.map((g) => g.legalName)} testId="onboarding-sector-list" />
      {footer({ onClick: onNext })}
    </div>
  );
}

// --- Step 4: companies ----------------------------------------------------------------

export function CompaniesStep({ nodes, reload, onNext, footer, affiliated }: StepProps) {
  const t = useTranslations("onboarding");
  const tSubsidiaries = useTranslations("subsidiaries");
  const showError = useErrorToast();
  const pricedGeos = usePricedGeographies();
  const root = rootOf(nodes);
  // No: the organisation's own company's locations alone (Phase 3, item 06).
  const withCompanies = (derivedAffiliated(nodes) ?? affiliated) === "yes";
  const parents = parentCompanyChoices(nodes, true);
  const sectors = sectorChoices(nodes, (key) => t(`sectorGroups.suggestions.${key}`));
  const [form, setForm] = useState<CompanyFormValues>({ ...EMPTY_COMPANY_FORM });
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [locations, setLocations] = useState<LocationDTO[]>([]);
  const [busy, setBusy] = useState(false);
  const loadLocations = useCallback(async () => setLocations(await api.listLocations()), []);
  useEffect(() => {
    loadLocations().catch(showError);
  }, [loadLocations, showError]);
  useEffect(() => {
    setForm((f) => ({
      ...f,
      parentId: f.parentId || root?.id || "",
      geographyCode: f.geographyCode || (pricedGeos.priced ? pricedGeos.defaultFor(root?.geographyCode) : ""),
    }));
    // `priced` only: the hook answers a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root?.id, root?.geographyCode, pricedGeos.priced]);

  async function add() {
    const made = companyCreateBody(form, nodes, sectors);
    if (made.refusal) return void toast.error(tSubsidiaries(`form.${made.refusal}`));
    setBusy(true);
    try {
      const created = await api.createSubsidiary(made.body);
      if (logoFile) await api.uploadSubsidiaryLogo(created.id, logoFile).catch(showError);
      setForm({ ...EMPTY_COMPANY_FORM, parentId: root?.id ?? "", geographyCode: form.geographyCode });
      setLogoFile(null);
      await reload();
      toast.success(t("companies.created"));
    } catch (e) {
      // "This company is already registered: <name>" among them (`errors` catalogue).
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  const cards = [...(root ? [root] : []), ...(withCompanies ? companiesOf(nodes) : [])];
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{withCompanies ? t("companies.descriptionYes") : t("companies.descriptionNo")}</p>
      {withCompanies && (
        <div className="space-y-4 rounded-md border p-3" data-testid="onboarding-company-form">
          <CompanyFields
            form={form}
            onChange={setForm}
            sectors={sectors}
            parents={parents}
            geographyChoices={(preferred) => pricedGeos.choices(undefined, preferred)}
            geographyFailed={pricedGeos.failed}
            logoFile={logoFile}
            onLogoFile={setLogoFile}
            idPrefix="onboarding-company"
          />
          <Button disabled={busy} onClick={() => void add()} data-testid="onboarding-company-add">
            {t("companies.add")}
          </Button>
        </div>
      )}
      <div className="space-y-3" data-testid="onboarding-company-list">
        {cards.map((c) => (
          <div key={c.id} className="rounded-md border p-3" data-testid="onboarding-company-card">
            <p className="text-sm font-medium">{c.id === root?.id ? `${t("companies.rootCard")} · ${c.legalName}` : c.legalName}</p>
            <LocationsPanel
              subsidiary={c}
              locations={locations.filter((l) => l.subsidiaryId === c.id)}
              canManage
              onChanged={() => loadLocations().catch(showError)}
            />
          </div>
        ))}
      </div>
      {footer({ onClick: onNext })}
    </div>
  );
}

// --- Step 5: inventory boundaries ---------------------------------------------------------

export function BoundariesStep(props: StepProps) {
  // The reporting context reads the URL (`useSearchParams`), which Next wants under Suspense.
  return (
    <Suspense fallback={null}>
      <BoundariesInYear {...props} />
    </Suspense>
  );
}

/**
 * Step 4 (Phase 3, Bug Report v5 item 17): the inventory boundary table of the
 * selected year, one row per company that holds records. Opening it writes
 * nothing; going on saves the changed rows and shows the one summary line —
 * and the next "Next" goes on. Nothing is refused.
 */
function BoundariesInYear({ nodes, onNext, footer }: StepProps) {
  const locale = useLocale();
  const showError = useErrorToast();
  const contextView = useReportingContext();
  const year = contextView.status === "ready" ? contextView.context.year : null;
  const companies = useMemo(() => tableCompanies(nodes, locale), [nodes, locale]);
  const [version, setVersion] = useState<InventoryBoundaryVersionDTO | null>(null);
  const [coverage, setCoverage] = useState<FactorCoverageEntry[] | null>(null);
  const [loadedFor, setLoadedFor] = useState<number | null>(null);
  const [summarised, setSummarised] = useState(false);
  const [busy, setBusy] = useState(false);
  const table = useRef<BoundaryTableHandle>(null);
  // Each load is numbered: an answer for a year the bar has left is dropped.
  const loadSeq = useRef(0);
  // A save's answer too: a version of another year than the one shown is
  // never taken (review P1 — the next save would write into it).
  const shownYear = useRef(year);
  shownYear.current = year;
  const written = (v: InventoryBoundaryVersionDTO) => {
    if (v.reportingYear === shownYear.current) setVersion(v);
  };
  const load = useCallback(async () => {
    if (year === null) return;
    const seq = ++loadSeq.current;
    setLoadedFor(null);
    setSummarised(false);
    const [newest, cov] = await Promise.all([
      boundaryCalls.listYear(year).then((list) => (list[0] ? boundaryCalls.open(list[0].id) : null)),
      api.factorCoverage(),
    ]);
    if (seq !== loadSeq.current) return;
    setVersion(newest);
    setCoverage(cov.entries);
    setLoadedFor(year);
  }, [year]);
  useEffect(() => {
    load().catch(showError);
  }, [load, showError]);

  async function next() {
    // The summary stands for what is saved: a tick changed after it is saved
    // (and summarised again) before the wizard goes on (review P1).
    if (summarised && !table.current?.pending()) return onNext();
    setBusy(true);
    // The summary stands for the year it was saved in: a save answered after
    // the bar has moved to another year summarises nothing there (review P2).
    const savedYear = year;
    try {
      const line = await table.current?.save();
      if (line !== null && line !== undefined && shownYear.current === savedYear) setSummarised(true);
    } finally {
      setBusy(false);
    }
  }

  if (contextView.status === "invalid") {
    return <ReportingContextInvalid invalid={contextView.invalid} onReset={contextView.reset} />;
  }
  if (year === null) return null;
  return (
    <div className="space-y-4">
      <ReportingContextBar context={contextView.context} subsidiaries={null} onSelect={contextView.select} fields={["year"]} />
      {loadedFor === year && coverage !== null && (
        <BoundaryTable
          ref={table}
          year={year}
          companies={companies}
          version={version}
          coverage={coverage}
          mayWrite={() => true}
          mayOpenVersion
          onWritten={written}
        />
      )}
      {footer({ onClick: () => void next(), busy, disabled: loadedFor !== year })}
    </div>
  );
}

// --- Steps 6 and 7: people -------------------------------------------------------------------

/**
 * Step 6 (Phase 3, Bug Report v5 items 02 and 07): invitations of any role the
 * masterkey may assign, through the users screen's own dialog and rules, and
 * every account of the organisation with its role and companies.
 */
export function UsersStep({ nodes, onNext, footer }: StepProps) {
  const t = useTranslations("onboarding");
  const tUsers = useTranslations("users");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const user = useAuthStore((s) => s.user);
  const names = useMemo(() => new Map(nodes.map((n) => [n.id, n.legalName])), [nodes]);
  const assignable = useMemo(() => assignableCompanies(user, nodes), [user, nodes]);
  const [accounts, setAccounts] = useState<UserSummaryDTO[] | null>(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => setAccounts(await everyUser()), []);
  useEffect(() => {
    load().catch(showError);
  }, [load, showError]);

  const others = (accounts ?? []).filter((a) => a.id !== user?.id);
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("users.description")}</p>
      <Button variant="outline" className="gap-2" onClick={() => setOpen(true)} data-testid="onboarding-invite">
        <Plus className="h-4 w-4" />
        {t("users.invite")}
      </Button>
      <div className="space-y-1" data-testid="onboarding-accounts">
        <p className="text-xs font-medium">{t("users.list")}</p>
        {accounts !== null && others.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("users.none")}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {others.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-2 p-2 text-sm" data-testid="onboarding-account">
                <span className="min-w-0">
                  <span className="block truncate">{a.fullName} · {a.email}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {a.access.length === 0
                      ? (a.role === "masterkey" || a.role === "auditor" ? t("users.wholeOrganisation") : "—")
                      : t("users.companies", { names: a.access.map((g) => names.get(g.subsidiaryId) ?? "—").join(", ") })}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {tUsers(`roles.${a.role}`)} · {tUsers(`status.${a.status}`)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <InviteDialog
        open={open}
        onOpenChange={setOpen}
        reader={user}
        roles={invitableRoles(user)}
        assignable={assignable}
        names={names}
        defaultLanguage={locale}
        knownIds={new Set((accounts ?? []).map((a) => a.id))}
        onInvited={(created, outcome, role) => {
          if (outcome === "added") toast.success(tUsers("added", { email: created.email, role: tUsers(`roles.${role}`) }));
          else if (created.invitation?.status === "sent") toast.success(tUsers("invited", { email: created.email }));
          else toast.warning(tUsers("invitedNotDelivered", { email: created.email }));
          load().catch(showError);
        }}
      />
      {footer({ onClick: onNext })}
    </div>
  );
}

/**
 * Step 7 (phase3 design D8; spec `organisation-onboarding` "Step seven assigns
 * central reporters and may be skipped"): the central reporters already
 * assigned, and the users screen's own four-field assignment. Optional.
 */
export function CentralReporterStep({ nodes, onNext, footer }: StepProps) {
  const t = useTranslations("onboarding");
  const tUsers = useTranslations("users");
  const tCategory = useTranslations("categories");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const user = useAuthStore((s) => s.user);
  const remembered = useReportingContextStore((s) => s.remembered);
  const year = rememberedContextFor(remembered, user?.id)?.year ?? DEFAULT_REPORTING_YEAR;
  const [users, setUsers] = useState<UserSummaryDTO[] | null>(null);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<UserSummaryDTO | null>(null);
  const names = useMemo(() => new Map(nodes.map((n) => [n.id, n.legalName])), [nodes]);
  const load = useCallback(async () => setUsers(await everyUser()), []);
  useEffect(() => {
    load().catch(showError);
  }, [load, showError]);

  const reporters = assignedReporters(users ?? [], locale);
  const mayAssign = can(user?.role, "central_reporter.grant");
  const list = new Intl.ListFormat(locale, { style: "short", type: "conjunction" });
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("centralReporter.description")}</p>
      {mayAssign && (
        <Button
          variant="outline"
          className="gap-2"
          onClick={() => {
            setTarget(null);
            setOpen(true);
          }}
          data-testid="onboarding-assign-reporter"
        >
          <Plus className="h-4 w-4" />
          {t("centralReporter.assign")}
        </Button>
      )}
      <div className="space-y-1" data-testid="onboarding-reporter-list">
        <p className="text-xs font-medium">{tUsers("grantDialog.assignedHeading")}</p>
        {users !== null && reporters.length === 0 ? (
          <p className="text-sm text-muted-foreground">{tUsers("grantDialog.assignedNone")}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {reporters.map((r) => (
              <li key={r.user.id} className="flex items-center justify-between gap-2 p-2 text-sm" data-testid="onboarding-reporter">
                <span className="min-w-0">
                  <span className="block truncate">
                    {r.user.fullName} · {tUsers(`roles.${r.role}`)}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {list.format(r.categories.map((c) => tCategory(c)))} · {r.subsidiaryIds.map((id) => names.get(id) ?? "—").join(", ")}
                  </span>
                </span>
                {mayAssign && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setTarget(r.user);
                      setOpen(true);
                    }}
                  >
                    {t("centralReporter.edit")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      {mayAssign && (
        <CentralReporterDialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setTarget(null);
          }}
          person={target}
          companies={nodes}
          names={names}
          year={year}
          onSaved={() => load().catch(showError)}
        />
      )}
      {footer({ label: t("skip"), onClick: onNext })}
    </div>
  );
}

function NodeList({ title, empty, names, testId }: { title: string; empty: string; names: string[]; testId: string }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      {names.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="list-inside list-disc text-sm">
          {names.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
