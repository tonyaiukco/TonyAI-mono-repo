"use client";

import { useEffect, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ParameterNumberField, type ReferenceState } from "@/components/data-entry/record-inputs";
import { formatNumber } from "@/lib/i18n/number";
import {
  gasFieldsOf,
  indexesReversed,
  indexLine,
  readingDatesIssue,
  type ReadingDateField,
  type StoredGasEntry,
} from "@/lib/natural-gas-view";
import { referenceValue, type GasInputs, type GasInputsChange, type RefusedGasInputs } from "@/lib/record-inputs-view";
import { VOLUME_CORRECTION_FACTOR_MAX, VOLUME_CORRECTION_FACTOR_MIN } from "@/lib/types";

/** The fields by id, so a save that needs one can move the focus to it. */
export const CORRECTION_FACTOR_FIELD = "input-volume-correction";
export const READING_DATE_FIELDS = { readingDateFirst: "input-reading-date-first", readingDateLast: "input-reading-date-last" } as const;

const FIELD_MAX = 1e300;
const DIGITS = { maximumSignificantDigits: 15 } as const;

/**
 * A Türkiye natural gas volume's inputs under specification v3.1: each unit
 * shows its own fields and no other. The former rule keeps `NaturalGasInputs`.
 */
export function NaturalGasVolumeInputs({
  unit,
  inputs,
  refused,
  reference,
  factorAsked,
  epoch,
  onChange,
}: {
  unit: string;
  inputs: GasInputs;
  refused: RefusedGasInputs;
  reference: ReferenceState;
  /** A save or submit was tried without the correction factor: said once, under the field. */
  factorAsked: boolean;
  epoch: number;
  onChange: GasInputsChange;
}) {
  const t = useTranslations("dataEntry.inputs");
  const locale = useLocale();
  const rows = reference.status === "ready" ? reference.data.parameters : [];
  const gcv = referenceValue(rows, "reference_gcv");
  const ncv = referenceValue(rows, "reference_ncv");
  const fields = gasFieldsOf(unit);
  return (
    <div className="space-y-4 rounded-lg border p-4" data-testid="gas-inputs">
      <p className="text-sm font-medium">{t("title")}</p>
      {fields.includes("indexFirst") && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <ParameterNumberField
            key={`${epoch}:indexFirst`}
            id="input-index-first"
            label={t("gas.indexFirst")}
            stored={inputs.indexFirst}
            refusedText={refused.get("indexFirst")}
            rule="non_negative"
            max={FIELD_MAX}
            help={t("gas.indexHelp")}
            onChange={(value, refused, typed, entered) => onChange({ indexFirst: value }, "indexFirst", refused, typed, entered)}
          />
          <ParameterNumberField
            key={`${epoch}:indexLast`}
            id="input-index-last"
            label={t("gas.indexLast")}
            stored={inputs.indexLast}
            refusedText={refused.get("indexLast")}
            rule="non_negative"
            max={FIELD_MAX}
            note={indexesReversed(inputs) ? t("gas.indexReversed") : null}
            onChange={(value, refused, typed, entered) => onChange({ indexLast: value }, "indexLast", refused, typed, entered)}
          />
        </div>
      )}
      {fields.includes("volumeCorrectionFactor") && (
        <ParameterNumberField
          key={`${epoch}:vcf`}
          id={CORRECTION_FACTOR_FIELD}
          label={t("volumeCorrectionFactor")}
          stored={inputs.volumeCorrectionFactor}
          refusedText={refused.get("volumeCorrectionFactor")}
          rule="positive"
          max={FIELD_MAX}
          problem={factorAsked && inputs.volumeCorrectionFactor === null ? t("gas.factorMissing") : null}
          help={factorAsked && inputs.volumeCorrectionFactor === null ? undefined : t("gas.factorHelp")}
          info={{
            label: t("volumeCorrectionInfo.aria"),
            content: (
              <ul className="list-disc space-y-1.5 pl-4">
                <li>{t("gas.info.standard")}</li>
                <li>{t("gas.info.arithmetic")}</li>
                <li>
                  {t("volumeCorrectionInfo.range", {
                    min: formatNumber(VOLUME_CORRECTION_FACTOR_MIN, locale),
                    max: formatNumber(VOLUME_CORRECTION_FACTOR_MAX, locale),
                  })}
                </li>
                <li>{t("gas.info.standardUnit")}</li>
              </ul>
            ),
          }}
          onChange={(value, refused, typed, entered) => onChange({ volumeCorrectionFactor: value }, "volumeCorrectionFactor", refused, typed, entered)}
        />
      )}
      {fields.includes("billedGcv") && (
        <ParameterNumberField
          key={`${epoch}:gcv`}
          id="input-gcv"
          label={t("gcv")}
          stored={inputs.billedGcv}
          refusedText={refused.get("billedGcv")}
          rule="positive"
          max={FIELD_MAX}
          placeholder={gcv === null ? undefined : formatNumber(gcv, locale)}
          help={gcv === null ? t("gas.gcvHelpUnknown") : t("gas.gcvHelp", { value: formatNumber(gcv, locale) })}
          onChange={(value, refused, typed, entered) => onChange({ billedGcv: value }, "billedGcv", refused, typed, entered)}
        />
      )}
      {unit === "standard_cubic_metres" && (
        <div className="space-y-1.5">
          <Label htmlFor="input-ncv">{t("ncv")}</Label>
          <Input id="input-ncv" readOnly value={ncv === null ? "" : formatNumber(ncv, locale)} aria-describedby="input-ncv-fixed" />
          <p id="input-ncv-fixed" className="text-xs text-muted-foreground">{t("gas.ncvFixed")}</p>
        </div>
      )}
      {reference.status === "failed" && <p className="text-xs text-destructive">{t("referenceFailed")}</p>}
    </div>
  );
}

/** Under the quantity: the subtraction behind it, or that the indexes say another volume. It blocks nothing. */
export function MeterIndexLine({
  inputs,
  quantity,
  onUse,
}: {
  inputs: GasInputs;
  quantity: number | null;
  onUse: (difference: number) => void;
}) {
  const t = useTranslations("dataEntry.inputs.gas");
  const locale = useLocale();
  const line = indexLine(inputs, quantity);
  return (
    <div role="status" className="text-xs text-muted-foreground" data-testid="meter-index-line">
      {line?.kind === "same" && <span>{t("indexDifference", { difference: formatNumber(line.difference, locale, DIGITS) })}</span>}
      {line?.kind === "different" && (
        <span className="flex flex-wrap items-center gap-x-2">
          {t("indexMismatch", {
            difference: formatNumber(line.difference, locale, DIGITS),
            value: formatNumber(quantity ?? 0, locale, DIGITS),
          })}
          <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => onUse(line.difference)}>
            {t("useDifference")}
          </Button>
        </span>
      )}
    </div>
  );
}

/** An entry that reads in two ways: its values named, the unit left to the author. */
export function GasConfirmation({ entry, chosen }: { entry: StoredGasEntry; chosen: boolean }) {
  const t = useTranslations(entry.typed ? "dataEntry.inputs.gas.confirmTyped" : "dataEntry.inputs.gas.confirm");
  const locale = useLocale();
  const shown = (value: number | null) => (value === null ? "—" : formatNumber(value, locale, DIGITS));
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50/60 p-3 text-sm text-amber-900"
      data-testid="gas-confirmation"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div className="space-y-1">
        <p className="font-medium">{t("title")}</p>
        <p>{t(entry.shape, { value: shown(entry.value), gcv: shown(entry.billedGcv), ncv: shown(entry.ncv) })}</p>
        <p>{t(chosen ? "chosen" : "choose")}</p>
      </div>
    </div>
  );
}

/**
 * One reading date. The browser owns the field: while a date is half typed or
 * not in the calendar its value is empty, and writing a value back would undo
 * the typing. The form keeps the last date read and is told of the refusal.
 */
function ReadingDate({ field, stored, problem, onChange }: { field: ReadingDateField; stored: string | null; problem: string | null; onChange: GasInputsChange }) {
  const t = useTranslations("dataEntry.inputs.gas");
  // Shown again as stored: nothing typed before it still holds the save.
  useEffect(() => {
    onChange({}, field, false, null, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Read on each key and on leaving too: between a half-typed and a blank date
  // the value stays empty, and the browser reports no input. A key that changes
  // nothing, as Tab, is no entry.
  const last = useRef({ value: stored ?? "", refused: false });
  const read = (input: HTMLInputElement, typed: boolean) => {
    const { value, validity: { badInput: refused } } = input;
    const entered = typed || value !== last.current.value || refused !== last.current.refused;
    last.current = { value, refused };
    onChange(refused ? {} : { [field]: value === "" ? null : value }, field, refused, null, entered);
  };
  const id = READING_DATE_FIELDS[field];
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{t(field)}</Label>
      <Input
        id={id}
        type="date"
        min="1900-01-01"
        max="2099-12-31"
        defaultValue={stored ?? ""}
        aria-invalid={problem !== null}
        aria-describedby={`${id}-problem`}
        onInput={(e) => read(e.currentTarget, true)}
        onKeyUp={(e) => read(e.currentTarget, false)}
        onBlur={(e) => read(e.currentTarget, false)}
      />
      <p id={`${id}-problem`} role="status" className="text-xs text-amber-700">{problem}</p>
    </div>
  );
}

/** The first and last reading dates, in the additional context: both optional. */
export function ReadingDates({
  inputs,
  refused,
  epoch,
  onChange,
}: {
  inputs: GasInputs;
  refused: RefusedGasInputs;
  epoch: number;
  onChange: GasInputsChange;
}) {
  const t = useTranslations("dataEntry.inputs.gas");
  const issue = readingDatesIssue(inputs, refused);
  const problem = {
    readingDateFirst: issue === "incomplete_first" || issue === "invalid_first" ? t(`readingDateIssues.${issue}`) : null,
    readingDateLast:
      issue === "incomplete_last" || issue === "invalid_last" || issue === "reversed" ? t(`readingDateIssues.${issue}`) : null,
  };
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" data-testid="reading-dates">
      {(["readingDateFirst", "readingDateLast"] as const).map((field) => (
        <ReadingDate key={`${epoch}:${field}`} field={field} stored={inputs[field]} problem={problem[field]} onChange={onChange} />
      ))}
    </div>
  );
}
