"use client";

import { AllocationSummary } from "./allocation-summary";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useQuantityText } from "@/components/fuel-packages/common";
import { api } from "@/lib/api";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { formatComputedAmount } from "@/lib/i18n/number";
import type { BulkUploadSummaryDTO, FuelPackageSummaryLineDTO, Locale } from "@/lib/types";

export function UploadSummary({ id, companyName }: { id: string; companyName: (id: string) => string }) {
  const [summary, setSummary] = useState<BulkUploadSummaryDTO | null>(null);
  const t = useTranslations("fuel");
  const reasons = useTranslations("bulkFlow.skipReasons");
  const locale = useLocale() as Locale;
  const quantity = useQuantityText();
  const showError = useStableErrorToast();
  useEffect(() => {
    let active = true;
    api.bulkUploadSummary(id).then(result => { if (active) setSummary(result); })
      .catch((error: unknown) => { if (active) showError(error); });
    return () => { active = false; };
  }, [id, showError]);
  if (!summary || summary.uploadId !== id) return null;
  const amount = (value: string | null) => value === null ? "—" : quantity(value, summary.unit);
  function row(key: string, name: string, total: FuelPackageSummaryLineDTO) {
    return <TableRow key={key}><TableCell>{name}</TableCell><TableCell>{total.rows ?? "—"}</TableCell>
      <TableCell>{amount(total.litres.quantity)}</TableCell>
      <TableCell>{total.tCo2e === null ? "—" : formatComputedAmount(total.tCo2e, locale)}</TableCell></TableRow>;
  }
  return <section className="space-y-2" data-testid="bulk-upload-summary">
    <h3 className="text-sm font-medium">{t("sheet.uploadSummary")}</h3>
    <Table><TableHeader><TableRow><TableHead>{t("sheet.company")}</TableHead><TableHead>{t("card.rows")}</TableHead>
      <TableHead>{t("sheet.quantity")}</TableHead><TableHead>tCO₂e</TableHead></TableRow></TableHeader>
      <TableBody>{summary.companies.map(company => row(company.subsidiaryId, companyName(company.subsidiaryId), company.total))}
        {summary.uploadTotal && row("total", t("sheet.total"), summary.uploadTotal)}</TableBody></Table>
    <AllocationSummary boundaryExclusions={summary.boundaryExclusions} companyName={companyName} />
    <dl className="grid grid-cols-2 gap-2">{summary.sourceVersusSent && <>
      <div><dt>{t("sheet.sourceQuantity")}</dt><dd>{amount(summary.sourceVersusSent.source.quantity)}</dd></div>
      <div><dt>{t("sheet.sentQuantity")}</dt><dd>{amount(summary.sourceVersusSent.sent.quantity)}</dd></div>
    </>}{summary.excluded.map(item => <div key={item.reason}><dt>{reasons(item.reason)}</dt><dd>{item.rows}</dd></div>)}</dl>
  </section>;
}
