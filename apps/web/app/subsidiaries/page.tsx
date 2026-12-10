"use client";

import { sectorLabel } from "@/lib/vocabulary";
import { useLocale, useTranslations } from "use-intl";
import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Sidebar } from "@/components/dashboard/sidebar";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import Link from "next/link";
import { ArrowLeftRight, Building2, CheckCircle2, ChevronRight, Clock, Globe, List, Network, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { useAuthStore, useReportingContextStore } from "@/lib/store";
import { mayCreateOrganisation, maySwitchCompany, SELECT_COMPANY_PATH } from "@/lib/select-company-view";
import { mayBrowseTree } from "@/lib/company-tree-view";
import { CompanyTree } from "@/components/company-tree";
import { AddOrganisationDialog } from "@/components/company-selection/add-organisation-dialog";
import { can } from "@/lib/types";
import type { LocationDTO, SubsidiaryDTO } from "@/lib/types";
import { ConsolidationCard } from "@/components/subsidiaries/consolidation-card";
import { usePricedGeographies } from "@/lib/use-priced-geographies";
import { companyRegisterRows, filterBySector, registerSectors } from "@/lib/subsidiaries-view";
import {
  companyCreateBody,
  EMPTY_COMPANY_FORM,
  parentCompanyChoices,
  rootCompanyOf,
  sectorChoices,
  type CompanyFormValues,
} from "@/lib/company-form";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { CompanyFields } from "@/components/subsidiaries/company-fields";
import { useSignOut } from "@/lib/use-sign-out";

const statusClass: Record<string, string> = {
  active: "bg-emerald-500/15 text-emerald-600 border-emerald-500/30",
  pending: "bg-amber-500/15 text-amber-600 border-amber-500/30",
  inactive: "bg-red-500/15 text-red-600 border-red-500/30",
};

/** The filter's "every sector" value (a Select item needs a non-empty one). */
const ALL_SECTORS = "__all__";

/** Companies opens on the tree (phase3-round2 task 3.3); the register list stays one click away. */
type CompaniesView = "tree" | "list";

/**
 * Companies (phase3-round2 tasks 3.1-3.4): for a masterkey, an auditor and a
 * super_admin it opens on the company tree (`CompanyTree`: organisation,
 * companies and locations, with a side panel of the actions each node
 * offers), with a toggle to the register below; a masterkey also finds
 * "Add company" (a new independent organisation) here, as on the picker.
 * A standard user is shown the register only.
 *
 * The company register (Phase 3, Bug Report v5 item 10; design D9): the
 * reader's companies, one per row — never a sector group, whose name is the
 * sector of the companies beneath it — with legal name, short name, sector,
 * parent company, number of locations and status, filterable by sector. A row
 * opens the company's page. The tree, its placement rules and its roll-up are
 * unchanged underneath; only the list changed.
 */
export default function SubsidiariesPage() {
  const tRoles = useTranslations("users");
  const t = useTranslations("subsidiaries");
  const tStatus = useTranslations("subsidiaryStatus");
  const tOnboarding = useTranslations("onboarding");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const showError = useErrorToast();
  const router = useRouter();
  const signOut = useSignOut();
  const { user, setUser } = useAuthStore();
  const [subsidiaries, setSubsidiaries] = useState<SubsidiaryDTO[]>([]);
  const [locations, setLocations] = useState<LocationDTO[]>([]);
  const [locationsRead, setLocationsRead] = useState(false);
  const [loading, setLoading] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formNodes, setFormNodes] = useState<SubsidiaryDTO[]>([]);
  const [form, setForm] = useState<CompanyFormValues>(EMPTY_COMPANY_FORM);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [initialForm, setInitialForm] = useState(EMPTY_COMPANY_FORM);
  useDashboardDirtyForm(addOpen && (!!logoFile || JSON.stringify(initialForm) !== JSON.stringify(form)));
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [sector, setSector] = useState<string>(ALL_SECTORS);
  const [listVersion, setListVersion] = useState(0);
  // The exclusions note is read again at once after a delete, whatever the
  // list's own re-read answers — a deleted associate must not stay named.
  const [exclusionsVersion, setExclusionsVersion] = useState(0);
  const [view, setView] = useState<CompaniesView>("tree");
  const [treeVersion, setTreeVersion] = useState(0);
  const [addingOrganisation, setAddingOrganisation] = useState(false);
  // `?add=<company>` (the tree's "Add company" from another screen) opens the
  // create dialog under that company once the list is read; `?view=list` the register.
  const [pendingAdd, setPendingAdd] = useState<string | null>(null);
  const pricedGeos = usePricedGeographies();

  async function refresh() {
    setLoading(true);
    try {
      // Each read stands on its own: a failed locations read leaves the list
      // as read, and each row's location count reads "—" (unknown, not zero).
      const [list, locs] = await Promise.allSettled([api.listSubsidiaries(), api.listLocations(undefined, { includeRetired: true })]);
      if (list.status === "fulfilled") {
        setSubsidiaries(list.value);
        setListVersion((v) => v + 1);
      } else {
        showError(list.reason);
      }
      if (locs.status === "fulfilled") {
        setLocations(locs.value);
        setLocationsRead(true);
      } else {
        setLocationsRead(false);
        if (list.status === "fulfilled") showError(locs.reason);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    api.me().then(setUser).catch(showError);
    void refresh();
    const params = new URLSearchParams(window.location.search);
    if (params.get("view") === "list") setView("list");
    setPendingAdd(params.get("add"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = useMemo(() => companyRegisterRows(subsidiaries, locale as "en" | "tr"), [subsidiaries, locale]);
  const sectors = useMemo(() => registerSectors(rows, locale as "en" | "tr"), [rows, locale]);
  const shown = filterBySector(rows, sector === ALL_SECTORS ? "" : sector);

  const companies = rows.map((r) => r.node);
  const total = companies.length;
  const active = companies.filter((s) => s.reportingStatus === "active").length;
  const pending = companies.filter((s) => s.reportingStatus === "pending").length;
  const geographies = new Set(companies.map((s) => s.geographyCode)).size;

  // The API and RLS are the enforcement; these only decide what is offered.
  const canManage = can(user?.role, "company.write");
  // A super_admin creates child companies under its own (inc26-group-tree, D5).
  const canCreate = canManage || can(user?.role, "company.create_child");
  const parents = parentCompanyChoices(subsidiaries, canManage);
  // The tree is for a masterkey, an auditor and a super_admin; a standard user
  // (or the central reporter) keeps the register alone.
  const showsTree = mayBrowseTree(user);
  const shownView: CompaniesView = showsTree ? view : "list";
  const creator = mayCreateOrganisation(user);
  const sectorOptions = sectorChoices(formNodes, (key) => tOnboarding(`sectorGroups.suggestions.${key}`));
  const locCount = (subsidiaryId: string) => locations.filter((l) => l.subsidiaryId === subsidiaryId).length;

  // Coverage read after the dialog opened: its geography default, once known.
  useEffect(() => {
    if (!addOpen || form.geographyCode !== "" || pricedGeos.priced === null) return;
    const parent = formNodes.find((s) => s.id === form.parentId);
    setInitialForm(f => f.geographyCode === "" ? { ...f, geographyCode: pricedGeos.defaultFor(formNodes.find(s => s.id === f.parentId)?.geographyCode) } : f);
    setForm((f) => (f.geographyCode === "" ? { ...f, geographyCode: pricedGeos.defaultFor(parent?.geographyCode) } : f));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addOpen, pricedGeos.priced]);

  const addRequest = useRef(0);
  async function openAdd(parentId?: string | null) {
    const request = ++addRequest.current;
    const selection = useReportingContextStore.getState().membership;
    const current = () => request === addRequest.current && useReportingContextStore.getState().membership === selection;
    let nodes: SubsidiaryDTO[];
    try {
      nodes = await api.listSubsidiaries();
    } catch (error) {
      if (current()) companyWriteError(error);
      return;
    }
    if (!current()) return;
    setFormNodes(nodes);
    // The parent company is the tree's chosen company, else preset to the
    // organisation's root (a masterkey), or the first company a super_admin
    // may place a child company under.
    const root = rootCompanyOf(nodes);
    const choices = parentCompanyChoices(nodes, canManage);
    const group = nodes.find(n => n.id === parentId && n.nodeType === "sector_group");
    const chosen = parentId ? choices.find(p => p.id === (group?.parentId ?? parentId)) : undefined;
    if (parentId && !chosen) {
      toast.error(t("form.parentMissing"));
      return;
    }
    const preset = chosen ?? (root && choices.find((p) => p.id === root.id)) ?? choices[0];
    const initial = { ...EMPTY_COMPANY_FORM, ...(group && { sector: `group:${group.id}` }), parentId: preset?.id ?? "", geographyCode: pricedGeos.defaultFor(preset?.geographyCode) };
    setForm(initial);
    setInitialForm(initial);
    setLogoFile(null);
    setAddOpen(true);
  }

  useEffect(() => {
    if (pendingAdd === null || loading || !canCreate) return;
    setPendingAdd(null);
    openAdd(pendingAdd === "root" ? null : pendingAdd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAdd, loading, canCreate]);

  function companyWriteError(error: unknown) {
    showError(error);
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      setAddOpen(false);
      setTreeVersion(version => version + 1);
    }
  }

  async function handleSave() {
    const selection = useReportingContextStore.getState().membership;
    const current = () => useReportingContextStore.getState().membership === selection;
    const made = companyCreateBody(form, formNodes, sectorOptions);
    if (made.refusal) {
      toast.error(t(`form.${made.refusal}`));
      return;
    }
    setSaving(true);
    try {
      const created = await api.createSubsidiary(made.body);
      if (!current()) return;
      if (logoFile && canManage) {
        // The company exists whatever the logo's answer: a refused logo is
        // said, and can be set again on the company's page.
        await api.uploadSubsidiaryLogo(created.id, logoFile).catch(error => { if (current()) showError(error); });
        if (!current()) return;
      }
      toast.success(t("list.created"));
      setAddOpen(false);
      setTreeVersion((v) => v + 1);
      if (user?.role === 'super_admin') {
        const updated = await api.me();
        if (!current()) return;
        setUser(updated);
      }
      // Straight to its page: locations, its boundary and its accounts live there.
      router.push(`/subsidiaries/${created.id}`);
    } catch (e) {
      if (current()) companyWriteError(e);
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!deletingId) return;
    try {
      await api.deleteSubsidiary(deletingId);
      toast.success(t("list.deleted"));
      const gone = deletingId;
      setSubsidiaries((list) => list.filter((s) => s.id !== gone));
      setExclusionsVersion((v) => v + 1);
      setTreeVersion((v) => v + 1);
      await refresh();
    } catch (e) {
      showError(e);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <main className="pl-[280px] transition-all duration-300">
        <div className="space-y-6 p-6">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-2xl font-semibold text-foreground">{t("list.title")}</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {user
                  ? t("list.subtitleUser", { name: user.fullName ?? "", role: tRoles(`roles.${user.role}`) })
                  : t("list.subtitle")}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {maySwitchCompany(user) && (
                <Button asChild variant="outline" className="gap-2" data-testid="companies-switch-company">
                  <Link href={SELECT_COMPANY_PATH}>
                    <ArrowLeftRight className="h-4 w-4" />
                    {t("view.switchCompany")}
                  </Link>
                </Button>
              )}
              {creator && (
                <Button variant="outline" onClick={() => setAddingOrganisation(true)} className="gap-2" data-testid="companies-add-organisation">
                  <Building2 className="h-4 w-4" />
                  {t("view.addCompany")}
                </Button>
              )}
              {canCreate && (
                <Button onClick={() => openAdd()} className="gap-2" disabled={parents.length === 0}>
                  <Plus className="h-4 w-4" />
                  {t("list.add")}
                </Button>
              )}
              <SignOutButton onClick={() => void signOut()} />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
            <SummaryCard title={t("list.cards.total")} value={formatNumber(total, locale)} icon={<Building2 className="h-4 w-4 text-primary" />} hint={t("list.cards.totalHint")} />
            <SummaryCard title={t("list.cards.active")} value={formatNumber(active, locale)} icon={<CheckCircle2 className="h-4 w-4 text-primary" />} hint={t("list.cards.activeHint")} />
            <SummaryCard title={t("list.cards.pending")} value={formatNumber(pending, locale)} icon={<Clock className="h-4 w-4 text-primary" />} hint={t("list.cards.pendingHint")} />
            <SummaryCard title={t("list.cards.geographies")} value={formatNumber(geographies, locale)} icon={<Globe className="h-4 w-4 text-primary" />} hint={t("list.cards.geographiesHint")} />
          </div>

          <ConsolidationCard role={user?.role} refreshKey={listVersion + exclusionsVersion} />

          {showsTree && (
            <div className="inline-flex rounded-lg border bg-muted/40 p-1" role="group" aria-label={t("view.label")} data-testid="companies-view-toggle">
              {(["tree", "list"] as const).map((v) => {
                const Icon = v === "tree" ? Network : List;
                return (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setView(v)}
                    aria-pressed={shownView === v}
                    data-testid={`companies-view-${v}`}
                    className={
                      shownView === v
                        ? "flex items-center gap-1.5 rounded-md bg-background px-3 py-1.5 text-sm font-medium text-foreground shadow-sm"
                        : "flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
                    }
                  >
                    <Icon className="h-4 w-4" />
                    {t(`view.${v}`)}
                  </button>
                );
              })}
            </div>
          )}

          {shownView === "tree" && <CompanyTree onAddCompany={openAdd} key={treeVersion} />}

          {shownView === "list" && (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-4">
              <CardTitle className="text-base">{t("list.register")}</CardTitle>
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <span>{t("register.sectorFilter")}</span>
                <Select value={sector} onValueChange={setSector}>
                  <SelectTrigger className="h-8 w-48" aria-label={t("register.sectorFilter")} data-testid="register-sector-filter">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_SECTORS}>{t("register.allSectors")}</SelectItem>
                    {sectors.map((s) => (
                      <SelectItem key={s} value={s}>
                        {sectorLabel(s, tOnboarding("sectorGroups.suggestions.other"))}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </CardHeader>
            <CardContent>
              {loading ? (
                <p className="py-8 text-center text-sm text-muted-foreground">{tCommon("loading")}</p>
              ) : rows.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">{t("list.empty")}</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("list.columns.legalName")}</TableHead>
                      <TableHead>{t("register.shortName")}</TableHead>
                      <TableHead>{t("list.columns.sector")}</TableHead>
                      <TableHead>{t("register.parentCompany")}</TableHead>
                      <TableHead className="text-right">{t("register.locations")}</TableHead>
                      <TableHead>{t("list.columns.status")}</TableHead>
                      <TableHead className="w-10" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {shown.map(({ node: s, sector: rowSector, parent }) => (
                      <TableRow
                        key={s.id}
                        data-testid={`register-row-${s.id}`}
                        className="cursor-pointer"
                        onClick={() => router.push(`/subsidiaries/${s.id}`)}
                      >
                        <TableCell className="font-medium">
                          <span>{s.legalName}</span>
                          {s.control === "associate" && (
                            <Badge variant="outline" className="ml-2 border-amber-500/30 bg-amber-500/15 text-amber-700">
                              {t("tree.associateLabel")}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground">{s.tradingName ?? "—"}</TableCell>
                        <TableCell className="text-muted-foreground" data-testid="register-sector">{sectorLabel(rowSector, tOnboarding("sectorGroups.suggestions.other"))}</TableCell>
                        <TableCell className="text-muted-foreground" data-testid="register-parent">{parent?.legalName ?? "—"}</TableCell>
                        <TableCell className="text-right tabular-nums">{locationsRead ? formatNumber(locCount(s.id), locale) : "—"}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className={statusClass[s.reportingStatus]}>
                            {tStatus(s.reportingStatus)}
                          </Badge>
                        </TableCell>
                        <TableCell onClick={(e) => e.stopPropagation()}>
                          <div className="flex items-center">
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => router.push(`/subsidiaries/${s.id}`)}
                              aria-label={t("register.open", { name: s.legalName })}
                            >
                              <ChevronRight className="h-4 w-4 text-muted-foreground" />
                            </Button>
                            {canManage && (
                              <Button variant="ghost" size="icon" onClick={() => setDeletingId(s.id)} aria-label={t("list.delete")}>
                                <Trash2 className="h-4 w-4 text-muted-foreground" />
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
          )}
        </div>
      </main>

      {user && creator && <AddOrganisationDialog open={addingOrganisation} onOpenChange={setAddingOrganisation} userId={user.id} />}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("create.title")}</DialogTitle>
          </DialogHeader>
          <CompanyFields
            form={form}
            onChange={setForm}
            sectors={sectorOptions}
            parents={parentCompanyChoices(formNodes, canManage)}
            geographyChoices={(preferred) => pricedGeos.choices(undefined, preferred)}
            geographyFailed={pricedGeos.failed}
            logoFile={logoFile}
            // A logo is set by an account that may edit the company
            // (`company.write`): a super_admin creating a child company is
            // not offered one it could not save (review P2).
            onLogoFile={canManage ? setLogoFile : undefined}
            idPrefix="register-company"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={handleSave} disabled={saving}>
              {saving ? tCommon("saving") : t("create.submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deletingId} onOpenChange={() => setDeletingId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("list.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("list.deleteBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("list.deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SummaryCard({
  title,
  value,
  icon,
  hint,
}: {
  title: string;
  value: string;
  icon: React.ReactNode;
  hint: string;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle>
        {icon}
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value}</div>
        <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}
