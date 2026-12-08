"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "@/lib/api";
import { useStableErrorToast } from "@/lib/i18n/hooks";
import { formatDecimalInput } from "@/lib/i18n/number";
import { editableLeakageDeclaration, readGasComposition } from "@/lib/network-gas-view";
import { type Locale, usesTrCalculationRules } from "@/lib/types";

export function AnnualEditor({ company, year, locale, onSaved }: { company: string; year: number; locale: Locale; onSaved?: () => void }) {
  const t = useTranslations("subsidiaries.gasComposition");
  const showError = useStableErrorToast();
  const [state, setState] = useState<"loading" | "ready" | "unavailable" | "failed">("loading");
  const [reload, setReload] = useState(0);
  const [name, setName] = useState("");
  const [published, setPublished] = useState("");
  const [active, setActive] = useState(false);
  const [density, setDensity] = useState("");
  const [share, setShare] = useState("");
  const [busy, setBusy] = useState(false);
  const [baseline, setBaseline] = useState<[string, string]>(["", ""]);
  useDashboardDirtyForm(state === "ready" && (density !== baseline[0] || share !== baseline[1]));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    async function load() {
      setState("loading");
      const [declaration, subsidiary] = await Promise.all([api.currentDeclaration(year), api.getSubsidiary(company)]);
      if (!current) return;
      if (!editableLeakageDeclaration(declaration, company, year) || !usesTrCalculationRules(subsidiary.geographyCode)) {
        setState("unavailable");
        return;
      }
      const settings = await api.listNetworkGasCompositions(company);
      if (!current) return;
      const release = settings.defaults.find(row => row.reportingYear === year);
      if (!release) { setState("unavailable"); return; }
      const entry = settings.compositions.find(row => row.reportingYear === year);
      const initial = entry ?? release;
      setName(subsidiary.legalName);
      setPublished(t("release", { edition: release.edition, density: formatDecimalInput(release.densityKgPerSm3, locale), share: formatDecimalInput(release.methaneShare, locale) }));
      setBaseline([formatDecimalInput(initial.densityKgPerSm3, locale), formatDecimalInput(initial.methaneShare, locale)]);
      setDensity(formatDecimalInput(initial.densityKgPerSm3, locale));
      setShare(formatDecimalInput(initial.methaneShare, locale));
      setActive(entry?.active === true);
      setState("ready");
    }
    void load().catch(error => { if (current) { showError(error); setState("failed"); } });
    return () => { current = false; };
  }, [company, year, locale, reload, showError, t]);

  async function save(useDefault: boolean) {
    const input = readGasComposition(density, share, locale);
    if (!useDefault && !input.ok) {
      toast.error(t(input.issue === "density_invalid" ? "densityInvalid" : "shareInvalid"));
      return;
    }
    setBusy(true);
    try {
      if (useDefault) await api.deleteNetworkGasComposition(company, year);
      else if (input.ok) await api.putNetworkGasComposition(company, year, input.value);
      onSaved?.();
      if (!mounted.current) return;
      toast.success(t(useDefault ? "withdrawn" : "saved", { year }));
      setReload(n => n + 1);
    } catch (error) {
      if (!mounted.current) return;
      showError(error);
      if (error instanceof ApiError) {
        if (error.status === 403 || error.status === 404) setState("unavailable");
        else if (error.status === 409) setReload(n => n + 1);
      }
    } finally { if (mounted.current) setBusy(false); }
  }
  if (state === "loading") return <p role="status">{t("loading")}</p>;
  if (state === "unavailable") return <p>{t("unavailable")}</p>;
  if (state === "failed") return <Button variant="outline" onClick={() => setReload(n => n + 1)}>{t("retry")}</Button>;
  return <form className="max-w-xl space-y-5 rounded-lg border p-5" onSubmit={event => { event.preventDefault(); void save(false); }}>
    <h2 className="font-semibold">{name} · {year}</h2>
    <p className="text-sm">{published}</p>
    <p role="status">{t(active ? "usingOwn" : "usingDefault")}</p>
    <label className="block">{t("density")}<Input inputMode="decimal" value={density} onChange={event => setDensity(event.target.value)} /></label>
    <label className="block">{t("share")}<Input inputMode="decimal" value={share} onChange={event => setShare(event.target.value)} /></label>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={busy}>{t("selectOwn")}</Button>
      {active && <Button type="button" variant="outline" disabled={busy} onClick={() => void save(true)}>{t("selectDefault")}</Button>}
    </div>
  </form>;
}
