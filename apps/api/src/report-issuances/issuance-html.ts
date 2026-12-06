import { IntlMessageFormat } from 'intl-messageformat';
import {
  cardFuelAttributionOf,
  CATEGORY_ACTIVITY_TYPES,
  CATEGORY_SCOPE_MAP,
  UNSPECIFIED_ACTIVITY_TYPE,
  isCalculated,
  LOCALE_FORMAT_TAGS,
  type Category,
  type InventoryEntitySnapshot,
  type Locale,
  type ReportCoverageGapCode,
  type ReportDataset,
  type ReportDatasetRecord,
  type ReportIssuanceGap,
  type ReportIssuanceGapCode,
  type ReportTemplate,
} from '@tonyai/shared-types';
import { escapeHtmlText as esc } from '../common/html-escape';
import { tickScopes } from './issuance-gate';
import { calculationInputs } from '../common/calculation-inputs';
import en from './i18n/en.json';
import tr from './i18n/tr.json';

/**
 * The issued PDF's HTML (LP3-04 PR D; docs/api/report-datasets.md "The issuance"; D16). A pure
 * function of the retained dataset and what the gate derived from it — no
 * live read, no clock — so what it prints is what the dataset holds.
 *
 * Every string a person wrote (a subsidiary, site or source name, an
 * exclusion or withdrawal reason, an evidence file name) goes through `esc`,
 * as does every catalogue message once formatted. Actors are never printed —
 * the dataset holds opaque ids only, and the retained bytes cannot be erased
 * (D20). A figure the dataset does not hold is "Not calculated", never 0.
 */

/** The renderer's own version; the issuance records it with the browser's. */
// v2 (LP4-02 PR5): a record's calculation inputs and Scope 2's location-based label.
// v4 (UAT round 2, K1): the tier names — "Parent company" / "Ana Şirket" for the organisation.
// v5 (ng-kwh-engine): a gross energy bill's gross-to-net ratio among a record's inputs.
// v6 (BUG-17): explains a refrigerant term priced on its refill.
// v8 (inc28-fuel-bulk D17): the card-fuel attribution in the methodology note, from a schema 4
// dataset that holds it; a dataset of an earlier schema renders as a schema 4 one whose flag is false (no statement).
/**
 * How the issued PDF shows a tCO2e figure, as `tonnesDisplayOptions` did before
 * the record screens moved to four decimals (calc-engine-v2-1-conformance): the
 * report renderers keep their wording, so a renderer version prints as it did.
 * Three decimals, three significant digits below 0.001 t, a zero as 0.
 */
function issuedTonnesOptions(value: number): Intl.NumberFormatOptions {
  return value !== 0 && Math.abs(value) < 0.001 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 3 };
}

export const ISSUANCE_RENDERER = 'tonyai-issuance-pdf-v10';

export interface IssuanceDocument {
  issuanceId: string;
  dataset: ReportDataset;
  status: 'final' | 'partial';
  gaps: readonly ReportIssuanceGap[];
  language: Locale;
  template: ReportTemplate;
  options: { includeMethodologyNotes: boolean; includeEvidenceSummary: boolean };
}

export type IssuanceMessageKey = keyof typeof en;
export const ISSUANCE_CATALOGUES: Readonly<Record<Locale, Readonly<Record<IssuanceMessageKey, string>>>> = { en, tr };

const GAP_LABEL: Record<ReportIssuanceGapCode, IssuanceMessageKey> = {
  filtered_extract: 'gapFilteredExtract',
  coverage_gap: 'gapCoverageGap',
  unapproved_record: 'gapUnapprovedRecord',
  unlocked_period: 'gapUnlockedPeriod',
  non_authoritative_calculation: 'gapNonAuthoritativeCalculation',
  gwp_set_mismatch: 'gapGwpSetMismatch',
  no_included_obligation: 'gapNoIncludedObligation',
};

const COVERAGE_LABEL: Record<ReportCoverageGapCode, IssuanceMessageKey> = {
  boundary_unconfirmed: 'covBoundaryUnconfirmed',
  applicability_undetermined: 'covApplicabilityUndetermined',
  unsupported_source: 'covUnsupportedSource',
  missing_record: 'covMissingRecord',
  missing_evidence: 'covMissingEvidence',
  attribution_conflict: 'covAttributionConflict',
  overlapping_periods: 'covOverlappingPeriods',
  unmapped_record: 'covUnmappedRecord',
};

/** A coverage gap code's words, unescaped — shared with the live report (LP4-03 K3). */
/**
 * A record's fuel or gas as the issued documents name it, in `locale`: the
 * catalogue's `activity <English label>` key, else the English label, else the
 * stored token; empty for a record that names none. The same lookup as the live
 * reports' `reportVocabulary.activityType`, over this module's own catalogue
 * (the reports module is a sink; a parity spec pins the keys alike).
 */
export function issuedActivityLabel(locale: Locale, r: { category: string; activityType: string | null }): string {
  if (!r.activityType) return '';
  const messages = ISSUANCE_CATALOGUES[locale] as Readonly<Record<string, string>>;
  if (r.activityType === UNSPECIFIED_ACTIVITY_TYPE) return messages.activityNotSpecified;
  const english = CATEGORY_ACTIVITY_TYPES[r.category as Category]?.types.find((t) => t.value === r.activityType)?.label
    ?? r.activityType;
  const key = `activity ${english}`;
  return Object.prototype.hasOwnProperty.call(messages, key) ? messages[key] : english;
}

export function coverageGapLabel(code: ReportCoverageGapCode, locale: Locale, currentDeclaration: boolean): string {
  return ISSUANCE_CATALOGUES[locale][currentDeclaration && code === 'boundary_unconfirmed' ? 'yearOpenGap' : COVERAGE_LABEL[code]];
}

const STANDING_LABEL: Record<string, IssuanceMessageKey> = {
  authoritative: 'standingAuthoritative',
  non_authoritative: 'standingNonAuthoritative',
  uncalculated: 'standingUncalculated',
  legacy: 'standingLegacy',
};

const RECORD_STATUS_LABEL: Record<string, IssuanceMessageKey> = {
  submitted: 'recordSubmitted',
  under_review: 'recordUnderReview',
  approved: 'recordApproved',
  locked: 'recordLocked',
};

const RELEASE_LABEL: Record<string, IssuanceMessageKey> = {
  authoritative: 'releaseAuthoritative',
  placeholder: 'releasePlaceholder',
  fixture: 'releaseFixture',
  withdrawn: 'releaseWithdrawn',
};

const PERIOD_ORDER = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November',
  'December', 'Q1', 'Q2', 'Q3', 'Q4', 'Annual',
];

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The catalogue's message for `key`, formatted and escaped. */
function translator(locale: Locale) {
  const messages = ISSUANCE_CATALOGUES[locale];
  const tag = LOCALE_FORMAT_TAGS[locale];
  return (key: IssuanceMessageKey, values?: Record<string, string | number>): string =>
    esc(String(new IntlMessageFormat(messages[key], tag).format(values)));
}

export function buildIssuanceHtml(doc: IssuanceDocument): string {
  const { dataset, language } = doc;
  const t = translator(language);
  const tag = LOCALE_FORMAT_TAGS[language];
  const number = new Intl.NumberFormat(tag, { maximumFractionDigits: 3 });
  const date = new Intl.DateTimeFormat(tag, { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });
  const isDetail = doc.template === 'ghg_protocol_detail';
  const final = doc.status === 'final';
  const earlierDataYear = earlierDataYearCount(dataset);

  const label = (prefix: 'category' | 'period', value: string): string => {
    const key = `${prefix} ${value}` as IssuanceMessageKey;
    return key in ISSUANCE_CATALOGUES[language] ? t(key) : esc(value);
  };
  const names = datasetNames(dataset);
  const entityLabel = (subsidiaryId: string, locationId: string | null, fallback?: { subsidiaryName: string; locationName: string | null }): string =>
    esc(names.entity(subsidiaryId, locationId, fallback));
  const companyName = (subsidiaryId: string): string => esc(names.company(subsidiaryId));
  // A small non-zero figure keeps its digits, so it never reads as a zero (PR #360 review).
  const tco2e = (value: number): string => new Intl.NumberFormat(tag, issuedTonnesOptions(value)).format(value);
  const tonnes = (value: number | null): string => (value === null ? t('notCalculated') : tco2e(value));

  // --- Header and status
  const title = doc.template === 'executive_summary' ? t('titleExecutiveSummary') : t('titleGhgProtocolDetail');
  const filters = [
    dataset.context.subsidiaryId === undefined ? null : t('filterSubsidiary', { name: companyNameText(dataset, dataset.context.subsidiaryId) }),
    dataset.context.scope === undefined ? null : t('filterScope', { scope: dataset.context.scope }),
    dataset.context.category === undefined ? null : label('category', dataset.context.category),
  ].filter((f): f is string => f !== null);
  const selection = dataset.selection === 'inventory'
    ? t('selectionInventory')
    : `${t('selectionExtract')}${filters.length > 0 ? ` — ${filters.join(', ')}` : ''}`;

  // A coverage gap names its own code, entity and category (as the dataset's).
  const gapLabel = (g: ReportIssuanceGap): string => (g.code === 'coverage_gap' && g.coverageCode !== undefined
    ? `${t('gapCoverageGap')}: ${esc(coverageGapLabel(g.coverageCode, doc.language, dataset.schemaVersion >= 6))}`
    : t(GAP_LABEL[g.code]));
  const gapRows = doc.gaps.map((g) => `<tr><td>${gapLabel(g)}</td>
    <td>${g.entity === undefined ? '' : entityLabel(g.entity.subsidiaryId, g.entity.locationId)}</td>
    <td>${g.category === undefined ? '' : label('category', g.category)}</td>
    <td class="num">${g.sourceIds.length}</td><td class="num">${g.obligationIds.length}</td><td class="num">${g.recordIds.length}</td></tr>`).join('');

  // --- Emissions: the dataset's scope disclosures, as retained. A scope an
  // extract's scope or category filter leaves out reads so (its sources may be
  // included in the boundary); a selected scope with no included obligation
  // has nothing to calculate and reads so, never "Not calculated" (`qa-auditor`
  // P2-1 and its re-review's P2).
  const [scope1, scope2] = dataset.scopes;
  const reading = (s: typeof scope1 | typeof scope2): string => {
    const r = scopeReading(dataset, s);
    return r.kind === 'not_in_extract' ? t('scopeNotInExtract') : r.kind === 'no_source' ? t('scopeNoSource') : tonnes(r.tCo2e);
  };
  // Scope 2 is location-based only (D08), and says that no market-based figure exists.
  const tile = (s: typeof scope1 | typeof scope2): string => `<div class="tile">
    <div class="l">${s.scope === 2 ? t('scope2LocationBased') : t('scope', { scope: s.scope })}</div>
    <div class="v">${reading(s)}${s.tCo2e === null ? '' : ' <span class="u">tCO2e</span>'}</div>
    <div class="n">${s.coverage === 'covered' ? t('coverageCovered') : t('coveragePartial')} · ${t('countedRecords', { count: s.countedRecordIds.length })}</div>${
    s.scope === 2 ? `\n    <div class="n">${t('noMarketBased')}</div>` : ''}
  </div>`;

  // --- Detail: coverage gaps, the counted ledger, exclusions, withdrawals.
  const coverageRows = dataset.coverage.gaps.map((g) => `<tr><td>${esc(coverageGapLabel(g.code, doc.language, dataset.schemaVersion >= 6))}</td>
    <td>${g.entity === undefined ? '' : entityLabel(g.entity.subsidiaryId, g.entity.locationId)}</td>
    <td>${g.category === undefined ? '' : label('category', g.category)}</td>
    <td class="num">${g.sourceIds.length}</td><td class="num">${g.obligationIds.length}</td><td class="num">${g.recordIds.length}</td></tr>`).join('');

  const standing = new Map(dataset.provenance.records.map((p) => [p.recordId, p.standing]));
  // The record's own calculation inputs under its quantity (LP4-02 PR5),
  // composed from the catalogue's plain text and escaped once, whole: `t`
  // escapes, and a word it escaped would be escaped again as a value.
  const plain = (key: IssuanceMessageKey, values?: Record<string, string>): string =>
    String(new IntlMessageFormat(ISSUANCE_CATALOGUES[language][key], tag).format(values));
  const inputsNote = (calculation: unknown): string => {
    const text = calculationInputs(calculation, { text: plain, locale: language });
    return text ? `<br><span class="note">${esc(text)}</span>` : '';
  };
  const ledger = countedRecords(dataset);
  // The record's fuel or gas beside its category, in the document's language
  // (UAT round 4, BUG-12 review): "Fire Suppression · CO2 (carbon dioxide)".
  const categoryWithActivity = (r: { category: string; activityType: string | null }): string => {
    const activity = issuedActivityLabel(language, r);
    return activity ? `${label('category', r.category)} · ${esc(activity)}` : label('category', r.category);
  };
  const ledgerRows = ledger.map((r) => `<tr><td>${entityLabel(r.subsidiaryId, r.locationId, r)}</td>
    <td>${categoryWithActivity(r)}</td><td>${label('period', r.periodValue)}</td>
    <td>${RECORD_STATUS_LABEL[r.status] === undefined ? esc(r.status) : t(RECORD_STATUS_LABEL[r.status])}</td>
    <td class="num">${number.format(r.activityValue)} ${esc(r.activityUnit)}${inputsNote(r.calculation)}</td>
    <td class="num">${isCalculated(r.calculation) ? tco2e(r.calculation.tCo2e) : t('notCalculated')}</td>
    <td>${t(STANDING_LABEL[standing.get(r.id) ?? 'uncalculated'])}</td></tr>`).join('');

  const exclusionRows = namedExclusions(dataset)
    .map((x) => ({
      entity: entityLabel(x.subsidiaryId, x.locationId),
      what: x.sourceName === null
        ? label('category', x.category!)
        : `${esc(x.sourceName)}${x.category === null ? '' : ` (${label('category', x.category)})`}`,
      reason: esc(x.reason),
    }))
    .map((x) => `<tr><td>${x.entity}</td><td>${x.what}</td><td>${x.reason}</td></tr>`).join('');

  const withdrawn = withdrawnRecords(dataset);
  const withdrawnRows = withdrawn.map((r) => `<tr><td>${entityLabel(r.subsidiaryId, r.locationId, r)}</td>
    <td>${categoryWithActivity(r)}</td><td>${label('period', r.periodValue)}</td>
    <td class="num">${isCalculated(r.calculation) ? tco2e(r.calculation.tCo2e) : t('notCalculated')}</td>
    <td class="wrap">${esc(r.voidReason ?? '')}</td></tr>`).join('');

  // --- Options: the releases as they stood at capture; the evidence by name.
  const releaseRows = dataset.provenance.releases.map((r) => `<tr><td>${esc(r.publication.publisher)} — ${esc(r.publication.title)}</td>
    <td>${esc(r.publication.edition)}</td><td>${RELEASE_LABEL[r.status] === undefined ? esc(r.status) : t(RELEASE_LABEL[r.status])}</td></tr>`).join('');
  const evidenceRows = [...dataset.evidence]
    .sort((a, b) => byText(a.fileName, b.fileName) || byText(a.id, b.id))
    .map((e) => `<tr><td class="wrap">${esc(e.fileName)}</td><td>${companyName(e.subsidiaryId)}</td><td class="num">${e.recordIds.length}</td></tr>`)
    .join('');

  const table = (head: string[], rows: string, numeric: number[] = []): string => rows === ''
    ? `<p class="note">${t('none')}</p>`
    : `<table><thead><tr>${head.map((h, i) => `<th${numeric.includes(i) ? ' class="num"' : ''}>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;

  return `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8"><title>${title}</title><style>
  * { box-sizing: border-box; margin: 0; }
  body { font-family: 'Inter', -apple-system, 'Helvetica Neue', Arial, sans-serif; color: #1d1d1f; padding: 40px 48px; font-size: 12px; }
  header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #059669; padding-bottom: 16px; margin-bottom: 24px; }
  h1 { font-size: 20px; color: #059669; } h2 { font-size: 14px; margin: 24px 0 8px; color: #1d1d1f; }
  .meta { text-align: right; color: #6e6e73; font-size: 11px; line-height: 1.6; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; color: #fff; font-weight: 600; font-size: 11px; }
  .badge.final { background: #059669; } .badge.partial { background: #b45309; }
  .tiles { display: flex; gap: 12px; margin: 16px 0; }
  .tile { flex: 1; border: 1px solid #e5e5ea; border-radius: 10px; padding: 12px 16px; }
  .tile .v { font-size: 20px; font-weight: 700; } .tile .u { font-size: 11px; font-weight: 400; color: #6e6e73; }
  .tile .l, .tile .n { color: #6e6e73; font-size: 10px; } .tile .l { text-transform: uppercase; letter-spacing: .04em; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; }
  th { text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #6e6e73; border-bottom: 1.5px solid #d2d2d7; padding: 6px 8px; }
  td { padding: 6px 8px; border-bottom: 1px solid #f0f0f2; vertical-align: top; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .wrap { overflow-wrap: anywhere; }
  .note { color: #6e6e73; font-size: 11px; line-height: 1.5; }
  .status { border: 1px solid #e5e5ea; border-radius: 10px; padding: 12px 16px; line-height: 1.5; }
  .identity td:first-child { color: #6e6e73; width: 28%; } .identity td { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 10px; overflow-wrap: anywhere; }
</style></head><body>
<header>
  <div><h1>${title}</h1><p class="note">${esc(dataset.organisationName)}</p></div>
  <div class="meta">${t('reportingYear')}: ${dataset.boundary.reportingYear}<br>
    <span class="badge ${final ? 'final' : 'partial'}">${final ? t('statusFinal') : t('statusPartial')}</span></div>
</header>
<section class="status"><p>${final ? t(dataset.schemaVersion >= 6 ? 'finalClosedYear' : 'statusFinalNote') : t('statusPartialNote', { count: doc.gaps.length })}${
  dataset.selection === 'inventory' && dataset.boundary.decision === 'confirmed' && dataset.coverage.obligations.length === 0
    && tickScopes(dataset).size === 0
    ? ` ${t('finalNoSourcesNote')}`
    : ''}</p></section>
${final ? '' : `<h2>${t('gapsHeading')}</h2>${table([t('colGap'), t('colEntity'), t('colCategory'), t('colSources'), t('colObligations'), t('colRecords')], gapRows, [3, 4, 5])}`}
<h2>${t('emissionsHeading')}</h2>
<div class="tiles">${tile(scope1)}${tile(scope2)}</div>
<p class="note">${t('scope3NotCovered')}${earlierDataYear > 0 ? ` ${t('earlierDataYear', { count: earlierDataYear })}` : ''}</p>
<h2>${t('boundaryHeading')}</h2>
<p>${selection}</p>
<p class="note">${dataset.schemaVersion >= 6 ? t(dataset.yearClosure ? 'yearClosed' : 'yearOpen')
  : `${t('boundaryVersion', { version: dataset.boundary.version })} · ${dataset.boundary.decision === 'confirmed' ? t('decisionConfirmed') : t('decisionUnconfirmed')}`}</p>
<p class="note">${t('subsidiaries')}: ${[...dataset.boundary.subsidiaryIds].map(companyName).sort(byText).join(', ')}</p>
<h2>${t('exclusionsHeading')}</h2>${table([t('colEntity'), t('colSource'), t('colReason')], exclusionRows)}
${isDetail ? `<h2>${t('coverageHeading')}</h2>${table([t('colGap'), t('colEntity'), t('colCategory'), t('colSources'), t('colObligations'), t('colRecords')], coverageRows, [3, 4, 5])}
<h2>${t('ledgerHeading')}</h2>${table([t('colEntity'), t('colCategory'), t('colPeriod'), t('colStatus'), t('colActivity'), t('colEmissions'), t('colStanding')], ledgerRows, [4, 5])}
<h2>${t('withdrawnHeading')}</h2>${table([t('colEntity'), t('colCategory'), t('colPeriod'), t('colEmissions'), t('colReason')], withdrawnRows, [3])}` : ''}
${doc.options.includeMethodologyNotes ? `<h2>${t('methodologyHeading')}</h2><p class="note">${t('methodologyText')}${cardFuelAttributionOf(dataset) ? ` ${t('cardFuelAttribution')}` : ''}</p>${table([t('colRelease'), t('colEdition'), t('colStanding')], releaseRows)}` : ''}
${doc.options.includeEvidenceSummary ? `<h2>${t('evidenceHeading')}</h2>${table([t('colFile'), t('colEntity'), t('colLinkedRecords')], evidenceRows, [2])}` : ''}
<h2>${t('identityHeading')}</h2>
<table class="identity"><tbody>
  <tr><td>${t('identityIssuance')}</td><td>${esc(doc.issuanceId)}</td></tr>
  <tr><td>${t('identityDataset')}</td><td>${esc(dataset.datasetId)}</td></tr>
  <tr><td>${t('identityFingerprint')}</td><td>${esc(dataset.fingerprint.algorithm)}:${esc(dataset.fingerprint.hex)} (${esc(dataset.fingerprint.canonicalization)})</td></tr>
  <tr><td>${t('identityCaptured')}</td><td>${esc(date.format(new Date(dataset.capturedAt)))} UTC</td></tr>
  <tr><td>${t('identityRenderer')}</td><td>${ISSUANCE_RENDERER}</td></tr>
</tbody></table>
<p class="note">${t('identityNote')}</p>
</body></html>`;
}

/** The plain (unescaped) name of a company entity, for a message argument. */
function companyNameText(dataset: ReportDataset, subsidiaryId: string): string {
  return dataset.boundary.entities.find((e) => e.subsidiaryId === subsidiaryId && e.locationId === null)?.subsidiaryName ?? subsidiaryId;
}

/**
 * The retained dataset's names, unescaped — a boundary entity's as the
 * version stored it, else the record's own (an `unmapped_record` outside the
 * boundary), else the id. Shared by the issued PDF and its tables (LP4-03 K5).
 */
export function datasetNames(dataset: ReportDataset) {
  const byEntity = new Map<string, InventoryEntitySnapshot>(
    dataset.boundary.entities.map((e) => [JSON.stringify([e.subsidiaryId, e.locationId]), e]),
  );
  return {
    entity(subsidiaryId: string, locationId: string | null, fallback?: { subsidiaryName: string; locationName: string | null }): string {
      const e = byEntity.get(JSON.stringify([subsidiaryId, locationId]));
      const subsidiary = e?.subsidiaryName ?? fallback?.subsidiaryName ?? subsidiaryId;
      const location = locationId === null ? null : (e?.locationName ?? fallback?.locationName ?? locationId);
      return location === null ? subsidiary : `${subsidiary} · ${location}`;
    },
    company(subsidiaryId: string): string {
      return byEntity.get(JSON.stringify([subsidiaryId, null]))?.subsidiaryName ?? subsidiaryId;
    },
  };
}

/** Counted figures on a factor whose data year precedes the reporting year (D07's lag): stated, never a gap. */
export function earlierDataYearCount(dataset: ReportDataset): number {
  const [scope1, scope2] = dataset.scopes;
  const counted = new Set([...scope1.countedRecordIds, ...scope2.countedRecordIds]);
  return dataset.provenance.records.filter((r) => counted.has(r.recordId) && r.issues.includes('declared_year_fallback')).length;
}

/** How one retained scope reads: outside an extract's filters, with no included source, or its figure (null: none calculated). */
export type ScopeReading = { kind: 'not_in_extract' } | { kind: 'no_source' } | { kind: 'figure'; tCo2e: number | null };

/** A scope an extract's filter leaves out reads so; a selected scope with no included obligation has nothing to calculate. */
export function scopeReading(dataset: ReportDataset, s: ReportDataset['scopes'][0] | ReportDataset['scopes'][1]): ScopeReading {
  const { scope: onlyScope, category: onlyCategory } = dataset.context;
  const selected = (onlyScope === undefined || onlyScope === s.scope)
    && (onlyCategory === undefined || CATEGORY_SCOPE_MAP[onlyCategory] === s.scope);
  if (!selected) return { kind: 'not_in_extract' };
  const sourceScope = new Map(dataset.boundary.sources.flatMap((src) => (src.applicability === 'included' ? src.obligations.map((o) => [o.id, src.scope] as const) : [])));
  const withSources = new Set(dataset.coverage.obligations.map((o) => sourceScope.get(o.obligationId)));
  if (s.tCo2e === null && !withSources.has(s.scope) && !tickScopes(dataset).has(s.scope)) return { kind: 'no_source' };
  return { kind: 'figure', tCo2e: s.tCo2e };
}

/** The dataset's named exclusions — an excluded source, or an excluded category cell of a resolved subsidiary in the selection. */
export function namedExclusions(dataset: ReportDataset): Array<{
  subsidiaryId: string; locationId: string | null; sourceName: string | null; category: Category | null; reason: string;
}> {
  const excludedSources = new Set(dataset.coverage.excludedSourceIds);
  const resolved = new Set(dataset.resolvedSubsidiaryIds);
  const yearReasons = (dataset.yearClosure?.exclusions ?? []).filter(pair =>
    (dataset.selection === 'inventory' || dataset.resolvedSubsidiaryIds.includes(pair.subsidiaryId))
    && (dataset.context.category === undefined || dataset.context.category === pair.category)
    && (dataset.context.scope === undefined || CATEGORY_SCOPE_MAP[pair.category] === dataset.context.scope));
  const explained = new Set(yearReasons.map(pair => pair.subsidiaryId + ':' + pair.category));
  return [
    ...dataset.boundary.sources
      .filter((s) => excludedSources.has(s.id) && s.applicability === 'excluded')
      .map((s) => ({
        subsidiaryId: s.entity.subsidiaryId,
        locationId: s.entity.locationId,
        sourceName: s.name,
        category: s.mapping.kind === 'mapped' ? s.mapping.category : null,
        reason: s.applicability === 'excluded' ? s.reason : '',
      })),
    ...dataset.boundary.applicability
      .filter((c) => c.applicability === 'excluded' && resolved.has(c.subsidiaryId)
        && (dataset.context.category === undefined || c.category === dataset.context.category)
        && (dataset.schemaVersion < 6 || dataset.context.scope === undefined || CATEGORY_SCOPE_MAP[c.category] === dataset.context.scope)
        && (c.locationId !== null || !explained.has(c.subsidiaryId + ':' + c.category)))
      .map((c) => ({
        subsidiaryId: c.subsidiaryId,
        locationId: c.locationId,
        sourceName: null,
        category: c.category,
        reason: c.applicability === 'excluded' ? c.reason : '',
      })),
    ...yearReasons.map(pair => ({ ...pair, locationId: null, sourceName: null })),
  ];
}

/** The records an issuance counts — exactly the PDF's ledger: the scopes' counted ids, in reading order. */
export function countedRecords(dataset: ReportDataset): ReportDatasetRecord[] {
  const counted = new Set(dataset.scopes.flatMap((s) => (s.scope === 3 ? [] : s.countedRecordIds)));
  return sortRecords(dataset.records.filter((r) => counted.has(r.id)));
}

/** The dataset's withdrawn records, in reading order. */
export function withdrawnRecords(dataset: ReportDataset): ReportDatasetRecord[] {
  return sortRecords(dataset.records.filter((r) => r.status === 'voided'));
}

/** By entity, category and period — the order a reader scans a ledger in. */
function sortRecords(records: readonly ReportDatasetRecord[]): ReportDatasetRecord[] {
  const rank = (v: string) => { const i = PERIOD_ORDER.indexOf(v); return i < 0 ? PERIOD_ORDER.length : i; };
  return [...records].sort((a, b) =>
    byText(a.subsidiaryName, b.subsidiaryName)
    || byText(a.locationName ?? '', b.locationName ?? '')
    || byText(a.category as Category, b.category as Category)
    || rank(a.periodValue) - rank(b.periodValue)
    || byText(a.id, b.id));
}
