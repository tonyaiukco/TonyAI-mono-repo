"use client";

import { AllocationSummary } from "./allocation-summary";

import { useLocale, useTranslations } from "use-intl";
import { Loader2, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  entityAnswerOf,
  entityAnswerValue,
  entityLabel,
  entityOptionsFor,
  isAnswered,
  valueQuestions,
  type BulkAnswersState,
  type ValueQuestion,
} from "@/lib/bulk-flow-view";
import type { EligibilityPanel } from "@/lib/bulk-eligibility-view";
import type { BulkEntityAnswer } from "@/lib/bulk-requests";
import { formatNumber } from "@/lib/i18n/number";
import { BULK_NOT_FUEL, BULK_OUT_OF_SCOPE, BULK_SKIP_ANSWER, type BulkValuesDTO, type Locale } from "@/lib/types";

/**
 * Step 3 (spec "Each distinct value is settled once", "An unmatched name is
 * asked once"): every value the product could not settle is asked once, the
 * answer applying to every row that carries it; a recognised or saved value
 * comes settled. With no company column, one entity is chosen for the file.
 */
export function StepValues({
  values,
  fresh,
  companyName,
  answers,
  fileEntity,
  needsFileEntityChoice,
  onEntity,
  onFuel,
  onUsage,
  onFileEntity,
  onBack,
  onNext,
  busy,
  savesRowHidingAnswers,
  verdict,
  canProceed,
}: {
  values: BulkValuesDTO;
  fresh: boolean;
  companyName: (id: string) => string;
  answers: BulkAnswersState;
  fileEntity: string | null;
  /** The file has no company column: one entity for every row. */
  needsFileEntityChoice: boolean;
  onEntity: (key: string, answer: Omit<BulkEntityAnswer, "key"> | null) => void;
  onFuel: (key: string, answer: string | null) => void;
  onUsage: (key: string, usage: string | null) => void;
  onFileEntity: (entityKey: string) => void;
  onBack: () => void;
  onNext: () => void;
  busy: boolean;
  /** The uploader manages the category's saved choices (`savesRowHidingAnswers`): its row-hiding answers are kept for later uploads. */
  savesRowHidingAnswers: boolean;
  /** The file's verdict for the answers on screen (`eligibilityPanel`). */
  verdict: EligibilityPanel;
  /** Next opens the preview (`valuesNextEnabled`): a fresh, final, positive count. */
  canProceed: boolean;
}) {
  const t = useTranslations("bulkFlow");
  const locale = useLocale() as Locale;
  const questions = valueQuestions(values);
  const answered = questions.filter((q) => isAnswered(q, answers)).length + (needsFileEntityChoice && fileEntity ? 1 : 0);
  const total = questions.length + (needsFileEntityChoice ? 1 : 0);
  const settledCount =
    values.entityValues.filter((v) => v.mark !== "unknown").length +
    values.fuelValues.filter((v) => v.mark !== "unknown").length +
    values.usageValues.filter((v) => v.mark !== "unknown").length;
  const rows = (count: number) => t("values.rows", { count: formatNumber(count, locale) });
  const sorted = [...values.entities].sort((a, b) => entityLabel(a).localeCompare(entityLabel(b)));

  const groups: { kind: ValueQuestion["kind"]; title: string; items: ValueQuestion[] }[] = [
    { kind: "entity", title: t("values.entities"), items: questions.filter((q) => q.kind === "entity") },
    { kind: "fuel", title: t("values.fuels"), items: questions.filter((q) => q.kind === "fuel") },
    { kind: "usage", title: t("values.usages"), items: questions.filter((q) => q.kind === "usage") },
  ];

  function control(q: ValueQuestion) {
    if (q.kind === "entity") {
      const { suggested, others } = entityOptionsFor(q.value, values.entities);
      return (
        <Select value={entityAnswerValue(answers.entities[q.key])} disabled={busy} onValueChange={(v) => onEntity(q.key, entityAnswerOf(v))}>
          <SelectTrigger aria-label={q.value.name} data-testid="bulk-entity-answer">
            <SelectValue placeholder={t("values.choose")} />
          </SelectTrigger>
          <SelectContent>
            {suggested.length > 0 && (
              <SelectGroup>
                <SelectLabel>{t("values.suggested")}</SelectLabel>
                {suggested.map((e) => (
                  <SelectItem key={`s-${e.key}`} value={`entity:${e.key}`}>
                    {entityLabel(e)}
                  </SelectItem>
                ))}
              </SelectGroup>
            )}
            {suggested.length > 0 && <SelectSeparator />}
            <SelectGroup>
              <SelectLabel>{t("values.allEntities")}</SelectLabel>
              {others.map((e) => (
                <SelectItem key={e.key} value={`entity:${e.key}`}>
                  {entityLabel(e)}
                </SelectItem>
              ))}
            </SelectGroup>
            <SelectSeparator />
            <SelectItem value={BULK_OUT_OF_SCOPE}>{t("values.outOfScope")}</SelectItem>
            <SelectItem value={BULK_SKIP_ANSWER}>{t("values.skipRow")}</SelectItem>
          </SelectContent>
        </Select>
      );
    }
    if (q.kind === "fuel") {
      return (
        <Select value={answers.fuels[q.key] ?? ""} disabled={busy} onValueChange={(v) => onFuel(q.key, v || null)}>
          <SelectTrigger aria-label={q.value.name} data-testid="bulk-fuel-answer">
            <SelectValue placeholder={t("values.choose")} />
          </SelectTrigger>
          <SelectContent>
            {values.allowed.fuels.map((fuel) => (
              <SelectItem key={fuel} value={fuel}>
                {t(`fuels.${fuel as "diesel"}`)}
              </SelectItem>
            ))}
            <SelectSeparator />
            <SelectItem value={BULK_NOT_FUEL}>{t("values.notFuel")}</SelectItem>
            <SelectItem value={BULK_SKIP_ANSWER}>{t("values.skipRow")}</SelectItem>
          </SelectContent>
        </Select>
      );
    }
    return (
      <Select value={answers.usages[q.key] ?? ""} disabled={busy} onValueChange={(v) => onUsage(q.key, v || null)}>
        <SelectTrigger aria-label={q.key} data-testid="bulk-usage-answer">
          <SelectValue placeholder={t("values.choose")} />
        </SelectTrigger>
        <SelectContent>
          {values.allowed.usages.map((usage) => (
            <SelectItem key={usage} value={usage}>
              {t(`usages.${usage as "on_road"}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  // Out of scope, skip and not fuel are offered on the entity and fuel questions only.
  const showUploadOnlyHint = !savesRowHidingAnswers && groups.some((g) => (g.kind === "entity" || g.kind === "fuel") && g.items.length > 0);

  return (
    <div className="space-y-4" data-testid="bulk-step-values">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t("values.intro")}</p>
        {total > 0 && (
          <Badge variant={answered === total ? "default" : "secondary"} data-testid="bulk-values-progress">
            {t("values.progress", { answered: formatNumber(answered, locale), total: formatNumber(total, locale) })}
          </Badge>
        )}
      </div>

      {values.entities.length === 0 && (
        <p className="rounded-md border border-amber-300 bg-amber-50/60 p-3 text-sm text-amber-900" role="status">
          {t("values.noEntities")}
        </p>
      )}

      {showUploadOnlyHint && (
        <p className="rounded-md border border-sky-200 bg-sky-50/60 p-3 text-xs text-sky-900" role="note" data-testid="bulk-values-upload-only">
          {t("values.uploadOnlyAnswers")}
        </p>
      )}

      {needsFileEntityChoice && (
        <div className="space-y-2 rounded-lg border p-3" data-testid="bulk-file-entity">
          <p className="text-sm font-medium">{t("values.fileEntity")}</p>
          <p className="text-xs text-muted-foreground">{t("values.fileEntityHint")}</p>
          <Select value={fileEntity ?? ""} disabled={busy} onValueChange={onFileEntity}>
            <SelectTrigger aria-label={t("values.fileEntity")}>
              <SelectValue placeholder={t("values.choose")} />
            </SelectTrigger>
            <SelectContent>
              {sorted.map((e) => (
                <SelectItem key={e.key} value={e.key}>
                  {entityLabel(e)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <section key={g.kind} className="space-y-2">
            <h3 className="text-sm font-semibold">{g.title}</h3>
            <div className="divide-y rounded-lg border">
              {g.items.map((q) => (
                <div key={q.key} className="grid grid-cols-1 items-center gap-2 p-3 sm:grid-cols-[1fr_280px]" data-testid="bulk-question">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-sm" title={q.kind === "usage" ? q.key : q.value.name}>
                      {q.kind === "usage" ? q.key : q.value.name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {rows(q.value.rows)}
                      {q.kind === "entity" && q.value.reason && ` · ${q.value.reason === "ambiguous" ? t("values.ambiguous") : t("values.noMatch")}`}
                    </p>
                  </div>
                  {control(q)}
                </div>
              ))}
            </div>
          </section>
        ))}

      {settledCount > 0 && (
        <details className="rounded-md border p-3 text-sm">
          <summary className="cursor-pointer text-muted-foreground">{t("values.settled", { count: formatNumber(settledCount, locale) })}</summary>
          <ul className="mt-2 space-y-1 text-xs">
            {values.entityValues
              .filter((v) => v.mark === "recognised" || v.mark === "saved")
              .map((v) => (
                <li key={`e-${v.key}`}>
                  <span className="font-mono">{v.name}</span> · {rows(v.rows)} · {v.mark === "saved" ? t("values.markSaved") : t("values.markRecognised")}
                </li>
              ))}
            {values.fuelValues
              .filter((v) => v.mark !== "unknown")
              .map((v) => (
                <li key={`f-${v.key}`}>
                  <span className="font-mono">{v.name}</span> · {rows(v.rows)} · {v.mark === "saved" ? t("values.markSaved") : t("values.markRecognised")}
                </li>
              ))}
          </ul>
        </details>
      )}

      {total === 0 && (verdict.kind === "none" || verdict.kind === "positive") && (
        <p className="text-sm text-emerald-700" role="status">{t("values.allSettled")}</p>
      )}

      <EligibilityVerdict verdict={verdict} />
      {fresh && <AllocationSummary pricing={values.pricing} boundaryExclusions={values.boundaryExclusions} companyName={companyName} />}

      <div className="flex justify-between">
        <Button type="button" variant="outline" onClick={onBack} disabled={busy}>
          {t("back")}
        </Button>
        <Button type="button" onClick={onNext} disabled={!canProceed} data-testid="bulk-next">
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {t("next")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The file's verdict (phase3-round2 PR2, tasks 5.1/5.2; item 29): still to
 * answer, kept apart from a final zero; a final count — zero or positive —
 * names the reasons and the values not taken, and points to the masterkey
 * whenever a value lies outside the uploader's access. Nothing is called
 * outside access before the verdict is final.
 */
function EligibilityVerdict({ verdict }: { verdict: EligibilityPanel }) {
  const t = useTranslations("bulkFlow");
  const locale = useLocale() as Locale;
  const n = (count: number) => formatNumber(count, locale);
  if (verdict.kind === "none") return null;
  if (verdict.kind === "checking") {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status" data-testid="bulk-eligibility-checking">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("eligibility.checking")}
      </p>
    );
  }
  if (verdict.kind === "unresolved") {
    return (
      <p className="rounded-md border border-sky-200 bg-sky-50/60 p-3 text-sm text-sky-900" role="status" data-testid="bulk-eligibility-unresolved">
        {t("eligibility.unresolved", { count: n(verdict.pendingValues) })}
      </p>
    );
  }
  if (verdict.kind === "positive") {
    const explains = verdict.reasons.length > 0 || verdict.values.length > 0;
    return (
      <section className="space-y-3" data-testid="bulk-eligibility-positive-panel">
        <p className="text-sm text-emerald-700" role="status" data-testid="bulk-eligibility-positive">
          {t("eligibility.positive", { rows: n(verdict.rows), total: n(verdict.sourceRows) })}
        </p>
        {explains && (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-4 text-slate-800" data-testid="bulk-eligibility-not-taken">
            <NotTakenDetails reasons={verdict.reasons} values={verdict.values} tone="slate" />
            {verdict.outsideAccess && <AskMasterkey tone="slate" />}
          </div>
        )}
      </section>
    );
  }
  return (
    <section className="space-y-3 rounded-lg border border-amber-300 bg-amber-50/60 p-4 text-amber-950" role="alert" data-testid="bulk-eligibility-zero">
      <div className="space-y-1">
        <p className="font-medium">{t("eligibility.zeroTitle")}</p>
        <p className="text-sm">{t("eligibility.zeroBody", { total: n(verdict.sourceRows) })}</p>
      </div>
      <NotTakenDetails reasons={verdict.reasons} values={verdict.values} tone="amber" />
      <AskMasterkey tone="amber" />
    </section>
  );
}

type Tone = "amber" | "slate";

/** The rows not taken by reason, and the values not taken: the canonical label where the API gave one, the file's spelling, the rows. */
function NotTakenDetails({
  reasons,
  values,
  tone,
}: {
  reasons: Extract<EligibilityPanel, { kind: "zero" }>["reasons"];
  values: Extract<EligibilityPanel, { kind: "zero" }>["values"];
  tone: Tone;
}) {
  const t = useTranslations("bulkFlow");
  const locale = useLocale() as Locale;
  const n = (count: number) => formatNumber(count, locale);
  const heading = `text-xs font-semibold uppercase tracking-wide ${tone === "amber" ? "text-amber-900/80" : "text-slate-600"}`;
  return (
    <>
      {reasons.length > 0 && (
        <div className="space-y-1">
          <p className={heading}>{t("eligibility.reasons")}</p>
          <ul className="space-y-0.5 text-sm" data-testid="bulk-eligibility-reasons">
            {reasons.map((r) => (
              <li key={r.reason} className="flex justify-between gap-4">
                <span>{t(`skipReasons.${r.reason}`)}</span>
                <span className="font-mono tabular-nums">{n(r.rows)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {values.length > 0 && (
        <div className="space-y-1">
          <p className={heading}>{t("eligibility.values")}</p>
          <ul className="space-y-0.5 text-sm" data-testid="bulk-eligibility-values">
            {values.map((v) => (
              <li key={v.key} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono">{v.shown}</span>
                {v.fileSpelling && <span className="text-xs">({t("eligibility.fileSpelling", { name: v.fileSpelling })})</span>}
                <span className="text-xs">
                  · {t("values.rows", { count: n(v.rows) })} ·{" "}
                  {v.mark === "outside_access" ? t("eligibility.markOutside") : t("eligibility.markNotTaken")}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/** Where to go for access to the rows outside it. */
function AskMasterkey({ tone }: { tone: Tone }) {
  const t = useTranslations("bulkFlow");
  return (
    <div
      className={`flex items-start gap-2 rounded-md border bg-white/70 p-3 ${tone === "amber" ? "border-amber-400/60" : "border-slate-300"}`}
      data-testid="bulk-eligibility-ask-masterkey"
    >
      <ShieldAlert className={`mt-0.5 h-4 w-4 shrink-0 ${tone === "amber" ? "text-amber-700" : "text-slate-600"}`} aria-hidden />
      <div>
        <p className="text-sm font-medium">{t("eligibility.askMasterkey")}</p>
        <p className="text-xs">{t("eligibility.askMasterkeyHint")}</p>
      </div>
    </div>
  );
}
