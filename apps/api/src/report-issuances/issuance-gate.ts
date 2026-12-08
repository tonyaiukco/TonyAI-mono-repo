import {
  CATEGORY_SCOPE_MAP,
  datasetGapRules,
  isProvenanceSnapshot,
  REPORT_DATASET_SCHEMA_VERSIONS,
  REPORT_ISSUANCE_GAP_CODES,
  type InventoryBoundarySnapshot,
  type InventorySource,
  type ReportCoverageGap,
  type ReportDataset,
  type ReportDatasetSchemaVersion,
  type ReportIssuanceGap,
  type ReportIssuanceGapCode,
} from '@tonyai/shared-types';
import { assessDataset, type DatasetSelection } from '../report-datasets/dataset-assessments';
import { canonicalJson, reportDatasetFingerprint } from '../report-datasets/dataset-fingerprint';
import { referencedSubsidiaryIds } from '../report-datasets/dataset-reader';

/**
 * LP3-04 PR D — the final gate (docs/api/report-datasets.md "The issuance"; Decisions 2026-10-21,
 * K2 and K4). Pure: everything is read from the retained dataset, which was
 * captured in one snapshot (V4) — nothing here reads the live database, the
 * factor library or a clock, and nothing is recalculated.
 *
 *  1. `readRetainedDataset` — the dataset's text, held to its row before it is
 *     trusted: the fingerprint recomputed from it, parsed and canonicalised;
 *     the referenced set recomputed; and the assessments recomputed from the
 *     retained facts and required equal to the retained ones (K2) — so a row
 *     written past the API, whose guard (TA016) binds only its header and
 *     declared subsidiaries (PR C follow-up (9)), cannot carry assessments its
 *     own facts do not support. A self-consistent forgery — statuses, locks
 *     or standings restated and everything recomputed — is beyond it: only
 *     the boundary is held to stored rows (`qa-auditor` P3-7); the database
 *     credential's custody holds that line.
 *  2. `boundaryMatchesVersion` — the retained boundary against the frozen
 *     version rebuilt from its stored rows, under the dataset's schemaVersion.
 *  3. `deriveIssuance` — status and gaps (D13): final only when nothing
 *     blocks it; otherwise partial, every gap named.
 *
 * A failure of 1 or 2 is a defect, never a refusal the caller can act on: the
 * service logs it and answers an internal error.
 */

/** The retained dataset disagrees with its row, its own assessments or its version. */
export class RetainedDatasetError extends Error {
  constructor(datasetId: string, problem: string) {
    super(`Retained report dataset ${datasetId}: ${problem}`);
    this.name = 'RetainedDatasetError';
  }
}

/** The retained row's columns the dataset's text is held to. */
export interface RetainedDatasetRow {
  id: string;
  organisationId: string;
  reportingYear: number;
  schemaVersion: number;
  canonicalization: string;
  fingerprintHex: string;
  referencedSubsidiaryIds: readonly string[];
  content: string;
}

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort(byCodeUnits);
const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = sorted(a);
  const right = sorted(b);
  return left.length === a.length && right.length === b.length && left.length === right.length
    && left.every((id, i) => id === right[i]);
};

/** The selection a dataset's context names: its filters, without its year. */
export function selectionOfContext(context: ReportDataset['context']): DatasetSelection {
  const { year: _year, ...selection } = context;
  return selection;
}

const isReadableSchemaVersion = (version: unknown): version is ReportDatasetSchemaVersion =>
  (REPORT_DATASET_SCHEMA_VERSIONS as readonly unknown[]).includes(version);

/**
 * The retained dataset, parsed from its row's exact text and verified against
 * the row and itself; throws `RetainedDatasetError` otherwise.
 */
export function readRetainedDataset(row: RetainedDatasetRow): ReportDataset {
  const problem = (what: string): never => {
    throw new RetainedDatasetError(row.id, what);
  };
  let dataset: ReportDataset;
  try {
    dataset = JSON.parse(row.content) as ReportDataset;
  } catch {
    return problem('its content is not JSON');
  }
  if (dataset === null || typeof dataset !== 'object' || Array.isArray(dataset)) problem('its content is not an object');
  if (!isReadableSchemaVersion(dataset.schemaVersion) || row.schemaVersion !== dataset.schemaVersion) {
    problem(`schemaVersion ${String(dataset.schemaVersion)} is not one this gate reads`);
  }
  if (dataset.datasetId !== row.id || dataset.organisationId !== row.organisationId || dataset.context?.year !== row.reportingYear) {
    problem('its identity disagrees with its row');
  }
  // Schema 4 (inc28-fuel-bulk D17): the card-fuel attribution is a boolean on
  // every dataset of 4 on and absent from every earlier one. The gate cannot
  // recompute it (a dataset keeps no record's batch), so its shape is all it
  // holds: an earlier version carrying the key, re-fingerprinted, is refused.
  const hasAttribution = Object.prototype.hasOwnProperty.call(dataset, 'cardFuelAttribution');
  if (dataset.schemaVersion >= 4 ? typeof dataset.cardFuelAttribution !== 'boolean' : hasAttribution) {
    problem('its card-fuel attribution is not the shape its schemaVersion holds');
  }
  if (dataset.schemaVersion >= 6) {
    const closure = dataset.yearClosure;
    if (closure === undefined || (closure === null) !== (dataset.boundary.decision !== 'confirmed')
        || (closure && (closure.organisationId !== dataset.organisationId || closure.reportingYear !== dataset.context.year
          || typeof closure.id !== 'string' || !Array.isArray(closure.exclusions)))) {
      problem('its captured year closure disagrees with its frozen declaration');
    }
  } else if (Object.prototype.hasOwnProperty.call(dataset, 'yearClosure')) {
    problem('its schemaVersion predates year closures');
  }
  const releases = dataset.provenance?.releases;
  if (!Array.isArray(releases)) return problem('its release provenance is missing');
  for (const release of releases) {
    if (!release || typeof release !== 'object') return problem('its release provenance is invalid');
    const seal = release.sealedAt;
    if (dataset.schemaVersion < 7) {
      if (Object.hasOwn(release, 'sealedAt')) problem('its schemaVersion predates captured seal timestamps');
    } else if (seal !== null && (typeof seal !== 'string' || !Number.isFinite(Date.parse(seal))
        || new Date(seal).toISOString() !== seal)) {
      problem('its release seal is missing or is not a UTC timestamp');
    }
  }
  let fingerprint: ReturnType<typeof reportDatasetFingerprint>;
  try {
    fingerprint = reportDatasetFingerprint(dataset);
  } catch (e) {
    return problem(`its content cannot be canonicalised (${(e as Error).message})`);
  }
  if (fingerprint.canonicalization !== row.canonicalization || fingerprint.hex !== row.fingerprintHex
    || dataset.fingerprint?.algorithm !== 'sha256'
    || dataset.fingerprint.canonicalization !== fingerprint.canonicalization
    || dataset.fingerprint.hex !== fingerprint.hex) {
    problem('its fingerprint does not recompute from its content');
  }
  if (!sameSet(referencedSubsidiaryIds(dataset), row.referencedSubsidiaryIds)) {
    problem('its referenced subsidiaries are not the ones its content names');
  }
  // K2: recomputed from the retained facts — the releases as the capture
  // found them standing — the assessments are the retained ones exactly.
  let same: boolean;
  try {
    const recomputed = assessDataset({
      boundary: dataset.boundary,
      selection: selectionOfContext(dataset.context),
      records: dataset.records,
      evidence: dataset.evidence,
      releases: new Map(dataset.provenance.releases.map((r) => [r.id, r])),
    }, dataset.schemaVersion);
    const retained = { review: dataset.review, coverage: dataset.coverage, provenance: dataset.provenance, scopes: dataset.scopes };
    same = canonicalJson(recomputed) === canonicalJson(retained);
  } catch (e) {
    return problem(`its assessments cannot be recomputed (${(e as Error).message})`);
  }
  if (!same) problem('its assessments do not recompute from its facts');
  return dataset;
}

/**
 * Whether the retained boundary is the frozen version as stored — every fact
 * of it: ids, names, months, cells, policies and source fields, its number,
 * decision and decider (PR C follow-up (9)). Compared under the dataset's
 * schemaVersion: versions 1 to 5's boundary is what `buildBoundarySnapshot`
 * builds from a frozen version's rows (its frozen names, W7), compared whole;
 * the versions differ only in the categories a boundary must decide
 * (`BOUNDARY_CATEGORIES_BY_DATASET_SCHEMA`), never in the boundary's shape. A later
 * schemaVersion that changes the builder adds its own comparison here, so a
 * historic dataset is never held to a newer shape.
 */
export function boundaryMatchesVersion(
  schemaVersion: number,
  retained: InventoryBoundarySnapshot,
  rebuilt: InventoryBoundarySnapshot | null,
): boolean {
  if (rebuilt === null) return false;
  switch (schemaVersion) {
    // 4 (inc28-fuel-bulk) adds a dataset field, not a boundary shape; 5
    // (Phase 3, design D10) changes the assessment rule, not the boundary's.
    case 1:
    case 2:
    case 3:
    case 4:
    case 5:
    case 6:
    case 7:
    case 8:
      return canonicalJson(rebuilt) === canonicalJson(retained);
    default:
      return false;
  }
}

/** What the gate derives: final with no gap, or partial with at least one. */
export type IssuanceStatus =
  | { status: 'final'; gaps: readonly [] }
  | { status: 'partial'; gaps: readonly [ReportIssuanceGap, ...ReportIssuanceGap[]] };

const gap = (
  code: ReportIssuanceGapCode,
  ids: { sourceIds?: Iterable<string>; obligationIds?: Iterable<string>; recordIds?: Iterable<string> } = {},
): ReportIssuanceGap => ({
  code,
  sourceIds: sorted(ids.sourceIds ?? []),
  obligationIds: sorted(ids.obligationIds ?? []),
  recordIds: sorted(ids.recordIds ?? []),
});

/** A dataset coverage gap as an issuance gap: its own code, entity and category carried (keys absent, never undefined). */
const coverageGap = (g: ReportCoverageGap): ReportIssuanceGap => ({
  coverageCode: g.code,
  ...(g.entity === undefined ? {} : { entity: { subsidiaryId: g.entity.subsidiaryId, locationId: g.entity.locationId } }),
  ...(g.category === undefined ? {} : { category: g.category }),
  ...gap('coverage_gap', g),
});

/** Pending rows remain visible separately in schema 8. Prior datasets carry their original ledger. */
export function pendingReportRecords(dataset: ReportDataset) {
  const ids = new Set([...(dataset.scopes[0].pendingRecordIds ?? []), ...(dataset.scopes[1].pendingRecordIds ?? [])]);
  return dataset.records.filter(r => ids.has(r.id));
}

export function noApprovedData(dataset: ReportDataset) {
  return dataset.schemaVersion >= 8 && dataset.scopes[0].countedRecordIds.length === 0
    && dataset.scopes[1].countedRecordIds.length === 0 && (dataset.coverage.obligations.length > 0 || tickScopes(dataset).size > 0);
}

type Included = InventorySource & { applicability: 'included' };

/**
 * Schema 5 on (Phase 3, design D10): the scopes the selection's ticks — an
 * included company-level cell with no named source — declare. A tick is an
 * included declaration with no obligation, so neither "every category is
 * excluded" nor "no included source" may be said of its scope (review P1).
 */
export function tickScopes(dataset: ReportDataset): Set<number> {
  if (datasetGapRules(dataset.schemaVersion) !== 'declaration') return new Set();
  const { subsidiaryId, scope, category } = dataset.context;
  return new Set(dataset.boundary.applicability
    .filter((c) => c.applicability === 'included' && c.locationId === null && c.sourceIds.length === 0)
    .filter((c) => (subsidiaryId === undefined || c.subsidiaryId === subsidiaryId)
      && (category === undefined || c.category === category)
      && (scope === undefined || CATEGORY_SCOPE_MAP[c.category] === scope))
    .map((c) => CATEGORY_SCOPE_MAP[c.category]));
}


/**
 * The issuance's status and gaps from the retained dataset alone (D13; docs/api/report-datasets.md
 * "The issuance"). Final requires at least one included obligation and, of the
 * selection's included obligations: the inventory, its boundary confirmed and without a coverage gap (missing
 * records or evidence, attribution, applicability, unmapped records — the
 * dataset's own coverage gaps); every satisfying record approved or locked;
 * every obligation's period locked, matched exactly on (subsidiaryId,
 * reportingYear, reportingPeriod, periodValue) — an annual obligation needs
 * the Annual lock, never twelve monthly ones; every counted record's
 * calculation authoritative; and one GWP set across the counted all-GHG
 * calculations — a null set beside a named one fails closed (K4, D09).
 * From dataset schema 5 (Phase 3, design D10) a tick — an included
 * company-level cell with no named source — counts its company's records with
 * no obligation: each such counted record answers the same two checks an
 * obligation's record does (approved or locked; its own period locked, on
 * the same key), and a tick's counted record is an included declaration, so
 * the inventory is not "no included obligation". Schemas 1–4 have no ticks.
 * Anything else is partial, naming each gap; an extract is always partial.
 */
export function deriveIssuance(dataset: ReportDataset): IssuanceStatus {
  const gaps: ReportIssuanceGap[] = [];
  const year = dataset.boundary.reportingYear;

  if (dataset.selection === 'extract') gaps.push(gap('filtered_extract'));

  // The counted records: their calculations are the report's figures.
  const counted = new Set(dataset.scopes.flatMap((s) => (s.scope === 3 ? [] : s.countedRecordIds)));
  // Schema 5 on: the counted records no obligation holds are a tick's.
  const obligationRecordIds = new Set(dataset.coverage.obligations.flatMap((o) => o.recordIds));
  const pending = new Set(pendingReportRecords(dataset).map(r => r.id));
  const tickRecords = datasetGapRules(dataset.schemaVersion) === 'declaration'
    ? dataset.records.filter((r) => !obligationRecordIds.has(r.id) && (counted.has(r.id) || pending.has(r.id)))
    : [];

  // An all-excluded inventory has no figure to certify (Decisions 2026-11-09 (4)).
  // Here and not in the assessment, so retained datasets and fingerprints hold.
  // A tick declared with no record is its own `missing_record` coverage gap,
  // never "no included source" too (review P2): it is included.
  if (dataset.selection === 'inventory' && dataset.coverage.obligations.length === 0 && tickScopes(dataset).size === 0) {
    gaps.push(gap('no_included_obligation'));
  }

  // One per coverage gap, carrying its own code, entity and category.
  for (const g of dataset.coverage.gaps) gaps.push(coverageGap(g));

  // The selection's included obligations, with the source that declares each.
  const sourceOf = new Map<string, Included>();
  for (const s of dataset.boundary.sources) {
    if (s.applicability !== 'included') continue;
    for (const o of s.obligations) sourceOf.set(o.id, s);
  }
  const obligationById = new Map(
    dataset.boundary.sources.flatMap((s) => (s.applicability === 'included' ? s.obligations : [])).map((o) => [o.id, o]),
  );

  const approved = new Set(dataset.review.approvedRecordIds);
  for (const o of dataset.coverage.obligations) {
    const unapproved = o.recordIds.filter((id) => !approved.has(id));
    if (unapproved.length === 0) continue;
    const source = sourceOf.get(o.obligationId);
    gaps.push(gap('unapproved_record', {
      sourceIds: source === undefined ? [] : [source.id],
      obligationIds: [o.obligationId],
      recordIds: unapproved,
    }));
  }
  const unapprovedTickRecords = tickRecords.filter((r) => !approved.has(r.id)).map((r) => r.id);
  if (unapprovedTickRecords.length > 0) gaps.push(gap('unapproved_record', { recordIds: unapprovedTickRecords }));

  // One gap per missing lock: the obligations (and their records) it holds back.
  const locked = new Set(dataset.periodLocks
    .filter((l) => l.reportingYear === year)
    .map((l) => JSON.stringify([l.subsidiaryId, l.reportingPeriod, l.periodValue])));
  const unlocked = new Map<string, { sourceIds: string[]; obligationIds: string[]; recordIds: string[] }>();
  for (const o of dataset.coverage.obligations) {
    const source = sourceOf.get(o.obligationId);
    const obligation = obligationById.get(o.obligationId);
    if (source === undefined || obligation === undefined) continue;
    const key = JSON.stringify([source.entity.subsidiaryId, obligation.reportingPeriod, obligation.periodValue]);
    if (locked.has(key)) continue;
    const held = unlocked.get(key) ?? { sourceIds: [], obligationIds: [], recordIds: [] };
    held.sourceIds.push(source.id);
    held.obligationIds.push(o.obligationId);
    held.recordIds.push(...o.recordIds);
    unlocked.set(key, held);
  }
  // A tick's record needs its own period's lock, on the same key.
  for (const r of tickRecords) {
    const key = JSON.stringify([r.subsidiaryId, r.reportingPeriod, r.periodValue]);
    if (locked.has(key)) continue;
    const held = unlocked.get(key) ?? { sourceIds: [], obligationIds: [], recordIds: [] };
    held.recordIds.push(r.id);
    unlocked.set(key, held);
  }
  for (const held of unlocked.values()) gaps.push(gap('unlocked_period', held));
  const nonAuthoritative = dataset.provenance.records
    .filter((p) => counted.has(p.recordId) && p.standing !== 'authoritative')
    .map((p) => p.recordId);
  if (nonAuthoritative.length > 0) gaps.push(gap('non_authoritative_calculation', { recordIds: nonAuthoritative }));

  // D09: one GWP set across the counted all-GHG calculations. The capture's
  // provenance names the named sets that disagree; a null set beside a named
  // one fails closed here (K4 — the capture compares named sets only).
  const mismatched = new Set(dataset.provenance.records
    .filter((p) => counted.has(p.recordId) && p.issues.includes('gwp_set_mismatch'))
    .map((p) => p.recordId));
  const named: string[] = [];
  const unnamed: string[] = [];
  for (const r of dataset.records) {
    if (!counted.has(r.id) || !isProvenanceSnapshot(r.calculation) || r.calculation.gasCoverage !== 'all_ghg') continue;
    (r.calculation.factorRelease.gwpSet === null ? unnamed : named).push(r.id);
  }
  if (named.length > 0 && unnamed.length > 0) for (const id of [...named, ...unnamed]) mismatched.add(id);
  if (mismatched.size > 0) gaps.push(gap('gwp_set_mismatch', { recordIds: mismatched }));

  const ordered = sortIssuanceGaps(gaps);
  if (ordered.length === 0) return { status: 'final', gaps: [] };
  return { status: 'partial', gaps: ordered as [ReportIssuanceGap, ...ReportIssuanceGap[]] };
}

/** By the contract's code order, then by what each names — a stable list.
 * Nothing is folded: one issuance gap per coverage gap, per obligation not
 * approved, per missing lock (`qa-auditor` P3-1). */
function sortIssuanceGaps(gaps: ReportIssuanceGap[]): ReportIssuanceGap[] {
  const rank = (code: ReportIssuanceGapCode) => REPORT_ISSUANCE_GAP_CODES.indexOf(code);
  const keyOf = (g: ReportIssuanceGap) => JSON.stringify([
    g.coverageCode ?? '', g.entity?.subsidiaryId ?? '', g.entity?.locationId ?? '', g.category ?? '',
    g.sourceIds, g.obligationIds, g.recordIds,
  ]);
  return [...gaps].sort((a, b) => rank(a.code) - rank(b.code) || byCodeUnits(keyOf(a), keyOf(b)));
}
