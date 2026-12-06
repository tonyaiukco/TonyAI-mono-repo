"use client";

import { AnnualEditor } from "@/components/data-entry/annual-gas-editor";
import { useEffect } from "react";
import { useAuthStore } from "@/lib/store";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useLocale, useTranslations } from "use-intl";
import { useGateAccount } from "@/components/auth/onboarding-gate";
import { Sidebar } from "@/components/dashboard/sidebar";
import { parseReportingYearParam } from "@/lib/reporting-context-url";
import { viewedCompanyId } from "@/lib/select-company-view";
import { can, type Locale } from "@/lib/types";

export default function GasCompositionPage() {
  const account = useGateAccount();
  useEffect(() => {
    if (account && !useAuthStore.getState().user) useAuthStore.getState().setUser(account);
  }, [account]);
  const { company, year } = useParams<{ company: string; year: string }>();
  const reportingYear = parseReportingYearParam(year);
  const locale = useLocale() as Locale;
  const t = useTranslations("subsidiaries.gasComposition");
  const back = useTranslations("dataEntry")("title");
  const view = viewedCompanyId(account);
  const allowed = account && can(account.role, "network_gas_composition.write") &&
    account.accessibleSubsidiaryIds.includes(company) && (!view || view === company) && reportingYear !== null;
  const query = new URLSearchParams({ subsidiaryId: company, year, category: "Fugitive Gas" });
  return <div className="min-h-screen bg-background">
    <Sidebar />
    <main className="max-w-5xl space-y-5 py-8 pl-[304px] pr-6">
      <Link className="text-sm text-primary underline" href={`/data-entry?${query}`}>{back}</Link>
      <h1 className="text-2xl font-semibold">{t("title")}</h1>
      {allowed ? <AnnualEditor key={JSON.stringify([account.id, account.organisationId, company, year, locale])}
        company={company} year={reportingYear} locale={locale} /> : <p>{t("unavailable")}</p>}
    </main>
  </div>;
}
