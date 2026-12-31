"use client";

import { useDashboardDirtyForm } from "@/lib/dashboard-navigation";
import { useEffect, useReducer, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { toast } from "sonner";
import { BookMarked, Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { api, ApiError } from "@/lib/api";
import {
  BULK_STEPS,
  INITIAL_BULK_FLOW,
  bulkFlowReducer,
  bulkSelection,
  choicesRequest,
  emptyHeldEvidence,
  heldAfterSend,
  managedBulkCategories,
  savesRowHidingAnswers,
  needsFileEntity,
  packageKey,
  sendBulkUpload,
  stepReachable,
  valuesRequest,
  type BulkFlowAction,
  type BulkFlowState,
  type BulkSendOutcome,
  type BulkStep,
  type HeldPackageEvidence,
} from "@/lib/bulk-flow-view";
import {
  VERDICT_DEBOUNCE_MS,
  afterVerdict,
  eligibilityPanel,
  parseVerdictRequestKey,
  valuesNextEnabled,
  valuesProgress,
  verdictRequestKey,
} from "@/lib/bulk-eligibility-view";
import {
  IDLE_VERDICT_QUEUE,
  askVerdict,
  dropVerdicts,
  inFlightFor,
  switchSelection,
  verdictReturned,
  type VerdictQueue,
  type VerdictRequest,
} from "@/lib/bulk-verdict-queue";
import { useErrorToast } from "@/lib/i18n/hooks";
import { bulkDefinitionFor, type AuthUser, type BulkEligibilityDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import { BULK_SEND_DEPS } from "./deps";
import { PackagesPanel } from "./packages-panel";
import { RecentUploads } from "./recent-uploads";
import { SavedMappings } from "./saved-mappings";
import { StepColumns } from "./step-columns";
import { StepFile } from "./step-file";
import { StepPreview } from "./step-preview";
import { StepValues } from "./step-values";
import { useBulkEntities } from "./use-bulk-entities";

/** The packages shown in place of the steps: after a send, or an unfinished upload resumed. */
interface PackagesView {
  uploadId: string;
  initial: BulkSendOutcome | null;
  /** What the send left held. */
  evidence?: HeldPackageEvidence<File>;
  /** Entity key → the preview plan's name. */
  planNames: Map<string, string>;
}

/**
 * "Toplu yükleme" (phase3 design D12): the four-step upload over the
 * category's field definition, with "Son yüklemeler" under it and, for a
 * masterkey or a central reporter, "Kayıtlı eşleştirmeler". The steps hold
 * the column and value choices until send; the file is stored once as a
 * draft and named by id from then on, so going back never asks for it again.
 */
export function BulkUploadBox({
  category,
  user,
  onSent,
}: {
  category: string;
  user: Pick<AuthUser, "role" | "access" | "selectedMembership"> | null;
  onSent?: () => void;
}) {
  const t = useTranslations("bulkFlow");
  const tCommon = useTranslations("common");
  const showError = useErrorToast();
  const definition = bulkDefinitionFor(category);
  const [state, dispatch] = useReducer(bulkFlowReducer, INITIAL_BULK_FLOW);
  const [held, setHeld] = useState<HeldPackageEvidence<File>>(emptyHeldEvidence);
  const [packagesView, setPackagesView] = useState<PackagesView | null>(null);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [recentKey, setRecentKey] = useState(0);
  const [mappingsOpen, setMappingsOpen] = useState(false);
  useDashboardDirtyForm(!packagesView && state.step !== "file");
  const top = useRef<HTMLDivElement>(null);
  const entities = useBulkEntities();
  const managesMappings = managedBulkCategories(user).includes(category);
  // The values step's verdict (phase3-round2 PR2, tasks 5.1/5.2): the request
  // the values on screen answer; a different request (an answer changed) is
  // sent again after a pause, and Next waits for its verdict. Each request is
  // a write on the server, so one is in flight at a time and only the latest
  // answers trail it (review fix 5, `bulk-verdict-queue`).
  const [verdictKey, setVerdictKey] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const verdictQueue = useRef<VerdictQueue>(IDLE_VERDICT_QUEUE);
  // Settles when the request in flight returns; it never rejects.
  const verdictInFlight = useRef<Promise<void>>(Promise.resolve());
  // Whether the last verdict for this upload left a draft; unknown (null) for an upload not yet checked here.
  const lastDraft = useRef<{ uploadId: string; draft: boolean } | null>(null);
  // The selection on screen (`bulkSelection`: the upload, its sheet and header
  // row): a values answer for another one (left while its request was in
  // flight) is not applied — the reducer refuses it as well.
  const selection = bulkSelection(state);
  const activeSelection = useRef<string | null>(null);
  const wantedKey = state.step === "values" && state.values && selection ? verdictRequestKey(selection, choicesRequest(state)) : null;

  /**
   * A positive count made the intake a resumable draft, and a later zero or
   * unresolved verdict retires or demotes it: the recent uploads are read
   * again either way, the first verdict included (`afterVerdict`).
   */
  function noteVerdict(uploadId: string, eligibility: BulkEligibilityDTO | undefined) {
    const { last, refreshRecent } = afterVerdict(lastDraft.current, uploadId, eligibility);
    lastDraft.current = last;
    if (refreshRecent) setRecentKey((k) => k + 1);
  }

  /** Sends one values request of the queue; what it returns decides what is shown and what is sent next. */
  function sendVerdict(request: VerdictRequest) {
    setChecking(true);
    const { uploadId } = request;
    const { request: body } = parseVerdictRequestKey(request.key);
    verdictInFlight.current = api.bulkUploadValues(uploadId, body).then(
      (values) => {
        // Every answer was written on the server, shown or not: it counts for the recent uploads.
        noteVerdict(uploadId, values.eligibility);
        settleVerdict(request, () => {
          dispatch({ type: "valuesLoaded", selection: request.selection, values });
          setVerdictKey(request.key);
        });
      },
      (error: unknown) => settleVerdict(request, () => showError(error)),
    );
  }

  function settleVerdict(request: VerdictRequest, show: () => void) {
    const step = verdictReturned(verdictQueue.current, request.id);
    verdictQueue.current = step.queue;
    if (step.show && request.selection === activeSelection.current) show();
    if (step.send) sendVerdict(step.send);
    else if (step.idle) setChecking(false);
  }

  // Another selection on screen (another upload, sheet or header row) drops
  // the earlier one's queue: its trailing answers are not sent and its request
  // in flight is not shown.
  useEffect(() => {
    activeSelection.current = selection;
    verdictQueue.current = switchSelection(verdictQueue.current, selection);
  }, [selection]);

  useEffect(() => {
    const uploadId = state.uploadId;
    if (wantedKey === null || !uploadId || !selection) return;
    // Answers back to the verdict on screen need no request — unless one is in
    // flight for this upload, whose write the latest answers must follow.
    if (wantedKey === verdictKey && !inFlightFor(verdictQueue.current, uploadId)) return;
    const timer = setTimeout(() => {
      const step = askVerdict(verdictQueue.current, { uploadId, selection, key: wantedKey });
      verdictQueue.current = step.queue;
      if (step.send) sendVerdict(step.send);
    }, VERDICT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // The request (its key, which names the selection) and the upload decide the read; the reducer state is read through the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey, verdictKey, state.uploadId, selection]);

  if (!definition) return null;

  const verdictFresh = wantedKey !== null && wantedKey === verdictKey && !checking;

  /** Applies an action and answers the state it leads to, for a load that must read it now. */
  function apply(action: BulkFlowAction): BulkFlowState {
    dispatch(action);
    return bulkFlowReducer(state, action);
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  // Each read names the selection it is for: a late answer after another
  // upload, sheet or header row came on screen is refused by the reducer, so
  // it neither fills nor advances the one on screen, whose own read still runs.
  const toColumns = (from: BulkFlowState = state) =>
    run(async () => {
      const asked = bulkSelection(from);
      if (!from.uploadId || !asked) return;
      if (from.columnsInfo === null) dispatch({ type: "columnsLoaded", selection: asked, info: await api.bulkUploadColumns(from.uploadId) });
      dispatch({ type: "goTo", step: "columns", selection: asked });
    });

  const toValues = (from: BulkFlowState = state) =>
    run(async () => {
      const asked = bulkSelection(from);
      if (!from.uploadId || !asked) return;
      if (from.values === null) {
        const uploadId = from.uploadId;
        // The values are read anew: nothing trailing is sent, the request in
        // flight is not shown, and this one waits for the upload's own request
        // in flight (one at a time); another upload's does not hold it up.
        verdictQueue.current = dropVerdicts(verdictQueue.current);
        while (inFlightFor(verdictQueue.current, uploadId)) await verdictInFlight.current;
        const request = valuesRequest(from);
        const values = await api.bulkUploadValues(uploadId, request);
        // The first check may already make the intake a draft (review N5).
        noteVerdict(uploadId, values.eligibility);
        // Another upload, sheet or header row came on screen meanwhile: this answer is not its values.
        if (asked !== activeSelection.current) return;
        dispatch({ type: "valuesLoaded", selection: asked, values });
        // The verdict on screen answers this request; answers kept from before are sent next.
        setVerdictKey(verdictRequestKey(asked, request));
      }
      dispatch({ type: "goTo", step: "values", selection: asked });
    });

  const toPreview = (from: BulkFlowState = state) =>
    run(async () => {
      const asked = bulkSelection(from);
      if (!from.uploadId || !asked) return;
      dispatch({ type: "previewLoaded", selection: asked, preview: await api.previewBulkUpload(from.uploadId, choicesRequest(from)) });
      dispatch({ type: "goTo", step: "preview", selection: asked });
    });

  async function send() {
    if (!state.uploadId || !state.preview) return;
    const planNames = new Map(state.preview.packages.map((p) => [packageKey(p), p.name]));
    setSending(true);
    try {
      const request = { ...choicesRequest(state), previewToken: state.preview.previewToken };
      const outcome = await sendBulkUpload(BULK_SEND_DEPS, state.uploadId, request, held);
      toast.success(t("result.sent"));
      setPackagesView({ uploadId: state.uploadId, initial: outcome, evidence: heldAfterSend(held, outcome), planNames });
      dispatch({ type: "reset" });
      setHeld(emptyHeldEvidence());
      setRecentKey((k) => k + 1);
      onSent?.();
    } catch (error) {
      showError(error);
      if (error instanceof ApiError && error.code === "bulk_preview_required") {
        dispatch({ type: "previewExpired" });
        setHeld(emptyHeldEvidence());
        await toValues({ ...state, values: null, preview: null });
      }
    } finally {
      setSending(false);
    }
  }

  async function continueDraft(id: string) {
    setPackagesView(null);
    await run(async () => {
      const upload = await api.getBulkUpload(id);
      if (upload.id !== state.uploadId) setHeld(emptyHeldEvidence());
      dispatch({ type: "uploaded", upload });
    });
    top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function resume(id: string) {
    setPackagesView({ uploadId: id, initial: null, planNames: new Map() });
    top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const companyName = (subsidiaryId: string) =>
    entities.nameOf(subsidiaryId) ?? state.preview?.packages.find((p) => p.subsidiaryId === subsidiaryId && !p.locationId)?.name ?? t("unknownEntity");

  const packageName = (view: PackagesView) => (subsidiaryId: string, locationId: string | null) =>
    view.planNames.get(locationId ?? subsidiaryId) || entities.nameOf(subsidiaryId, locationId) || t("unknownEntity");

  const stepIndex = BULK_STEPS.indexOf(state.step);

  return (
    <Card data-testid="bulk-upload-box">
      <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base">{t("title")}</CardTitle>
          <CardDescription>{t("description")}</CardDescription>
        </div>
        {managesMappings && (
          <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => setMappingsOpen(true)} data-testid="bulk-saved-mappings">
            <BookMarked className="h-3.5 w-3.5" />
            {t("savedMappings")}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-6">
        <div ref={top} />
        {packagesView ? (
          <PackagesPanel
            key={packagesView.uploadId}
            uploadId={packagesView.uploadId}
            initial={packagesView.initial}
            evidence={packagesView.evidence}
            names={packageName(packagesView)}
            onChanged={() => setRecentKey((k) => k + 1)}
            onClose={() => setPackagesView(null)}
          />
        ) : (
          <>
            {/* The four steps; a reachable one is a button, so going back keeps every choice. */}
            <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label={t("stepsLabel")}>
              {BULK_STEPS.map((step: BulkStep, i) => {
                const current = step === state.step;
                const done = i < stepIndex;
                const reachable = stepReachable(state, step) && !current && !busy && !sending;
                return (
                  <li key={step}>
                    <button
                      type="button"
                      disabled={!reachable}
                      aria-current={current ? "step" : undefined}
                      onClick={() => dispatch({ type: "goTo", step })}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                        current && "border-emerald-500 bg-emerald-500/10 font-medium text-emerald-900",
                        !current && reachable && "hover:bg-muted/50",
                        !current && !reachable && "text-muted-foreground",
                      )}
                      data-testid={`bulk-step-${step}-tab`}
                    >
                      <span
                        className={cn(
                          "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-xs",
                          (current || done) && "border-emerald-600 bg-emerald-600 text-white",
                        )}
                        aria-hidden
                      >
                        {done ? <Check className="h-3 w-3" /> : i + 1}
                      </span>
                      <span className="sr-only">{t("stepLabel", { number: String(i + 1), name: t(`steps.${step}`) })}</span>
                      <span aria-hidden>{t(`steps.${step}`)}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
            <Separator />

            {state.step === "file" && (
              <StepFile
                category={category}
                upload={state.upload}
                busy={busy}
                onUploaded={(upload) => {
                  if (upload.id !== state.uploadId) setHeld(emptyHeldEvidence());
                  dispatch({ type: "uploaded", upload });
                  setRecentKey((k) => k + 1);
                }}
                onChanged={(upload) => dispatch({ type: "fileChanged", upload })}
                onDiscarded={() => {
                  dispatch({ type: "reset" });
                  setHeld(emptyHeldEvidence());
                  setRecentKey((k) => k + 1);
                }}
                onNext={() => void toColumns()}
              />
            )}

            {state.step === "columns" && state.columnsInfo && state.columns && (
              <StepColumns
                definition={definition}
                info={state.columnsInfo}
                columns={state.columns}
                fileValues={state.fileValues}
                busy={busy}
                onColumn={(field, column) => dispatch({ type: "setColumn", field, column })}
                onFileValue={(patch, clear) => dispatch({ type: "setFileValue", patch, clear })}
                onBack={() => dispatch({ type: "goTo", step: "file" })}
                onNext={() => void toValues()}
              />
            )}

            {state.step === "values" && state.values && (
              <StepValues
                values={state.values}
                fresh={verdictFresh}
                companyName={companyName}
                answers={state.answers}
                fileEntity={state.fileValues.entity?.entityKey ?? null}
                needsFileEntityChoice={(state.columns?.entity ?? null) === null}
                busy={busy}
                savesRowHidingAnswers={savesRowHidingAnswers(user, category)}
                verdict={eligibilityPanel(state.values.eligibility, verdictFresh, state.answers)}
                canProceed={valuesNextEnabled({
                  eligibility: state.values.eligibility,
                  fresh: verdictFresh,
                  ...valuesProgress(state),
                  busy: busy || checking,
                })}
                onEntity={(key, answer) => dispatch({ type: "answerEntity", key, answer })}
                onFuel={(key, answer) => dispatch({ type: "answerFuel", key, answer })}
                onUsage={(key, usage) => dispatch({ type: "answerUsage", key, usage })}
                onFileEntity={(entityKey) => dispatch({ type: "setFileEntity", entityKey })}
                onBack={() => dispatch({ type: "goTo", step: "columns" })}
                onNext={() => {
                  if (!needsFileEntity(state)) void toPreview();
                }}
              />
            )}

            {state.step === "preview" && state.values && (
              state.preview ? (
                <StepPreview
                  preview={state.preview}
                  values={state.values}
                  answers={state.answers}
                  held={held}
                  onHeld={setHeld}
                  companyName={companyName}
                  busy={busy}
                  sending={sending}
                  onUsage={(key, usage) => void toPreview(apply({ type: "answerUsage", key, usage }))}
                  onBack={() => dispatch({ type: "goTo", step: "values" })}
                  onSend={() => void send()}
                />
              ) : (
                <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {tCommon("loading")}
                </p>
              )
            )}
          </>
        )}

        <Separator />
        <RecentUploads
          companyName={companyName}
          category={category}
          refreshKey={recentKey}
          onContinue={(id) => void continueDraft(id)}
          onResume={resume}
          onDiscarded={(id) => {
            if (id === state.uploadId) {
              dispatch({ type: "reset" });
              setHeld(emptyHeldEvidence());
            }
          }}
        />
      </CardContent>
      {managesMappings && <SavedMappings open={mappingsOpen} onOpenChange={setMappingsOpen} category={category} user={user} entities={entities} />}
    </Card>
  );
}
