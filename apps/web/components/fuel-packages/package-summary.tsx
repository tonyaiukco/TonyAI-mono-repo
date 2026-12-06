"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { api } from "@/lib/api";
import { formatComputedAmount } from "@/lib/i18n/number";
import { useErrorToast } from "@/lib/i18n/hooks";
import { PERIOD_VALUES, type FuelPackageSummaryDTO, type FuelPackageSummaryLineDTO, type Locale } from "@/lib/types";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useQuantityText } from "./common";

export function PackageSummary({ id }: { id: string }) {
  const [summary, setSummary] = useState<FuelPackageSummaryDTO | null>(null);
  const showError = useErrorToast();
  const t = useTranslations("fuel");
  const months = useTranslations("periods.values");
  const reasons = useTranslations("bulkFlow.skipReasons");
  const locale = useLocale() as Locale;
  const quantity = useQuantityText();
  useEffect(() => {
    let current = true;
    api.fuelPackageSummary(id).then(value => { if (current) setSummary(value); })
      .catch((error: unknown) => { if (current) showError(error); });
    return () => { current = false; };
  }, [id, showError]);
  if (!summary) return null;
  const amount = (value: string | null) => value === null ? "—" : quantity(value, summary.unit);
  const lines: Array<[string, FuelPackageSummaryLineDTO]> = [
    ...summary.byPeriodAndFuel.map((line): [string, FuelPackageSummaryLineDTO] => [
      [line.month === null ? t("sheet.yearly", { year: String(line.year) }) : months(PERIOD_VALUES.monthly[line.month - 1]!) + " " + line.year, t(`fuels.${line.fuel}`)].join(" · "), line,
    ]),
    ...summary.byUsage.map((line): [string, FuelPackageSummaryLineDTO] => [t(`usages.${line.usage}`), line]),
    ...summary.byLocation.map((line): [string, FuelPackageSummaryLineDTO] => [line.locationName, line]),
    [t("sheet.unitNumbers"), summary.unitNumberRows],
    [t("sheet.total"), summary.total],
  ];
  return (
    <section data-testid="package-summary" className="space-y-2">
      <h3 className="text-sm font-medium">{t("sheet.summary")}</h3>
      <Table>
        <TableHeader><TableRow>
          <TableHead>{t("sheet.group")}</TableHead><TableHead>{t("card.rows")}</TableHead>
          <TableHead>{t("sheet.quantity")}</TableHead><TableHead>tCO₂e</TableHead>
        </TableRow></TableHeader>
        <TableBody>{lines.map(([label, line], index) => (
          <TableRow key={index}><TableCell>{label}</TableCell><TableCell>{line.rows ?? "—"}</TableCell>
            <TableCell>{amount(line.litres.quantity)}</TableCell>
            <TableCell>{line.tCo2e === null ? "—" : formatComputedAmount(line.tCo2e, locale)}</TableCell>
          </TableRow>
        ))}</TableBody>
      </Table>
      <dl className="grid grid-cols-2 gap-2">
        <div><dt>{t("sheet.sourceQuantity")}</dt><dd>{amount(summary.sourceVersusSent.source.quantity)}</dd></div>
        <div><dt>{t("sheet.sentQuantity")}</dt><dd>{amount(summary.sourceVersusSent.sent.quantity)}</dd></div>
        {summary.notTaken.map(item => <div key={item.reason}><dt>{reasons(item.reason)}</dt><dd>{item.rows}</dd></div>)}
      </dl>
    </section>
  );
}
