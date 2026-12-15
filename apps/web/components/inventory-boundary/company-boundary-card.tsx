"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { ClipboardCheck } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { BoundaryTable, type BoundaryTableHandle } from "@/components/inventory-boundary/boundary-table";
import { tableCompanies } from "@/lib/boundary-table";
import {
  can,
  selectableReportingYears,
  type FactorCoverageEntry,
  type BoundaryDeclarationDTO,
  type SubsidiaryDTO,
} from "@/lib/types";

/**
 * A company's row of the inventory boundary table (Phase 3, Bug Report v5
 * item 17) on its page: the year's newest version, written under the same
 * rules as the setup wizard's table — a masterkey anywhere, a super_admin in a
 * company it is granted (`boundary.write_granted`); every other reader sees
 * the row read-only. A company that holds no records (a sector group, a stored
 * associate) shows nothing.
 */
export function CompanyBoundaryCard({ subsidiary, role }: { subsidiary: SubsidiaryDTO; role: string | undefined }) {
  const t = useTranslations("boundary");
  const [year, setYear] = useState<number>(selectableReportingYears()[0]);
  const [declaration, setDeclaration] = useState<BoundaryDeclarationDTO | null>(null);
  const [coverage, setCoverage] = useState<FactorCoverageEntry[] | null>(null);
  const [loadedFor, setLoadedFor] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const table = useRef<BoundaryTableHandle>(null);
  const rows = useMemo(() => tableCompanies([subsidiary], "en"), [subsidiary]);
  // A save answers after its year may have been left: a version of another
  // year than the one shown is never taken (review P1 — the next save would
  // write into it).
  const shownYear = useRef(year);
  shownYear.current = year;
  const written = (v: BoundaryDeclarationDTO) => {
    if (v.reportingYear === shownYear.current) setDeclaration(v);
  };

  useEffect(() => {
    let live = true;
    setLoadedFor(null);
    setFailed(false);
    Promise.all([
      api.currentDeclaration(year),
      api.factorCoverage(),
    ])
      .then(([newest, cov]) => {
        if (!live) return;
        setDeclaration(newest);
        setCoverage(cov.entries);
        setLoadedFor(year);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [year, subsidiary.id]);

  if (rows.length === 0) return null;
  return (
    <Card data-testid="company-boundary-card">
      <CardHeader className="flex flex-row items-center justify-between gap-4">
        <CardTitle className="flex items-center gap-2">
          <ClipboardCheck className="h-4 w-4 text-primary" />
          {t("table.title", { year })}
        </CardTitle>
        <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
          <SelectTrigger className="h-8 w-24" aria-label={t("table.title", { year })}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {selectableReportingYears(year).map((y) => (
              <SelectItem key={y} value={String(y)}>
                {y}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </CardHeader>
      <CardContent>
        {failed ? (
          <p className="text-sm text-destructive">{t("table.loadFailed")}</p>
        ) : loadedFor !== year || coverage === null || !declaration ? (
          <p className="text-sm text-muted-foreground">…</p>
        ) : (
          <BoundaryTable ref={table} enableAnnualWater
            year={year}
            companies={rows}
            declaration={declaration}
            coverage={coverage}
            mayWrite={() => can(role, "boundary.write_granted")}
                      onWritten={written}
            showSave
          />
        )}
      </CardContent>
    </Card>
  );
}
