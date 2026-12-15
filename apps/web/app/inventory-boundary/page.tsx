"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Sidebar } from "@/components/dashboard/sidebar";
import { BoundaryTable, type BoundaryTableHandle } from "@/components/inventory-boundary/boundary-table";
import { ReportingContextBar, ReportingContextInvalid } from "@/components/reporting-context/reporting-context-bar";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { companiesInView, viewedCompanyId } from "@/lib/select-company-view";
import { api } from "@/lib/api";
import { cellOffered, tableCompanies } from "@/lib/boundary-table";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { useSignOut } from "@/lib/use-sign-out";
import { useReportingContext } from "@/lib/use-reporting-context";
import { useAuthStore } from "@/lib/store";
import {
  can, declarationSelection, INVENTORY_CATEGORIES, INVENTORY_REASON_MAX_LENGTH,
  type BoundaryDeclarationDTO, type FactorCoverageDTO, type SubsidiaryDTO, type YearClosureExclusionGroup,
} from "@/lib/types";

export default function InventoryBoundaryPage() {
  return <Suspense fallback={null}><InventoryBoundaryScreen /></Suspense>;
}

function InventoryBoundaryScreen() {
  const t = useTranslations("boundary");
  const context = useReportingContext();
  const signOut = useSignOut();
  return <div className="min-h-screen bg-background"><Sidebar />
    <main className="min-w-0 p-4 md:pl-[296px]"><div className="space-y-6">
      <header className="flex items-center justify-between gap-4"><h1 className="text-2xl font-semibold">{t("title")}</h1><SignOutButton onClick={signOut} /></header>
      {context.status === "ready" ? <>
        <ReportingContextBar context={context.context} subsidiaries={null} onSelect={context.select} fields={["year"]} />
        <YearDeclaration key={context.context.year} year={context.context.year} />
      </> : <ReportingContextInvalid invalid={context.invalid} onReset={context.reset} />}
    </div></main></div>;
}

function YearDeclaration({ year }: { year: number }) {
  const t = useTranslations("boundary");
  const categories = useTranslations("categories");
  const locale = useLocale();
  const { user, setUser } = useAuthStore();
  const showError = useStableErrorToast();
  const table = useRef<BoundaryTableHandle>(null);
  const [data, setData] = useState<{ companies: SubsidiaryDTO[]; coverage: FactorCoverageDTO; declaration: BoundaryDeclarationDTO } | null>(null);
  const [editingClosure, setEditingClosure] = useState(false);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [commonReason, setCommonReason] = useState("");
  const [reopenReason, setReopenReason] = useState("");
  useDashboardDirtyForm(editingClosure && Boolean(commonReason || reopenReason || Object.values(reasons).some(Boolean)));
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    Promise.all([api.me(), api.listSubsidiaries(), api.factorCoverage(), api.currentDeclaration(year)])
      .then(([me, companies, coverage, declaration]) => { if (active) { setUser(me); setData({ companies, coverage, declaration }); } })
      .catch((error: unknown) => { if (active) showError(error); });
    return () => { active = false; };
  }, [year, setUser, showError, reload]);
  const viewedId = viewedCompanyId(user);
  const companies = useMemo(() => tableCompanies(companiesInView(data?.companies ?? [], viewedId), locale), [data?.companies, locale, viewedId]);
  if (!data) return null;
  const { coverage, declaration } = data;
  const closed = declaration.closures.find(closure => !closure.reopened);
  const excluded = companies.flatMap(company => INVENTORY_CATEGORIES.filter(category =>
    cellOffered(company, category, coverage.entries, year) && declarationSelection(declaration, company.id, category) !== "included",
  ).map(category => ({ company, category, key: company.id + ":" + category })));
  const unresolved = companies.some(company => INVENTORY_CATEGORIES.some(category =>
    declarationSelection(declaration, company.id, category) === "undetermined"));
  async function submit() {
    if (busy || table.current?.pending()) return;
    setBusy(true);
    try {
      if (closed) await api.reopenReportingYear(closed.id, { reason: reopenReason.trim() });
      else {
        const groups = new Map<string, YearClosureExclusionGroup>();
        for (const { key, company, category } of excluded) {
          const reason = (reasons[key] ?? commonReason).trim();
          const group = groups.get(reason) ?? { reason, pairs: [] };
          group.pairs.push({ subsidiaryId: company.id, category });
          groups.set(reason, group);
        }
        await api.closeReportingYear({ scope: "organisation", reportingYear: year, exclusions: [...groups.values()] });
      }
      setEditingClosure(false);
      setReasons({});
      setCommonReason("");
      setReopenReason("");
      setData(null);
      setReload(n => n + 1);
    } catch (error) { showError(error); } finally { setBusy(false); }
  }
  return <div className="space-y-4">
    <BoundaryTable enableAnnualWater ref={table} year={year} companies={companies} coverage={coverage.entries} declaration={declaration}
      mayWrite={() => !editingClosure && can(user?.role, "boundary.write_granted")}
      onWritten={next => setData(current => current && ({ ...current, declaration: next }))} showSave />
    {!viewedId && can(user?.role, "boundary.write") && (editingClosure ? <form className="space-y-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {closed ? <label className="block">{t("table.reopenReason")}<Input required maxLength={INVENTORY_REASON_MAX_LENGTH} value={reopenReason} onChange={e => setReopenReason(e.target.value)} /></label>
        : <>{excluded.length > 1 && <label className="block">{t("table.commonReason")}
          <Input maxLength={INVENTORY_REASON_MAX_LENGTH} value={commonReason} onChange={e => setCommonReason(e.target.value)} /></label>}
          {excluded.map(({ key, company, category }) => <label key={key} className="block">{t("table.excludeReason", { company: company.legalName, category: categories(category) })}
          <Input required maxLength={INVENTORY_REASON_MAX_LENGTH} value={reasons[key] ?? commonReason} onChange={e => setReasons(previous => ({ ...previous, [key]: e.target.value }))} /></label>)}</>}
      <div className="flex gap-2"><Button type="submit" disabled={busy || (!closed && unresolved)}>{t(closed ? "table.reopenYear" : "table.closeYear", { year })}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setEditingClosure(false)}>{t("table.cancelClosure")}</Button></div>
    </form> : <Button variant="outline" onClick={async () => { if (!table.current?.pending() || await table.current.save()) setEditingClosure(true); }}>{t(closed ? "table.reopenYear" : "table.closeYear", { year })}</Button>)}
  </div>;
}
