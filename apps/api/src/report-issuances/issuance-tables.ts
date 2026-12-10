import * as ExcelJS from 'exceljs';
import { IntlMessageFormat } from 'intl-messageformat';
import {
  isCalculated,
  LOCALE_FORMAT_TAGS,
  type Locale,
  type ReportDataset,
  type ReportDatasetRecord,
  type ReportIssuanceGap,
  type ReportTemplate,
} from '@tonyai/shared-types';
import { noApprovedData, pendingReportRecords } from './issuance-gate';
import { csvField, type CellValue } from '../common/csv-cell';
import { calculationInputs } from '../common/calculation-inputs';
import { NO_MARKET_BASED, NOT_CALCULATED, WITHDRAWN } from '../common/report-markers';
import {
  issuedActivityLabel,
  countedRecords,
  coverageGapLabel,
  datasetNames,
  ISSUANCE_CATALOGUES,
  namedExclusions,
  scopeReading,
  withdrawnRecords,
  type IssuanceMessageKey,
  earlierDataYearCount,
} from './issuance-html';

/**
 * An issuance's Excel and CSV (LP4-03 K5; docs/api/reports-and-issuance.md "Issued reports"): the
 * RETAINED dataset projected exactly as the issued PDF projects it — the same
 * counted records (the scopes' `countedRecordIds`, never a live read), the same
 * figures, gaps, exclusions and withdrawals. Pure functions of the issuance and
 * its verified dataset: written on request, never stored, and the same
 * issuance always yields the same rows and figures — so the three formats of
 * one issuance reconcile by construction, and none can drift with live data.
 *
 * The workbook follows the issuance's language (D16) with numeric figures; the
 * CSV keeps English machine headers and dot-decimal figures, carries the
 * issuance, the dataset and its fingerprint on EVERY row (a row copied out of
 * the file still says where it came from), and neutralises every cell
 * (`csvField`). A withdrawn row shares the CSV's one table, so its aggregatable
 * cells read `Withdrawn` and its values move to the `voided_*` columns — the
 * live CSV's rule (`report-columns.ts`), so a SUM over `tco2e` is the
 * issuance's counted total.
 */

// v2 (LP4-02 PR5): a record's calculation inputs and Scope 2's location-based label.
// v4 (UAT round 2, K1): the tier names. Tables are written on request from the
// current catalogue, so a re-download of an older issuance carries the new
// wording; its identity row names this version.
// v5 (ng-kwh-engine): a gross energy bill's gross-to-net ratio among a record's inputs.
// v6 (BUG-17): explains a refrigerant term priced on its refill.
export const ISSUED_TABLES_RENDERER = 'tonyai-issuance-tables-v12';

/** The issuance stores the PDF renderer identity and engine, not a table version. */
export function issuedTableOptions(rendererVersion: string) {
  const version = /^tonyai-issuance-pdf-v(\d+)\b/.exec(rendererVersion);
  const pdfVersion = Number(version?.[1] ?? 0);
  return { legacyTables: pdfVersion < 11, legacyFuelLabel: pdfVersion < 12, previousCategoryLabels: pdfVersion < 14 };
}

export interface IssuedTablesDocument {
  previousCategoryLabels?: boolean;
  legacyTables?: boolean;
  legacyFuelLabel?: boolean;
  includeMethodologyNotes?: boolean;
  issuanceId: string;
  issuedAt: string;
  dataset: ReportDataset;
  status: 'final' | 'partial';
  gaps: readonly ReportIssuanceGap[];
  language: Locale;
  template: ReportTemplate;
}

const GAP_KEY: Record<ReportIssuanceGap['code'], IssuanceMessageKey> = {
  filtered_extract: 'gapFilteredExtract',
  coverage_gap: 'gapCoverageGap',
  unapproved_record: 'gapUnapprovedRecord',
  unlocked_period: 'gapUnlockedPeriod',
  non_authoritative_calculation: 'gapNonAuthoritativeCalculation',
  gwp_set_mismatch: 'gapGwpSetMismatch',
  no_included_obligation: 'gapNoIncludedObligation',
};
const RECORD_STATUS_KEY: Record<string, IssuanceMessageKey> = {
  submitted: 'recordSubmitted', under_review: 'recordUnderReview', approved: 'recordApproved', locked: 'recordLocked',
};

const STANDING_KEY: Record<string, IssuanceMessageKey> = {
  authoritative: 'standingAuthoritative', non_authoritative: 'standingNonAuthoritative',
  uncalculated: 'standingUncalculated', legacy: 'standingLegacy',
};

const figureOf = (r: ReportDatasetRecord): number | null => (isCalculated(r.calculation) ? r.calculation.tCo2e : null);

/** The CSV's columns — appended, never inserted, from the first version on. */
export const ISSUED_CSV_COLUMNS = [
  'issuance_id', 'dataset_id', 'dataset_fingerprint', 'issuance_status', 'row_kind', 'record_id',
  'subsidiary', 'reporting_entity', 'category', 'activity_type', 'scope', 'reporting_period', 'period_value',
  'status', 'activity_value', 'activity_unit', 'tco2e',
  'voided_activity_value', 'voided_tco2e', 'voided_at_utc', 'void_reason',
  // The ids behind the names: a name is the record's or the boundary's as captured, an id never moves.
  'subsidiary_id', 'location_id',
  // LP4-02 PR5, appended so no column moves: what the figure was computed
  // from, and Scope 2's market-based statement (D08), in English as every cell.
  'calculation_inputs', 'scope2_market_based',
] as const;

export function issuedCsv(doc: IssuedTablesDocument): string {
  const { dataset } = doc;
  const names = datasetNames(dataset);
  const standing = new Map(dataset.provenance.records.map((p) => [p.recordId, p.standing]));
  const columns: string[] = [...ISSUED_CSV_COLUMNS];
  if (doc.legacyTables) columns.splice(columns.indexOf('voided_activity_value'), 0, 'factor_standing');
  const identity = [doc.issuanceId, dataset.datasetId, `${dataset.fingerprint.algorithm}:${dataset.fingerprint.hex}`, doc.status];
  const common = (r: ReportDatasetRecord): CellValue[] => [
    r.id, r.subsidiaryName, names.entity(r.subsidiaryId, r.locationId, r), r.category, r.activityType ?? '', r.scope,
    r.reportingPeriod, r.periodValue, r.status,
  ];
  // The document's own row, first and always: an issuance with no counted or
  // withdrawn record (an all-excluded final, an empty extract) still names its
  // issuance, dataset, fingerprint and status — every other cell empty, so it
  // adds nothing to a sum (Codex's B9 P2-2 on LP4-03 PR A).
  const document: CellValue[] = [...identity, 'issuance', ...Array(columns.length - identity.length - 1).fill('')];
  const noData = [...document];
  noData[columns.indexOf('row_kind')] = 'no_approved_data';
  noData[columns.indexOf('status')] = ISSUANCE_CATALOGUES.en.noApprovedData;
  const english = ISSUANCE_CATALOGUES.en;
  const words = {
    text: (key: IssuanceMessageKey, values?: Record<string, string>) =>
      String(new IntlMessageFormat(english[key], LOCALE_FORMAT_TAGS.en).format(values)),
    locale: 'en' as const,
  };
  const trailing = (r: ReportDatasetRecord): CellValue[] => [
    calculationInputs(r.calculation, words), r.scope === 2 ? NO_MARKET_BASED : '',
  ];
  const rows: CellValue[][] = [
    document,
    ...(noApprovedData(dataset) ? [noData] : []),
    ...countedRecords(dataset).map((r) => [
      ...identity, 'counted', ...common(r),
      r.activityValue, r.activityUnit, figureOf(r) ?? NOT_CALCULATED,
      ...(doc.legacyTables ? [standing.get(r.id) ?? 'uncalculated'] : []),
      '', '', '', '',
      r.subsidiaryId, r.locationId ?? '', ...trailing(r),
    ]),
    ...pendingReportRecords(dataset).map(r => [
      ...identity, 'pending_approval', ...common(r), '', r.activityUnit, '', ...(doc.legacyTables ? [''] : []),
      '', '', '', '', r.subsidiaryId, r.locationId ?? '', '', '',
    ]),
    ...withdrawnRecords(dataset).map((r) => [
      ...identity, 'withdrawn', ...common(r),
      WITHDRAWN, r.activityUnit, WITHDRAWN, ...(doc.legacyTables ? [''] : []),
      r.activityValue, figureOf(r) ?? NOT_CALCULATED, r.voidedAt ?? '', r.voidReason ?? '',
      r.subsidiaryId, r.locationId ?? '', ...trailing(r),
    ]),
  ];
  // U+FEFF, as the live CSV: a double-clicked file otherwise mojibakes Turkish names.
  return String.fromCharCode(0xfeff) + [columns, ...rows].map((row) => row.map(csvField).join(',')).join('\n') + '\n';
}

export async function issuedWorkbook(doc: IssuedTablesDocument): Promise<Buffer> {
  const { dataset, language } = doc;
  const messages = ISSUANCE_CATALOGUES[language];
  const t = (key: IssuanceMessageKey, values?: Record<string, string | number>): string =>
    String(new IntlMessageFormat(messages[key], LOCALE_FORMAT_TAGS[language]).format(values));
  const label = (prefix: 'category' | 'period', value: string): string => {
    if ((doc.legacyFuelLabel || doc.legacyTables) && prefix === 'category' && value === 'Fuel') return messages.legacyFuelCategory;
    if (doc.previousCategoryLabels && prefix === 'category' && (value === 'Fuel' || value === 'Fugitive Gas')) {
      return messages[`previous category ${value}`];
    }
    const key = `${prefix} ${value}` as IssuanceMessageKey;
    return key in messages ? messages[key] : value;
  };
  const names = datasetNames(dataset);
  const standing = new Map(dataset.provenance.records.map((p) => [p.recordId, p.standing]));
  const final = doc.status === 'final';
  const earlierDataYear = earlierDataYearCount(dataset);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'TonyAI';
  // The issuance's own clock, never the request's: the same issuance, the same workbook.
  wb.created = new Date(doc.issuedAt);
  wb.modified = new Date(doc.issuedAt);

  const scopeCell = (s: ReportDataset['scopes'][0] | ReportDataset['scopes'][1]): CellValue => {
    const r = scopeReading(dataset, s);
    if (r.kind === 'not_in_extract') return t('scopeNotInExtract');
    if (r.kind === 'no_source') return t('scopeNoSource');
    if (r.kind === 'no_approved') return t('noApprovedData');
    return r.tCo2e ?? t('notCalculated');
  };
  const [scope1, scope2] = dataset.scopes;
  const summary = wb.addWorksheet(t('sheetSummary'));
  summary.addRows([
    [doc.template === 'executive_summary' ? t('titleExecutiveSummary') : t('titleGhgProtocolDetail')],
    [t('organisation'), dataset.organisationName],
    [t('reportingYear'), dataset.boundary.reportingYear],
    [t('rowStatus'), final ? t('statusFinal') : t('statusPartial'),
      final ? t(doc.legacyTables ? (dataset.schemaVersion >= 6 ? 'finalClosedYear' : 'statusFinalNote') : 'finalMethodsSummary') : t('statusPartialNote', { count: doc.gaps.length })],
    ...(noApprovedData(dataset) ? [[t('noApprovedData')]] : []),
    [t('rowSelection'), dataset.selection === 'inventory' ? t('selectionInventory') : t('selectionExtract')],
    ...(dataset.schemaVersion >= 6 ? [[t('rowBoundary'), t(dataset.yearClosure ? 'yearClosed' : 'yearOpen')]]
      : doc.legacyTables ? [[t('rowBoundary'), t('boundaryVersion', { version: dataset.boundary.version }),
      dataset.boundary.decision === 'confirmed' ? t('decisionConfirmed') : t('decisionUnconfirmed')]] : []),
    [],
    [t('scope', { scope: 1 }), scopeCell(scope1), t('countedRecords', { count: scope1.countedRecordIds.length })],
    [t('scope2LocationBased'), scopeCell(scope2), t('countedRecords', { count: scope2.countedRecordIds.length })],
    // A sentence, never a figure (D08).
    ['', t('noMarketBased')],
    ...(doc.legacyTables ? [[t('rowScope3'), t('scope3NotCovered')]] : []),
    ...(earlierDataYear > 0 ? [['', t('earlierDataYear', { count: earlierDataYear })]] : []),
    [],
    [t('identityHeading')],
    [t('identityIssuance'), doc.issuanceId],
    [t('identityDataset'), dataset.datasetId],
    ...(!doc.previousCategoryLabels && !doc.legacyTables && !doc.legacyFuelLabel
      ? [[t('identityDatasetSchema'), dataset.schemaVersion]] : []),
    [t('identityFingerprint'), `${dataset.fingerprint.algorithm}:${dataset.fingerprint.hex}`, dataset.fingerprint.canonicalization],
    [t('identityCaptured'), dataset.capturedAt],
    [t('identityIssued'), doc.issuedAt],
    [t('identityTables'), doc.legacyTables ? 'tonyai-issuance-tables-v8' : doc.legacyFuelLabel ? 'tonyai-issuance-tables-v9' : doc.previousCategoryLabels ? (dataset.schemaVersion < 8 ? 'tonyai-issuance-tables-v10' : 'tonyai-issuance-tables-v11') : ISSUED_TABLES_RENDERER],
    [t('tablesNote')],
  ]);

  // Always present, even when empty, as the live workbook's sheets: a sheet
  // list that depends on the data cannot be read by anything automated.
  const gaps = wb.addWorksheet(t('sheetGaps'));
  gaps.addRow([t('colGap'), t('colEntity'), t('colCategory'), t('colSources'), t(doc.legacyTables ? 'colObligations' : 'colEntries'), t('colRecords')]);
  for (const g of doc.gaps) {
    gaps.addRow([
      g.code === 'coverage_gap' && g.coverageCode !== undefined
        ? `${t('gapCoverageGap')}: ${coverageGapLabel(g.coverageCode, language, dataset.schemaVersion >= 6, doc.legacyTables)}`
        : t(!doc.legacyTables && g.code === 'non_authoritative_calculation' ? 'gapReference' : GAP_KEY[g.code]),
      g.entity === undefined ? '' : names.entity(g.entity.subsidiaryId, g.entity.locationId),
      g.category === undefined ? '' : label('category', g.category),
      g.sourceIds.length, g.obligationIds.length, g.recordIds.length,
    ]);
  }

  const ledger = wb.addWorksheet(t('sheetLedger'));
  ledger.addRow([t('colRecordId'), t('colEntity'), t('colCategory'), t('colScope'), t('colPeriod'), t('colStatus'),
    t('colActivityValue'), t('colUnit'), t('colEmissions'), ...(doc.legacyTables ? [t('colStanding')] : []), t('colInputs'), t('colActivityType')]);
  // Trailing, so no earlier column moves (UAT round 4, BUG-12 review).
  for (const r of countedRecords(dataset)) {
    ledger.addRow([
      r.id, names.entity(r.subsidiaryId, r.locationId, r), label('category', r.category), r.scope,
      label('period', r.periodValue),
      RECORD_STATUS_KEY[r.status] === undefined ? r.status : t(RECORD_STATUS_KEY[r.status]),
      r.activityValue, r.activityUnit, figureOf(r) ?? t('notCalculated'),
      ...(doc.legacyTables ? [t(STANDING_KEY[standing.get(r.id) ?? 'uncalculated'])] : []),
      calculationInputs(r.calculation, { text: t, locale: language }),
      issuedActivityLabel(language, r),
    ]);
  }

  const pendingRecords = pendingReportRecords(dataset);
  if (pendingRecords.length > 0) {
    const pending = wb.addWorksheet(t('pendingRecords'));
    pending.addRow([t('colRecordId'), t('subsidiaries'), t('colEntity'), t('colCategory'), t('colPeriod'), t('reportingYear'), t('colStatus')]);
    for (const r of pendingRecords) {
      pending.addRow([r.id, names.company(r.subsidiaryId), names.entity(r.subsidiaryId, r.locationId, r),
        label('category', r.category), label('period', r.periodValue), r.reportingYear, t(RECORD_STATUS_KEY[r.status])]);
    }
  }
  const exclusions = wb.addWorksheet(t('sheetExclusions'));
  exclusions.addRow([t('colEntity'), t('colSource'), t('colCategory'), t('colReason')]);
  for (const x of namedExclusions(dataset)) {
    exclusions.addRow([
      names.entity(x.subsidiaryId, x.locationId), x.sourceName ?? '',
      x.category === null ? '' : label('category', x.category), x.reason,
    ]);
  }

  const withdrawn = wb.addWorksheet(t('sheetWithdrawn'));
  withdrawn.addRow([t('colRecordId'), t('colEntity'), t('colCategory'), t('colPeriod'), t('colActivityValue'), t('colUnit'),
    t('colEmissions'), t('colReason'), t('colActivityType')]);
  for (const r of withdrawnRecords(dataset)) {
    withdrawn.addRow([
      r.id, names.entity(r.subsidiaryId, r.locationId, r), label('category', r.category), label('period', r.periodValue),
      r.activityValue, r.activityUnit, figureOf(r) ?? t('notCalculated'), r.voidReason ?? '',
      // Trailing, as on the ledger: withdrawn records of one period stay apart (PR #360 review).
      issuedActivityLabel(language, r),
    ]);
  }

  if (!doc.legacyTables && doc.includeMethodologyNotes) {
    const methods = wb.addWorksheet(t('sheetMethods'));
    methods.addRow([t('colSource'), t('colRelease'), t('colEdition'), t('colSealDate')]);
    for (const release of dataset.provenance.releases) {
      methods.addRow([release.publication.publisher, release.publication.title, release.publication.edition, release.sealedAt?.slice(0, 10) ?? '']);
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
