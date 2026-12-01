"use client";

import { useTranslations } from "use-intl";
import { Loader2, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { columnIssues, type ColumnIssue } from "@/lib/bulk-flow-view";
import type { BulkColumnChoice, BulkFileValuesChoice } from "@/lib/bulk-requests";
import { PERIOD_VALUES, selectableReportingYears, type BulkCategoryDefinition, type BulkColumnsDTO } from "@/lib/types";

/** The select's value for "not in the file" (Radix refuses an empty item value). */
const NONE = "__none__";

type FieldKey = "entity" | "plate" | "fuel" | "quantity" | "period" | "usage" | "recordNo" | "invoiceNo";

/**
 * Step 2 (spec "Columns are suggested only on an exact known header", "A
 * field the file lacks takes one value for the whole file"): beside each
 * field the column suggested for it, changeable from the file's columns; a
 * required field the file lacks takes one value for every row.
 */
export function StepColumns({
  definition,
  info,
  columns,
  fileValues,
  onColumn,
  onFileValue,
  onBack,
  onNext,
  busy,
}: {
  definition: BulkCategoryDefinition;
  info: BulkColumnsDTO;
  columns: BulkColumnChoice;
  fileValues: BulkFileValuesChoice;
  onColumn: (field: string, column: number | null) => void;
  onFileValue: (patch: Partial<BulkFileValuesChoice>, clear?: (keyof BulkFileValuesChoice)[]) => void;
  onBack: () => void;
  onNext: () => void;
  busy: boolean;
}) {
  const t = useTranslations("bulkFlow");
  const tMonths = useTranslations("periods.values");
  const fieldLabel = (key: string) => t(`fields.${key as FieldKey}`);
  const issues = columnIssues(definition, columns, fileValues);
  const issueOf = (field: string): ColumnIssue | undefined => issues.find((i) => i.field === field);
  const sourceOf = (field: string) => info.fields.find((f) => f.key === field);

  const issueText = (issue: ColumnIssue) => {
    const field = fieldLabel(issue.field);
    if (issue.issue === "needs_column") return t("columns.needsColumn", { field });
    if (issue.issue === "same_column") return t("columns.sameColumn", { field });
    return t("columns.needsColumnOrValue", { field });
  };

  return (
    <div className="space-y-4" data-testid="bulk-step-columns">
      <p className="text-sm text-muted-foreground">{t("columns.intro")}</p>
      {info.savedColumnSet && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-700" role="status" data-testid="bulk-saved-columns">
          <Sparkles className="h-3.5 w-3.5" aria-hidden />
          {t("columns.savedApplied")}
        </p>
      )}
      <div className="divide-y rounded-lg border">
        {definition.fields.map((f) => {
          if (f.kind === "automatic") {
            return (
              <div key={f.key} className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-[200px_1fr]">
                <span className="text-sm font-medium">{fieldLabel(f.key)}</span>
                <span className="text-xs text-muted-foreground">{t("columns.usageAutomatic")}</span>
              </div>
            );
          }
          const column = columns[f.key] ?? null;
          const source = sourceOf(f.key);
          const issue = issueOf(f.key);
          const showFileValue = column === null && f.fileValue;
          return (
            <div key={f.key} className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-[200px_1fr]" data-testid={`bulk-field-${f.key}`}>
              <div className="space-y-1">
                <span className="text-sm font-medium">{fieldLabel(f.key)}</span>
                <div className="flex flex-wrap gap-1">
                  <Badge variant={f.kind === "required" ? "secondary" : "outline"}>
                    {f.kind === "required" ? t("columns.required") : t("columns.optional")}
                  </Badge>
                  {column !== null && source?.column === column && source.source && (
                    <Badge variant="outline" className="border-emerald-300 text-emerald-700">
                      {source.source === "saved" ? t("columns.sourceSaved") : t("columns.sourceKnown")}
                    </Badge>
                  )}
                </div>
              </div>
              <div className="space-y-2">
                <Select value={column === null ? NONE : String(column)} disabled={busy} onValueChange={(v) => onColumn(f.key, v === NONE ? null : Number(v))}>
                  <SelectTrigger aria-label={`${fieldLabel(f.key)} · ${t("columns.column")}`} data-testid={`bulk-column-${f.key}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>{t("columns.none")}</SelectItem>
                    {info.columns.map((c) => (
                      <SelectItem key={c.index} value={String(c.index)}>
                        {t(c.empty ? "columns.columnOptionEmpty" : "columns.columnOption", { header: c.header || "—", index: String(c.index) })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {showFileValue && f.key === "entity" && <p className="text-xs text-muted-foreground">{t("columns.entityInValues")}</p>}
                {showFileValue && f.key === "plate" && (
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("columns.fileValue")}</span>
                    <Input
                      value={fileValues.plate ?? ""}
                      maxLength={64}
                      placeholder={t("columns.platePlaceholder")}
                      aria-label={`${fieldLabel("plate")} · ${t("columns.fileValue")}`}
                      disabled={busy}
                      onChange={(e) => (e.target.value === "" ? onFileValue({}, ["plate"]) : onFileValue({ plate: e.target.value }))}
                    />
                  </div>
                )}
                {showFileValue && f.key === "fuel" && (
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("columns.fileValue")}</span>
                    <Select value={fileValues.fuel ?? ""} disabled={busy} onValueChange={(v) => onFileValue({ fuel: v })}>
                      <SelectTrigger aria-label={`${fieldLabel("fuel")} · ${t("columns.fileValue")}`}>
                        <SelectValue placeholder={t("columns.chooseFuel")} />
                      </SelectTrigger>
                      <SelectContent>
                        {(f.allowedValues ?? []).map((fuel) => (
                          <SelectItem key={fuel} value={fuel}>
                            {t(`fuels.${fuel as "diesel"}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                {showFileValue && f.key === "period" && (
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">{t("columns.fileValue")}</span>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <Select
                        value={fileValues.period?.kind ?? ""}
                        disabled={busy}
                        onValueChange={(v) =>
                          onFileValue({
                            period: {
                              kind: v as "monthly" | "annual",
                              year: fileValues.period?.year ?? new Date().getFullYear(),
                              ...(v === "monthly" && fileValues.period?.month ? { month: fileValues.period.month } : {}),
                            },
                          })
                        }
                      >
                        <SelectTrigger aria-label={t("columns.periodKind")} data-testid="bulk-period-kind">
                          <SelectValue placeholder={t("columns.periodKind")} />
                        </SelectTrigger>
                        <SelectContent>
                          {f.periodKinds.map((kind) => (
                            <SelectItem key={kind} value={kind}>
                              {kind === "monthly" ? t("columns.periodMonthly") : t("columns.periodAnnual")}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {fileValues.period && (
                        <Select
                          value={String(fileValues.period.year)}
                          disabled={busy}
                          onValueChange={(v) => onFileValue({ period: { ...fileValues.period!, year: Number(v) } })}
                        >
                          <SelectTrigger aria-label={t("columns.year")} data-testid="bulk-period-year">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {selectableReportingYears(fileValues.period.year).map((y) => (
                              <SelectItem key={y} value={String(y)}>
                                {y}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      {fileValues.period?.kind === "monthly" && (
                        <Select
                          value={fileValues.period.month ? String(fileValues.period.month) : ""}
                          disabled={busy}
                          onValueChange={(v) => onFileValue({ period: { ...fileValues.period!, month: Number(v) } })}
                        >
                          <SelectTrigger aria-label={t("columns.month")} data-testid="bulk-period-month">
                            <SelectValue placeholder={t("columns.month")} />
                          </SelectTrigger>
                          <SelectContent>
                            {PERIOD_VALUES.monthly.map((m, i) => (
                              <SelectItem key={m} value={String(i + 1)}>
                                {tMonths(m)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </div>
                  </div>
                )}
                {issue && (
                  <p className="text-xs text-amber-700" role="status">
                    {issueText(issue)}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex justify-between">
        <Button type="button" variant="outline" onClick={onBack} disabled={busy}>
          {t("back")}
        </Button>
        <Button type="button" onClick={onNext} disabled={busy || issues.length > 0} data-testid="bulk-next">
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {t("next")}
        </Button>
      </div>
    </div>
  );
}
