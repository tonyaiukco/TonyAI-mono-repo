"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Loader2, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import {
  EMPTY_PACKAGE_ROW_FILTERS,
  PACKAGE_ROW_PAGE,
  hasRowFilters,
  packagePeriodLabel,
  packageRowQuery,
  periodOptions,
  periodValue,
  rowWhen,
  rowsReadReducer,
  rowsReadStart,
  rowsShown,
  type PackageRowFilterState,
  type RowsReadAction,
  type RowsReadState,
  type RowsShown,
} from "@/lib/fuel-batch-view";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { MOBILE_COMBUSTION_BULK_USAGES, LOCALE_FORMAT_TAGS, type FuelBatchRowDTO, type FuelPackageDTO, type FuelPackageRowsDTO, type FuelUsage, type Locale, type ManualFuel } from "@/lib/types";
import { useQuantityText, useRowsText } from "./common";

/**
 * One rows table's reads (`rowsReadReducer`): the latest read's answer alone
 * is kept; a failed read clears the rows an earlier filter answered, toasts,
 * and leaves a retry. `read` changes with the filters and the page.
 */
function useRowsRead<P>(read: () => Promise<P>): { shown: RowsShown<P>; retry: () => void } {
  const showError = useStableErrorToast();
  const [state, dispatch] = useReducer(
    (now: RowsReadState<P>, action: RowsReadAction<P>) => rowsReadReducer(now, action),
    undefined,
    () => rowsReadStart<P>(),
  );
  const ticket = useRef(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const mine = ++ticket.current;
    dispatch({ type: "ask", ticket: mine });
    read()
      .then((page) => dispatch({ type: "answered", ticket: mine, page }))
      .catch((error: unknown) => {
        if (mine === ticket.current) showError(error);
        dispatch({ type: "failed", ticket: mine });
      });
  }, [read, attempt, showError]);

  return { shown: rowsShown(state), retry: () => setAttempt((n) => n + 1) };
}

/** The table's failure: what happened, and a retry of the same read. */
function RowsFailed({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations("fuel");
  return (
    <div className="flex items-center gap-3 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground" data-testid="package-rows-failed">
      <span>{t("sheet.rowsFailed")}</span>
      <Button size="sm" variant="outline" className="gap-1" onClick={onRetry}>
        <RotateCcw className="h-3.5 w-3.5" />
        {t("sheet.retry")}
      </Button>
    </div>
  );
}

function RowsLoading() {
  const t = useTranslations("fuel");
  return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("loading")}</div>;
}

/** A Select's "every value" item: Radix refuses an empty item value. */
const ALL = "all";
/** The plate filter waits this long after the last key before it asks. */
const PLATE_DEBOUNCE_MS = 300;

/**
 * A package's rows in a table ("A package's rows are shown in a table",
 * fuel-batch-review): filtered by fuel, usage, period and plate text, with the
 * count and the total of the rows the filters keep, answered by the API within
 * the reader's scope. Paged; a filter change starts again at the first page,
 * an answer to an earlier filter is dropped, and a failed read shows no rows
 * of another filter (owner review P2).
 */
export function PackageRows({ batchId, pkg }: { batchId: string; pkg: FuelPackageDTO }) {
  const t = useTranslations("fuel");
  const locale = useLocale() as Locale;
  const quantity = useQuantityText();
  const rowsText = useRowsText();
  const tag = LOCALE_FORMAT_TAGS[locale];
  const showError = useStableErrorToast();
  const [exporting, setExporting] = useState(false);
  const [filters, setFilters] = useState<PackageRowFilterState>(EMPTY_PACKAGE_ROW_FILTERS);
  const [plateText, setPlateText] = useState("");
  const [offset, setOffset] = useState(0);

  // The plate is typed: ask once the typing pauses.
  useEffect(() => {
    const timer = setTimeout(() => {
      setFilters((now) => (now.plate === plateText ? now : { ...now, plate: plateText }));
      setOffset(0);
    }, PLATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [plateText]);

  const read = useCallback((): Promise<FuelPackageRowsDTO> => api.fuelPackageRows(batchId, packageRowQuery(filters, offset)), [batchId, filters, offset]);
  const { shown, retry } = useRowsRead(read);
  const page = shown.kind === "page" ? shown.page : null;
  const loading = shown.kind === "page" && shown.stale;

  function change(next: Partial<PackageRowFilterState>) {
    setFilters((now) => ({ ...now, ...next }));
    setOffset(0);
  }

  const fuels: ManualFuel[] = pkg.totalsByFuel.map((total) => total.fuel);
  const periods = periodOptions(pkg.periodRange);

  return (
    <section className="space-y-3" data-testid="package-rows">
      <h3 className="text-sm font-medium">{t("sheet.rowsTitle")}</h3>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor="package-rows-fuel" className="text-xs">{t("sheet.filterFuel")}</Label>
          <Select value={filters.fuel || ALL} onValueChange={(v) => change({ fuel: v === ALL ? "" : (v as ManualFuel) })}>
            <SelectTrigger id="package-rows-fuel" className="h-8 w-36" aria-label={t("sheet.filterFuel")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("sheet.allFuels")}</SelectItem>
              {fuels.map((fuel) => <SelectItem key={fuel} value={fuel}>{t(`fuels.${fuel}`)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="package-rows-usage" className="text-xs">{t("sheet.filterUsage")}</Label>
          <Select value={filters.usage || ALL} onValueChange={(v) => change({ usage: v === ALL ? "" : (v as FuelUsage) })}>
            <SelectTrigger id="package-rows-usage" className="h-8 w-44" aria-label={t("sheet.filterUsage")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("sheet.allUsages")}</SelectItem>
              {MOBILE_COMBUSTION_BULK_USAGES.map((usage) => <SelectItem key={usage} value={usage}>{t(`usages.${usage}`)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="package-rows-period" className="text-xs">{t("sheet.filterPeriod")}</Label>
          <Select value={filters.period || ALL} onValueChange={(v) => change({ period: v === ALL ? "" : v })}>
            <SelectTrigger id="package-rows-period" className="h-8 w-40" aria-label={t("sheet.filterPeriod")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("sheet.allPeriods")}</SelectItem>
              {periods.map((period) => (
                <SelectItem key={periodValue(period)} value={periodValue(period)}>
                  {period.month === null ? t("sheet.yearly", { year: String(period.year) }) : packagePeriodLabel(period, tag)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="package-rows-plate" className="text-xs">{t("sheet.filterPlate")}</Label>
          <Input
            id="package-rows-plate"
            className="h-8 w-44"
            maxLength={64}
            value={plateText}
            placeholder={t("sheet.platePlaceholder")}
            onChange={(e) => setPlateText(e.target.value)}
          />
        </div>
        <Button variant="outline" disabled={exporting || loading || filters.plate !== plateText} onClick={async () => {
          setExporting(true);
          try {
            await api.downloadPackageRows(batchId, packageRowQuery(filters));
          } catch (error) {
            showError(error);
          } finally {
            setExporting(false);
          }
        }}>{t("sheet.downloadRows")}</Button>
        {(hasRowFilters(filters) || plateText !== "") && (
          <Button
            size="sm"
            variant="ghost"
            className="gap-1"
            onClick={() => {
              setPlateText("");
              change(EMPTY_PACKAGE_ROW_FILTERS);
            }}
          >
            <X className="h-4 w-4" />
            {t("sheet.clearFilters")}
          </Button>
        )}
      </div>

      {page && (
        <p className={`text-sm font-medium tabular-nums${loading ? " opacity-60 transition-opacity" : ""}`} data-testid="package-rows-total">
          {t("sheet.shownTotal", { rows: rowsText(page.total), quantity: quantity(page.quantity, page.unit) })}
        </p>
      )}

      {shown.kind === "failed" ? (
        <RowsFailed onRetry={retry} />
      ) : page === null ? (
        <RowsLoading />
      ) : page.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="package-rows-empty">{t("sheet.noRows")}</p>
      ) : (
        <div className={loading ? "opacity-60 transition-opacity" : undefined}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-right">{t("sheet.row")}</TableHead>
                <TableHead>{t("sheet.at")}</TableHead>
                <TableHead>{t("sheet.plate")}</TableHead>
                <TableHead>{t("sheet.product")}</TableHead>
                <TableHead>{t("sheet.fuel")}</TableHead>
                <TableHead>{t("sheet.usage")}</TableHead>
                <TableHead className="text-right">{t("sheet.quantity")}</TableHead>
                <TableHead>{t("sheet.recordNo")}</TableHead>
                <TableHead>{t("sheet.invoiceNo")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.rows.map((row) => (
                <TableRow key={row.id} data-testid="package-row">
                  <TableCell className="text-right tabular-nums text-muted-foreground">{row.row}</TableCell>
                  <TableCell className="whitespace-nowrap tabular-nums">{rowWhen(row, tag)}</TableCell>
                  <TableCell className="font-mono text-xs" data-testid="package-row-plate">{row.plate ?? "—"}</TableCell>
                  <TableCell className="max-w-40 truncate" title={row.product ?? undefined}>{row.product ?? "—"}</TableCell>
                  <TableCell>{row.fuel ? t(`fuels.${row.fuel}`) : "—"}</TableCell>
                  <TableCell>{row.usage ? t(`usages.${row.usage}`) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{quantity(row.quantity, page.unit)}</TableCell>
                  <TableCell className="font-mono text-xs">{row.recordNo ?? "—"}</TableCell>
                  <TableCell className="font-mono text-xs">{row.invoiceNo ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {page && page.total > PACKAGE_ROW_PAGE && (
        <Pager offset={offset} total={page.total} disabled={loading} onMove={setOffset} />
      )}
    </section>
  );
}

function Pager({ offset, total, disabled, onMove }: { offset: number; total: number; disabled: boolean; onMove: (offset: number) => void }) {
  const t = useTranslations("fuel");
  return (
    <div className="flex items-center justify-end gap-2">
      <Button size="sm" variant="outline" disabled={disabled || offset === 0} onClick={() => onMove(Math.max(offset - PACKAGE_ROW_PAGE, 0))}>
        {t("sheet.previous")}
      </Button>
      <Button size="sm" variant="outline" disabled={disabled || offset + PACKAGE_ROW_PAGE >= total} onClick={() => onMove(offset + PACKAGE_ROW_PAGE)}>
        {t("sheet.next")}
      </Button>
    </div>
  );
}

/**
 * The rows of a provider batch formed before phase3 (D9 "Legacy"): read from
 * the old rows, as before, paged; no plate was ever stored for them.
 */
export function LegacyBatchRows({ batchId }: { batchId: string }) {
  const t = useTranslations("fuel");
  const quantity = useQuantityText();
  const rowsText = useRowsText();
  const [offset, setOffset] = useState(0);
  const read = useCallback(
    (): Promise<{ rows: FuelBatchRowDTO[]; total: number }> => api.fuelBatchRows(batchId, { offset, limit: PACKAGE_ROW_PAGE }),
    [batchId, offset],
  );
  const { shown, retry } = useRowsRead(read);

  if (shown.kind === "failed") return <RowsFailed onRetry={retry} />;
  if (shown.kind === "loading") return <RowsLoading />;
  const { page, stale: loading } = shown;
  return (
    <section className="space-y-2" data-testid="legacy-batch-rows">
      <h3 className="text-sm font-medium">{t("sheet.rowsTitle")} · {rowsText(page.total)}</h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("sheet.at")}</TableHead>
            <TableHead>{t("sheet.fuel")}</TableHead>
            <TableHead>{t("sheet.nameInFile")}</TableHead>
            <TableHead className="text-right">{t("sheet.quantity")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {page.rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="tabular-nums">{row.transactionAt?.replace("T", " ") ?? `${row.year}-${String(row.month).padStart(2, "0")}`}</TableCell>
              <TableCell>{row.fuel ? t(`fuels.${row.fuel}`) : "—"}</TableCell>
              <TableCell>{row.rawFuel ?? "—"}</TableCell>
              <TableCell className="text-right tabular-nums">{quantity(row.litres, "litres")}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {page.total > PACKAGE_ROW_PAGE && <Pager offset={offset} total={page.total} disabled={loading} onMove={setOffset} />}
    </section>
  );
}
