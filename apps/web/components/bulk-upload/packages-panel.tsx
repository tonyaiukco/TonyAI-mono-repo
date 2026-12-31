"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { CheckCircle2, Loader2, RotateCw, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { UploadSummary } from "./upload-summary";
import { api } from "@/lib/api";
import { useAuthStore } from "@/lib/store";
import { PackageSheet } from "@/components/fuel-packages/package-sheet";
import {
  mergeFormation,
  allFileTargets,
  sendWaits,
  heldAfterSend,
  heldForOpenPackages,
  newerWins,
  sendResultKey,
  continueBulkUpload,
  emptyHeldEvidence,
  formUntilSettled,
  formatDecimalText,
  packageKey,
  type BulkSendOutcome,
  type HeldPackageEvidence,
  type PackageResult,
} from "@/lib/bulk-flow-view";
import { useDescribeError, useErrorToast } from "@/lib/i18n/hooks";
import { formatNumber } from "@/lib/i18n/number";
import type { BulkPackageRefusalDTO, Locale } from "@/lib/types";
import { BULK_SEND_DEPS, codeAsError } from "./deps";
import { EvidencePicker } from "./step-preview";

/**
 * After a send, or when an unfinished upload is resumed from "Son
 * yüklemeler" (spec "An interrupted send is resumed and stores nothing
 * twice"; `fuel-batch-review` "A package is sent only with evidence"): the
 * packages formed, each with its state; a package without evidence waits
 * for it; an entity whose package keeps being refused can be left out.
 */
export function PackagesPanel({
  uploadId,
  initial,
  evidence,
  names,
  onChanged,
  onClose,
}: {
  uploadId: string;
  /** The send's outcome; null to resume an upload (forms what remains, then waits for evidence). */
  initial: BulkSendOutcome | null;
  /** Documents chosen before the send that no package took (`heldAfterSend`). */
  evidence?: HeldPackageEvidence<File>;
  /** An entity's name: the preview's plan, else the reader's register. */
  names: (subsidiaryId: string, locationId: string | null) => string;
  onChanged: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("bulkFlow");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const describe = useDescribeError();
  const showError = useErrorToast();
  const [outcome, setOutcome] = useState<BulkSendOutcome | null>(initial);
  const [held, setHeld] = useState<HeldPackageEvidence<File>>(() => evidence ?? emptyHeldEvidence());
  const [working, setWorking] = useState<"loading" | "submitting" | "releasing" | null>(initial ? null : "loading");
  const [releasing, setReleasing] = useState<BulkPackageRefusalDTO | null>(null);
  // A returned package's sheet, where its approver's note is read (D9).
  const [openPackage, setOpenPackage] = useState<string | null>(null);
  const { user } = useAuthStore();

  // Overlapping reads (a resume, a send, two steps on the package sheet): only
  // the latest one's answer is applied (external review 2, D9).
  const runs = useRef(newerWins());

  async function resume() {
    const run = runs.current.begin();
    setWorking("loading");
    try {
      const { formation, formationError } = await formUntilSettled(BULK_SEND_DEPS.formPackages, uploadId, null);
      if (!runs.current.isLatest(run)) return;
      setOutcome((prev) => {
        const packages = mergeFormation(prev?.packages ?? [], formation);
        return { uploadId, formation, formationError, packages, unfinished: formation.unfinished };
      });
      // A package sent again from its sheet meanwhile keeps no held file here.
      setHeld((h) => heldForOpenPackages(h, formation.packages));
    } catch (error) {
      if (!runs.current.isLatest(run)) return;
      showError(error);
      setOutcome((prev) => ({ uploadId, formation: prev?.formation ?? null, formationError: error, packages: prev?.packages ?? [], unfinished: true }));
    } finally {
      if (runs.current.isLatest(run)) setWorking(null);
    }
  }

  useEffect(() => {
    if (!initial) void resume();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  async function submit() {
    const run = runs.current.begin();
    setWorking("submitting");
    try {
      // The packages as shown: a returned one given a document here is tried again.
      const next = await continueBulkUpload(BULK_SEND_DEPS, uploadId, held, { first: null, submitUnheld: true, previous: outcome?.packages });
      onChanged();
      // A read started on the package sheet meanwhile may hold the state from
      // before this send: read the packages again, now (external review 3, P2).
      if (!runs.current.isLatest(run)) {
        void resume();
        return;
      }
      if (next.formation === null) {
        // Stopped before anything was attached or sent: what is on screen
        // stands, the documents chosen for it too; a resume reads the rest.
        showError(next.formationError);
        setOutcome({ ...next, formation });
        return;
      }
      setOutcome(next);
      setHeld(heldAfterSend(held, next));
      // Said only when every package was submitted (external review 2, D9).
      if (sendResultKey(next) === "done") toast.success(t("result.done"));
    } finally {
      if (runs.current.isLatest(run)) setWorking(null);
    }
  }

  async function release(refusal: BulkPackageRefusalDTO) {
    setWorking("releasing");
    try {
      const answer = await api.releaseBulkUploadEntity(uploadId, { subsidiaryId: refusal.subsidiaryId, locationId: refusal.locationId });
      toast.success(t("result.released", { rows: formatNumber(answer.released.rows, locale) }));
      onChanged();
      setWorking(null);
      await resume();
    } catch (error) {
      showError(error);
      setWorking(null);
    } finally {
      setReleasing(null);
    }
  }

  const amount = (text: string) => t("units.litres", { value: formatDecimalText(text, locale) });
  const formation = outcome?.formation ?? null;
  const packages = outcome?.packages ?? [];
  const refused = formation?.refused ?? [];
  // The shared file goes to waiting drafts only; the send runs when a draft
  // waits or a returned package was added to (D9; QA review P3-1).
  const allTargets = allFileTargets(packages);
  const sendable = sendWaits(packages, held);
  const busy = working !== null;

  function state(p: PackageResult) {
    switch (p.outcome.kind) {
      case "submitted":
        return (
          <Badge className="gap-1 bg-emerald-600">
            <CheckCircle2 className="h-3 w-3" />
            {t("result.submitted")}
          </Badge>
        );
      case "not_open":
        return <Badge variant="secondary">{t(`packageStatus.${p.outcome.status}`)}</Badge>;
      case "needs_evidence":
        return (
          <span className="text-xs font-medium text-amber-700" role="status" data-testid="bulk-package-needs-evidence">
            {t("preview.needsEvidence")}
          </span>
        );
      case "returned":
        return (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs font-medium text-amber-700"
            onClick={() => setOpenPackage(p.fuelBatchId)}
            // Not while a send runs: a step on the sheet would race it.
            disabled={busy}
            data-testid="bulk-package-returned"
          >
            {t("result.returned")}
          </Button>
        );
      case "failed":
        return (
          <span className="text-xs font-medium text-destructive" role="status">
            {t("result.failed", { reason: describe(codeAsError(p.outcome.code)).title })}
          </span>
        );
    }
  }

  return (
    <div className="space-y-4" data-testid="bulk-packages-panel">
      {outcome && !working && <UploadSummary key={uploadId} id={uploadId} companyName={id => names(id, null)} />}
      {working === "loading" && !outcome && (
        <div className="space-y-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}

      {outcome && (
        <p
          role="status"
          className={sendResultKey(outcome) === "done" ? "text-sm font-medium text-emerald-700" : "text-sm text-amber-800"}
          data-testid="bulk-result-status"
        >
          {t(`result.${sendResultKey(outcome)}`)}
        </p>
      )}

      {/* Said for as long as it stands: a toast alone passes, and only this names what to do. Taken away while a step runs, so that the same refusal again is announced again. */}
      {!busy && outcome?.formationError != null && (
        <p role="alert" className="text-sm text-destructive" data-testid="bulk-formation-stopped">
          {describe(outcome.formationError).title}
        </p>
      )}

      {formation && formation.stagedRows > 0 && (
        <p className="text-xs text-muted-foreground">{t("result.stagedRows", { count: formatNumber(formation.stagedRows, locale) })}</p>
      )}

      {outcome && (outcome.formation === null || outcome.formationError != null) && (
        <Button type="button" variant="outline" className="gap-2" disabled={busy} onClick={() => void resume()} data-testid="bulk-resume">
          {working === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
          {working === "loading" ? t("result.resuming") : t("result.resume")}
        </Button>
      )}

      {refused.length > 0 && (
        <section className="space-y-2 rounded-md border border-amber-300 bg-amber-50/60 p-3" data-testid="bulk-refused">
          <h3 className="text-sm font-semibold text-amber-900">{t("result.refusedTitle")}</h3>
          {refused.map((r) => (
            <div key={packageKey(r)} className="flex flex-wrap items-center justify-between gap-2 text-sm text-amber-900">
              <span>
                {t("result.refusedLine", {
                  entity: names(r.subsidiaryId, r.locationId),
                  rows: formatNumber(r.rows, locale),
                  reason: describe(codeAsError(r.code)).title,
                })}
              </span>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setReleasing(r)} data-testid="bulk-release">
                {t("result.release")}
              </Button>
            </div>
          ))}
        </section>
      )}

      {packages.length > 0 && (
        <div className="divide-y rounded-lg border">
          {packages.map((p) => {
            const key = packageKey(p);
            const open = p.outcome.kind === "needs_evidence" || p.outcome.kind === "failed" || p.outcome.kind === "returned";
            return (
              <div key={p.fuelBatchId} className="space-y-2 p-3" data-testid="bulk-result-package">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{names(p.subsidiaryId, p.locationId)}</p>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {t("values.rows", { count: formatNumber(p.rows, locale) })} · {amount(p.quantity)}
                    </p>
                  </div>
                  {state(p)}
                </div>
                {p.submitRefusal && (
                  <p className="text-xs text-destructive" role="status" data-testid="bulk-package-submit-refused">
                    {t("result.failed", { reason: describe(codeAsError(p.submitRefusal)).title })}
                  </p>
                )}
                {p.evidenceFailures.map((f) => (
                  <p key={`${f.fileName}-${f.code}`} className="text-xs text-destructive">
                    {t("result.evidenceFailed", { name: f.fileName, reason: describe(codeAsError(f.code)).title })}
                  </p>
                ))}
                {open && (
                  <EvidencePicker
                    files={held.byPackage[key] ?? []}
                    onChange={(files) => setHeld((h) => ({ ...h, byPackage: { ...h.byPackage, [key]: files } }))}
                    label={t("preview.addEvidence")}
                    disabled={busy}
                    testId="bulk-result-evidence"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* For one package its own picker is enough, but a file already held for all is shown beside it. */}
      {(allTargets.length > 1 || (allTargets.length === 1 && held.all.length > 0)) && (
        <div className="space-y-1 rounded-md border border-dashed p-3">
          <p className="text-sm font-medium">{t("preview.addToAll")}</p>
          <EvidencePicker files={held.all} onChange={(all) => setHeld((h) => ({ ...h, all }))} label={t("preview.addToAll")} disabled={busy} />
        </div>
      )}

      <div className="flex flex-wrap justify-between gap-2">
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
          {t("startOver")}
        </Button>
        {sendable && (
          <Button type="button" className="gap-2" disabled={busy} onClick={() => void submit()} data-testid="bulk-submit-packages">
            {working === "submitting" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            {working === "submitting" ? t("result.submitting") : t("result.submitPackages")}
          </Button>
        )}
      </div>

      <PackageSheet
        batchId={openPackage}
        viewer={user ? { id: user.id, role: user.role } : null}
        onClose={() => setOpenPackage(null)}
        // A step taken on the sheet (sent again, withdrawn) is read back here
        // too, not only in the recent uploads list (external review P2).
        onChanged={() => {
          onChanged();
          void resume();
        }}
      />

      <AlertDialog open={releasing !== null} onOpenChange={(open) => !open && setReleasing(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("result.releaseConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {releasing &&
                t("result.releaseConfirmBody", {
                  rows: formatNumber(releasing.rows, locale),
                  entity: names(releasing.subsidiaryId, releasing.locationId),
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => releasing && void release(releasing)}>
              {t("result.release")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
