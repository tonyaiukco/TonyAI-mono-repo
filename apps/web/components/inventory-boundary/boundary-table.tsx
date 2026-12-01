"use client";

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import { boundaryCalls } from "@/lib/use-boundary-calls";
import { versionState } from "@/lib/inventory-boundary-view";
import {
  cellOffered,
  changedCompanies,
  overlayWritten,
  rowCategories,
  tableColumns,
  tableSummary,
  ticksOf,
  toggleCell,
  toggleColumn,
  toggleRow,
  type TableCompany,
  type Ticks,
} from "@/lib/boundary-table";
import { tickDeclaration, type FactorCoverageEntry, type InventoryBoundaryVersionDTO, type InventoryCategory } from "@/lib/types";

export interface BoundaryTableHandle {
  /** Writes the changed rows (only those), and answers the summary line to show. */
  save(): Promise<string | null>;
  /** Whether a row the reader writes has ticks not yet saved. */
  pending(): boolean;
}

/**
 * The inventory boundary table (Phase 3, Bug Report v5 item 17; design D10):
 * companies as rows, the categories the engine can calculate as columns, a
 * tick per cell and "All" on each row and column. Saving writes, for each
 * company whose ticks changed, a declaration of ticks alone (`tickDeclaration`)
 * into the year's open version — opening one, a copy of a confirmed one, when
 * none is open and the reader may. It checks nothing else and shows no gap or
 * warning: after a save, one summary line.
 */
export const BoundaryTable = forwardRef<BoundaryTableHandle, {
  year: number;
  companies: readonly TableCompany[];
  /** The year's newest version, or null when the year has none. */
  version: InventoryBoundaryVersionDTO | null;
  coverage: readonly FactorCoverageEntry[];
  /** Whether the reader writes this company's row. */
  mayWrite: (companyId: string) => boolean;
  /** Whether the reader may open a version (`boundary.write`). */
  mayOpenVersion: boolean;
  onWritten: (version: InventoryBoundaryVersionDTO) => void;
  /** Show the table's own Save button (the company page); the wizard saves through the handle. */
  showSave?: boolean;
}>(function BoundaryTable({ year, companies, version, coverage, mayWrite, mayOpenVersion, onWritten, showSave = false }, ref) {
  const t = useTranslations("boundary");
  const tCategories = useTranslations("categories");
  const locale = useLocale();
  const showError = useErrorToast();
  const stored = useMemo(() => ticksOf(version?.boundary ?? null, companies), [version, companies]);
  const [ticks, setTicks] = useState<Ticks>(stored);
  const [summary, setSummary] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The version a save opened (a copy of a confirmed one, or the year's first)
  // before all its rows were written. The screen learns of a version only once
  // every row is written: an earlier update would reset the unsaved ticks to
  // the server's, and a failed save's retry would lose them (review P2). A
  // retry writes into this version instead of opening another.
  const opened = useRef<InventoryBoundaryVersionDTO | null>(null);
  // Each row a save wrote before it failed, as written: the server's state
  // until the screen learns of the version. The next save is measured against
  // it, so a tick changed back after a partial save is written too (review P1).
  const written = useRef<Map<string, ReadonlySet<InventoryCategory>>>(new Map());
  const baseline = () => overlayWritten(stored, written.current);
  useEffect(() => {
    setTicks(stored);
  }, [stored]);

  const columns = tableColumns(companies, coverage, year);
  const open = version === null || versionState(version) === "open";
  // A confirmed year takes a change only as a new version, which a masterkey opens.
  const writable = (id: string) => mayWrite(id) && (open ? version !== null || mayOpenVersion : mayOpenVersion);

  function summaryLine(current: Ticks): string {
    const s = tableSummary(current, companies);
    const line = t("table.summary", { entities: formatNumber(s.entities, locale), categories: formatNumber(s.categories, locale) });
    return s.withoutData.length === 0 ? line : `${line} ${t("table.noData", { names: s.withoutData.join(", ") })}`;
  }

  async function save(): Promise<string | null> {
    const changed = changedCompanies(baseline(), ticks).filter(writable);
    setSaving(true);
    try {
      let target = opened.current?.id ?? (version !== null && open ? version.id : null);
      if (changed.length > 0 && target === null && version !== null) {
        // The year's version is confirmed: the change goes into a copy of it.
        const copy = await boundaryCalls.openNew(year, version.id);
        opened.current = copy;
        target = copy.id;
      }
      let last: InventoryBoundaryVersionDTO | null = null;
      for (const id of changed) {
        const categories = rowCategories(ticks, id);
        last = await boundaryCalls.declare(target, year, id, tickDeclaration(categories), (first) => {
          opened.current = first;
          target = first.id;
        });
        target = last.id;
        written.current.set(id, new Set(categories));
      }
      if (last) {
        opened.current = null;
        written.current = new Map();
        onWritten(last);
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

  useImperativeHandle(ref, () => ({ save, pending: () => changedCompanies(baseline(), ticks).some(writable) }));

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
        {summaryNote}
      </div>
    );
  }

  const columnAllTicked = (category: (typeof columns)[number]) =>
    companies.filter((c) => cellOffered(c, category, coverage, year)).every((c) => ticks.get(c.id)?.has(category));
  const anyWritable = companies.some((c) => writable(c.id));

  return (
    <div className="space-y-3" data-testid="boundary-table">
      {!open && mayOpenVersion && <p className="text-xs text-muted-foreground">{t("table.newVersion", { year })}</p>}
      {!anyWritable && <p className="text-xs text-muted-foreground" data-testid="boundary-table-read-only">{t("table.readOnly")}</p>}
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr>
              <th className="p-2 text-left font-medium">{t("table.company")}</th>
              {columns.map((category) => (
                <th key={category} className="p-2 text-center font-medium">
                  <div className="flex flex-col items-center gap-1">
                    <span>{tCategories(category)}</span>
                    {anyWritable && (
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
                  {columns.map((category) => (
                    <td key={category} className="p-2 text-center">
                      {cellOffered(company, category, coverage, year) ? (
                        <Checkbox
                          checked={ticks.get(company.id)?.has(category) ?? false}
                          disabled={!rowWritable || saving}
                          onCheckedChange={() => setTicks((cur) => toggleCell(cur, company.id, category))}
                          aria-label={t("table.cell", { category: tCategories(category), name: company.legalName })}
                        />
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
      {summaryNote}
      {showSave && anyWritable && (
        <Button size="sm" onClick={() => void save()} disabled={saving} data-testid="boundary-table-save">
          {t("table.save")}
        </Button>
      )}
    </div>
  );
});
