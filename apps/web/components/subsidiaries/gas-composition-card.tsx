"use client";

import { useLocale, useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { can, type Locale, type NetworkGasCompositionsDTO, type UserRole } from "@/lib/types";
import { useErrorToast, useStableErrorToast } from "@/lib/i18n/hooks";
import { formatDecimalInput, formatNumber } from "@/lib/i18n/number";
import { gasCompositionRows, readGasComposition, type GasCompositionRow } from "@/lib/network-gas-view";

/**
 * A company's network gas composition per reporting year
 * (calc-engine-v2-1-conformance; specification v2.1 §2.4): the gas density and
 * methane share its gas-network leakage of that year is priced with. A year
 * without its own values shows the factor library's default beside it. A
 * super_admin granted the company edits and withdraws a year; the masterkey
 * and auditors read it; a standard user is not shown the card.
 */
export function GasCompositionCard({ subsidiaryId, role }: { subsidiaryId: string; role: UserRole | undefined }) {
  const t = useTranslations("subsidiaries.gasComposition");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const showStableError = useStableErrorToast();
  const canRead = can(role, "network_gas_composition.read");
  const canWrite = can(role, "network_gas_composition.write");
  const [data, setData] = useState<NetworkGasCompositionsDTO | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<{ year: number; density: string; share: string } | null>(null);
  const [busyYear, setBusyYear] = useState<number | null>(null);

  // Only the newest read is shown (a slower earlier read never overwrites it).
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setFailed(false);
    try {
      const read = await api.listNetworkGasCompositions(subsidiaryId);
      if (mine === seq.current) setData(read);
    } catch (e) {
      if (mine !== seq.current) return;
      setData(null);
      setFailed(true);
      showStableError(e);
    }
  }, [subsidiaryId, showStableError]);

  useEffect(() => {
    if (canRead) void load();
  }, [canRead, load]);

  // A value opened in one language is never read back in another: "0.75"
  // opened in English and saved after a switch to Turkish would not be 0.75,
  // and "1.234" would be 1,234 (review of 75f16994). The edit is closed.
  useEffect(() => {
    setEditing(null);
  }, [locale]);

  if (!canRead) return null;

  const number = (n: number) => formatNumber(n, locale, { maximumSignificantDigits: 15 });

  function startEdit(row: GasCompositionRow) {
    const start = row.own ?? row.fallback;
    // Lossless, in the reader's locale: a value left untouched goes back exactly as stored.
    setEditing({
      year: row.year,
      density: start ? formatDecimalInput(start.densityKgPerSm3, locale) : "",
      share: start ? formatDecimalInput(start.methaneShare, locale) : "",
    });
  }

  async function save() {
    if (!editing) return;
    const read = readGasComposition(editing.density, editing.share, locale);
    if (!read.ok) {
      toast.error(t(read.issue === "density_invalid" ? "densityInvalid" : "shareInvalid"));
      return;
    }
    setBusyYear(editing.year);
    try {
      await api.putNetworkGasComposition(subsidiaryId, editing.year, read.value);
      toast.success(t("saved", { year: editing.year }));
      setEditing(null);
      await load();
    } catch (e) {
      showError(e);
    } finally {
      setBusyYear(null);
    }
  }

  async function withdraw(year: number) {
    setBusyYear(year);
    try {
      await api.deleteNetworkGasComposition(subsidiaryId, year);
      toast.success(t("withdrawn", { year }));
      if (editing?.year === year) setEditing(null);
      await load();
    } catch (e) {
      showError(e);
    } finally {
      setBusyYear(null);
    }
  }

  return (
    <Card data-testid="gas-composition-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{t("title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">{t("hint")}</p>
        {failed ? (
          <p className="text-sm text-muted-foreground">{t("loadFailed")}</p>
        ) : !data ? (
          <div className="space-y-2" aria-label={t("loading")}>
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-8 animate-pulse rounded-md bg-muted" aria-hidden />
            ))}
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">{t("year")}</th>
                <th className="py-2 pr-3 font-medium">{t("density")}</th>
                <th className="py-2 pr-3 font-medium">{t("share")}</th>
                {canWrite && <th className="py-2 font-medium sr-only">{t("actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {gasCompositionRows(data).map((row) => {
                const isEditing = editing?.year === row.year;
                const busy = busyYear === row.year;
                return (
                  <tr key={row.year} className="border-b border-border/60 last:border-0" data-testid={`gas-composition-${row.year}`}>
                    <td className="py-2 pr-3 font-mono tabular-nums">{row.year}</td>
                    {isEditing ? (
                      <>
                        <td className="py-1.5 pr-3">
                          <Input
                            inputMode="decimal"
                            aria-label={t("densityFor", { year: row.year })}
                            value={editing.density}
                            onChange={(e) => setEditing({ ...editing, density: e.target.value })}
                            className="h-8 w-28"
                          />
                        </td>
                        <td className="py-1.5 pr-3">
                          <Input
                            inputMode="decimal"
                            aria-label={t("shareFor", { year: row.year })}
                            value={editing.share}
                            onChange={(e) => setEditing({ ...editing, share: e.target.value })}
                            className="h-8 w-24"
                          />
                        </td>
                      </>
                    ) : row.own ? (
                      <>
                        <td className="py-2 pr-3 tabular-nums">
                          {number(row.own.densityKgPerSm3)} <Badge variant="secondary" className="ml-1">{t("own")}</Badge>
                        </td>
                        <td className="py-2 pr-3 tabular-nums">{number(row.own.methaneShare)}</td>
                      </>
                    ) : row.fallback ? (
                      <>
                        <td className="py-2 pr-3 tabular-nums text-muted-foreground">
                          {number(row.fallback.densityKgPerSm3)} <span className="text-xs">· {t("default")}</span>
                        </td>
                        <td className="py-2 pr-3 tabular-nums text-muted-foreground">{number(row.fallback.methaneShare)}</td>
                      </>
                    ) : (
                      <td colSpan={2} className="py-2 pr-3 text-xs text-muted-foreground">{t("noDefault")}</td>
                    )}
                    {canWrite && (
                      <td className="py-1.5 text-right whitespace-nowrap">
                        {isEditing ? (
                          <>
                            <Button size="sm" onClick={save} disabled={busy}>{t("save")}</Button>{" "}
                            <Button size="sm" variant="ghost" onClick={() => setEditing(null)} disabled={busy}>{t("cancel")}</Button>
                          </>
                        ) : (
                          <>
                            <Button size="sm" variant="outline" onClick={() => startEdit(row)} disabled={busyYear !== null}
                              aria-label={t("editFor", { year: row.year })}>
                              {t("edit")}
                            </Button>
                            {row.own && (
                              <>
                                {" "}
                                <Button size="sm" variant="ghost" onClick={() => withdraw(row.year)} disabled={busyYear !== null}
                                  aria-label={t("withdrawFor", { year: row.year })}>
                                  {t("withdraw")}
                                </Button>
                              </>
                            )}
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
