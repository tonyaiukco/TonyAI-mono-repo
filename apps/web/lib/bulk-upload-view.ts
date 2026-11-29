import { deadlineSummary, type DeadlineTranslator } from './bulk-submit-view';
import {
  BULK_UPLOAD_ALLOWED_EXTENSIONS,
  BULK_UPLOAD_MAX_SIZE_BYTES,
  recordParameterShape,
  unitSymbol,
  type Locale,
  type NaturalGasRecordParameters,
  type RefrigerantRecordParameters,
  tonnesFixedDisplayOptions,
} from '@/lib/types';
import { formatNumber, formatReadAmount } from '@/lib/i18n/number';
import type { ViewCopy } from '@/lib/i18n/view-translator';
import type {
  BulkUploadAcceptedRow,
  BulkUploadColumn,
  BulkUploadIssueCode,
  BulkUploadReportDTO,
  BulkUploadRowIssue,
} from '@/lib/types';
import { ApiError } from '@/lib/api';
import type { DescribeError, ErrorWords } from './bulk-submit-view';
import enEntry from '@/messages/en/dataEntry.json';

/**
 * The client half of bulk upload: whether a file is worth sending, what the
 * server's report means, and what the screen says at each step.
 *
 * All of it lives here rather than in the panel because `vitest.config.ts`
 * collects only `lib/**` — logic left in a component has no coverage in either
 * direction, permanently. So the component renders already-decided strings and
 * decides nothing itself.
 */

export {
  BULK_UPLOAD_ALLOWED_EXTENSIONS,
  BULK_UPLOAD_MAX_ROWS,
  BULK_UPLOAD_MAX_SIZE_BYTES,
} from '@/lib/types';

/**
 * How many rows of one problem to render before folding the rest away.
 *
 * A thousand-row file can carry several thousand issues, and a list that long
 * is not something a user scrolls — it is a hung tab. The server takes the
 * same view, truncating its own offending-row list at ten.
 */
export const MAX_ISSUE_ROWS_PER_GROUP = 50;

/** The `bulkUpload` catalogue keys this module words its sentences with. */
export type BulkUploadKey =
  | 'sizeCap'
  | 'rowsOne'
  | 'rowsMany'
  | 'or'
  | 'preflight.extension'
  | 'preflight.tooLarge'
  | 'preflight.empty'
  | 'summary.refusedPreview'
  | 'summary.refusedApplied'
  | 'summary.refusedOne'
  | 'summary.refusedMany'
  | 'summary.refusedNone'
  | 'summary.cleanOnePreview'
  | 'summary.cleanOneApplied'
  | 'summary.cleanManyPreview'
  | 'summary.cleanManyApplied'
  | 'summary.partialPreview'
  | 'summary.partialAppliedOne'
  | 'summary.partialAppliedMany'
  | 'summary.notOne'
  | 'summary.notMany'
  | 'summary.retryPreviewOne'
  | 'summary.retryPreviewMany'
  | 'summary.retryAppliedOne'
  | 'summary.retryAppliedMany'
  | 'summary.warnedOne'
  | 'summary.warnedMany'
  | 'summary.draftOne'
  | 'summary.draftMany'
  | 'tonnes.none'
  | 'tonnes.figure'
  | 'tonnes.partialOne'
  | 'tonnes.partialMany'
  | 'applyConfirmOne'
  | 'applyConfirmMany'
  | 'appliedOne'
  | 'appliedMany'
  | 'appliedNone'
  | 'error.rateLimited'
  | 'error.tooLarge'
  | 'error.roleForbidden'
  | 'error.failed'
  | 'template.rateLimited'
  | 'template.failed'
  | 'importTitle'
  | `records.${CountedKey}`;

export type BulkUploadCopy = ViewCopy<BulkUploadKey>;

/**
 * The sentences that count what an import did. A report holding a refrigerant
 * record built from several equipment lines (LP4-02 PR4) counts records, not
 * file rows, so these are worded per record there (`records.*`); every other
 * report keeps its row wording, which is then the same number. File limits and
 * issue positions stay physical rows.
 */
type CountedKey =
  | 'rowsOne'
  | 'rowsMany'
  | 'importTitle'
  | 'appliedNone'
  | 'applyConfirmOne'
  | 'applyConfirmMany'
  | 'summary.refusedPreview'
  | 'summary.refusedApplied'
  | 'summary.refusedOne'
  | 'summary.cleanOnePreview'
  | 'summary.cleanOneApplied'
  | 'summary.partialPreview'
  | 'summary.partialAppliedOne'
  | 'summary.partialAppliedMany'
  | 'summary.notOne'
  | 'summary.notMany'
  | 'summary.retryAppliedOne'
  | 'summary.retryAppliedMany'
  | 'summary.warnedOne'
  | 'summary.warnedMany'
  | 'summary.draftOne'
  | 'summary.draftMany';

export type CountUnit = 'row' | 'record';

/** Records, once any outcome in the report stands for several file rows. */
export function countUnit(report: Pick<BulkUploadReportDTO, 'accepted' | 'errors'>): CountUnit {
  return report.accepted.some((a) => a.lineRows !== undefined) || report.errors.some((e) => e.lineRows !== undefined)
    ? 'record'
    : 'row';
}

/** A counting sentence's key, in the report's unit. */
export function counted(unit: CountUnit, key: CountedKey): BulkUploadKey {
  return unit === 'record' ? `records.${key}` : key;
}

/** What the file picker offers. Derived, so it cannot drift from the server. */
export function fileAcceptAttribute(): string {
  return BULK_UPLOAD_ALLOWED_EXTENSIONS.join(',');
}

/** The size cap as the screen says it. Derived for the same reason. */
export function sizeCapLabel({ t, locale }: BulkUploadCopy): string {
  return t('sizeCap', { value: formatNumber(BULK_UPLOAD_MAX_SIZE_BYTES / 1024 / 1024, locale) });
}

/** `1 row` / `2 rows` (or records), in one place rather than five. */
export function rowCount(n: number, { t, locale }: BulkUploadCopy, unit: CountUnit = 'row'): string {
  const count = formatNumber(n, locale);
  return n === 1 ? t(counted(unit, 'rowsOne'), { count }) : t(counted(unit, 'rowsMany'), { count });
}

/**
 * Why this file should not be sent, or `null` when it may be.
 *
 * Mirrors the server's own checks so an obvious refusal costs no request —
 * which matters more than it looks: the import budget is five a minute per
 * user, and a dry run plus an apply already spends two of them.
 *
 * Structural parameter rather than `File` so a spec need not fake one.
 */
export function preflightFile(
  file: {
    name: string;
    size: number;
  },
  copy: BulkUploadCopy,
): string | null {
  const { t } = copy;
  const dot = file.name.lastIndexOf('.');
  const extension = dot < 0 ? '' : file.name.slice(dot).toLowerCase();
  if (!(BULK_UPLOAD_ALLOWED_EXTENSIONS as readonly string[]).includes(extension)) {
    return t('preflight.extension', { extensions: BULK_UPLOAD_ALLOWED_EXTENSIONS.join(` ${t('or')} `) });
  }
  if (file.size > BULK_UPLOAD_MAX_SIZE_BYTES) {
    return t('preflight.tooLarge', { cap: sizeCapLabel(copy) });
  }
  if (file.size === 0) return t('preflight.empty');
  return null;
}

/** The column names as a person reads them. Exhaustive for the same reason. */
export const COLUMN_LABEL: Record<BulkUploadColumn, string> = enEntry.bulkColumns;

export const ACTIVITY_TYPE_LABEL = enEntry.activityTypes;

export function bulkActivityLabel(activityType: string | null,
  translate: (key: `activityTypes.${keyof typeof ACTIVITY_TYPE_LABEL}` | 'bulkPreview.noActivityType') => string,
): string {
  if (activityType === null) return translate('bulkPreview.noActivityType');
  // Unknown future values remain visible instead of silently reading as blank.
  return Object.hasOwn(ACTIVITY_TYPE_LABEL, activityType)
    ? translate(`activityTypes.${activityType as keyof typeof ACTIVITY_TYPE_LABEL}`)
    : activityType;
}

/**
 * An accepted row's amount as the server read it, in the user's locale with
 * its unit (`1,234 kWh` in Turkish for a file's `1.234`; D15). Formatted from
 * the number, never the file's text, so a language change cannot change it.
 */
export function readAmountLabel(row: Pick<BulkUploadAcceptedRow, 'activityValue' | 'activityUnit'>, locale: Locale): string {
  return `${formatReadAmount(row.activityValue, locale)} ${unitSymbol(row.activityUnit)}`;
}

type InputsKey =
  | `bulkColumns.${'ncvKcalPerSm3' | 'billedGcvKcalPerSm3' | 'volumeCorrectionFactor' | 'cvBasis' | 'capacityKg' | 'refillKg'}`
  | `inputs.cvBasis.${'net' | 'gross'}`
  | `equipmentTypes.${keyof typeof enEntry.equipmentTypes}`
  | `inputs.choice.${keyof typeof enEntry.inputs.choice}`;

/**
 * An accepted row's calculation inputs as the server read them (LP4-02 PR4,
 * D15): each Natural Gas value, or each equipment line with its masses and
 * rate choice, in the user's locale. A bill's calorific basis comes first, as
 * a word, so the user checks net or gross before importing (ng-kwh-engine).
 * Empty when the row carries none. The row's category tells the parameters'
 * shape (`recordParameterShape`), never the keys present (self-gen-model).
 */
export function readInputsLabel(
  category: string,
  parameters: BulkUploadAcceptedRow['parameters'],
  locale: Locale,
  translate: (key: InputsKey) => string,
): string {
  // `== null`: a server before LP4-02 PR4 sends none at all.
  if (parameters == null) return '';
  const amount = (value: number) => formatReadAmount(value, locale);
  const shape = recordParameterShape(category);
  if (shape === 'refrigerant') {
    return (parameters as RefrigerantRecordParameters).equipment
      .map((line) => {
        const type = Object.hasOwn(enEntry.equipmentTypes, line.equipmentType)
          ? translate(`equipmentTypes.${line.equipmentType as keyof typeof enEntry.equipmentTypes}`)
          : line.equipmentType;
        return `${type}: ${translate('bulkColumns.capacityKg')} ${amount(line.capacityKg)}, ` +
          `${translate('bulkColumns.refillKg')} ${amount(line.refillKg)}, ${translate(`inputs.choice.${line.leakRateChoice}`)}`;
      })
      .join('; ');
  }
  // Bulk upload takes no self-generation block; any other shape reads as nothing.
  if (shape !== 'natural_gas') return '';
  const gas = parameters as NaturalGasRecordParameters;
  const basis = gas.cvBasis === 'net' || gas.cvBasis === 'gross'
    ? [`${translate('bulkColumns.cvBasis')}: ${translate(`inputs.cvBasis.${gas.cvBasis}`)}`]
    : [];
  const figures = (['ncvKcalPerSm3', 'billedGcvKcalPerSm3', 'volumeCorrectionFactor'] as const)
    .filter((key) => gas[key] !== undefined && gas[key] !== null)
    .map((key) => `${translate(`bulkColumns.${key}`)} ${amount(gas[key] as number)}`);
  return [...basis, ...figures].join('; ');
}

export interface IssueGroup {
  code: BulkUploadIssueCode;
  label: string;
  count: number;
  /** Every issue with this code, row ascending. */
  rows: BulkUploadRowIssue[];
}

/**
 * A row issue's sentence. A code the record API words with params — the
 * period half of single entry (inc26-central-reporter-onboarding) — is worded
 * in the reader's language from them, as the save's refusal is; every other
 * row keeps the server's sentence (K5).
 */
export function issueSentence(
  issue: Pick<BulkUploadRowIssue, 'code' | 'message' | 'params'>,
  describe: (error: unknown) => { title: string },
): string {
  if (issue.code === 'single_entry_period_conflict' && issue.params) {
    return describe(new ApiError(issue.message, 409, 'single_entry_period_conflict', issue.params)).title;
  }
  return issue.message;
}

/**
 * Group issues by what is wrong, commonest first.
 *
 * A user fixing a file works one problem at a time — "seventeen rows name a
 * period that is closed" is a decision; seventeen separate lines scattered
 * through a thousand are a search.
 */
export function groupIssues(
  issues: BulkUploadRowIssue[],
  // The screen passes the catalogue's (`errors.bulkUploadIssues.<code>`, LP4-04);
  // no English default (LP4-04 slice 2 follow-up 2).
  labelOf: (code: BulkUploadIssueCode) => string,
): IssueGroup[] {
  const byCode = new Map<BulkUploadIssueCode, BulkUploadRowIssue[]>();
  for (const issue of issues) {
    const list = byCode.get(issue.code) ?? [];
    list.push(issue);
    byCode.set(issue.code, list);
  }
  return [...byCode.entries()]
    .map(([code, rows]) => ({
      code,
      label: labelOf(code),
      count: rows.length,
      rows: [...rows].sort((a, b) => a.row - b.row),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * The total of what would be, or was, imported — or `null` when nothing in it
 * has a figure.
 *
 * Sums only the non-null values. A client folding with `?? 0` turns "this
 * category is tracked but never calculated" into a reported zero, which is the
 * exact defect the nullable `tCo2e` exists to prevent.
 */
export function totalTonnes(rows: BulkUploadAcceptedRow[]): number | null {
  const figures = rows
    .map((r) => r.tCo2e)
    .filter((v): v is number => v !== null);
  if (figures.length === 0) return null;
  return figures.reduce((sum, v) => sum + v, 0);
}

export interface BulkUploadSummary {
  tone: 'clean' | 'partial' | 'refused';
  headline: string;
  detail: string | null;
  acceptedCount: number;
  errorCount: number;
  /** DISTINCT rows carrying at least one error — not `errors.length`. */
  affectedRows: number;
  warningCount: number;
  /**
   * DISTINCT rows carrying at least one warning — the number the verdict
   * prints. `warningCount` counts issues, and an anomalous electricity row
   * carries two: printing that count told a user importing ONE row that
   * "2 rows need attention" (measured against the real report).
   */
  warnedRows: number;
}

/** The one-glance verdict above the report. */
export function summarise(report: BulkUploadReportDTO, translate: DeadlineTranslator, copy: BulkUploadCopy): BulkUploadSummary {
  const { t, locale } = copy;
  const unit = countUnit(report);
  const acceptedCount = report.accepted.length;
  const affectedRows = new Set(report.errors.map((e) => e.row)).size;
  const warnedRows = new Set(report.warnings.map((w) => w.row)).size;

  const counts = {
    acceptedCount,
    errorCount: report.errors.length,
    affectedRows,
    warningCount: report.warnings.length,
    warnedRows,
  };

  const deadline = deadlineSummary(acceptedCount, report.errors, translate, copy.locale, report.dryRun);
  if (deadline) return { ...counts, ...deadline };

  if (acceptedCount === 0) {
    return {
      ...counts,
      tone: 'refused',
      headline: report.dryRun ? t(counted(unit, 'summary.refusedPreview')) : t(counted(unit, 'summary.refusedApplied')),
      detail:
        affectedRows === 1
          ? t(counted(unit, 'summary.refusedOne'))
          : affectedRows > 1
            ? t('summary.refusedMany', { rows: rowCount(affectedRows, copy, unit) })
            : t('summary.refusedNone'),
    };
  }
  if (affectedRows === 0) {
    return {
      ...counts,
      tone: 'clean',
      headline:
        acceptedCount === 1
          ? t(counted(unit, report.dryRun ? 'summary.cleanOnePreview' : 'summary.cleanOneApplied'))
          : t(report.dryRun ? 'summary.cleanManyPreview' : 'summary.cleanManyApplied', { rows: rowCount(acceptedCount, copy, unit) }),
      detail: afterword(report, warnedRows, copy, unit),
    };
  }
  const values = { accepted: formatNumber(acceptedCount, locale), total: formatNumber(report.totalRows, locale) };
  return {
    ...counts,
    tone: 'partial',
    headline: report.dryRun
      ? t(counted(unit, 'summary.partialPreview'), values)
      : acceptedCount === 1
        ? t(counted(unit, 'summary.partialAppliedOne'), values)
        : t(counted(unit, 'summary.partialAppliedMany'), values),
    detail: [
      affectedRows === 1
        ? t(counted(unit, 'summary.notOne'))
        : t(counted(unit, 'summary.notMany'), { count: formatNumber(affectedRows, locale) }),
      retryAdvice(report, affectedRows, copy, unit),
      afterword(report, warnedRows, copy, unit),
    ]
      .filter((part): part is string => part !== null)
      .join(' '),
  };
}

/**
 * What to do about the rows that failed.
 *
 * Branches on `dryRun`, and it has to: after a real partial import, telling a
 * user to fix their file and upload it AGAIN means re-sending the rows that
 * already succeeded, which comes back as a wall of `duplicate_existing`.
 */
function retryAdvice(report: BulkUploadReportDTO, failedRows: number, { t }: BulkUploadCopy, unit: CountUnit): string {
  const one = failedRows === 1;
  // After an apply, a record of several lines is re-sent with every one of
  // them: it is imported whole, so a file of the faulty line alone is refused.
  return report.dryRun
    ? t(one ? 'summary.retryPreviewOne' : 'summary.retryPreviewMany')
    : t(counted(unit, one ? 'summary.retryAppliedOne' : 'summary.retryAppliedMany'));
}

/**
 * The two things a user would otherwise discover afterwards: that some rows
 * carry a warning, and that everything imported lands as a draft.
 *
 * `draft` is in neither the counted statuses nor the review queue's, so an
 * import moves no total and no invoice fraction — including on the
 * completeness panel sitting on the same screen, which this panel deliberately
 * refreshes (a cell holding a draft does turn amber: a draft is something left
 * to look at). Saying it only in a dialog the user dismisses and a toast that
 * fades is saying it nowhere.
 */
function afterword(
  report: BulkUploadReportDTO,
  warnedRows: number,
  { t, locale }: BulkUploadCopy,
  unit: CountUnit,
): string | null {
  const parts: string[] = [];
  if (warnedRows > 0) {
    const count = formatNumber(warnedRows, locale);
    parts.push(warnedRows === 1 ? t(counted(unit, 'summary.warnedOne'), { count }) : t(counted(unit, 'summary.warnedMany'), { count }));
  }
  if (!report.dryRun) {
    parts.push(report.accepted.length === 1 ? t(counted(unit, 'summary.draftOne')) : t(counted(unit, 'summary.draftMany')));
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * A tonnage for the screen, or the honest absence of one — and, when it covers
 * only part of the set, how much of it.
 *
 * The partial case is the one that matters. A file mixing Water (tracked but
 * never calculated) with Electricity produces one figure and one row count,
 * and an unqualified `4.000 tCO₂e` beside `40 rows` reads as the total for all
 * forty. In a compliance product that is a number someone pastes into a
 * report. Avoiding `?? 0` at the row level and then re-creating it at the
 * aggregate would be the same defect one layer up.
 */
export function tonnesLabel(rows: BulkUploadAcceptedRow[], copy: BulkUploadCopy, unit: CountUnit = 'row'): string {
  const { t, locale } = copy;
  const total = totalTonnes(rows);
  if (total === null) return t('tonnes.none');
  const counted = rows.filter((r) => r.tCo2e !== null).length;
  const figure = t('tonnes.figure', {
    value: formatNumber(total, locale, tonnesFixedDisplayOptions(total)),
  });
  if (counted === rows.length) return figure;
  const missing = rows.length - counted;
  const values = {
    figure,
    counted: formatNumber(counted, locale),
    rows: rowCount(rows.length, copy, unit),
    missing: formatNumber(missing, locale),
  };
  return missing === 1 ? t('tonnes.partialOne', values) : t('tonnes.partialMany', values);
}

/**
 * What the confirm step says before anything is written.
 *
 * Names the count, the tonnage, and the thing a user would otherwise discover
 * afterwards: the rows land as drafts. `draft` is in neither the counted
 * statuses nor the review queue's, so an import moves no total and fills no
 * queue until each row is submitted.
 */
export function canApplyPreview(report: BulkUploadReportDTO): boolean {
  return report.dryRun && report.accepted.length > 0
    && report.completion !== 'deadline_exceeded'
    && !report.errors.some((issue) => issue.code === 'not_processed_deadline');
}

export function applyConfirmation(report: BulkUploadReportDTO, copy: BulkUploadCopy): string {
  const count = report.accepted.length;
  const unit = countUnit(report);
  const tonnes = tonnesLabel(report.accepted, copy, unit);
  return count === 1
    ? copy.t(counted(unit, 'applyConfirmOne'), { tonnes })
    : copy.t(counted(unit, 'applyConfirmMany'), { count: formatNumber(count, copy.locale), tonnes });
}

/**
 * The toast after a successful apply.
 *
 * It used to end "Submit them for review to count them towards your
 * inventory" — true, and for one release the only way to do it was opening
 * every draft in the form below. The panel now offers the remedy directly, so
 * the sentence points at it.
 */
export function applySuccessMessage(report: BulkUploadReportDTO, { t, locale }: BulkUploadCopy): string {
  const count = report.accepted.length;
  return count === 1 ? t('appliedOne') : t('appliedMany', { count: formatNumber(count, locale) });
}

/**
 * The toast after an apply returned — which is not the same thing as "it
 * worked".
 *
 * A 200 can carry zero accepted rows (every row refused at write time — a
 * period locked between the dry run and the apply, say), and the success toast
 * used to fire for it anyway: "0 records imported as drafts".
 */
export function applyToast(report: BulkUploadReportDTO, translate: DeadlineTranslator, copy: BulkUploadCopy): {
  kind: 'success' | 'warning';
  message: string;
  description?: string;
} {
  const deadline = deadlineSummary(report.accepted.length, report.errors, translate, copy.locale);
  if (deadline) return { kind: 'warning', message: deadline.headline, description: deadline.detail };
  return report.accepted.length > 0
    ? { kind: 'success', message: applySuccessMessage(report, copy) }
    : { kind: 'warning', message: copy.t(counted(countUnit(report), 'appliedNone')) };
}

/**
 * The sentence for a failure that refused the whole request.
 *
 * Branches on status rather than trusting the body: a 413 comes from multer
 * before any of our code runs and may carry no usable message at all, and a
 * 429 needs to explain the budget rather than repeat "Too Many Requests".
 * Everything else already carries the server's own sentence, which is written
 * for the person reading it.
 */
export function uploadErrorMessage(
  error: unknown,
  translate: (key: 'bulkQueryTooBroad') => string,
  copy: BulkUploadCopy,
  describe: DescribeError,
): ErrorWords {
  const { t, locale } = copy;
  if (error instanceof ApiError) {
    if (error.code === 'query_too_broad') return { title: translate('bulkQueryTooBroad') };
    if (error.status === 429) return { title: t('error.rateLimited') };
    if (error.status === 413) {
      return { title: t('error.tooLarge', { cap: t('sizeCap', { value: formatNumber(BULK_UPLOAD_MAX_SIZE_BYTES / 1024 / 1024, locale) }) }) };
    }
    if (error.status === 403) return { title: t('error.roleForbidden') };
  }
  if (!(error instanceof Error)) return { title: t('error.failed') };
  return describe(error);
}

/**
 * The sentence for a failed template download.
 *
 * It used to borrow `uploadErrorMessage`, whose 429 blames "import attempts"
 * and dry runs — neither of which a download spends: throttler keys include
 * the handler, so the template route has a budget of its own.
 */
export function templateErrorMessage(error: unknown, { t }: BulkUploadCopy, describe: DescribeError): ErrorWords {
  if (error instanceof ApiError && error.status === 429) return { title: t('template.rateLimited') };
  if (!(error instanceof Error)) return { title: t('template.failed') };
  return describe(error);
}
