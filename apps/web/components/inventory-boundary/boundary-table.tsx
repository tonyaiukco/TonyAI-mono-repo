"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { headingSpans, presentationColumns } from "@/lib/category-presentation";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { api } from "@/lib/api";
import {
  cellOffered,
  changedCompanies,
  overlayWritten,
  tableColumns,
  tableSummary,
  toggleCell,
  toggleColumn,
  toggleRow,
  type TableCompany,
  type Ticks,
} from "@/lib/boundary-table";
import { declarationSelection, INVENTORY_CATEGORIES, type BoundaryDeclarationDTO, type FactorCoverageEntry, type InventoryCategory } from "@/lib/types";

import { AnnualWater } from "./annual-water";

export interface BoundaryTableHandle {
  /** Writes the changed rows (only those), and answers the summary line to show. */
  save(): Promise<string | null>;
  /** Whether a row the reader writes has ticks not yet saved. */
  pending(): boolean;
}

export const BoundaryTable = forwardRef<BoundaryTableHandle, {
  year: number;
  companies: readonly TableCompany[];
  declaration: BoundaryDeclarationDTO;
  coverage: readonly FactorCoverageEntry[];
  /** Whether the reader writes this company's row. */
  mayWrite: (companyId: string) => boolean;
  onWritten: (declaration: BoundaryDeclarationDTO) => void;
  /** Show the table's own Save button (the company page); the wizard saves through the handle. */
  showSave?: boolean;
  enableAnnualWater?: boolean;
}>(function BoundaryTable({ year, companies, declaration, coverage, mayWrite, onWritten, enableAnnualWater = false, showSave = false }, ref) {
  const t = useTranslations("boundary");
  const tCategories = useTranslations("categories");
  const labels = useTranslations("dataEntry.presentation");
  const locale = useLocale();
  const showError = useErrorToast();
  const waterGuard = useRef(false);
  const stored = useMemo<Ticks>(() => new Map(companies.map(company => [company.id, new Set(
    INVENTORY_CATEGORIES.filter(category => declarationSelection(declaration, company.id, category) === "included"),
  )])), [declaration, companies]);
  const [ticks, setTicks] = useState<Ticks>(stored);
  const [excludeUnresolved, setExcludeUnresolved] = useState<Set<string>>(new Set());
  const [summary, setSummary] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const written = useRef<Map<string, ReadonlySet<InventoryCategory>>>(new Map());
  const savedStates = useRef(new Map<string, "included" | "excluded">());
  const baseline = () => overlayWritten(stored, written.current);
  const dirty = excludeUnresolved.size > 0 || changedCompanies(baseline(), ticks).length > 0;
  const previous = useRef(stored);
  useEffect(() => {
    if (
      enableAnnualWater &&
      previous.current !== stored &&
      (excludeUnresolved.size || changedCompanies(previous.current, ticks).length) &&
      !saving
    )
      return;
    previous.current = stored;
    setTicks(stored);
    setExcludeUnresolved(new Set());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);

  const offeredColumns = tableColumns(companies, coverage, year);
  const unresolved = (id: string, category: InventoryCategory) => declarationSelection(declaration, id, category) === "undetermined";
  const columns = INVENTORY_CATEGORIES.filter(category => offeredColumns.includes(category) || companies.some(company => unresolved(company.id, category)));
  const display = presentationColumns(columns);
  const writable = (id: string) => mayWrite(id) && !declaration.closures.some(closure => !closure.reopened);

  function summaryLine(current: Ticks): string {
    const s = tableSummary(current, companies);
    const line = t("table.summary", { entities: formatNumber(s.entities, locale), categories: formatNumber(s.categories, locale) });
    return s.withoutData.length === 0 ? line : `${line} ${t("table.noData", { names: s.withoutData.join(", ") })}`;
  }

  async function save(): Promise<string | null> {
    if (waterGuard.current || saving) return null;
    const changed = new Set(changedCompanies(baseline(), ticks).filter(writable));
    for (const id of companies.map(company => company.id).filter(writable)) {
      if (columns.some(category => excludeUnresolved.has(id + ":" + category))) changed.add(id);
    }
    setSaving(true);
    try {
      for (const id of changed) {
        const saved = new Set(baseline().get(id));
        for (const category of columns) {
          const included = ticks.get(id)?.has(category) ?? false;
          if (saved.has(category) === included && !excludeUnresolved.has(id + ":" + category)) continue;
          const seen = declaration.cells.find(c => c.subsidiaryId === id && !c.locationId && c.category === category);
          const expectedApplicability: "included" | "excluded" | "undetermined" | null = savedStates.current.get(id + ":" + category) ?? seen?.applicability ?? null;
          const body = { subsidiaryId: id, locationId: null, category, expectedApplicability, applicability: included ? "included" as const : "excluded" as const };
          let result = await api.putDeclarationCell(year, body);
          while (!result.applied) {
            if (!window.confirm(t("table.confirmExclusion", { count: result.affectedRecords }))) return null;
            result = await api.putDeclarationCell(year, { ...body, confirmAffectedRecords: result.affectedRecords });
          }
          if (included) saved.add(category);
          else saved.delete(category);
          written.current.set(id, new Set(saved));
          savedStates.current.set(id + ":" + category, body.applicability);
        }
      }
      if (changed.size) {
        onWritten(await api.currentDeclaration(year));
        written.current = new Map();
        savedStates.current.clear();
        toast.success(t("table.saved"));
      }
      const line = summaryLine(ticks);
      setSummary(line);
      return line;
    } catch (e) {
      showError(e);
      return null;
    } finally {
      setSaving(false);
    }
  }

  useDashboardDirtyForm(excludeUnresolved.size > 0 || changedCompanies(baseline(), ticks).some(writable));
  useImperativeHandle(ref, () => ({
    save,
    pending: () =>
      waterGuard.current ||
      saving ||
      excludeUnresolved.size > 0 ||
      changedCompanies(baseline(), ticks).some(writable),
  }));

  const water =
    enableAnnualWater &&
    companies
      .filter((c) => writable(c.id))
      .map((company) => {
        const entity = declaration.entities.find(
          (e) => e.subsidiaryId === company.id && e.locationId === null,
        );
        return (
          <AnnualWater
            key={year + company.id + String(entity?.waterSelected)}
            id={company.id}
            name={company.legalName}
            year={year}
            expected={entity?.waterSelected}
            blocked={dirty || saving}
            guard={waterGuard}
            update={onWritten}
          />
        );
      });
  const summaryNote = summary && (
    <p className="text-sm" role="status" data-testid="boundary-table-summary">
      {summary}
    </p>
  );
  // Nothing to tick still says what going on means (review P2).
  if (companies.length === 0 || columns.length === 0) {
    return (
      <div className="space-y-3" data-testid="boundary-table">
        <p className="text-sm text-muted-foreground">{companies.length === 0 ? t("table.noCompanies") : t("table.none", { year })}</p>
        {water}
      {summaryNote}
      </div>
    );
  }

  const columnAllTicked = (category: (typeof columns)[number]) =>
    companies.filter((c) => cellOffered(c, category, coverage, year)).every((c) => ticks.get(c.id)?.has(category));
  const anyWritable = companies.some((c) => writable(c.id));

  return (
    <div className="space-y-3" data-testid="boundary-table">
      {!anyWritable && <p className="text-xs text-muted-foreground" data-testid="boundary-table-read-only">{t("table.readOnly")}</p>}
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr><th aria-hidden />
              {headingSpans(display, c => c.scope).map(span =>
                <th key={span.key} scope="colgroup" colSpan={span.count} className="border-l px-2 py-1">{labels("scope", {scope: span.key})}</th>)}
              {anyWritable && <th aria-hidden />}
            </tr>
            <tr><th aria-hidden />
              {headingSpans(display, c => c.group).map((span, i) =>
                <th key={i} scope="colgroup" colSpan={span.count} className="px-2 py-1">{span.key && labels(span.key)}</th>)}
              {anyWritable && <th aria-hidden />}
            </tr>
            <tr>
              <th className="p-2 text-left font-medium">{t("table.company")}</th>
              {display.map(({key: category}) => category === "processEmissions" ? (
                <th key={category} className="p-2 text-muted-foreground">{labels(category)}</th>
              ) : (
                <th key={category} className="p-2 text-center font-medium">
                  <div className="flex flex-col items-center gap-1">
                    <span>{tCategories(category)}</span>
                    {companies.some(company => writable(company.id) && cellOffered(company, category, coverage, year)) && (
                      <label className="flex items-center gap-1 text-xs font-normal text-muted-foreground">
                        <Checkbox
                          checked={columnAllTicked(category)}
                          disabled={saving}
                          onCheckedChange={() => setTicks((cur) => toggleColumn(cur, category, companies.filter((c) => writable(c.id)), coverage, year))}
                          aria-label={t("table.allColumn", { category: tCategories(category) })}
                          data-testid={`boundary-all-column-${category}`}
                        />
                        {t("table.all")}
                      </label>
                    )}
                  </div>
                </th>
              ))}
              {anyWritable && <th className="p-2 text-center font-medium">{t("table.all")}</th>}
            </tr>
          </thead>
          <tbody>
            {companies.map((company) => {
              const rowWritable = writable(company.id);
              const offered = columns.filter((c) => cellOffered(company, c, coverage, year));
              return (
                <tr key={company.id} className="border-t" data-testid="boundary-table-row">
                  <td className="p-2 font-medium">{company.legalName}</td>
                  {display.map(({key: category}) => category === "processEmissions" ? (
                    <td key={category} className="bg-muted text-center text-muted-foreground">—</td>
                  ) : (
                    <td key={category} className="p-2 text-center">
                      {cellOffered(company, category, coverage, year) || unresolved(company.id, category) ? (
                        <><Checkbox
                          checked={ticks.get(company.id)?.has(category) || (unresolved(company.id, category) && !excludeUnresolved.has(company.id + ":" + category) ? "indeterminate" : false)}
                          disabled={!rowWritable || saving || !cellOffered(company, category, coverage, year)}
                          onCheckedChange={() => setTicks((cur) => toggleCell(cur, company.id, category))}
                          aria-label={t("table.cell", { category: tCategories(category), name: company.legalName })}
                        />
                        {rowWritable && unresolved(company.id, category) && !ticks.get(company.id)?.has(category) && !excludeUnresolved.has(company.id + ":" + category) &&
                          <Button type="button" size="sm" variant="ghost" disabled={saving}
                            onClick={() => setExcludeUnresolved(cur => new Set(cur).add(company.id + ":" + category))}>{t("table.exclude")}</Button>}</>
                      ) : (
                        <span className="text-muted-foreground" title={t("table.notOffered")} aria-label={t("table.notOffered")}>
                          —
                        </span>
                      )}
                    </td>
                  ))}
                  {anyWritable && (
                    <td className="p-2 text-center">
                      <Checkbox
                        checked={offered.length > 0 && offered.every((c) => ticks.get(company.id)?.has(c))}
                        disabled={!rowWritable || offered.length === 0 || saving}
                        onCheckedChange={() => setTicks((cur) => toggleRow(cur, company, columns, coverage, year))}
                        aria-label={t("table.allRow", { name: company.legalName })}
                      />
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {water}
      {summaryNote}
      {showSave && anyWritable && (
        <Button size="sm" onClick={() => void save()} disabled={saving} data-testid="boundary-table-save">
          {t("table.save")}
        </Button>
      )}
    </div>
  );
});
