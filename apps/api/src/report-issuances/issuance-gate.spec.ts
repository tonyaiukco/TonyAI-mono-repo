import { describe, expect, it } from 'vitest';
import { REPORT_DATASET_SCHEMA_VERSION, cardFuelAttributionOf, type ReportIssuanceGap } from '@tonyai/shared-types';
import { cell, complete, policy, SITE_1, SUB, SUB_B, without } from '../../test/boundary-fixtures';
import { allExcludedBoundary,
  allLocks, datasetOf, fireSuppressionDataset, frozenBoundary, fullYear, gasYear, lock, MONTHS, priced, record, refingerprinted, release, rowOf,
  site1Year, site2Year, standing, UNCALCULATED,
} from '../../test/issuance-fixtures';
import { boundaryMatchesVersion, deriveIssuance, readRetainedDataset, RetainedDatasetError } from './issuance-gate';

/**
 * The final gate (LP3-04 PR D; D13, K2, K4; docs/api/report-datasets.md "The issuance" and its
 * acceptance table): status and gaps from the retained dataset alone, and the
 * retained text held to its row, its own assessments and its version.
 */

/** `complete()` before the named categories existed: no policy or cell of them. */
function completeWithout(...categories: string[]) {
  const rows = complete();
  return frozenBoundary({
    ...rows,
    policies: without(rows.policies, (p) => categories.includes(p.category)),
    cells: without(rows.cells, (c) => categories.includes(c.category)),
  });
}

/** A dataset as schema 1 captured it: `complete()` before Fugitive Gas existed. */
function schema1Dataset(facts: Parameters<typeof datasetOf>[0] = {}) {
  return datasetOf({ boundary: completeWithout('Fugitive Gas', 'Fire Suppression'), schemaVersion: 1, ...facts });
}

/** A dataset as schema 2 captured it: `complete()` before Fire Suppression existed (UAT round 4, BUG-12). */
function schema2Dataset(facts: Parameters<typeof datasetOf>[0] = {}) {
  return datasetOf({ boundary: completeWithout('Fire Suppression'), schemaVersion: 2, ...facts });
}

/** A dataset retained before the card-fuel attribution (schema 3): no such field. */
function schema3Dataset(facts: Parameters<typeof datasetOf>[0] = {}) {
  return datasetOf({ schemaVersion: 3, ...facts });
}

const codes = (gaps: readonly ReportIssuanceGap[]) => gaps.map((g) => g.code);
const only = (gaps: readonly ReportIssuanceGap[], code: ReportIssuanceGap['code']) => gaps.filter((g) => g.code === code);
const gapsOf = (result: ReturnType<typeof deriveIssuance>): readonly ReportIssuanceGap[] => result.gaps;

/** Sub A's gas billed annually instead: one Annual obligation, `g-1:Annual`. */
function annualGasRows() {
  const rows = complete();
  return {
    ...rows,
    policies: rows.policies.map((p) => (p.subsidiaryId === SUB && p.category === 'Natural Gas' ? { ...p, reportingPeriod: 'annual' } : p)),
    sources: rows.sources.map((s) => (s.id === 'g-1' ? { ...s, reportingPeriod: 'annual' } : s)),
  };
}
const annualGas = () => record('g-annual', {
  locationId: null, locationName: null, category: 'Natural Gas', scope: 1, reportingPeriod: 'annual', periodValue: 'Annual',
});

describe('deriveIssuance — final', () => {
  it('a confirmed inventory, every obligation recorded, approved, locked and authoritative: final, no gap', () => {
    expect(deriveIssuance(datasetOf())).toEqual({ status: 'final', gaps: [] });
  });

  it('an approved, calculated zero is a figure: final', () => {
    const records = fullYear().map((r) => (r.id === 'g-Q1' ? { ...r, calculation: priced(0) } : r));
    const dataset = datasetOf({ records });
    expect(dataset.scopes[0].tCo2e).toBe(3);
    expect(deriveIssuance(dataset).status).toBe('final');
  });

  it('an excluded meter and an unsupported source excluded with a reason do not block final', () => {
    const dataset = datasetOf();
    expect(dataset.coverage.excludedSourceIds).toEqual(['g-2', 'u-1']);
    expect(deriveIssuance(dataset).status).toBe('final');
  });

  it('locked records satisfy as approved ones do', () => {
    const dataset = datasetOf({ records: fullYear().map((r) => ({ ...r, status: 'locked' as const })) });
    expect(deriveIssuance(dataset).status).toBe('final');
  });
});

describe("deriveIssuance — partial, every gap named (the contract's acceptance table)", () => {
  it('names no_included_obligation for a confirmed inventory with nothing included: no figure to certify', () => {
    const issuance = deriveIssuance(datasetOf({ boundary: allExcludedBoundary(), records: [], locks: [] }));
    expect(issuance.status).toBe('partial');
    expect(issuance.gaps.map((g) => g.code)).toEqual(['no_included_obligation']);
  });

  it('holds an extract to filtered_extract alone, even with no obligation in it', () => {
    const issuance = deriveIssuance(datasetOf({ selection: { scope: 2 }, records: [] }));
    expect(issuance.gaps.map((g) => g.code)).not.toContain('no_included_obligation');
  });

  it('one approved January record: partial — the missing months are coverage gaps', () => {
    const result = deriveIssuance(datasetOf({ records: [record('r-01')] }));
    expect(result.status).toBe('partial');
    expect(new Set(codes(result.gaps))).toEqual(new Set(['coverage_gap']));
    expect(gapsOf(result).find((g) => g.obligationIds.includes('e-1:February'))).toEqual({
      code: 'coverage_gap', coverageCode: 'missing_record', entity: { subsidiaryId: SUB, locationId: SITE_1 }, category: 'Electricity',
      sourceIds: ['e-1'], obligationIds: ['e-1:February'], recordIds: [],
    });
    expect(gapsOf(result).some((g) => g.obligationIds.includes('e-1:January'))).toBe(false);
  });

  it('an extract is never final, even fully approved and locked: filtered_extract', () => {
    const result = deriveIssuance(datasetOf({ selection: { subsidiaryId: SUB } }));
    expect(result).toEqual({ status: 'partial', gaps: [{ code: 'filtered_extract', sourceIds: [], obligationIds: [], recordIds: [] }] });
  });

  it('an unconfirmed boundary: its coverage gap blocks final', () => {
    const result = deriveIssuance(datasetOf({ boundary: frozenBoundary(complete(), 'unconfirmed') }));
    expect(result).toEqual({
      status: 'partial',
      gaps: [{ code: 'coverage_gap', coverageCode: 'boundary_unconfirmed', sourceIds: [], obligationIds: [], recordIds: [] }],
    });
  });

  it('carries each coverage gap on its own — id-less ones are never folded into one (architect P2)', () => {
    const rows = complete();
    // Two cells undecided, in two subsidiaries; the boundary unconfirmed too.
    const cells = without(rows.cells, (c) => (c.subsidiaryId === SUB_B && c.category === 'Electricity') || (c.subsidiaryId === SUB && c.category === 'Fuel'));
    // Schema 4: the rules under which a missing cell is undecided (schema 5 reads it as out of scope).
    const result = deriveIssuance(datasetOf({ schemaVersion: 4, boundary: frozenBoundary({ ...rows, cells }, 'unconfirmed') }));
    expect(gapsOf(result).filter((g) => g.code === 'coverage_gap').map((g) => [g.coverageCode, g.entity, g.category])).toEqual([
      ['applicability_undetermined', { subsidiaryId: SUB, locationId: null }, 'Fuel'],
      ['applicability_undetermined', { subsidiaryId: SUB_B, locationId: null }, 'Electricity'],
      ['boundary_unconfirmed', undefined, undefined],
    ]);
    // Absent, never undefined: the row's jsonb and the canonical form hold no undefined key.
    for (const g of gapsOf(result)) for (const v of Object.values(g)) expect(v).not.toBeUndefined();
  });

  it('a submitted record satisfies coverage but not final: unapproved_record, per obligation', () => {
    const records = fullYear().map((r) => (r.id === 'r-03' ? { ...r, status: 'submitted' as const } : r));
    const result = deriveIssuance(datasetOf({ records }));
    expect(result).toEqual({
      status: 'partial',
      gaps: [{ code: 'unapproved_record', sourceIds: ['e-1'], obligationIds: ['e-1:March'], recordIds: ['r-03'] }],
    });
  });

  it("a period not locked: unlocked_period, one gap per lock naming every obligation it holds back", () => {
    const result = deriveIssuance(datasetOf({ locks: allLocks().filter((l) => l.periodValue !== 'March') }));
    expect(result).toEqual({
      status: 'partial',
      gaps: [{ code: 'unlocked_period', sourceIds: ['e-1', 'e-2'], obligationIds: ['e-1:March', 'e-2:March'], recordIds: ['r-03', 's-03'] }],
    });
  });

  it('an annual obligation needs the Annual lock — twelve monthly locks do not hold it', () => {
    const boundary = frozenBoundary(annualGasRows());
    const records = [...site1Year(), ...site2Year(), annualGas()];
    const monthly = MONTHS.map((m) => lock(m, 'monthly'));
    const result = deriveIssuance(datasetOf({ boundary, records, locks: monthly }));
    expect(result).toEqual({
      status: 'partial',
      gaps: [{ code: 'unlocked_period', sourceIds: ['g-1'], obligationIds: ['g-1:Annual'], recordIds: ['g-annual'] }],
    });
    expect(deriveIssuance(datasetOf({ boundary, records, locks: [...monthly, lock('Annual', 'annual')] })).status).toBe('final');
  });

  it("matches a lock exactly: another subsidiary's, another year's or another cadence's never holds a period", () => {
    const locks = allLocks().map((l) => (l.periodValue === 'Q2' ? { ...l, subsidiaryId: 'sub-b' } : l))
      .map((l) => (l.periodValue === 'Q3' ? { ...l, reportingYear: 2025 } : l))
      .map((l) => (l.periodValue === 'Q4' ? { ...l, reportingPeriod: 'monthly' as const } : l));
    const result = deriveIssuance(datasetOf({ locks }));
    expect(only(result.gaps, 'unlocked_period').flatMap((g) => g.obligationIds)).toEqual(['g-1:Q2', 'g-1:Q3', 'g-1:Q4']);
  });

  it('a counted figure on a placeholder release, or none at all: non_authoritative_calculation', () => {
    const records = fullYear().map((r) => (r.id === 'r-01' ? { ...r, calculation: priced(1, { factor: release('rel-p', 'placeholder') }) } : r))
      .map((r) => (r.id === 'r-02' ? { ...r, calculation: UNCALCULATED } : r));
    const releases = [standing(release('rel-a')), standing(release('rel-p', 'placeholder'))];
    const result = deriveIssuance(datasetOf({ records, releases }));
    expect(only(result.gaps, 'non_authoritative_calculation')).toEqual([
      { code: 'non_authoritative_calculation', sourceIds: [], obligationIds: [], recordIds: ['r-01', 'r-02'] },
    ]);
  });

  it('an authoritative release withdrawn since the calculation blocks final', () => {
    const releases = [standing(release('rel-a'), 'withdrawn')];
    const result = deriveIssuance(datasetOf({ releases }));
    expect(only(result.gaps, 'non_authoritative_calculation')[0]!.recordIds).toHaveLength(28);
  });

  it('two named GWP sets among the counted calculations: gwp_set_mismatch (D09)', () => {
    const ar5 = release('rel-5', 'authoritative', 'AR5');
    const records = fullYear().map((r) => (r.id === 'g-Q1' ? { ...r, calculation: priced(1, { factor: ar5 }) } : r));
    const result = deriveIssuance(datasetOf({ records, releases: [standing(release('rel-a')), standing(ar5)] }));
    expect(codes(result.gaps)).toEqual(['gwp_set_mismatch']);
    expect(result.gaps[0]!.recordIds).toHaveLength(28);
  });

  it('K4: a null GWP set beside a named one fails closed — the capture alone does not flag it', () => {
    const unnamed = release('rel-n', 'authoritative', null);
    const records = fullYear().map((r) => (r.id === 'g-Q1' ? { ...r, calculation: priced(1, { factor: unnamed }) } : r));
    const dataset = datasetOf({ records, releases: [standing(release('rel-a')), standing(unnamed)] });
    expect(dataset.provenance.records.some((p) => p.issues.includes('gwp_set_mismatch'))).toBe(false);
    const result = deriveIssuance(dataset);
    expect(codes(result.gaps)).toEqual(['gwp_set_mismatch']);
    expect(result.gaps[0]!.recordIds).toContain('g-Q1');
    expect(result.gaps[0]!.recordIds).toHaveLength(28);
  });

  it('CO2-only calculations carry no GWP set and bring no conflict', () => {
    const co2 = release('rel-c', 'authoritative', null);
    const records = fullYear().map((r) => (r.id === 'g-Q1' ? { ...r, calculation: priced(1, { factor: co2, gasCoverage: 'co2_only' }) } : r));
    const result = deriveIssuance(datasetOf({ records, releases: [standing(release('rel-a')), standing(co2)] }));
    expect(codes(result.gaps)).not.toContain('gwp_set_mismatch');
  });

  it('a withdrawn record is disclosed, never counted or gapped; a draft replacement leaves its slot missing', () => {
    const records = fullYear().map((r) => (r.id === 'r-05' ? { ...r, status: 'voided' as const, voidReason: 'Duplicate invoice' } : r));
    const result = deriveIssuance(datasetOf({ records }));
    expect(result.status).toBe('partial');
    expect(gapsOf(result).every((g) => !g.recordIds.includes('r-05'))).toBe(true);
    expect(gapsOf(result).some((g) => g.code === 'coverage_gap' && g.obligationIds.includes('e-1:May'))).toBe(true);
  });

  it('orders gaps by the contract, each once, ids sorted', () => {
    const records = [...site1Year('submitted'), ...site2Year(), ...gasYear()];
    const result = deriveIssuance(datasetOf({ selection: { subsidiaryId: SUB }, records, locks: [] }));
    const order = codes(result.gaps);
    expect(order[0]).toBe('filtered_extract');
    expect(order.indexOf('unapproved_record')).toBeLessThan(order.indexOf('unlocked_period'));
    expect(new Set(gapsOf(result).map((g) => JSON.stringify(g))).size).toBe(result.gaps.length);
    for (const g of gapsOf(result)) expect([...g.recordIds]).toEqual([...g.recordIds].sort());
  });

  it('partial always names at least one gap; final none', () => {
    for (const dataset of [datasetOf(), datasetOf({ records: [] }), datasetOf({ locks: [] })]) {
      const result = deriveIssuance(dataset);
      expect(result.status === 'final' ? result.gaps.length === 0 : result.gaps.length > 0).toBe(true);
    }
  });
});

describe('readRetainedDataset — the text held to its row before it is trusted (K2)', () => {
  it.each([[7, 2], [8, 1]] as const)('re-verifies schema %i with its original mixed-review total', (schemaVersion, total) => {
    const records = [record('accepted'), record('pending', { status: 'submitted', periodValue: 'February' })];
    const captured = datasetOf({ schemaVersion, records });
    if (schemaVersion === 7) {
      // Golden fingerprint from the same fixture on the pre-schema-8 branch.
      expect(captured.fingerprint.hex).toBe('c729252854d032975f6cda2598a8d4501a6f4f6132d4dd81c54cc763a2063fcd');
    }
    const stored = rowOf(captured);
    const verified = readRetainedDataset(stored);
    expect(JSON.stringify(verified)).toBe(stored.content);
    expect(verified.scopes[1].tCo2e).toBe(total);
  });

  it('accepts version 7 timestamps or null and preserves version 6 bytes', () => {
    for (const version of [6, 7] as const) {
      const dataset = datasetOf({ schemaVersion: version });
      const stored = rowOf(dataset);
      expect(JSON.stringify(readRetainedDataset(stored))).toBe(stored.content);
      expect(Object.hasOwn(dataset.provenance.releases[0]!, 'sealedAt')).toBe(version === 7);
    }
    const unknown = refingerprinted(datasetOf(), (d) => { d.provenance.releases[0]!.sealedAt = null; });
    expect(readRetainedDataset(rowOf(unknown))).toEqual(unknown);
  });

  it('refuses a re-fingerprinted release with the wrong seal shape for its schema', () => {
    const missing = refingerprinted(datasetOf(), (d) => { delete d.provenance.releases[0]!.sealedAt; });
    const malformed = refingerprinted(datasetOf(), (d) => { d.provenance.releases[0]!.sealedAt = 'yesterday'; });
    const legacy = refingerprinted(datasetOf({ schemaVersion: 6 }), (d) => { d.provenance.releases[0]!.sealedAt = null; });
    for (const dataset of [missing, malformed, legacy]) expect(() => readRetainedDataset(rowOf(dataset))).toThrow(/seal/);
  });

  const dataset = datasetOf();

  it('parses a dataset whose fingerprint, referenced set and assessments recompute', () => {
    expect(readRetainedDataset(rowOf(dataset))).toEqual(dataset);
  });

  it('refuses text whose fingerprint does not recompute — a figure changed in place', () => {
    const tampered = JSON.parse(JSON.stringify(dataset));
    tampered.records[0].calculation.tCo2e = 0.001;
    expect(() => readRetainedDataset(rowOf(dataset, JSON.stringify(tampered)))).toThrow(/fingerprint does not recompute/);
  });

  it('refuses a row whose fingerprint is not its content\'s', () => {
    expect(() => readRetainedDataset({ ...rowOf(dataset), fingerprintHex: 'a'.repeat(64) })).toThrow(RetainedDatasetError);
  });

  it('refuses self-consistent text whose assessments do not recompute from its facts — a gap removed past the API', () => {
    const forged = refingerprinted(datasetOf({ records: [record('r-01')] }), (d) => {
      (d.coverage as unknown as { gaps: unknown[] }).gaps = [];
    });
    expect(() => readRetainedDataset(rowOf(forged))).toThrow(/assessments do not recompute/);
  });

  it('refuses a record approved past the API — the review recomputes from the records', () => {
    const forged = refingerprinted(datasetOf({ records: fullYear().map((r) => (r.id === 'r-01' ? { ...r, status: 'submitted' as const } : r)) }), (d) => {
      (d.review as unknown as { approvedRecordIds: string[] }).approvedRecordIds = [...d.review.approvedRecordIds, 'r-01'].sort();
      (d.review as unknown as { unapprovedRecordIds: string[] }).unapprovedRecordIds = [];
    });
    expect(() => readRetainedDataset(rowOf(forged))).toThrow(/assessments do not recompute/);
  });

  it('refuses a referenced set that is not the one its content names', () => {
    expect(() => readRetainedDataset({ ...rowOf(dataset), referencedSubsidiaryIds: ['sub-a'] })).toThrow(/referenced subsidiaries/);
    // A repeated id is not the same set (`qa-auditor` M31).
    const referenced = rowOf(dataset).referencedSubsidiaryIds;
    expect(() => readRetainedDataset({ ...rowOf(dataset), referencedSubsidiaryIds: [...referenced, referenced[0]!] })).toThrow(/referenced subsidiaries/);
  });

  it("refuses text that is not the row's dataset, not JSON, or of a schema it does not read", () => {
    expect(() => readRetainedDataset({ ...rowOf(dataset), id: 'another' })).toThrow(/identity/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), organisationId: 'org-b' })).toThrow(/identity/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), content: '{"schemaVersion":' })).toThrow(/not JSON/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), schemaVersion: 1 })).toThrow(/schemaVersion/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), schemaVersion: 2 })).toThrow(/schemaVersion/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), schemaVersion: 4 })).toThrow(/schemaVersion/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), schemaVersion: 5 })).toThrow(/schemaVersion/);
    const future = refingerprinted(dataset, (d) => { (d as { schemaVersion: number }).schemaVersion = 9; });
    expect(() => readRetainedDataset({ ...rowOf(future), schemaVersion: 9 })).toThrow(/schemaVersion 9 is not one this gate reads/);
    expect(() => readRetainedDataset({ ...rowOf(dataset), content: 'null' })).toThrow(RetainedDatasetError);
  });
});

describe('the pinned assessments — K2 holds every retained dataset to them (architect P2)', () => {
  // The issuance recomputes a retained dataset's assessments and rebuilds its
  // boundary with TODAY's code, and refuses one that differs (K2). These
  // fingerprints pin `assessDataset`, `buildBoundarySnapshot` and the
  // canonical encoding on fixed fixtures: a change that moves either is a change
  // that makes every dataset retained before it un-issuable — bump
  // REPORT_DATASET_SCHEMA_VERSION and keep the old rules for the old version
  // ("LP3-04 PR D follow-ups"), then re-pin.
  it('a complete year', () => {
    expect(datasetOf({ schemaVersion: 5 }).fingerprint.hex).toBe('23db7b26d05b80c27f73c200e1dcdd149d4f277883fc40a9cbc1846707ffd501');
  });

  it('one January record, nothing locked', () => {
    expect(datasetOf({ schemaVersion: 5, records: [record('r-01')], locks: [] }).fingerprint.hex)
      .toBe('bdb23a56bf297acf6fe6f441968d0aea4966944ec48d8fffe0fda934c4ecf8b1');
  });

  // Schema 4's fingerprints, unchanged since inc28-fuel-bulk D17: the current
  // pins until schema 5 (Phase 3, design D10) changed the assessment rule.
  // Equal to them, they prove a schema 4 dataset is assessed as it was
  // captured. Never re-pin these.
  it('schema 4: a complete year', () => {
    expect(datasetOf({ schemaVersion: 4 }).fingerprint.hex).toBe('1d0836c0276e8170ca66e959f6d9af0d62d19424834c8097912ad89895c7407f');
  });

  it('schema 4: one January record, nothing locked', () => {
    expect(datasetOf({ schemaVersion: 4, records: [record('r-01')], locks: [] }).fingerprint.hex)
      .toBe('694f3f140ed0240e61981f53fc253807cd6d5aa18cdddc37115decb9063c9cc2');
  });

  // Schema 3's fingerprints, unchanged since UAT round 4 (BUG-12): the current
  // pins until schema 4 (inc28-fuel-bulk D17) added the card-fuel attribution.
  // Equal to them, they prove a schema 3 dataset fingerprints as before. Never re-pin these.
  it('schema 3: a complete year', () => {
    expect(schema3Dataset().fingerprint.hex).toBe('4edcb5b3dd7e687ee8b2c27ab4100dd2279bbb1bf411a89426f3e5830a24c5cc');
  });

  it('schema 3: one January record, nothing locked', () => {
    expect(schema3Dataset({ records: [record('r-01')], locks: [] }).fingerprint.hex)
      .toBe('2a81f3fc097ad6e9e39d6bfdb018d078e1fa3c868f02e10a7bc1dd6cbb3db6dc');
  });

  // Schema 2's fingerprints, unchanged since LP4-02 (the six categories its
  // boundaries were asked about; UAT round 4 moved the current ones to schema
  // 3). Never re-pin these.
  it('schema 2: a complete year', () => {
    expect(schema2Dataset().fingerprint.hex).toBe('1732443717b5bfad15ba3a2cd9dd74cec49b5532b2f69b130f22e01656927570');
  });

  it('schema 2: one January record, nothing locked', () => {
    expect(schema2Dataset({ records: [record('r-01')], locks: [] }).fingerprint.hex)
      .toBe('f2846969e058c5084bf0f7bbaa0198b013cc413306dde54df08581d774dd042d');
  });

  // Schema 1's fingerprints, unchanged since LP3-04 PR D: the five categories
  // its boundaries were asked about. Never re-pin these.
  it('schema 1: a complete year', () => {
    expect(schema1Dataset().fingerprint.hex).toBe('244200c5f4ed453538f36487a8014ba67e1c49957fc2c4a672a37cd1f8ad946b');
  });

  it('schema 1: one January record, nothing locked', () => {
    expect(schema1Dataset({ records: [record('r-01')], locks: [] }).fingerprint.hex)
      .toBe('319372f63039ad57edc2bd9a7afcf82299ecd21b20b7674186f18c4e15d417e5');
  });
});

describe('a dataset holding V3 snapshots (LP4-02, D11)', () => {
  const v3 = (over = {}) => ({
    ...(priced(1) as object),
    snapshotSchema: 3,
    parameters: [{ name: 'ncvKcalPerSm3', value: 8250, origin: 'default' }],
    parameterRows: [],
    refrigerantTerms: null,
    ...over,
  }) as unknown as ReturnType<typeof priced>;
  const records = () => fullYear().map((r) => ({ ...r, calculation: v3() }));

  it('reads, recomputes and issues as a V2 one does', () => {
    const dataset = datasetOf({ records: records() });
    expect(readRetainedDataset(rowOf(dataset))).toEqual(dataset);
    expect(deriveIssuance(dataset)).toEqual({ status: 'final', gaps: [] });
  });

  it('issues beside V2 records in one dataset', () => {
    const [first, ...rest] = fullYear();
    const dataset = datasetOf({ records: [{ ...first, calculation: v3() }, ...rest] });
    expect(readRetainedDataset(rowOf(dataset))).toEqual(dataset);
    expect(deriveIssuance(dataset)).toEqual({ status: 'final', gaps: [] });
  });

  it('holds its text to its fingerprint', () => {
    const dataset = datasetOf({ records: records() });
    const forged = rowOf(dataset, JSON.stringify(dataset).replace('"ncvKcalPerSm3","value":8250', '"ncvKcalPerSm3","value":9000'));
    expect(() => readRetainedDataset(forged)).toThrow(RetainedDatasetError);
  });
});

describe('a dataset retained before Fugitive Gas (schema 1)', () => {
  const dataset = () => schema1Dataset();

  it('is read and issued under the rule it was captured under', () => {
    expect(readRetainedDataset(rowOf(dataset()))).toEqual(dataset());
    expect(deriveIssuance(dataset())).toEqual({ status: 'final', gaps: [] });
  });

  it('its boundary, frozen before the category, still matches its version', () => {
    expect(boundaryMatchesVersion(1, dataset().boundary, dataset().boundary)).toBe(true);
  });

  it('a schema 4 capture of the same boundary must decide the new category: partial, the gap named', () => {
    const result = deriveIssuance(datasetOf({ schemaVersion: 4, boundary: dataset().boundary }));
    expect(result.status).toBe('partial');
    expect(gapsOf(result).filter((g) => g.coverageCode === 'applicability_undetermined').map((g) => g.category).sort())
      .toEqual(['Fire Suppression', 'Fire Suppression', 'Fugitive Gas', 'Fugitive Gas']);
  });

  it('a capture of the current schema reads the undeclared category as outside the boundary (Phase 3, design D10)', () => {
    const current = datasetOf({ boundary: dataset().boundary });
    expect(current.schemaVersion).toBe(REPORT_DATASET_SCHEMA_VERSION);
    expect(gapsOf(deriveIssuance(current)).filter((g) => g.coverageCode === 'applicability_undetermined')).toEqual([]);
  });

  it("is refused when its row and its content disagree on the version, or either names one this gate doesn't read", () => {
    expect(() => readRetainedDataset({ ...rowOf(dataset()), schemaVersion: 2 })).toThrow(RetainedDatasetError);
    const future = refingerprinted(dataset(), (d) => { (d as { schemaVersion: number }).schemaVersion = 4; });
    expect(() => readRetainedDataset({ ...rowOf(future), schemaVersion: 4 })).toThrow(RetainedDatasetError);
  });

  it('cannot be relabelled to escape the newer rule: schema 2 recomputes under six categories', () => {
    const relabelled = refingerprinted(dataset(), (d) => { d.schemaVersion = 2; });
    expect(() => readRetainedDataset(rowOf(relabelled))).toThrow(/do not recompute/);
  });
});

describe('a dataset retained before Fire Suppression (schema 2; UAT round 4, BUG-12)', () => {
  const dataset = () => schema2Dataset();

  it('recomputes under its six categories and is still issued final', () => {
    expect(readRetainedDataset(rowOf(dataset()))).toEqual(dataset());
    expect(deriveIssuance(dataset())).toEqual({ status: 'final', gaps: [] });
  });

  it('its boundary, frozen before the category, still matches its version', () => {
    expect(boundaryMatchesVersion(2, dataset().boundary, dataset().boundary)).toBe(true);
  });

  it('a schema 4 capture of the same boundary is partial, applicability_undetermined on Fire Suppression alone', () => {
    const result = deriveIssuance(datasetOf({ schemaVersion: 4, boundary: dataset().boundary }));
    expect(result.status).toBe('partial');
    const undetermined = gapsOf(result).filter((g) => g.coverageCode === 'applicability_undetermined');
    expect(undetermined.map((g) => g.category)).toEqual(['Fire Suppression', 'Fire Suppression']);
    expect(gapsOf(result).every((g) => g.coverageCode === 'applicability_undetermined')).toBe(true);
  });

  it('a version that decides Fire Suppression carries no gap for it', () => {
    const decided = datasetOf();
    expect(decided.schemaVersion).toBe(REPORT_DATASET_SCHEMA_VERSION);
    expect(decided.boundary.applicability.filter((c) => c.category === 'Fire Suppression').map((c) => c.applicability))
      .toEqual(['excluded', 'excluded']);
    expect(deriveIssuance(decided)).toEqual({ status: 'final', gaps: [] });
  });

  it('cannot be relabelled to escape the newer rule: schema 3 recomputes under seven categories', () => {
    const relabelled = refingerprinted(dataset(), (d) => { d.schemaVersion = 3; });
    expect(() => readRetainedDataset(rowOf(relabelled))).toThrow(/do not recompute/);
  });
});

// UAT round 4, BUG-12: a dry powder or foam record is a calculated zero, so a
// final holding it is final; a missing figure is never read as one (QA review).
describe('a dry powder or foam record in a final (UAT round 4, BUG-12)', () => {
  const withAnnualLock = (dataset: ReturnType<typeof fireSuppressionDataset>) =>
    datasetOf({ boundary: dataset.boundary, records: [...dataset.records], locks: [...allLocks(), lock('Annual', 'annual')] });

  it('is final with the zero record counted as calculated and authoritative', () => {
    expect(deriveIssuance(withAnnualLock(fireSuppressionDataset()))).toEqual({ status: 'final', gaps: [] });
  });

  it('is partial when the zero is replaced by no figure, naming the record', () => {
    const base = fireSuppressionDataset();
    const records = base.records.map((r) => (r.id === 'fire-dry-powder' ? { ...r, calculation: UNCALCULATED } : r));
    const result = deriveIssuance(withAnnualLock({ ...base, records }));
    expect(result.status).toBe('partial');
    expect(only(gapsOf(result), 'non_authoritative_calculation').flatMap((g) => g.recordIds)).toContain('fire-dry-powder');
  });

  it('is partial when the zero names no factor', () => {
    const base = fireSuppressionDataset();
    const records = base.records.map((r) => (r.id === 'fire-dry-powder'
      ? { ...r, calculation: { ...(r.calculation as object), factorId: null } as unknown as typeof r.calculation }
      : r));
    expect(deriveIssuance(withAnnualLock({ ...base, records })).status).toBe('partial');
  });
});

describe('boundaryMatchesVersion — the retained boundary is the frozen version as stored (PR C follow-up (9))', () => {
  const retained = frozenBoundary();

  it('matches the version rebuilt from the same rows, in any order', () => {
    const rows = complete();
    const reordered = frozenBoundary({ ...rows, sources: [...rows.sources].reverse(), cells: [...rows.cells].reverse() });
    expect(boundaryMatchesVersion(1, retained, reordered)).toBe(true);
  });

  it.each([
    ['a renamed site', () => frozenBoundary({ ...complete(), sites: complete().sites.map((s) => (s.locationId === SITE_1 ? { ...s, liveName: 'Renamed' } : s)) })],
    ['a dropped exclusion', () => frozenBoundary({ ...complete(), sources: without(complete().sources, (s) => s.id === 'g-2') })],
    ['another decision', () => frozenBoundary(complete(), 'unconfirmed')],
    ['another month', () => frozenBoundary({ ...complete(), sites: complete().sites.map((s) => (s.locationId === SITE_1 ? { ...s, lastMonth: 11 } : s)) })],
  ])('does not match %s', (_what, rebuilt) => {
    expect(boundaryMatchesVersion(1, retained, rebuilt())).toBe(false);
  });

  it('fails closed on a version it cannot read, or a schema it has no comparison for', () => {
    expect(boundaryMatchesVersion(1, retained, null)).toBe(false);
    expect(boundaryMatchesVersion(3, retained, retained)).toBe(true);
    expect(boundaryMatchesVersion(4, retained, retained)).toBe(true);
    expect(boundaryMatchesVersion(5, retained, retained)).toBe(true);
    expect(boundaryMatchesVersion(6, retained, retained)).toBe(true);
    expect(boundaryMatchesVersion(7, retained, retained)).toBe(true);
    expect(boundaryMatchesVersion(8, retained, retained)).toBe(true);
    expect(boundaryMatchesVersion(9, retained, retained)).toBe(false);
    expect(boundaryMatchesVersion(0, retained, retained)).toBe(false);
  });
});

// inc28-fuel-bulk D17: schema 4 adds one top-level boolean. A dataset retained
// before it reads, issues and verifies as before, and reads as no attribution.
describe('a dataset retained before the card-fuel attribution (schema 3)', () => {
  it('reads and issues unchanged, its boundary matches, and it carries no attribution', () => {
    const old = schema3Dataset();
    expect(Object.prototype.hasOwnProperty.call(old, 'cardFuelAttribution')).toBe(false);
    expect(readRetainedDataset(rowOf(old))).toEqual(old);
    expect(deriveIssuance(old)).toEqual({ status: 'final', gaps: [] });
    expect(boundaryMatchesVersion(3, old.boundary, old.boundary)).toBe(true);
    expect(cardFuelAttributionOf(old)).toBe(false);
  });

  it('refuses a schema 3 dataset given the flag, even re-fingerprinted, and a schema 4 one without a boolean', () => {
    const forged = refingerprinted(schema3Dataset(), (d) => { (d as { cardFuelAttribution?: boolean }).cardFuelAttribution = true; });
    expect(() => readRetainedDataset(rowOf(forged))).toThrow(/card-fuel attribution/);
    const missing = refingerprinted(datasetOf(), (d) => { delete (d as { cardFuelAttribution?: boolean }).cardFuelAttribution; });
    expect(() => readRetainedDataset(rowOf(missing))).toThrow(/card-fuel attribution/);
    const text = refingerprinted(datasetOf(), (d) => { (d as unknown as { cardFuelAttribution: string }).cardFuelAttribution = 'true'; });
    expect(() => readRetainedDataset(rowOf(text))).toThrow(/card-fuel attribution/);
  });

  it('reads a schema 4 dataset\'s flag as retained', () => {
    const current = datasetOf({ cardFuelAttribution: true });
    expect(readRetainedDataset(rowOf(current)).cardFuelAttribution).toBe(true);
    expect(cardFuelAttributionOf(current)).toBe(true);
  });
});

describe('deriveIssuance — a tick (schema 5; Phase 3, design D10)', () => {
  /** `complete()` with Sub A's Fuel ticked: an included company cell with no named source. */
  const fuelTicked = () => {
    const rows = complete();
    return frozenBoundary({
      ...rows,
      cells: rows.cells.map((c) => (c.subsidiaryId === SUB && c.category === 'Fuel' ? cell(null, 'Fuel') : c)),
    });
  };
  /** Sub A declared by one tick alone (no site, no source); Sub B excluded whole. */
  const fuelOnly = () => {
    const rows = complete();
    return frozenBoundary({
      ...rows,
      sites: [],
      policies: [policy('Fuel', 'company'), ...rows.policies.filter((p) => p.subsidiaryId === SUB_B)],
      cells: [cell(null, 'Fuel'), ...rows.cells.filter((c) => c.subsidiaryId === SUB_B)],
      sources: [],
    });
  };
  const fuel = (status: 'submitted' | 'approved' = 'approved') => record('f-annual', {
    locationId: null, locationName: null, category: 'Fuel', scope: 1, reportingPeriod: 'annual', periodValue: 'Annual', status,
  });
  const annualLock = () => lock('Annual', 'annual');

  it("a pending tick stays outside the total and still requires approval and a lock", () => {
    // The review's reproduction: a named source beside a tick, the tick's
    // annual record submitted (pending approval) and no Annual lock.
    const dataset = datasetOf({ boundary: fuelTicked(), records: [...fullYear(), fuel('submitted')] });
    expect(dataset.schemaVersion).toBeGreaterThanOrEqual(5);
    expect(dataset.review.unapprovedRecordIds).toEqual(['f-annual']);
    expect(dataset.scopes[0].countedRecordIds).not.toContain('f-annual');
    const result = deriveIssuance(dataset);
    expect(result.status).toBe('partial');
    expect(only(gapsOf(result), 'unapproved_record').map((g) => g.recordIds)).toEqual([['f-annual']]);
    expect(only(gapsOf(result), 'unlocked_period').map((g) => g.recordIds)).toEqual([['f-annual']]);
  });

  it("a tick's approved record without its own period's lock is not final", () => {
    const result = deriveIssuance(datasetOf({ boundary: fuelTicked(), records: [...fullYear(), fuel()] }));
    expect(codes(gapsOf(result))).toEqual(['unlocked_period']);
  });

  it("a tick's approved record, its period locked, beside named sources: final", () => {
    const dataset = datasetOf({ boundary: fuelTicked(), records: [...fullYear(), fuel()], locks: [...allLocks(), annualLock()] });
    expect(deriveIssuance(dataset)).toEqual({ status: 'final', gaps: [] });
  });

  it('an inventory declared by ticks alone, approved, locked and with no gap, is final — not "no included obligation"', () => {
    // The review's second reproduction: nothing named, so no obligation at all.
    const dataset = datasetOf({ boundary: fuelOnly(), records: [fuel()], locks: [annualLock()] });
    expect(dataset.coverage.obligations).toEqual([]);
    expect(dataset.coverage.gaps).toEqual([]);
    expect(dataset.scopes[0]).toMatchObject({ coverage: 'covered', countedRecordIds: ['f-annual'] });
    expect(deriveIssuance(dataset)).toEqual({ status: 'final', gaps: [] });
  });

  it('a tick with no record leaves the inventory partial on its missing record alone — it is included, never "no included source" (review P2)', () => {
    const result = deriveIssuance(datasetOf({ boundary: fuelOnly(), records: [], locks: [annualLock()] }));
    expect(result.status).toBe('partial');
    expect(gapsOf(result).map((g) => [g.code, g.coverageCode, g.category])).toEqual([['coverage_gap', 'missing_record', 'Fuel']]);
  });

  it('a dataset retained under schema 4 keeps the old rule: no tick, so nothing included', () => {
    const result = deriveIssuance(datasetOf({ boundary: fuelOnly(), records: [fuel()], locks: [annualLock()], schemaVersion: 4 }));
    expect(codes(gapsOf(result))).toContain('no_included_obligation');
  });
});
