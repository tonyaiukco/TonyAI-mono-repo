"use client";

import { AllocationSummary } from "./allocation-summary";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { toast } from "sonner";
import { AlertTriangle, Info, Loader2, Paperclip, Send, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  canSendPreview,
  formatDecimalText,
  holdsEvidence,
  overlapNotes,
  uploadedBeforeNote,
  packageKey,
  type BulkAnswersState,
  type HeldPackageEvidence,
} from "@/lib/bulk-flow-view";
import { addHeldFiles } from "@/lib/held-evidence";
import { formatNumber } from "@/lib/i18n/number";
import { PACKAGE_EVIDENCE_MIME_TYPES, BULK_SKIP_REASONS, type BulkPreviewDTO, type BulkSkippedRowDTO, type BulkValuesDTO, type Locale } from "@/lib/types";

/** The evidence a package takes (spec `fuel-batch-review`: PDF, JPG, PNG and XLSX, more than one). */
export const PACKAGE_EVIDENCE_ACCEPT = ".pdf,.jpg,.jpeg,.png,.xlsx";

const FIRST_SKIPPED = 25;
const MORE_SKIPPED = 200;
const FIRST_VEHICLES = 20;
const MORE_VEHICLES = 100;

type FieldKey = "entity" | "plate" | "fuel" | "quantity" | "period" | "usage" | "recordNo" | "invoiceNo";

/** Chosen files, one picker: a button and the chips of what it holds. */
export function EvidencePicker({
  files,
  onChange,
  label,
  disabled,
  testId,
}: {
  files: File[];
  onChange: (files: File[]) => void;
  label: string;
  disabled?: boolean;
  testId?: string;
}) {
  const t = useTranslations("bulkFlow");
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input
        ref={input}
        type="file"
        multiple
        accept={PACKAGE_EVIDENCE_ACCEPT}
        className="hidden"
        data-testid={testId}
        onChange={(e) => {
          const chosen = Array.from(e.target.files ?? []);
          const { held, refused } = addHeldFiles(files, chosen, PACKAGE_EVIDENCE_MIME_TYPES);
          for (const r of refused) toast.error(t("preview.fileRefused", { name: r.file.name }));
          onChange(held);
          e.target.value = "";
        }}
      />
      {files.map((f) => (
        <span key={`${f.name}-${f.size}-${f.lastModified}`} className="inline-flex max-w-[220px] items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-xs">
          <span className="truncate">{f.name}</span>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground"
            aria-label={t("preview.removeFile", { name: f.name })}
            disabled={disabled}
            onClick={() => onChange(files.filter((x) => x !== f))}
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5" disabled={disabled} onClick={() => input.current?.click()}>
        <Paperclip className="h-3.5 w-3.5" />
        {label}
      </Button>
    </div>
  );
}

/** A skipped row's reason, its field named where one is at fault. */
export function useSkipReasonText() {
  const t = useTranslations("bulkFlow");
  return (row: Pick<BulkSkippedRowDTO, "reason" | "field">): string => {
    if (row.reason === "missing_field" && row.field === "plate") return t("preview.plateMissing");
    if (row.reason === "missing_field" && row.field) return t("preview.missingField", { field: t(`fields.${row.field as FieldKey}`) });
    const reason = t(`skipReasons.${row.reason}`);
    if (row.reason === "not_valid_for_category" && row.field) return t("preview.invalidFor", { reason, field: t(`fields.${row.field as FieldKey}`) });
    return reason;
  };
}

/**
 * Step 4 (spec "The preview states what will be sent and what will not"):
 * counts, every skipped row with its reason, the file total beside the total
 * to send, the yearly-beside-monthly notes (never blocking), the usage worked
 * out per vehicle (changeable), and the packages with their evidence.
 */
export function StepPreview({
  preview,
  values,
  answers,
  held,
  onHeld,
  companyName,
  onUsage,
  onBack,
  onSend,
  busy,
  sending,
}: {
  preview: BulkPreviewDTO;
  values: BulkValuesDTO;
  answers: BulkAnswersState;
  held: HeldPackageEvidence<File>;
  onHeld: (held: HeldPackageEvidence<File>) => void;
  companyName: (subsidiaryId: string) => string;
  onUsage: (key: string, usage: string) => void;
  onBack: () => void;
  onSend: () => void;
  busy: boolean;
  sending: boolean;
}) {
  const t = useTranslations("bulkFlow");
  const locale = useLocale() as Locale;
  const reasonText = useSkipReasonText();
  const [shownSkipped, setShownSkipped] = useState(FIRST_SKIPPED);
  const [shownVehicles, setShownVehicles] = useState(FIRST_VEHICLES);
  const count = (n: number) => formatNumber(n, locale);
  const amount = (text: string) => t("units.litres", { value: formatDecimalText(text, locale) });
  const notes = overlapNotes(preview.periodOverlaps, { company: companyName, fuel: (fuel) => t(`fuels.${fuel as "diesel"}`) }, { t, locale });
  const sentBefore = uploadedBeforeNote(preview, { t, locale });
  const open = preview.unanswered.entities + preview.unanswered.fuels + preview.unanswered.usages;
  const vehicles = values.usageValues;
  const reasons = BULK_SKIP_REASONS.filter((r) => preview.byReason[r]);

  return (
    <div className="space-y-5" data-testid="bulk-step-preview">
      {!busy && <AllocationSummary pricing={preview.pricing} boundaryExclusions={preview.boundaryExclusions} companyName={companyName} />}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {[
          { label: t("preview.rowsRead"), value: preview.rowsRead, id: "read" },
          { label: t("preview.rowsToSend"), value: preview.rowsToSend, id: "send" },
          { label: t("preview.rowsSkipped"), value: preview.rowsSkipped, id: "skipped" },
        ].map((s) => (
          <div key={s.id} className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">{s.label}</p>
            <p className="font-mono text-xl font-semibold tabular-nums" data-testid={`bulk-rows-${s.id}`}>{count(s.value)}</p>
          </div>
        ))}
      </div>

      {/* Totals side by side, in the category's unit. */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="bulk-totals">
        <div className="rounded-lg border p-3">
          <p className="text-xs text-muted-foreground">{t("preview.fileTotal")}</p>
          <p className="font-mono text-lg font-semibold tabular-nums" data-testid="bulk-file-total">{amount(preview.fileTotal)}</p>
        </div>
        <div className="rounded-lg border border-emerald-300 bg-emerald-50/50 p-3">
          <p className="text-xs text-emerald-800">{t("preview.totalToSend")}</p>
          <p className="font-mono text-lg font-semibold tabular-nums text-emerald-900" data-testid="bulk-total-to-send">{amount(preview.totalToSend)}</p>
        </div>
      </div>

      {preview.numberFormat && (
        <p className="text-xs text-muted-foreground" data-testid="bulk-number-format">
          {preview.numberFormat.format === "tr" ? t("preview.numberFormatTr") : t("preview.numberFormatEn")}
          {preview.numberFormat.basis === "fallback" && ` ${t("preview.numberFormatFallback")}`}
        </p>
      )}

      {open > 0 && (
        <p className="text-sm text-amber-700" role="status">
          {t("preview.unanswered", { count: count(open) })}
        </p>
      )}

      {sentBefore && (
        <p className="flex items-start gap-1.5 rounded-md border bg-muted/40 p-3 text-sm text-foreground" role="status" data-testid="bulk-uploaded-before">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          {sentBefore}
        </p>
      )}

      {notes.length > 0 && (
        <div className="space-y-1.5 rounded-md border border-amber-300 bg-amber-50/60 p-3" role="status" data-testid="bulk-overlap-notes">
          <p className="flex items-center gap-1.5 text-sm font-medium text-amber-900">
            <AlertTriangle className="h-4 w-4" aria-hidden />
            {t("overlap.title")}
          </p>
          <ul className="space-y-1 text-sm text-amber-900">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Skipped rows, by reason and one by one. */}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t("preview.byReason")}</h3>
        {reasons.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("preview.noneSkipped")}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("preview.reason")}</TableHead>
                <TableHead className="text-right">{t("preview.rows")}</TableHead>
                <TableHead className="text-right">{t("preview.quantity")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {reasons.map((r) => (
                <TableRow key={r} data-testid={`bulk-reason-${r}`}>
                  <TableCell>{t(`skipReasons.${r}`)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{count(preview.byReason[r]!.rows)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{amount(preview.byReason[r]!.quantity)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {preview.skipped.length > 0 && (
          <details className="rounded-md border p-3 text-sm">
            <summary className="cursor-pointer text-muted-foreground">
              {t("preview.skippedRows")} ({count(preview.skipped.length)})
            </summary>
            <ul className="mt-2 space-y-1 text-xs" data-testid="bulk-skipped-rows">
              {preview.skipped.slice(0, shownSkipped).map((r) => (
                <li key={r.row}>
                  <span className="font-mono">{t("preview.row", { row: count(r.row) })}</span> · {reasonText(r)}
                </li>
              ))}
            </ul>
            {preview.skipped.length > shownSkipped && (
              <Button type="button" variant="ghost" size="sm" className="mt-1" onClick={() => setShownSkipped((n) => n + MORE_SKIPPED)}>
                {t("preview.showMore")}
              </Button>
            )}
          </details>
        )}
      </section>

      {vehicles.length > 0 && (
        <details className="rounded-md border p-3 text-sm" data-testid="bulk-usage-by-vehicle">
          <summary className="cursor-pointer font-medium">{t("preview.usageTitle")} ({count(vehicles.length)})</summary>
          <p className="mt-1 text-xs text-muted-foreground">{t("preview.usageHint")}</p>
          <div className="mt-2 divide-y">
            {vehicles.slice(0, shownVehicles).map((v) => {
              const current = answers.usages[v.key] ?? v.usage ?? "";
              return (
                <div key={v.key} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span className="font-mono text-xs">{v.key}</span>
                  {v.mark === "saved" ? (
                    <Badge variant="outline">{current ? t(`usages.${current as "on_road"}`) : "—"} · {t("values.markSaved")}</Badge>
                  ) : (
                    <Select value={current} disabled={busy} onValueChange={(u) => onUsage(v.key, u)}>
                      <SelectTrigger className="h-8 w-[180px]" aria-label={v.key}>
                        <SelectValue placeholder={t("values.choose")} />
                      </SelectTrigger>
                      <SelectContent>
                        {values.allowed.usages.map((u) => (
                          <SelectItem key={u} value={u}>
                            {t(`usages.${u as "on_road"}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              );
            })}
          </div>
          {vehicles.length > shownVehicles && (
            <Button type="button" variant="ghost" size="sm" className="mt-1" onClick={() => setShownVehicles((n) => n + MORE_VEHICLES)}>
              {t("preview.showMore")}
            </Button>
          )}
        </details>
      )}

      {/* The packages, one per entity, each with its evidence. */}
      <section className="space-y-2" data-testid="bulk-packages">
        <div>
          <h3 className="text-sm font-semibold">{t("preview.packages")}</h3>
          <p className="text-xs text-muted-foreground">{t("preview.packagesHint")}</p>
        </div>
        {preview.packages.length > 0 && (
          <div className="space-y-1 rounded-md border border-dashed p-3">
            <p className="text-sm font-medium">{t("preview.addToAll")}</p>
            <p className="text-xs text-muted-foreground">{t("preview.addToAllHint")}</p>
            <EvidencePicker
              files={held.all}
              onChange={(all) => onHeld({ ...held, all })}
              label={t("preview.addToAll")}
              disabled={sending}
              testId="bulk-evidence-all"
            />
          </div>
        )}
        <div className="divide-y rounded-lg border">
          {preview.packages.map((p) => {
            const key = packageKey(p);
            const has = holdsEvidence(held, key);
            return (
              <div key={key} className="space-y-2 p-3" data-testid="bulk-package">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">{p.name || t("unknownEntity")}</span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {t("values.rows", { count: count(p.rows) })} · {amount(p.quantity)}
                  </span>
                </div>
                <EvidencePicker
                  files={held.byPackage[key] ?? []}
                  onChange={(files) => onHeld({ ...held, byPackage: { ...held.byPackage, [key]: files } })}
                  label={t("preview.addEvidence")}
                  disabled={sending}
                  testId="bulk-evidence-package"
                />
                {!has && (
                  <p className="text-xs text-amber-700" role="status" data-testid="bulk-package-needs-evidence">
                    {t("preview.needsEvidence")}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {preview.rowsToSend === 0 && <p className="text-sm text-amber-700" role="status">{t("preview.nothingToSend")}</p>}

      <div className="flex justify-between">
        <Button type="button" variant="outline" onClick={onBack} disabled={sending}>
          {t("back")}
        </Button>
        <Button type="button" className="gap-2" onClick={onSend} disabled={busy || sending || !canSendPreview(preview)} data-testid="bulk-send">
          {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          {sending ? t("preview.sending") : t("preview.send")}
        </Button>
      </div>
    </div>
  );
}
