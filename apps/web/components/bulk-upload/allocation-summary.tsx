"use client";

import { useLocale, useTranslations } from "use-intl";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatLitres } from "@/lib/fuel-litres";
import { formatReadAmount } from "@/lib/i18n/number";
import type { BulkValuesDTO, Locale } from "@/lib/types";

export function AllocationSummary({ pricing, boundaryExclusions, companyName }: Pick<BulkValuesDTO, "pricing" | "boundaryExclusions"> & {
  companyName: (id: string) => string;
}) {
  const t = useTranslations("bulkFlow");
  const common = useTranslations("common");
  const fuel = useTranslations("fuel");
  const errors = useTranslations("errors.codes");
  const locale = useLocale() as Locale;
  return <>
    {pricing?.state === "unavailable" && <p role="alert">{errors("bulk_pricing_unavailable")}</p>}
    {pricing?.state === "settled" && pricing.companies.map(company => (
      <section key={company.subsidiaryId} aria-label={companyName(company.subsidiaryId)} className="rounded-lg border p-3">
        <h3 className="text-sm font-medium">{companyName(company.subsidiaryId)}</h3>
        <Table>
          <TableHeader><TableRow><TableHead>{t("fields.fuel")}</TableHead><TableHead>{t("fields.quantity")}</TableHead><TableHead>{common("tco2e")}</TableHead></TableRow></TableHeader>
          <TableBody>
            {company.fuels.map(line => <TableRow key={line.fuel}><TableCell>{fuel(`fuels.${line.fuel}`)}</TableCell><TableCell>{formatLitres(line.litres, locale)}</TableCell><TableCell>{formatReadAmount(line.tCo2e, locale)}</TableCell></TableRow>)}
            <TableRow><TableCell>{fuel("sheet.total")}</TableCell><TableCell>{formatLitres(company.litres, locale)}</TableCell><TableCell>{formatReadAmount(company.tCo2e, locale)}</TableCell></TableRow>
          </TableBody>
        </Table>
      </section>
    ))}
    {boundaryExclusions?.map(item => <p key={`${item.subsidiaryId}-${item.reportingYear}`} className="text-sm">
      {t("boundaryExcluded", { company: companyName(item.subsidiaryId), year: String(item.reportingYear), rows: formatReadAmount(item.rows, locale) })}
    </p>)}
  </>;
}
