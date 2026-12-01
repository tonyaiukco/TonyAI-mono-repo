"use client";

import { useLocale, useTranslations } from "use-intl";
import { Loader2 } from "lucide-react";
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
}: {
  values: BulkValuesDTO;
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

  const outside = values.entityValues.filter((v) => v.mark === "outside_access");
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

      {outside.length > 0 && (
        <ul className="space-y-1 rounded-md border border-slate-200 bg-slate-50/60 p-3 text-xs text-slate-700">
          {outside.map((v) => (
            <li key={v.key}>
              <span className="font-mono">{v.name}</span> · {rows(v.rows)} · {t("values.markOutside")}
            </li>
          ))}
        </ul>
      )}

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

      {total === 0 && <p className="text-sm text-emerald-700" role="status">{t("values.allSettled")}</p>}

      <div className="flex justify-between">
        <Button type="button" variant="outline" onClick={onBack} disabled={busy}>
          {t("back")}
        </Button>
        <Button type="button" onClick={onNext} disabled={busy || answered < total} data-testid="bulk-next">
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {t("next")}
        </Button>
      </div>
    </div>
  );
}
