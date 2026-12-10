import { describe, it, expect } from 'vitest';
import {
  duplicateNote as duplicateNoteIn,
  duplicatedMonths,
  reviewBadge as reviewBadgeIn,
  reviewNote as reviewNoteIn,
  reviewSentence as reviewSentenceIn,
  shortfallReasons as shortfallReasonsIn,
  slotState,
  unreviewedRecordsNote as unreviewedRecordsNoteIn,
} from './completeness-view';
import type {
  CategoryCompleteness,
  CompletenessSlot,
} from '@tonyai/shared-types';
import { copyFor, recordWordsFor } from '@/lib/i18n/testing';
import type { Locale } from '@/lib/types';

// English unless a test says otherwise: the text the screens showed before LP4-04.
const cc = (locale: Locale = 'en') => ({ ...copyFor('completeness', locale), words: recordWordsFor(locale) });
const duplicateNote = (months: readonly string[]) => duplicateNoteIn(months, cc());
const reviewBadge = (input: Parameters<typeof reviewBadgeIn>[0]) => reviewBadgeIn(input, cc());
const reviewNote = (n: number) => reviewNoteIn(n, cc());
const reviewSentence = (input: Parameters<typeof reviewSentenceIn>[0]) => reviewSentenceIn(input, cc());
const shortfallReasons = (c: Parameters<typeof shortfallReasonsIn>[0], year: number | null) => shortfallReasonsIn(c, year, cc());
const unreviewedRecordsNote = (n: number) => unreviewedRecordsNoteIn(n, cc());

/**
 * The sentences this module builds are the whole of what a data-entry user is
 * told about whether their year is finished. Round-1 DE-2 exists because the
 * screen said "green" when the truthful answer was "keyed in, but nobody has
 * looked at it" — so every assertion here is about a claim being TRUE, not
 * about a string being present.
 */

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** One site's twelve slots; `covered`/`awaiting` name the months in each state. */
function months(
  covered: string[] = [],
  awaiting: string[] = [],
): CompletenessSlot[] {
  return MONTHS.map((month) => ({
    month,
    covered: covered.includes(month) || awaiting.includes(month),
    awaitingReview: awaiting.includes(month),
  }));
}

function category(over: Partial<CategoryCompleteness> = {}): CategoryCompleteness {
  return {
    category: 'Electricity',
    // The server's verdict. Defaulted to `incomplete` because that is what the
    // API returns for the fixture's shape (0 of 12 covered) — a fixture that
    // silently defaulted to `complete` would let a test assert green for the
    // wrong reason.
    status: 'incomplete',
    required: 12,
    covered: 0,
    unattributedRecords: 0,
    nonMonthlyRecords: 0,
    missingEvidenceRecords: 0,
    outOfScopeRecords: 0,
    awaitingReviewSlots: 0,
    awaitingReviewRecords: 0,
    companyLevelMonths: [],
    locations: [{ locationId: 'loc-1', locationName: 'Ankara Power Plant', months: months() }],
    ...over,
  } as CategoryCompleteness;
}

describe('slotState', () => {
  it('separates an accepted invoice from one waiting for review', () => {
    expect(slotState({ month: 'January', covered: true, awaitingReview: false }, [])).toBe('accepted');
    expect(slotState({ month: 'January', covered: true, awaitingReview: true }, [])).toBe('awaiting');
  });

  it('marks an open month recorded company-wide, so the grid can refuse the click', () => {
    const open: CompletenessSlot = { month: 'January', covered: false, awaitingReview: false };
    expect(slotState(open, ['january'])).toBe('company');
    expect(slotState(open, ['february'])).toBe('open');
  });
});

describe('shortfallReasons', () => {
  it('names only the counts that are actually non-zero', () => {
    const reasons = shortfallReasons(
      category({ unattributedRecords: 3, missingEvidenceRecords: 1 }),
      2026,
    );
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toContain('3 entries are');
    // Singular and plural both matter: these lines are read by testers who
    // report the wording back as a bug when it reads "1 entries are".
    // The verb matters too — this line used to read "1 entry is with no
    // invoice attached", because one helper supplied a verb to four sentences
    // that do not all take the same one.
    expect(reasons[1]).toBe('1 entry has no invoice attached.');
  });

  it('names a stray non-monthly entry, so a shortfall beside 12 records is accounted for', () => {
    expect(shortfallReasons(category({ nonMonthlyRecords: 2 }), 2026)).toEqual([
      '2 entries are not reported as a single month, so none of them stands in for a monthly invoice.',
    ]);
  });

  it('names records at a site the year does not cover, with that year in the sentence', () => {
    // The year is interpolated, so the sentence is wrong for every year but one
    // if the argument is ever dropped.
    expect(shortfallReasons(category({ outOfScopeRecords: 1 }), 2024)[0]).toBe(
      '1 entry is at a location that did not exist yet at the end of 2024, so there is no row for them.',
    );
  });

  it('says nothing when every committed record closed its slot', () => {
    expect(shortfallReasons(category({ covered: 12 }), 2026)).toEqual([]);
  });
});

describe('duplicatedMonths', () => {
  const both = (over = {}) =>
    category({
      companyLevelMonths: ['january'],
      locations: [
        {
          locationId: 'loc-1',
          locationName: 'Ankara Power Plant',
          months: months(['January']),
        },
      ],
      ...over,
    });

  it('names a month recorded at a site AND for the whole company', () => {
    // Both rows feed the emissions total and nothing deduplicates them, so this
    // month is already counted twice. Reachable on the seeded database.
    expect(duplicatedMonths(both())).toEqual(['January']);
    expect(duplicateNote(['January'])).toContain('already counted twice');
  });

  it('says nothing when the site slot is still open', () => {
    // Here the company-level entry means the site slot renders `company` and
    // the grid warns that keying it WOULD double-count. Nothing has yet.
    expect(
      duplicatedMonths(
        both({
          locations: [
            { locationId: 'loc-1', locationName: 'Ankara Power Plant', months: months() },
          ],
        }),
      ),
    ).toEqual([]);
    expect(duplicateNote([])).toBeNull();
  });

  it('counts a month once even when several sites hold it', () => {
    const c = both({
      locations: [
        { locationId: 'loc-1', locationName: 'Ankara Power Plant', months: months(['January']) },
        { locationId: 'loc-2', locationName: 'Izmir Depot', months: months(['January']) },
      ],
    });
    expect(duplicatedMonths(c)).toEqual(['January']);
  });
});

describe('reviewNote', () => {
  it('explains a yellow status that the shortfall lines cannot account for', () => {
    // The cell can read 24 of 24 and still be yellow. Without this line there is
    // nothing on screen saying why.
    //
    // Pinned WHOLE, not by its opening clause. Substring assertions let the
    // operative half be rewritten to say the opposite — "so this category is
    // finished and needs nothing further" passed every check here — and the
    // operative half is the only part that tells a user to act.
    expect(reviewNote(6)).toBe(
      '6 invoices are keyed in but still waiting for review, so this category is not finished yet.',
    );
    expect(reviewNote(1)).toBe(
      '1 invoice is keyed in but still waiting for review, so this category is not finished yet.',
    );
  });

  it('is absent when nothing is queued', () => {
    expect(reviewNote(0)).toBeNull();
    expect(reviewNote(-1)).toBeNull();
  });
});

describe('unreviewedRecordsNote', () => {
  it('explains an amber cell that has no invoice counters to explain it', () => {
    // WP19's branch counts RECORDS, has no denominator and no shortfall lines,
    // so this sentence is the entire explanation such a cell can offer — which
    // is why it is pinned whole rather than by substring. Asserting only the
    // opening clause let the ending be reversed to "so this category is
    // finished and needs nothing further" with the suite still green.
    expect(unreviewedRecordsNote(3)).toBe(
      '3 entries are keyed in but nobody has reviewed them yet, so this category is not finished.',
    );
    expect(unreviewedRecordsNote(1)).toBe(
      '1 entry is keyed in but nobody has reviewed it yet, so this category is not finished.',
    );
  });

  it('is absent when nothing is waiting', () => {
    expect(unreviewedRecordsNote(0)).toBeNull();
    expect(unreviewedRecordsNote(-1)).toBeNull();
  });

  it('makes both halves of its claim, and neither of the wrong ones', () => {
    // Two things have to be true at once and each guards a different mistake.
    // "The data is in" stops a user who keyed a full year being sent to look
    // for work that does not exist; "not finished" is what tells them there is
    // still something to do. Assert both — the second half was unguarded, and a
    // sentence claiming the category WAS finished passed the whole suite.
    const note = unreviewedRecordsNote(4)!;
    expect(note).not.toMatch(/missing|no data|not entered/i);
    expect(note).toContain('keyed in');
    expect(note).toContain('is not finished');
    expect(note).not.toMatch(/needs nothing|is finished and|nothing further/i);
  });

  it('counts a different thing from reviewNote and says so in its own words', () => {
    // Records here, invoices there. A reader who saw the same noun twice would
    // reasonably subtract one from the other; the units do not allow it.
    expect(unreviewedRecordsNote(2)).not.toContain('invoice');
    expect(reviewNote(2)).toContain('invoices');
  });
});

describe('reviewSentence — one unit per cell, never two', () => {
  it('speaks in invoices when months are waiting', () => {
    expect(reviewSentence({ awaitingReviewSlots: 3, awaitingReviewRecords: 4 })).toContain(
      '3 invoices are keyed in',
    );
  });

  it('falls back to entries when no month is waiting but a record is', () => {
    // The case the slot count cannot see: every month closed AND accepted,
    // with a whole-company record behind them still unreviewed. Without this
    // arm the cell is amber and nothing on screen accounts for it.
    expect(reviewSentence({ awaitingReviewSlots: 0, awaitingReviewRecords: 1 })).toContain(
      '1 entry is keyed in',
    );
  });

  it('speaks in entries for a cell that has no denominator at all', () => {
    expect(reviewSentence({ awaitingReviewRecords: 2 })).toContain('2 entries are keyed in');
  });

  it('says nothing when nothing is waiting', () => {
    expect(reviewSentence({ awaitingReviewSlots: 0, awaitingReviewRecords: 0 })).toBeNull();
    expect(reviewSentence({ awaitingReviewRecords: 0 })).toBeNull();
  });

  it('never emits both units at once', () => {
    // Records and slots count different things. A cell printing "3 invoices are
    // keyed in…" beside a record count invites a reader to subtract one from
    // the other and find a discrepancy that is not there.
    const s = reviewSentence({ awaitingReviewSlots: 3, awaitingReviewRecords: 4 })!;
    expect(s).not.toContain('4');
    expect(s).not.toContain('entries');
  });
});

describe('reviewBadge — the same choice, compressed', () => {
  it('carries its unit, in both arms', () => {
    // "1 awaiting review" beside a face reading "3/24" reads as one of those
    // invoices. The unit is the whole point of the word.
    expect(reviewBadge({ awaitingReviewSlots: 1, awaitingReviewRecords: 9 })).toBe(
      '1 invoice awaiting review',
    );
    expect(reviewBadge({ awaitingReviewSlots: 2, awaitingReviewRecords: 9 })).toBe(
      '2 invoices awaiting review',
    );
    expect(reviewBadge({ awaitingReviewRecords: 1 })).toBe('1 entry awaiting review');
    expect(reviewBadge({ awaitingReviewRecords: 3 })).toBe('3 entries awaiting review');
  });

  it('agrees with reviewSentence about which unit this cell speaks', () => {
    // They are rendered together — the badge in the accessible name, the
    // sentence in the tooltip. Disagreeing told a screen-reader user a
    // different number from the one on screen, in a different unit.
    const input = { awaitingReviewSlots: 3, awaitingReviewRecords: 4 };
    expect(reviewBadge(input)).toContain('invoice');
    expect(reviewSentence(input)).toContain('invoice');
    const records = { awaitingReviewSlots: 0, awaitingReviewRecords: 4 };
    expect(reviewBadge(records)).toContain('entries');
    expect(reviewSentence(records)).toContain('entries');
  });

  it('says nothing when nothing is waiting', () => {
    expect(reviewBadge({ awaitingReviewSlots: 0, awaitingReviewRecords: 0 })).toBeNull();
  });
});

describe('in Turkish (LP4-04 slice 2)', () => {
  const tr = () => cc('tr');
  it('lists duplicated months by their Turkish names, one and many worded apart', () => {
    expect(duplicateNoteIn(['January'], tr())).toMatch(/^Ocak hem bir konumda .* o ay /);
    expect(duplicateNoteIn(['January', 'February', 'March'], tr())).toMatch(/^Ocak, Şubat ve Mart hem .* bu aylar /);
    expect(duplicateNote(['January'])).toMatch(/^January is recorded .*that month is/);
    expect(duplicateNote(['January', 'March'])).toMatch(/^January and March are recorded .*those months are/);
  });

  it('a missing year reads as the reported year, never "null"', () => {
    const coverage = { unattributedRecords: 0, outOfScopeRecords: 2, nonMonthlyRecords: 0, missingEvidenceRecords: 0 } as never;
    expect(shortfallReasonsIn(coverage, null, tr())[0]).toContain('raporlanan yılın sonunda');
    expect(shortfallReasons(coverage, null)[0]).toContain('at the end of the reported year');
  });

  it('groups counts the Turkish way', () => {
    expect(reviewBadgeIn({ awaitingReviewSlots: 1200, awaitingReviewRecords: 0 }, tr())).toBe('1.200 fatura inceleme bekliyor');
    expect(reviewBadge({ awaitingReviewSlots: 1, awaitingReviewRecords: 0 })).toBe('1 invoice awaiting review');
  });
});
