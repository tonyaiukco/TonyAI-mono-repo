"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { CheckCircle2, History, Loader2, Paperclip, Radio, RotateCcw, Send, Undo2, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { FuelBatchTrail } from "@/components/record-trail";
import { api } from "@/lib/api";
import { splitSummary, type AssistantKey } from "@/lib/evidence-assistant-view";
import { batchActions, batchTitle, isPackage, isRevised, reviewKey, takesIntoReview, type Viewer } from "@/lib/fuel-batch-view";
import { useErrorToast } from "@/lib/i18n/hooks";
import { formatComputedAmount } from "@/lib/i18n/number";
import { mayReadFuelBatchTrail, PERIOD_VALUES, type EvidenceSplitDTO, type FuelBatchDetailDTO, type Locale } from "@/lib/types";
import { EvidenceFiles, useQuantityText } from "./common";
import { PackageSummary } from "./package-summary";
import { LegacyBatchRows, PackageRows } from "./package-rows";

/**
 * One package: its records, its evidence, its rows in a table, and the steps
 * the viewer may take. A decision names the submission the sheet loaded, so a
 * package recalled and resubmitted meanwhile is refused (`record_changed`)
 * and the sheet reloads. `takeIntoReview`: opened from the review queue, a
 * submitted package the viewer decides is taken into review, which closes its
 * recall. A provider batch formed before phase3 shows its old rows and is
 * decided as before; nothing of it is edited here.
 *
 * No evidence-reading indicator ("A package shows no evidence-reading
 * indicator"): the files are listed to open or download, and nothing compares
 * them with the package's figures.
 */
export function PackageSheet({
  batchId,
  viewer,
  takeIntoReview = false,
  onClose,
  onChanged,
}: {
  batchId: string | null;
  viewer: Viewer | null;
  takeIntoReview?: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("fuel");
  const tAssistant = useTranslations("evidenceAssistant");
  const tTrail = useTranslations("recordTrail");
  const tMonths = useTranslations("periods.values");
  const tStatus = useTranslations("recordStatus.label");
  const tTypes = useTranslations("dataEntry.activityTypes");
  const locale = useLocale() as Locale;
  const showError = useErrorToast();
  const quantity = useQuantityText();
  const [rowsOpen, setRowsOpen] = useState(false);
  const [trailOpen, setTrailOpen] = useState(false);
  /**
   * Every step this sheet has seen land on the package: a file attached or
   * removed changes neither its status nor its submit time, and an open
   * history must still be read again.
   */
  const [steps, setSteps] = useState(0);
  const [batch, setBatch] = useState<FuelBatchDetailDTO | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [variance, setVariance] = useState("");
  useDashboardDirtyForm(!!batchId && (reason !== "" || variance !== ""));
  /** What the last upload's split did, for its uploader (inc29 D10), when the deployment reads evidence; cleared with the package. */
  const [split, setSplit] = useState<{ split: EvidenceSplitDTO; keptWhole: boolean } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  /** The submissions this sheet has taken into review, by package and submission (a resubmission is a new one). */
  const opened = useRef<Set<string>>(new Set());
  /**
   * This opening of the sheet: every answer is tied to the opening that asked
   * for it, so one for another package — or for an earlier opening of this
   * same package, closed and opened again — is late and dropped.
   */
  const opening = useRef(0);
  const isCurrent = (token: number) => opening.current === token;

  const load = useCallback(async (id: string, token: number) => {
    const detail = await api.getFuelBatch(id, true);
    if (opening.current !== token) return null;
    setBatch(detail);
    return detail;
  }, []);

  useEffect(() => {
    const token = ++opening.current;
    setBatch(null);
    setTrailOpen(false);
    setRowsOpen(false);
    setReason("");
    setVariance("");
    setSplit(null);
    if (!batchId) return;
    const id = batchId;
    (async () => {
      try {
        const detail = await load(id, token);
        if (!detail) return;
        // Only the package still open, at the submission it shows, and once per submission.
        if (takeIntoReview && isCurrent(token) && takesIntoReview(detail, viewer, opened.current)) {
          const key = reviewKey(detail);
          opened.current.add(key);
          // A failed take is not a taken one: reopening the package tries again.
          const reviewed = await api.reviewFuelBatch(id, { seenSubmittedAt: detail.submittedAt }, true).catch((error: unknown) => {
            opened.current.delete(key);
            throw error;
          });
          onChanged();
          if (!isCurrent(token)) return;
          setBatch(reviewed);
          setSteps((n) => n + 1);
        }
      } catch (error) {
        if (isCurrent(token)) showError(error);
      }
    })();
    // Leaving (another package, the sheet closed, the page left): this opening's
    // late answers are dropped, and none takes a package into review unseen.
    return () => {
      if (opening.current === token) opening.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId]);

  async function run(step: () => Promise<FuelBatchDetailDTO | unknown>, done: string, close = false) {
    if (!batch) return;
    // The package and opening shown when the button was pressed: its answer never lands on another.
    const id = batch.id;
    const token = opening.current;
    setBusy(true);
    try {
      const out = await step();
      toast.success(done);
      onChanged();
      if (!isCurrent(token)) return;
      setSteps((n) => n + 1);
      if (close) {
        onClose();
        return;
      }
      if (out && typeof out === "object" && "records" in (out as object)) setBatch(out as FuelBatchDetailDTO);
      else await load(id, token);
    } catch (error) {
      showError(error);
      // A stale answer (recalled, resubmitted, decided elsewhere): show the package as it is now.
      await load(id, token).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  const actions = batch ? batchActions(batch, viewer) : null;
  const seen = batch?.submittedAt ?? null;
  const pkg = batch && isPackage(batch) ? batch.package : null;

  return (
    <Sheet open={batchId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-4xl" data-testid="package-sheet">
        {!batch || !actions ? (
          <div className="flex items-center gap-2 p-6 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("loading")}</div>
        ) : (
          <div className="space-y-5 p-1">
            <SheetHeader>
              <SheetTitle className="flex flex-wrap items-center gap-2">
                <span className={pkg ? undefined : "font-mono"}>{pkg ? pkg.entityName : batchTitle(batch)}</span>
                <Badge variant="outline">{t(`status.${batch.status}`)}</Badge>
                {isRevised(batch) && <Badge className="bg-amber-500/15 text-amber-700">{t("card.revised")}</Badge>}
                {pkg?.enteredByCentralReporter && (
                  <Badge variant="outline" className="gap-1 border-primary/40 text-primary">
                    <Radio className="h-3 w-3" aria-hidden />
                    {t("card.centralReporter")}
                  </Badge>
                )}
              </SheetTitle>
              <SheetDescription>
                {pkg
                  ? [pkg.locationId ? batch.subsidiaryName : null, pkg.fileName].filter(Boolean).join(" · ")
                  : [batch.subsidiaryName, batch.accountCode, batch.usage ? t(`usages.${batch.usage}`) : null, t("card.legacy")].filter(Boolean).join(" · ")}
              </SheetDescription>
              {/* The package's history (INC-2.6 §1.2): the record's trail at package level. */}
              {mayReadFuelBatchTrail(viewer, batch) && (
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto self-start p-0 text-xs gap-1"
                  onClick={() => setTrailOpen(true)}
                  aria-label={tTrail("batchOpenLabel")}
                  data-testid="batch-sheet-history"
                >
                  <History className="h-3.5 w-3.5" aria-hidden="true" />
                  {tTrail("open")}
                </Button>
              )}
            </SheetHeader>

            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-muted-foreground">{pkg ? t("card.uploader") : t("card.author")}</dt>
                <dd>{(pkg ? pkg.uploader.name : batch.createdByName) ?? "—"}</dd>
              </div>
              {batch.approver && (
                <div><dt className="text-muted-foreground">{t("card.decidedBy")}</dt><dd>{t(`card.approver.${batch.approver}`)}</dd></div>
              )}
              <div>
                <dt className="text-muted-foreground">{t("sheet.total")}</dt>
                <dd className="tabular-nums" data-testid="package-sheet-total">
                  {quantity(batch.litres, pkg?.unit ?? "litres")}
                  {batch.tCo2e !== null && ` · ${formatComputedAmount(batch.tCo2e, locale)} tCO₂e`}
                </dd>
              </div>
              {batch.reviewNote && <div className="col-span-2"><dt className="text-muted-foreground">{t("sheet.returnReason")}</dt><dd>{batch.reviewNote}</dd></div>}
              {batch.varianceReason && <div className="col-span-2"><dt className="text-muted-foreground">{t("sheet.varianceReason")}</dt><dd>{batch.varianceReason}</dd></div>}
              {batch.withdrawnReason && <div className="col-span-2"><dt className="text-muted-foreground">{t("sheet.withdrawReason")}</dt><dd>{batch.withdrawnReason}</dd></div>}
            </dl>

            {pkg ? <PackageSummary key={batch.id} id={batch.id} /> : (
            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t("sheet.records")}</h3>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("sheet.period")}</TableHead>
                    <TableHead>{t("sheet.fuel")}</TableHead>
                    <TableHead className="text-right">{t("sheet.quantity")}</TableHead>
                    <TableHead className="text-right">tCO₂e</TableHead>
                    <TableHead>{t("sheet.recordStatus")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {batch.records.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        {r.month === null ? t("sheet.yearly", { year: String(r.reportingYear) }) : `${tMonths(PERIOD_VALUES.monthly[r.month - 1]!)} ${r.reportingYear}`}
                      </TableCell>
                      <TableCell>{tTypes.has(r.activityType as never) ? tTypes(r.activityType as never) : r.activityType}</TableCell>
                      <TableCell className="text-right tabular-nums">{quantity(r.litres, "litres")}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.tCo2e === null ? "—" : formatComputedAmount(r.tCo2e, locale)}</TableCell>
                      <TableCell>{tStatus(r.status)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </section>
            )}

            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t("sheet.files")}</h3>
              <EvidenceFiles
                files={batch.evidence}
                testId="package-sheet-evidence"
                disabled={busy}
                onDetach={actions.files ? (evidenceId) => void run(() => api.detachFuelBatchEvidence(batch.id, evidenceId), t("sheet.detached")) : undefined}
              />
              {actions.files && (
                <div className="flex items-center gap-2">
                  <Input ref={file} type="file" accept=".pdf,.jpg,.jpeg,.png,.xlsx" className="max-w-xs" disabled={busy} aria-label={t("sheet.attach")} />
                  <Button size="sm" variant="outline" className="gap-1" disabled={busy}
                    onClick={() => {
                      const chosen = file.current?.files?.[0];
                      if (!chosen) return;
                      const token0 = opening.current;
                      const id = batch.id;
                      void run(async () => {
                        const uploaded = await api.uploadFuelBatchEvidence(id, chosen);
                        if (opening.current === token0) setSplit(uploaded.split ? { split: uploaded.split, keptWhole: uploaded.source === undefined } : null);
                        return uploaded;
                      }, t("sheet.attached")).then(() => {
                        if (file.current) file.current.value = "";
                      });
                    }}>
                    <Paperclip className="h-4 w-4" />
                    {t("sheet.attach")}
                  </Button>
                </div>
              )}
              {split && <SplitSummary split={split.split} keptWhole={split.keptWhole} t={tAssistant as unknown as (key: AssistantKey, values?: Record<string, string | number>) => string} locale={locale} />}
            </section>

            <Button variant="outline" aria-expanded={rowsOpen} onClick={() => setRowsOpen((open) => !open)}>
              {t(rowsOpen ? "sheet.hideRows" : "sheet.showRows")}
            </Button>
            {rowsOpen && (pkg ? <PackageRows key={batch.id} batchId={batch.id} pkg={pkg} /> : <LegacyBatchRows key={batch.id} batchId={batch.id} />)}

            {(actions.submit || actions.recall || actions.withdraw || actions.decide) && (
              <section className="space-y-3 rounded-md border p-3">
                {actions.submit && (
                  <div className="space-y-2">
                    <Label htmlFor="batch-variance">{t("sheet.varianceLabel")}</Label>
                    <Input id="batch-variance" value={variance} maxLength={500} onChange={(e) => setVariance(e.target.value)} placeholder={t("sheet.variancePlaceholder")} />
                  </div>
                )}
                {(actions.withdraw || actions.decide) && (
                  <div className="space-y-2">
                    <Label htmlFor="batch-reason">{actions.decide ? t("sheet.returnReason") : t("sheet.withdrawReason")}</Label>
                    <Textarea id="batch-reason" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  {actions.submit && (
                    <Button className="gap-1" disabled={busy}
                      onClick={() => run(() => api.submitFuelBatch(batch.id, variance.trim() ? { varianceReason: variance.trim() } : {}), t("sheet.submitted"))}>
                      <Send className="h-4 w-4" />{t("sheet.submit")}
                    </Button>
                  )}
                  {actions.recall && (
                    <Button variant="outline" className="gap-1" disabled={busy} onClick={() => run(() => api.recallFuelBatch(batch.id), t("sheet.recalled"))}>
                      <Undo2 className="h-4 w-4" />{t("sheet.recall")}
                    </Button>
                  )}
                  {actions.withdraw && (
                    <Button variant="outline" className="gap-1 text-red-700" disabled={busy || reason.trim() === ""}
                      onClick={() => run(() => api.withdrawFuelBatch(batch.id, { reason: reason.trim() }), t("sheet.withdrawn"), true)}>
                      <RotateCcw className="h-4 w-4" />{t("sheet.withdraw")}
                    </Button>
                  )}
                  {actions.decide && (
                    <>
                      <Button className="gap-1" disabled={busy}
                        onClick={() => run(() => api.approveFuelBatch(batch.id, { seenSubmittedAt: seen }), t("sheet.approved"), true)}>
                        <CheckCircle2 className="h-4 w-4" />{t("sheet.approve")}
                      </Button>
                      <Button variant="outline" className="gap-1 text-red-700" disabled={busy || reason.trim() === ""}
                        onClick={() => run(() => api.rejectFuelBatch(batch.id, { varianceReason: reason.trim(), seenSubmittedAt: seen }), t("sheet.returned"), true)}>
                        <XCircle className="h-4 w-4" />{t("sheet.return")}
                      </Button>
                    </>
                  )}
                </div>
              </section>
            )}
          </div>
        )}
      </SheetContent>
      <FuelBatchTrail
        batchId={batch?.id ?? null}
        // Any step that lands while the history is open (the opening's take into
        // review, a file attached or removed) re-reads it.
        revision={batch ? `${batch.status}|${batch.submittedAt ?? ""}|${steps}` : undefined}
        open={trailOpen && batch !== null}
        onOpenChange={setTrailOpen}
      />
    </Sheet>
  );
}

/** A split upload's summary for its uploader (inc29-evidence-assistant, D10): only when the deployment reads evidence. */
function SplitSummary({ split, keptWhole, t, locale }: { split: EvidenceSplitDTO; keptWhole: boolean; t: (key: AssistantKey, values?: Record<string, string | number>) => string; locale: Locale }) {
  const words = splitSummary(split, { t, locale }, keptWhole);
  return (
    <div className="space-y-1 rounded-md border bg-muted/40 p-2 text-sm" data-testid="evidence-split-summary">
      {words.keptWhole && <p className="font-medium">{words.keptWhole}</p>}
      {words.attached && <p>{words.attached}</p>}
      {words.heading && (
        <>
          <p className="text-muted-foreground">{words.heading}</p>
          <ul className="list-inside list-disc text-xs">
            {words.notAttached.map((line) => <li key={line} className="font-mono">{line}</li>)}
          </ul>
        </>
      )}
      {words.failed && <p className="text-amber-700">{words.failed}</p>}
    </div>
  );
}
