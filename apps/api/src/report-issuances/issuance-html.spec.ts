import { describe, expect, it } from 'vitest';
import type { ReportDataset } from '@tonyai/shared-types';
import { cell, complete, policy, SUB, SUB_B } from '../../test/boundary-fixtures';
import { allExcludedBoundary, datasetOf, fireSuppressionDataset, frozenBoundary, fullYear, lock, priced, record, refrigerantDataset, release, standing, UNCALCULATED } from '../../test/issuance-fixtures';
import { deriveIssuance } from './issuance-gate';
import { buildIssuanceHtml, earlierDataYearCount, ISSUANCE_CATALOGUES, ISSUANCE_RENDERER, type IssuanceDocument } from './issuance-html';
import en from './i18n/en.json';
import tr from './i18n/tr.json';

/**
 * The issued PDF's HTML (LP3-04 PR D; D16, D20): a pure function of the
 * retained dataset and the gate's result — escaped, actor-free, never a 0
 * for a figure the dataset does not hold, in the issuance's language.
 */

const ISSUANCE_ID = '1550a000-0000-4000-8000-000000000001';

function html(dataset: ReportDataset, over: Partial<IssuanceDocument> = {}): string {
  const derived = deriveIssuance(dataset);
  return buildIssuanceHtml({
    issuanceId: ISSUANCE_ID, dataset, status: derived.status, gaps: derived.gaps, language: 'en',
    template: 'ghg_protocol_detail', options: { includeMethodologyNotes: true, includeEvidenceSummary: true },
    ...over,
  });
}

/** Text a person wrote, in every place the PDF prints one. */
function hostile(): ReportDataset {
  const rows = complete();
  const evil = '<script>alert(1)</script>';
  const boundary = frozenBoundary({
    ...rows,
    subsidiaries: rows.subsidiaries.map((s) => (s.subsidiaryId === SUB ? { ...s, liveName: `Acme ${evil}` } : s)),
    sources: rows.sources.map((s) => (s.id === 'g-2' ? { ...s, name: `Meter ${evil}`, reason: `Billed ${evil}` } : s)),
  });
  const records = fullYear().map((r) => (r.id === 'r-05' ? { ...r, status: 'voided' as const, voidReason: `Dup ${evil}`, voidedBy: 'actor-voided' } : r));
  const evidence = [{
    id: 'ev-1', subsidiaryId: SUB, fileName: `invoice ${evil}.pdf`, mimeType: 'application/pdf', sizeBytes: 10,
    createdAt: '2026-10-15T00:00:00.000Z', contentFingerprint: null, recordIds: ['r-01'],
  }];
  return datasetOf({ boundary, records, evidence });
}

describe('buildIssuanceHtml', () => {
  it('escapes every string a person wrote — names, reasons, file names', () => {
    const page = html(hostile());
    expect(page).not.toContain('<script>');
    expect(page).toContain('Acme &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).toContain('Billed &lt;script&gt;');
    expect(page).toContain('Dup &lt;script&gt;');
    expect(page).toContain('invoice &lt;script&gt;');
  });

  it('escapes the rest too — organisation, a cell\'s reason, a unit, a release, an unknown period (`security-rls` F2)', () => {
    const evil = '<img src=x onerror=1>';
    const rows = complete();
    const boundary = frozenBoundary({
      ...rows,
      cells: rows.cells.map((c) => (c.subsidiaryId === SUB && c.category === 'Fuel' ? { ...c, reason: `Cell ${evil}` } : c)),
    });
    const hostileRelease = { ...release('rel-a'), publisher: `Pub ${evil}`, title: `Title ${evil}` };
    const records = fullYear().map((r) => (r.id === 'r-01' ? { ...r, activityUnit: `kWh ${evil}` } : r))
      .map((r) => (r.id === 'r-02' ? { ...r, status: 'voided' as const, periodValue: `Feb ${evil}`, voidReason: 'x' } : r));
    const dataset = { ...datasetOf({ boundary, records, releases: [standing(hostileRelease)] }), organisationName: `Org ${evil}` };
    const page = html(dataset);
    expect(page).not.toContain('<img');
    for (const text of ['Org', 'Cell', 'kWh', 'Pub', 'Title', 'Feb']) expect(page).toContain(`${text} &lt;img src=x onerror=1&gt;`);
  });

  it('prints the captured closure reason once for the company and category it explains', () => {
    const rows = complete();
    const boundary = frozenBoundary({ ...rows, cells: rows.cells.map(c =>
      c.subsidiaryId === SUB && c.category === 'Fuel' ? { ...c, reason: 'Earlier cell reason' } : c) });
    const dataset = datasetOf({ boundary });
    const page = html({ ...dataset, schemaVersion: 6, yearClosure: {
      id: 'closure', organisationId: 'org', reportingYear: dataset.context.year, closedAt: dataset.capturedAt,
      exclusions: [{ subsidiaryId: SUB, category: 'Fuel', reason: 'Reviewed closure reason' }],
    } });
    expect(page).toContain('Reporting year closed at capture');
    expect(page).not.toMatch(/Version \d+ ·/);
    expect(html({ ...dataset, schemaVersion: 6, yearClosure: null })).toContain('Reporting year open at capture');
    expect(page.match(/Reviewed closure reason/g)).toHaveLength(1);
    expect(page).not.toContain('Earlier cell reason');
    expect(html(dataset)).toContain('Earlier cell reason');
    const scope2: ReportDataset = { ...dataset, selection: 'extract', context: { ...dataset.context, scope: 2 } };
    expect(html({ ...scope2, schemaVersion: 6 })).not.toContain('Earlier cell reason');
    expect(html({ ...scope2, schemaVersion: 5 })).toContain('Earlier cell reason');
  });

  it('prints no actor: the opaque ids of who created, reviewed, voided, locked or decided never appear', () => {
    const page = html(hostile());
    for (const actor of ['actor-created', 'actor-reviewed', 'actor-voided', 'actor-locked', 'actor-decided']) {
      expect(page).not.toContain(actor);
    }
  });

  it('prints a figure the dataset does not hold as "Not calculated", never 0 — and a calculated zero as 0', () => {
    const none = datasetOf({ records: fullYear().map((r) => (r.scope === 1 ? { ...r, calculation: UNCALCULATED } : r)) });
    expect(none.scopes[0].tCo2e).toBeNull();
    const scope1 = (page: string) => page.slice(page.indexOf('Scope 1</div>'), page.indexOf('Scope 2 (location-based)</div>'));
    expect(scope1(html(none))).toContain('<div class="v">Not calculated</div>');
    const zero = datasetOf({ records: fullYear().map((r) => (r.scope === 1 ? { ...r, calculation: priced(0) } : r)) });
    expect(scope1(html(zero))).toContain('<div class="v">0 <span class="u">tCO2e</span></div>');
  });

  it('a confirmed boundary with no included source is partial and says so — never "Not calculated" (Decisions 2026-11-09 (4))', () => {
    const dataset = datasetOf({ boundary: allExcludedBoundary(), records: [], locks: [] });
    expect(deriveIssuance(dataset)).toMatchObject({ status: 'partial', gaps: [expect.objectContaining({ code: 'no_included_obligation' })] });
    for (const template of ['executive_summary', 'ghg_protocol_detail'] as const) {
      const page = html(dataset, { template });
      expect(page).toContain('<div class="v">No included source</div>');
      expect(page).not.toContain('Not calculated');
      expect(page).toContain('This boundary includes no emission source');
      expect(page).toContain('No included emission source');
      expect(page).not.toContain('class="badge final"');
      // The exclusions it rests on are in both templates.
      expect(page).toContain('<h2>Named exclusions</h2>');
      expect(page).toContain('<td>No operations</td>');
    }
    // An unconfirmed boundary has decided nothing, so it does not say so (`qa-auditor` re-review M7).
    const unconfirmed = datasetOf({ boundary: allExcludedBoundary('unconfirmed'), records: [], locks: [] });
    expect(deriveIssuance(unconfirmed).status).toBe('partial');
    expect(html(unconfirmed)).not.toContain('This boundary includes no emission source');
    // A scope with sources but no figure still reads "Not calculated".
    const none = datasetOf({ records: fullYear().map((r) => (r.scope === 1 ? { ...r, calculation: UNCALCULATED } : r)) });
    expect(html(none)).not.toContain('This boundary includes no emission source');
  });

  it('a final declared by ticks alone never says every category is excluded, nor "no included source" of its scope (review P1)', () => {
    const rows = complete();
    const ticked = frozenBoundary({
      ...rows,
      sites: [],
      policies: [policy('Fuel', 'company'), policy('Electricity', 'company', 'annual'), ...rows.policies.filter((p) => p.subsidiaryId === SUB_B)],
      cells: [cell(null, 'Fuel'), cell(null, 'Electricity'), ...rows.cells.filter((c) => c.subsidiaryId === SUB_B)],
      sources: [],
    });
    const fuel = record('f-annual', { locationId: null, locationName: null, category: 'Fuel', scope: 1, reportingPeriod: 'annual', periodValue: 'Annual' });
    const electricity = record('e-annual', { locationId: null, locationName: null, reportingPeriod: 'annual', periodValue: 'Annual', calculation: UNCALCULATED });
    const final = datasetOf({ boundary: ticked, records: [fuel], locks: [lock('Annual', 'annual')] });
    expect(final.coverage.obligations).toEqual([]);
    expect(deriveIssuance(final).status).toBe('partial'); // Electricity's tick has no record
    const finalOnly = datasetOf({
      boundary: frozenBoundary({ ...rows, sites: [], policies: [policy('Fuel', 'company'), ...rows.policies.filter((p) => p.subsidiaryId === SUB_B)], cells: [cell(null, 'Fuel'), ...rows.cells.filter((c) => c.subsidiaryId === SUB_B)], sources: [] }),
      records: [fuel], locks: [lock('Annual', 'annual')],
    });
    expect(deriveIssuance(finalOnly)).toEqual({ status: 'final', gaps: [] });
    for (const template of ['executive_summary', 'ghg_protocol_detail'] as const) {
      const page = html(finalOnly, { template });
      expect(page).toContain('class="badge final"');
      expect(page).not.toContain('This boundary includes no emission source');
    }
    // A ticked scope with no figure reads "Not calculated", never "No included source".
    const uncalculated = datasetOf({ boundary: ticked, records: [fuel, electricity], locks: [lock('Annual', 'annual')] });
    const page = html(uncalculated);
    expect(page).not.toContain('This boundary includes no emission source');
    expect(page).not.toContain('<div class="v">No included source</div>');
    // A tick with no record at all: partial on its missing record, never "no included emission source" (review P2).
    const noData = datasetOf({ boundary: ticked, records: [], locks: [lock('Annual', 'annual')] });
    for (const template of ['executive_summary', 'ghg_protocol_detail'] as const) {
      const empty = html(noData, { template });
      expect(empty).not.toContain('No included emission source');
      expect(empty).not.toContain('This boundary includes no emission source');
    }
  });

  it('states an earlier data year for counted figures only, and never for a record it does not count', () => {
    const dataset = datasetOf({});
    const [scope1, scope2] = dataset.scopes;
    const counted = scope2.countedRecordIds[0] ?? scope1.countedRecordIds[0];
    const withIssues = (recordId: string) => ({
      ...dataset,
      provenance: { ...dataset.provenance, records: [{ recordId, standing: 'authoritative' as const, issues: ['declared_year_fallback' as const] }] },
    }) as typeof dataset;
    expect(earlierDataYearCount(withIssues(counted))).toBe(1);
    expect(earlierDataYearCount(withIssues('a-draft-not-counted'))).toBe(0);
    expect(html(withIssues(counted))).toContain('1 counted figure uses a factor from a data year before the reporting year');
    expect(html(dataset)).not.toContain('a data year before the reporting year');
  });

  it('a scope an extract filters out reads "Not in this extract" — never "No included source" (`qa-auditor` re-review P2)', () => {
    const tiles = (page: string) => [...page.matchAll(/<div class="l">Scope (\d)(?: \(location-based\))?<\/div>\s*<div class="v">([^<]*)/g)].map((m) => [m[1], m[2].trim()]);
    expect(tiles(html(datasetOf({ selection: { scope: 1 } })))).toEqual([['1', '4'], ['2', 'Not in this extract']]);
    expect(tiles(html(datasetOf({ selection: { category: 'Electricity' } })))).toEqual([['1', 'Not in this extract'], ['2', '24']]);
    // A subsidiary extract selects both scopes: each reads its own figure.
    expect(tiles(html(datasetOf({ selection: { subsidiaryId: SUB } })))).toEqual([['1', '4'], ['2', '24']]);
  });

  it('names the issuance, its dataset and the dataset fingerprint', () => {
    const dataset = datasetOf();
    const page = html(dataset);
    expect(page).toContain(ISSUANCE_ID);
    expect(page).toContain(dataset.datasetId);
    expect(page).toContain(`sha256:${dataset.fingerprint.hex}`);
    expect(page).toContain(ISSUANCE_RENDERER);
  });

  it('a final shows its badge and no gap table; a partial its gaps', () => {
    const final = html(datasetOf());
    expect(final).toContain('<span class="badge final">Final</span>');
    expect(final).not.toContain('<h2>What blocks a final report</h2>');
    const partial = html(datasetOf({ locks: [] }));
    expect(partial).toContain('<span class="badge partial">Partial</span>');
    expect(partial).toContain('<h2>What blocks a final report</h2>');
    expect(partial).toContain('<td>Periods not locked</td>');
    // A coverage gap names its own code, entity and category.
    const missing = html(datasetOf({ records: fullYear().filter((r) => r.id !== 'r-02') }));
    expect(missing).toMatch(/<td>Coverage gap: Missing record<\/td>\s*<td>Company sub-a · Site site-1<\/td>\s*<td>Electricity<\/td>/);
  });

  it('the detail template adds the coverage gaps, the counted ledger and the withdrawals', () => {
    const detail = html(hostile());
    const summary = html(hostile(), { template: 'executive_summary' });
    for (const heading of ['Coverage gaps, as captured', 'Counted records', 'Withdrawn records, excluded from every figure']) {
      expect(detail).toContain(`<h2>${heading}</h2>`);
      expect(summary).not.toContain(`<h2>${heading}</h2>`);
    }
    // The excluded meter, with its reason.
    expect(detail).toContain('<td>Meter &lt;script&gt;alert(1)&lt;/script&gt; (Natural Gas)</td>');
  });

  it('prints the methodology and the evidence only when asked', () => {
    const none = html(hostile(), { options: { includeMethodologyNotes: false, includeEvidenceSummary: false } });
    expect(none).not.toContain('<h2>Methodology</h2>');
    expect(none).not.toContain('<h2>Evidence</h2>');
    const both = html(hostile());
    expect(both).toContain('<h2>Methodology</h2>');
    expect(both).toContain('<h2>Evidence</h2>');
  });

  it('an uncalculated record keeps its missing figure in the ledger', () => {
    const records = fullYear().map((r) => (r.id === 'r-01' ? record('r-01', { calculation: UNCALCULATED }) : r));
    expect(html(datasetOf({ records }))).toContain('<td class="num">Not calculated</td>');
  });

  it.each([
    ['en', '35 kg released from the refill', '36 kg released'],
    ['tr', '35 kg dolum, salınan miktardır', '36 kg salım'],
  ] as const)('%s prints old and refill-priced lines side by side', (language, marked, unmarked) => {
    const dataset = refrigerantDataset();
    const page = html(dataset, { language });
    expect(page).toContain(marked);
    expect(page).toContain(unmarked);
  });

  // UAT round 4, BUG-12: Fire Suppression is its own category in the ledger,
  // named in the document's language, and a dry powder record reads 0.
  it.each([
    ['en', 'Fire Suppression', 'Refrigerants', 'Dry powder / foam / water (no greenhouse gas)', 'CO2 (carbon dioxide)'],
    ['tr', 'Yangın söndürme', 'Soğutucu akışkanlar', 'Kuru toz / köpük / su (sera gazı içermez)', 'CO2 (karbondioksit)'],
  ] as const)('%s names Fire Suppression and each record\'s gas, apart from Refrigerants, the zero as 0', (language, fire, refrigerants, dry, co2) => {
    const dataset = fireSuppressionDataset();
    const page = html(dataset, { language });
    expect(page).toContain(`<td>${fire} · ${dry}</td>`);
    expect(page).toContain(`<td>${fire} · ${co2}</td>`);
    expect(page).toContain(`<td>${refrigerants} · R-410A</td>`);
    // The zero is a figure: no record of this dataset reads as not calculated.
    expect(dataset.records.find((r) => r.id === 'fire-dry-powder')!.calculation).toMatchObject({ tCo2e: 0 });
    expect(page).not.toContain(language === 'en' ? 'Not calculated' : 'Hesaplanmadı');
  });

  // PR #360 re-review: a withdrawn record names its gas too; a small non-zero
  // figure keeps its digits beside a calculated zero.
  it.each([
    ['en', 'Fire Suppression · Dry powder / foam / water (no greenhouse gas)', '0.00024'],
    ['tr', 'Yangın söndürme · Kuru toz / köpük / su (sera gazı içermez)', '0,00024'],
  ] as const)('%s names a withdrawn record\'s gas, and prints 0.00024 t, not 0', (language, withdrawnName, small) => {
    const base = fireSuppressionDataset();
    const records = base.records.map((r) => {
      if (r.id === 'fire-dry-powder') return { ...r, status: 'voided' as const, voidedBy: 'actor-voided', voidedAt: '2026-10-15T00:00:00.000Z', voidReason: 'Entered twice' };
      if (r.id === 'fire-co2') return { ...r, calculation: { ...(r.calculation as object), tCo2e: 0.00024 } as typeof r.calculation };
      return r;
    });
    const page = html(datasetOf({ boundary: base.boundary, records }), { language });
    expect(page).toContain(`<td>${withdrawnName}</td>`);
    expect(page).toContain(`<td class="num">${small}</td>`);
  });

  it('prints in Turkish, with Turkish number formatting, when issued in Turkish (D16)', () => {
    const records = fullYear().map((r) => (r.id === 'g-Q1' ? { ...r, calculation: priced(1.5) } : r));
    const page = html(datasetOf({ records }), { language: 'tr' });
    expect(page).toContain('<html lang="tr">');
    expect(page).toContain('<span class="badge final">Nihai</span>');
    expect(page).toContain('Kapsam 1');
    expect(page).toContain('4,5');
    expect(page).toContain('Doğal gaz');
    expect(page).toContain('Ocak');
  });
});

describe('an Electricity self-generation block in the issued document (self-gen-model, design 5)', () => {
  const v3 = (parameters: { name: string; value: number; origin: 'user' }[]) =>
    ({ ...priced(1), snapshotSchema: 3, parameters, parameterRows: [], refrigerantTerms: null }) as unknown as ReturnType<typeof priced>;
  const withCalculation = (calculation: ReturnType<typeof priced>) =>
    datasetOf({ records: fullYear().map((r) => (r.category === 'Electricity' ? { ...r, calculation } : r)) });

  it.each(['en', 'tr'] as const)('%s renders the same ledger and appendix with the block as without it', (language) => {
    const plain = html(withCalculation(v3([])), { language });
    const withBlock = html(withCalculation(v3([
      { name: 'selfGeneratedKwh', value: 400000, origin: 'user' },
      { name: 'exportedToGridKwh', value: 50000, origin: 'user' },
      { name: 'facilityConsumptionKwh', value: 1000000, origin: 'user' },
    ])), { language });
    // The dataset's fingerprint hashes the snapshots, so it differs, as it must;
    // every rendered word, the ledger's inputs and the appendix included, does not.
    const unfingerprinted = (page: string) => page.replace(/sha256:[0-9a-f]{64}/g, 'sha256:…');
    expect(withBlock).not.toBe(plain);
    expect(unfingerprinted(withBlock)).toBe(unfingerprinted(plain));
  });

  it('keeps the renderer version', () => {
    expect(ISSUANCE_RENDERER).toBe('tonyai-issuance-pdf-v14');
  });
});

describe('the issuance catalogues', () => {
  it('hold the same keys and the same ICU arguments in both languages, translated', () => {
    expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
    // A unit symbol reads the same in either language.
    // A fuel or gas spelled alike in both (as `reports/i18n` holds them).
    const same = new Set(['colEmissions', 'activity Fuel oil', 'activity LPG', 'activity LNG', 'activity FM200 (HFC-227ea)']);
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(tr[key].match(/\{\w+\}/g), key).toEqual(en[key].match(/\{\w+\}/g));
      expect(tr[key].trim(), key).not.toBe('');
      if (!same.has(key)) expect(tr[key], key).not.toBe(en[key]);
    }
    expect(ISSUANCE_CATALOGUES.en).toBe(en);
    expect(ISSUANCE_CATALOGUES.tr).toBe(tr);
  });

  it('carry no invisible or bidirectional characters', () => {
    const invisible = new RegExp(`[${[0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x00a0, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e]
      .map((c) => String.fromCharCode(c)).join('')}]`);
    for (const value of [...Object.values(en), ...Object.values(tr)]) expect(value).not.toMatch(invisible);
  });
});

describe('the card-fuel attribution in the issued PDF (inc28-fuel-bulk D17)', () => {
  const statement = (language: 'en' | 'tr') => (language === 'en' ? en : tr).cardFuelAttribution;

  it.each(['en', 'tr'] as const)('prints it in the methodology note, in %s, from a dataset that holds it', (language) => {
    expect(html(datasetOf({ cardFuelAttribution: true }), { language })).toContain(statement(language));
  });

  it('prints it nowhere without the methodology note, or from a dataset whose flag is false', () => {
    const notesOff = { options: { includeMethodologyNotes: false, includeEvidenceSummary: true } };
    expect(html(datasetOf({ cardFuelAttribution: true }), notesOff)).not.toContain(statement('en'));
    expect(html(datasetOf({ cardFuelAttribution: false }))).not.toContain(statement('en'));
  });

  it('renders a schema 3 dataset exactly as before: no statement, the same page as the same dataset at schema 4 without it', () => {
    const old = datasetOf({ schemaVersion: 3 });
    expect(html(old)).not.toContain(statement('en'));
    // The page differs from a schema 4 dataset of the same facts only where the identity prints its own fingerprint.
    const strip = (page: string, d: ReportDataset) => page.split(d.fingerprint.hex).join('<fp>');
    const current = datasetOf({ schemaVersion: 4, cardFuelAttribution: false });
    expect(strip(html(old), old)).toBe(strip(html(current), current));
  });
});
