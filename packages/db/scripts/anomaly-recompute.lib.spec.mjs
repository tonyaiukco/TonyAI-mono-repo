import { describe, expect, it } from 'vitest';
import * as lib from './anomaly-recompute.lib.mjs';
import {
  BASELINE_TOLERANCE,
  buildPools,
  classify,
  exitCodeFor,
  findStale,
  freshVerdict,
  indexRecord,
  isLoopback,
  keepsLegacyVerdict,
  keepsPreCeilingVerdict,
  describeVerdict,
  lockKey,
  parseArgs,
  parseHost,
  poolKey,
  REWRITABLE,
  sameBaseline,
  shouldScore,
  verdictsAgree,
} from './anomaly-recompute.lib.mjs';

const rec = (over = {}) => ({
  id: 'rec-1',
  subsidiaryId: 'sub-1',
  locationId: null,
  category: 'Electricity',
  activityType: null,
  activityValue: 45_000,
  activityUnit: 'kWh',
  parameters: null,
  reportingPeriod: 'monthly',
  reportingYear: 2026,
  periodValue: 'January',
  status: 'draft',
  calculation: { factorId: 'f-1', tCo2e: 10 },
  anomalyFlag: false,
  anomalyBaselinePriorCount: null,
  anomalyBaselineTCo2e: null,
  ...over,
});

describe('what may be rewritten', () => {
  // The safety decision this whole tool is built around, and the one the review
  // proved was invisible to every gate: widening REWRITABLE to include
  // `approved` and `locked` passed typecheck, lint and the tool's own dry run.
  it('is exactly the four non-terminal statuses', () => {
    expect([...REWRITABLE].sort()).toEqual(
      ['draft', 'rejected', 'submitted', 'under_review'].sort(),
    );
  });

  it.each(['approved', 'locked'])('refuses %s because the record is terminal', (status) => {
    expect(classify(rec({ status }), new Set())).toBe('terminal_status');
  });

  it.each(['draft', 'rejected', 'submitted', 'under_review'])(
    'rewrites %s when its period is open',
    (status) => {
      expect(classify(rec({ status }), new Set())).toBe('rewritable');
    },
  );

  it('refuses a DRAFT inside a closed period', () => {
    // The category error in the first cut: the exclusion was status-shaped
    // while the product's immutability boundary is period-shaped. A draft in a
    // locked period is a normal state — `lock` only refuses on records awaiting
    // review — and the API 409s every mutation on it.
    const row = rec({ status: 'draft' });
    expect(classify(row, new Set([lockKey(row)]))).toBe('locked_period');
  });

  it('matches a lock on all four columns, not fewer', () => {
    const row = rec();
    for (const differing of [
      { reportingYear: 2025 },
      { reportingPeriod: 'quarterly' },
      { periodValue: 'February' },
      { subsidiaryId: 'sub-2' },
    ]) {
      expect(classify(row, new Set([lockKey({ ...row, ...differing })]))).toBe('rewritable');
    }
  });

  it('never scores a withdrawn record', () => {
    // A voided figure's verdict is not a claim about anything, and scoring it
    // produces drift nobody can act on and nothing can clear: void six months
    // and each withdrawn row loses the others from its own pool, forever.
    expect(shouldScore('voided')).toBe(false);
    for (const s of [...REWRITABLE, 'approved', 'locked']) expect(shouldScore(s)).toBe(true);
  });
});

describe('exit codes', () => {
  it('reports drift a dry run did NOT repair', () => {
    // The first cut returned 0 here, so a drift check wired to a cron read
    // green while every draft in the system carried an invalidated verdict.
    expect(exitCodeFor({ stale: 5, unrepairable: 0, skipped: 0, applied: false })).toBe(1);
  });

  it('is 0 for a clean dry run', () => {
    expect(exitCodeFor({ stale: 0, unrepairable: 0, skipped: 0, applied: false })).toBe(0);
  });

  it('is 0 when apply repaired everything', () => {
    expect(exitCodeFor({ stale: 5, unrepairable: 0, skipped: 0, applied: true })).toBe(0);
  });

  it.each([
    ['refused', { unrepairable: 1, skipped: 0 }],
    ['skipped mid-run', { unrepairable: 0, skipped: 1 }],
  ])('is 1 when apply left drift behind (%s)', (_label, over) => {
    expect(exitCodeFor({ stale: 5, applied: true, ...over })).toBe(1);
  });
});

describe('sameBaseline', () => {
  it('absorbs the ULP difference between Postgres avg() and the JS fold', () => {
    // Measured at 3.6e-16 relative on 32 of 66 rows. Comparing by equality
    // reported 33 stale rows on a database with zero real drift.
    expect(sameBaseline(21.948, 21.947999999999997)).toBe(true);
  });

  it('treats a gained or lost baseline as drift', () => {
    expect(sameBaseline(null, 10)).toBe(false);
    expect(sameBaseline(10, null)).toBe(false);
    expect(sameBaseline(null, null)).toBe(true);
  });

  it('does not call a real change equal', () => {
    expect(sameBaseline(10, 10.001)).toBe(false);
    expect(sameBaseline(-5, 5)).toBe(false);
  });

  it('handles zero without a divide-by-zero', () => {
    expect(sameBaseline(0, 0)).toBe(true);
    expect(sameBaseline(0, 1)).toBe(false);
    // The Math.max(...,1) floor: a pure relative comparison would call these
    // different and report permanent drift on a zero-averaging window.
    expect(sameBaseline(0, BASELINE_TOLERANCE / 2)).toBe(true);
  });

  it('never calls NaN equal to anything, including itself', () => {
    expect(sameBaseline(NaN, NaN)).toBe(false);
    expect(sameBaseline(NaN, 10)).toBe(false);
  });
});

describe('pool identity', () => {
  it('separates the reporting entity, the category and the granularity', () => {
    const base = rec();
    const keys = new Set(
      [
        {},
        { subsidiaryId: 'sub-2' },
        { locationId: 'loc-1' },
        { category: 'Fuel' },
        { reportingPeriod: 'quarterly' },
      ].map((o) => poolKey({ ...base, ...o })),
    );
    expect(keys.size).toBe(5);
  });

  it('cannot merge two pools through a separator character', () => {
    // `category` and `reporting_period` are plain text with no DB constraint,
    // so a joined-string key could be forged by direct SQL.
    expect(poolKey(rec({ category: 'A|B', reportingPeriod: 'monthly' }))).not.toBe(
      poolKey(rec({ category: 'A', reportingPeriod: 'B|monthly' })),
    );
  });

  it('keeps a whole-company series apart from a site one', () => {
    expect(poolKey(rec({ locationId: null }))).not.toBe(poolKey(rec({ locationId: 'loc-1' })));
  });

  it('keeps each activity type in its own baseline (LP3-03)', () => {
    // Diesel and petrol of one site and month are two records; one series must
    // never baseline the other. An untyped (pre-LP3-03) record pools only with
    // untyped ones, and a record read without the field is untyped.
    const fuel = rec({ category: 'Fuel' });
    const keys = new Set(
      [{ activityType: 'diesel' }, { activityType: 'petrol' }, { activityType: null }].map((o) =>
        poolKey({ ...fuel, ...o }),
      ),
    );
    expect(keys.size).toBe(3);
    expect(poolKey(fuel)).toBe(poolKey({ ...fuel, activityType: null }));
  });
});

describe('freshVerdict', () => {
  const pool = (rows) => buildPools(rows.map(indexRecord));

  it('scores against the three most recent committed priors', () => {
    const priors = ['January', 'February', 'March'].map((periodValue, i) =>
      rec({
        id: `p-${i}`,
        periodValue,
        status: 'approved',
        calculation: { factorId: 'f-1', tCo2e: 10 },
      }),
    );
    const subject = indexRecord(
      rec({ id: 'subject', periodValue: 'April', calculation: { factorId: 'f-1', tCo2e: 19.8 } }),
    );
    expect(freshVerdict(subject, pool(priors))).toEqual({
      anomalous: true,
      priorCount: 3,
      baseline: 10,
    });
  });

  it('excludes the record itself and every later period', () => {
    const rows = [
      rec({ id: 'subject', periodValue: 'March', status: 'approved', calculation: { factorId: 'f-1', tCo2e: 19.8 } }),
      rec({ id: 'later', periodValue: 'April', status: 'approved', calculation: { factorId: 'f-1', tCo2e: 40 } }),
    ];
    const subject = indexRecord(rows[0]);
    // Only itself and a later month exist, so there is no window at all.
    expect(freshVerdict(subject, pool(rows)).priorCount).toBe(0);
  });

  it('does not let an uncommitted neighbour seed a baseline', () => {
    const rows = ['January', 'February', 'March'].map((periodValue, i) =>
      rec({ id: `d-${i}`, periodValue, status: 'draft', calculation: { factorId: 'f-1', tCo2e: 10 } }),
    );
    const subject = indexRecord(
      rec({ id: 'subject', periodValue: 'April', calculation: { factorId: 'f-1', tCo2e: 19.8 } }),
    );
    expect(freshVerdict(subject, pool(rows)).priorCount).toBe(0);
  });

  it('reaches across the year boundary', () => {
    const rows = [
      rec({ id: 'd', periodValue: 'December', reportingYear: 2025, status: 'approved', calculation: { factorId: 'f-1', tCo2e: 10 } }),
      rec({ id: 'n', periodValue: 'November', reportingYear: 2025, status: 'approved', calculation: { factorId: 'f-1', tCo2e: 10 } }),
      rec({ id: 'o', periodValue: 'October', reportingYear: 2025, status: 'approved', calculation: { factorId: 'f-1', tCo2e: 10 } }),
    ];
    const subject = indexRecord(rec({ id: 'subject', periodValue: 'January', calculation: { factorId: 'f-1', tCo2e: 19.8 } }));
    expect(freshVerdict(subject, pool(rows)).priorCount).toBe(3);
  });

  it('reports no pool at all for a record with no figure', () => {
    const subject = indexRecord(rec({ id: 'subject', calculation: { reasonCode: 'no_emission_factor' } }));
    expect(freshVerdict(subject, pool([]))).toEqual({
      anomalous: false,
      priorCount: null,
      baseline: null,
    });
  });
});

// BUG-R2-07 (2026-11-11): one or two priors are judged, on limited history.
describe('freshVerdict on a short window', () => {
  const pool = (rows) => buildPools(rows.map(indexRecord));
  const prior = (periodValue, tCo2e) =>
    rec({ id: `p-${periodValue}`, periodValue, status: 'approved', calculation: { factorId: 'f-1', tCo2e } });

  it('judges a record against ONE committed prior', () => {
    const subject = indexRecord(
      rec({ id: 'subject', periodValue: 'February', calculation: { factorId: 'f-1', tCo2e: 19.8 } }),
    );
    expect(freshVerdict(subject, pool([prior('January', 10)]))).toEqual({
      anomalous: true,
      priorCount: 1,
      baseline: 10,
    });
  });

  it('averages TWO committed priors', () => {
    const subject = indexRecord(
      rec({ id: 'subject', periodValue: 'March', calculation: { factorId: 'f-1', tCo2e: 14 } }),
    );
    expect(freshVerdict(subject, pool([prior('January', 8), prior('February', 12)]))).toEqual({
      anomalous: false,
      priorCount: 2,
      baseline: 10,
    });
  });
});

describe('verdicts scored before the short-history check', () => {
  const legacy = (over = {}) =>
    rec({ anomalyFlag: false, anomalyBaselinePriorCount: 2, anomalyBaselineTCo2e: null, ...over });

  it.each(['submitted', 'under_review', 'approved', 'locked'])(
    'keeps one on a %s record: the rule changed, its pool did not',
    (status) => {
      expect(keepsLegacyVerdict(legacy({ status }))).toBe(true);
      expect(keepsLegacyVerdict(legacy({ status, anomalyBaselinePriorCount: 1 }))).toBe(true);
    },
  );

  it.each(['draft', 'rejected'])('re-scores one on a %s record, as its next save would', (status) => {
    expect(keepsLegacyVerdict(legacy({ status }))).toBe(false);
  });

  it('does not keep a verdict the current rule wrote', () => {
    // A count of 1–2 WITH an average is a limited-history verdict. If its pool
    // has moved it is ordinary drift, to be repaired or refused like any other.
    expect(keepsLegacyVerdict(legacy({ status: 'submitted', anomalyBaselineTCo2e: 10 }))).toBe(false);
    expect(keepsLegacyVerdict(legacy({ status: 'approved', anomalyBaselineTCo2e: 0 }))).toBe(false);
  });

  it.each([null, 0, 3])('does not keep a verdict with a count of %s', (count) => {
    expect(
      keepsLegacyVerdict(legacy({ status: 'approved', anomalyBaselinePriorCount: count })),
    ).toBe(false);
  });

  it('does not keep a FLAGGED one — no writer ever produced that row', () => {
    // The old rule never flagged a short window. A flag beside a count of 1–2
    // and no average is corruption or a direct write, and must stay drift.
    expect(keepsLegacyVerdict(legacy({ status: 'approved', anomalyFlag: true }))).toBe(false);
    expect(keepsLegacyVerdict(legacy({ status: 'submitted', anomalyFlag: true }))).toBe(false);
  });
});

// BUG-R2-07 tier 3 (2026-11-13): a first period is judged by its typo ceiling.
describe('the first-period typo ceiling', () => {
  const BIG = { activityValue: 4_500_000 }; // Electricity ceiling: 1,000,000 kWh
  const first = (over) =>
    rec({ id: 'jan', anomalyBaselinePriorCount: 0, anomalyBaselineTCo2e: null, ...over });
  const runAlone = (row) => {
    const indexed = [indexRecord(row)];
    return findStale(indexed, buildPools(indexed), new Set());
  };

  it('flags a first period above its ceiling, as the API does', () => {
    expect(freshVerdict(indexRecord(first(BIG)), new Map())).toEqual({
      anomalous: true,
      priorCount: 0,
      baseline: null,
    });
  });

  it('leaves a first period below its ceiling unflagged', () => {
    expect(freshVerdict(indexRecord(first()), new Map()).anomalous).toBe(false);
  });

  it('judges a refrigerant record line by line', () => {
    const lines = (...c) => ({
      equipment: c.map((capacityKg) => ({ equipmentType: 'chiller', capacityKg, refillKg: 0, leakRateChoice: 'default' })),
    });
    const fridge = (parameters) =>
      first({ category: 'Refrigerants', activityType: 'R-410A', activityUnit: 'kg', activityValue: 770, parameters });
    expect(freshVerdict(indexRecord(fridge(lines(120, 650))), new Map()).anomalous).toBe(true);
    expect(freshVerdict(indexRecord(fridge(lines(300, 300))), new Map()).anomalous).toBe(false);
  });

  // Owner review, 2026-11-13 (P2): a broken stored average beside a count of 0
  // is not a verdict any rule wrote, so it is drift — not a kept one.
  it('does not keep a first period whose stored average is broken', () => {
    const { stale, keptPreCeiling } = runAlone(
      first({ ...BIG, status: 'approved', anomalyBaselineTCo2e: 99 }),
    );
    expect(keptPreCeiling).toBe(0);
    expect(stale).toHaveLength(1);
    expect(stale[0].disposition).toBe('terminal_status');
  });

  it('names a ceiling flag in its printout, so a gained flag is visible (owner review P2)', () => {
    expect(describeVerdict({ anomalous: false, priorCount: 0, baseline: null })).toBe('not evaluated (no earlier period)');
    expect(describeVerdict({ anomalous: true, priorCount: 0, baseline: null })).toBe(
      'ANOMALOUS — above the typo ceiling (no earlier period)',
    );
    expect(describeVerdict({ anomalous: true, priorCount: 1, baseline: 0 })).toBe(
      'ANOMALOUS — above the typo ceiling (1 priors averaging 0)',
    );
    expect(describeVerdict({ anomalous: true, priorCount: 2, baseline: 10 })).toMatch(/^ANOMALOUS vs 10/);
  });

  // K1 (owner, 2026-11-13): over a zero average the ceiling judges too.
  describe('over a zero average', () => {
    const zeroPrior = rec({
      id: 'jan0',
      periodValue: 'January',
      status: 'approved',
      calculation: { factorId: 'f-1', tCo2e: 0 },
      anomalyBaselinePriorCount: 0,
    });
    const feb = (over) =>
      rec({ id: 'feb', periodValue: 'February', ...BIG, anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: 0, ...over });
    const run2 = (row) => {
      const indexed = [zeroPrior, row].map(indexRecord);
      return findStale(indexed, buildPools(indexed), new Set());
    };
    it('flags a draft above its ceiling', () => {
      const { stale } = run2(feb({ status: 'draft' }));
      expect(stale[0]).toMatchObject({ disposition: 'rewritable', fresh: { anomalous: true, priorCount: 1, baseline: 0 } });
    });
    it('keeps an approved one scored before the ceilings: not drift', () => {
      const { stale, keptPreCeiling } = run2(feb({ status: 'approved' }));
      expect(stale).toEqual([]);
      expect(keptPreCeiling).toBe(1);
    });
    it('agrees with a ceiling flag stored right', () => {
      expect(run2(feb({ status: 'approved', anomalyFlag: true })).stale).toEqual([]);
    });
  });

  it('re-scores a draft refill breach to a flag', () => {
    const row = first({
      category: 'Refrigerants',
      activityType: 'HFC-227ea',
      activityUnit: 'kg',
      activityValue: 10,
      parameters: { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 10, refillKg: 50_000, leakRateChoice: 'default' }] },
    });
    const { stale } = runAlone(row);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ disposition: 'rewritable', fresh: { anomalous: true, priorCount: 0 } });
  });

  it.each(['submitted', 'under_review', 'approved', 'locked'])(
    'keeps a %s first period stored unflagged before the ceilings existed: not drift',
    (status) => {
      const row = first({ ...BIG, status });
      expect(keepsPreCeilingVerdict(row)).toBe(true);
      const { stale, keptPreCeiling } = runAlone(row);
      expect(stale).toEqual([]);
      expect(keptPreCeiling).toBe(1);
    },
  );

  it.each(['draft', 'rejected'])('re-scores a %s first period above its ceiling', (status) => {
    const { stale, keptPreCeiling } = runAlone(first({ ...BIG, status }));
    expect(keptPreCeiling).toBe(0);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({
      disposition: 'rewritable',
      fresh: { anomalous: true, priorCount: 0, baseline: null },
    });
  });

  it('agrees with a ceiling flag stored correctly', () => {
    const { stale } = runAlone(first({ ...BIG, status: 'approved', anomalyFlag: true }));
    expect(stale).toEqual([]);
  });

  it('reports a flag with no earlier period whose amount is not above its ceiling as drift', () => {
    const { stale, keptPreCeiling } = runAlone(first({ status: 'approved', anomalyFlag: true }));
    expect(keptPreCeiling).toBe(0);
    expect(stale).toHaveLength(1);
    expect(stale[0].disposition).toBe('terminal_status');
  });

  it('never hands a record in review a ceiling flag it has no reason for', () => {
    // A submitted draft whose verdict was not stored as first-period (count
    // 1, its pool since voided away) would gain a ceiling flag: refused.
    const { stale } = runAlone(
      first({ ...BIG, status: 'submitted', anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: 10 }),
    );
    expect(stale).toHaveLength(1);
    expect(stale[0].disposition).toBe('unexplained_flag');
  });
});

describe('findStale', () => {
  // The series: January approved at 10, then the subject at 19.8 (+98%).
  const january = rec({ id: 'jan', periodValue: 'January', status: 'approved', anomalyBaselinePriorCount: 0 });
  const run = (subject, prior = january) => {
    const rows = [prior, subject];
    const indexed = rows.map(indexRecord);
    return findStale(indexed, buildPools(indexed), new Set());
  };
  const february = (over) =>
    rec({ id: 'feb', periodValue: 'February', calculation: { factorId: 'f-1', tCo2e: 19.8 }, ...over });

  it.each(['submitted', 'under_review', 'approved', 'locked'])(
    'leaves a %s verdict scored before the short-history check alone, though the rule would flag it',
    (status) => {
      const { stale, keptLegacy } = run(
        february({ status, anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: null }),
      );
      expect(stale).toEqual([]);
      expect(keptLegacy).toBe(1);
    },
  );

  it('re-scores a DRAFT scored before the short-history check', () => {
    const { stale, keptLegacy } = run(
      february({ status: 'draft', anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: null }),
    );
    expect(keptLegacy).toBe(0);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({
      disposition: 'rewritable',
      fresh: { anomalous: true, priorCount: 1, baseline: 10 },
    });
  });

  it('reports a flagged legacy-shaped row as stale, and refuses to rewrite it when approved', () => {
    const { stale, keptLegacy } = run(
      february({ status: 'approved', anomalyFlag: true, anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: null }),
    );
    expect(keptLegacy).toBe(0);
    expect(stale).toHaveLength(1);
    expect(stale[0].disposition).toBe('terminal_status');
  });

  it('reports a verdict the current rule wrote, once its pool has moved', () => {
    // Stored against an average of 15; the only prior is 10 today.
    const { stale } = run(
      february({ status: 'submitted', anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: 15 }),
    );
    expect(stale).toHaveLength(1);
    expect(stale[0].fresh).toEqual({ anomalous: true, priorCount: 1, baseline: 10 });
  });

  // Owner decision 2026-11-11: a record in review is not handed a flag its
  // author never saw. Stored as "not checked" (January was committed after
  // February was submitted); the rule flags it against January today.
  describe('a record the rule would newly flag', () => {
    const unchecked = (over) => february({ anomalyBaselinePriorCount: 0, anomalyBaselineTCo2e: null, ...over });

    it.each(['submitted', 'under_review'])('is reported and left alone while %s', (status) => {
      const { stale } = run(unchecked({ status }));
      expect(stale).toHaveLength(1);
      expect(stale[0].fresh.anomalous).toBe(true);
      expect(stale[0].disposition).toBe('unexplained_flag');
    });

    it.each(['draft', 'rejected'])('is rewritten while %s — its author meets the gate at submit', (status) => {
      expect(run(unchecked({ status })).stale[0].disposition).toBe('rewritable');
    });

    it('is rewritten in review when it already carries a variance reason', () => {
      const { stale } = run(unchecked({ status: 'submitted', varianceReason: 'Second shift added' }));
      expect(stale[0].disposition).toBe('rewritable');
    });

    it('is not excused by a blank variance reason', () => {
      expect(run(unchecked({ status: 'submitted', varianceReason: '   ' })).stale[0].disposition).toBe(
        'unexplained_flag',
      );
    });

    it('stays terminal when approved: the older refusal is named first', () => {
      expect(run(unchecked({ status: 'approved' })).stale[0].disposition).toBe('terminal_status');
    });
  });

  it('still rewrites a record in review whose verdict changed WITHOUT gaining a flag', () => {
    // 11 against January's 10: within range, on one period. Count and average
    // are filled in; nothing the author would have had to answer appears.
    const { stale } = run(
      february({
        status: 'submitted',
        calculation: { factorId: 'f-1', tCo2e: 11 },
        anomalyBaselinePriorCount: 0,
        anomalyBaselineTCo2e: null,
      }),
    );
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({
      disposition: 'rewritable',
      fresh: { anomalous: false, priorCount: 1, baseline: 10 },
    });
  });

  it('still clears a flag in review that no longer holds', () => {
    // Flagged against an average of 5 at submit; the only prior is 19 today.
    const { stale } = run(
      february({
        status: 'under_review',
        anomalyFlag: true,
        anomalyBaselinePriorCount: 1,
        anomalyBaselineTCo2e: 5,
        varianceReason: null,
      }),
      rec({ id: 'jan', periodValue: 'January', status: 'approved', calculation: { factorId: 'f-1', tCo2e: 19 }, anomalyBaselinePriorCount: 0 }),
    );
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ disposition: 'rewritable', fresh: { anomalous: false } });
  });

  it('finds nothing stale when every stored verdict is today\'s', () => {
    const { stale, keptLegacy } = run(
      february({ status: 'submitted', anomalyFlag: true, anomalyBaselinePriorCount: 1, anomalyBaselineTCo2e: 10 }),
    );
    expect(stale).toEqual([]);
    expect(keptLegacy).toBe(0);
  });
});

describe('verdictsAgree', () => {
  it('compares the flag and the count exactly', () => {
    const v = { anomalous: false, priorCount: 3, baseline: 10 };
    expect(verdictsAgree(v, { ...v, anomalous: true })).toBe(false);
    expect(verdictsAgree(v, { ...v, priorCount: 2 })).toBe(false);
    expect(verdictsAgree(v, { ...v, baseline: 10 + 1e-15 })).toBe(true);
  });
});

describe('the remote guard', () => {
  it.each([
    ['postgresql://postgres:postgres@127.0.0.1:54322/postgres', true],
    ['postgresql://u:p@localhost:5432/db', true],
    ['postgresql://u:p@[::1]:5432/db', true],
    ['postgresql://u:p@db.example.com:5432/db', false],
    // The first cut matched the pattern anywhere in the string, so a password
    // or a query parameter could forge "local".
    ['postgresql://u:p%40localhost%2F@db.example.com:5432/db', false],
    ['postgresql://u:p@db.example.com:5432/db?opt=@localhost:1', false],
    ['postgresql://u:p@localhost.evil.com:5432/db', false],
    ['not a url', false],
  ])('%s → loopback %s', (url, expected) => {
    expect(isLoopback(url)).toBe(expected);
  });

  it('extracts the host so a refusal can name it', () => {
    expect(parseHost('postgresql://u:p@db.example.com:5432/db')).toBe('db.example.com');
    expect(parseHost('nonsense')).toBeNull();
  });
});

describe('parseArgs', () => {
  it('refuses what it does not understand', () => {
    // `--aply` used to dry-run silently and exit 0, so a scripted caller could
    // not tell a typo from a successful repair.
    expect(parseArgs(['--aply']).unknown).toEqual(['--aply']);
    expect(parseArgs(['--apply=true']).unknown).toEqual(['--apply=true']);
    expect(parseArgs(['-apply']).unknown).toEqual(['-apply']);
  });

  it('lets the end-of-options separator through', () => {
    // `pnpm anomaly:recompute -- --apply` forwards the `--` verbatim, and that
    // is the documented invocation. A strict parser that rejected it refused
    // the documented command (docs/development/commands.md).
    expect(parseArgs(['--', '--apply'])).toMatchObject({ apply: true, unknown: [] });
  });

  it('accepts the flags it documents', () => {
    expect(parseArgs(['--apply'])).toMatchObject({ apply: true, unknown: [] });
    expect(parseArgs(['--allow-remote=db.example.com'])).toMatchObject({
      allowRemoteHost: 'db.example.com',
      unknown: [],
    });
  });
});

describe('fuel batch records (phase3 design D9: judged as a manual record is)', () => {
  const calc = (tCo2e) => ({ factorId: 'f', tCo2e });
  const row = (id, fuelBatchId, tCo2e, status = 'submitted', periodValue = 'March') => ({
    id, fuelBatchId, status, subsidiaryId: 's', locationId: null, category: 'Mobile Combustion',
    activityType: 'on_road_diesel', activityValue: 1000, activityUnit: 'litres', parameters: null,
    reportingPeriod: 'monthly', reportingYear: 2025, periodValue, calculation: calc(tCo2e),
    anomalyFlag: false, anomalyPriorCount: 0, anomalyBaseline: null,
  });

  it('leaves batch records out of the pools, and judges one against the manual records before it', () => {
    const records = [row('m1', null, 10, 'approved', 'January'), row('m2', null, 10, 'approved', 'February'), row('m3', null, 10, 'approved', 'March'), row('b1', 'B1', 10), row('b2', 'B2', 300, 'draft', 'April')];
    const pools = lib.buildPools(records.map(lib.indexRecord));
    expect([...pools.values()].flat().map((i) => i.row.id).sort()).toEqual(['m1', 'm2', 'm3']);
    const fresh = lib.freshVerdict(lib.indexRecord(records[4]), pools);
    expect(fresh).toMatchObject({ anomalous: true, priorCount: 3, baseline: 10 });
  });

  it('keeps a committed provider batch record\'s verdict, and re-scores a draft one and a bulk package\'s', () => {
    const records = [
      row('m1', null, 10, 'approved', 'January'), row('m2', null, 10, 'approved', 'February'), row('m3', null, 10, 'approved', 'March'),
      row('p1', 'PROVIDER', 300, 'submitted', 'April'),
      row('p2', 'PROVIDER', 300, 'draft', 'May'),
      row('k1', 'PACKAGE', 300, 'submitted', 'June'),
    ];
    const pools = lib.buildPools(records.map(lib.indexRecord));
    const { stale, keptProviderBatch } = lib.findStale(records.map(lib.indexRecord), pools, new Set(), new Set(['PROVIDER']));
    expect(keptProviderBatch).toBe(1);
    expect(stale.map((s) => s.item.row.id).filter((id) => !id.startsWith('m')).sort()).toEqual(['k1', 'p2']);
  });
});
