import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { RecordsTable, type RecordsTableProps } from '@/components/data-entry/records-table';
import { recordWordsFor } from '@/lib/i18n/testing';
import type { ActivityRecordPageItemDTO, AuthUser, Category, Locale } from '@/lib/types';
import { categoryWithActivity } from '@/lib/vocabulary';
import { MESSAGES } from '@/messages';

/**
 * A saved record's category and activity type read the same in the Data Entry
 * records table as in Review. Each case's label is written out from the
 * catalogue here, not taken from a helper, and both sides are held to it: the
 * table, rendered for real (the row's open button and its selection checkbox
 * name the record), and `categoryWithActivity`, which the review queue and
 * sheet print (`app/review/page.tsx`; the e2e `review-shows-gas` spec reads
 * them on screen).
 */

const noop = () => {};

const AUTHOR = 'user-1';

/** A draft its author may send: every row of the table gets a checkbox. */
const row = (id: string, category: Category, activityType: string | null): ActivityRecordPageItemDTO => ({
  id,
  subsidiaryId: 'sub-1',
  locationId: null,
  reportingYear: 2026,
  reportingPeriod: 'monthly',
  periodValue: 'January',
  category,
  activityType,
  scope: 1,
  status: 'draft',
  activityValue: 100,
  activityUnit: 'litres',
  input: null,
  parameters: null,
  calculation: null as unknown as ActivityRecordPageItemDTO['calculation'],
  createdBy: AUTHOR,
  createdByName: 'Entry User',
  reportedBySubsidiaryId: 'sub-1',
  entryParty: 'company_user',
  reportedBySubsidiaryName: null,
  anomalyFlag: false,
  anomalyBaselinePriorCount: null,
  anomalyBaselineTCo2e: null,
  varianceReason: null,
  reviewedBy: null,
  reviewedByName: null,
  reviewedAt: null,
  reviewNote: null,
  submittedAt: null,
  submissionCount: 0,
  voidReason: null,
  voidedBy: null,
  voidedByName: null,
  voidedAt: null,
  importBatchId: null,
  fuelBatchId: null,
  evidenceCount: 1,
  generationFuelRecord: null,
  createdAt: '2026-02-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
  periodLocked: false,
});

const RECORDS = {
  legacyFuel: row('legacy-fuel', 'Fuel', 'unspecified'),
  legacyWaste: row('legacy-waste', 'Waste', 'unspecified'),
  listed: row('listed', 'Fuel', 'diesel'),
  unknown: row('unknown', 'Fuel', 'kerosene_2019'),
  listedElsewhere: row('listed-elsewhere', 'Refrigerants', 'diesel'),
  absent: row('absent', 'Fuel', null),
  empty: row('empty', 'Fuel', ''),
} satisfies Record<string, ActivityRecordPageItemDTO>;

/** The label each case must read, spelled from the catalogue. */
function expectedLabels(locale: Locale): Record<keyof typeof RECORDS, string> {
  const { categories, dataEntry } = MESSAGES[locale];
  const legacy = dataEntry.notSpecifiedLegacy;
  return {
    legacyFuel: `${categories.Fuel} (${legacy})`,
    legacyWaste: `${categories.Waste} (${legacy})`,
    listed: `${categories.Fuel} (${dataEntry.activityTypes.diesel})`,
    unknown: `${categories.Fuel} (kerosene_2019)`,
    // `diesel` is a fuel, not a refrigerant: in this category it is unfamiliar.
    listedElsewhere: `${categories.Refrigerants} (diesel)`,
    absent: categories.Fuel,
    empty: categories.Fuel,
  };
}

const author = {
  id: AUTHOR,
  email: 'entry@example.test',
  fullName: 'Entry User',
  role: 'standard_user',
  organisationId: 'org-1',
  accessibleSubsidiaryIds: ['sub-1'],
  memberships: [],
  selectedMembership: null,
  closedCategories: [],
  access: [],
  language: 'en',
} as unknown as AuthUser;

function renderTable(locale: Locale, records: ActivityRecordPageItemDTO[], user: AuthUser | null = null): string {
  const props: RecordsTableProps = {
    records,
    loading: false,
    total: records.length,
    hasMore: false,
    loadingMore: false,
    onLoadMore: noop,
    onOpen: noop,
    onEdit: noop,
    onRecall: noop,
    onCopy: noop,
    onOpenPackage: noop,
    user,
    onSubmitted: noop,
    onEvidenceAttached: noop,
    filter: { year: 'all', status: 'all', category: 'all' },
    onFilterChange: noop,
    yearOptions: [2026],
    narrowed: false,
  };
  return renderToStaticMarkup(
    createElement(IntlProvider, {
      locale,
      timeZone: 'UTC',
      messages: MESSAGES[locale],
      children: createElement(RecordsTable, props),
    }),
  );
}

const attribute = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** The record's name as the table builds it, around a category label. */
function recordName(locale: Locale, label: string): string {
  const words = recordWordsFor(locale);
  return `${words.period('January')} 2026 ${label}, ${MESSAGES[locale].dataEntry.wholeCompany}`;
}

const ariaLabel = (name: string) => `aria-label="${attribute(name)}"`;

describe.each<Locale>(['en', 'tr'])('a saved record reads the same in the records table and in Review (%s)', (locale) => {
  const words = recordWordsFor(locale);
  const expected = expectedLabels(locale);
  const select = MESSAGES[locale].dataEntry.submissions.checkboxSelect;

  // One record a table: a null and an empty activity expect the same name, so
  // in a shared table one row would vouch for the other.
  it.each(Object.keys(RECORDS) as (keyof typeof RECORDS)[])('%s', (name) => {
    const record = RECORDS[name];
    const markup = renderTable(locale, [record], author);
    const named = recordName(locale, expected[name]);

    expect(markup).toContain(ariaLabel(named));
    expect(markup).toContain(ariaLabel(select.replace('{record}', named)));
    expect(categoryWithActivity(words, record)).toBe(expected[name]);
  });
});

describe('the labels the specification names', () => {
  it('shows a legacy unspecified activity by the locale\'s legacy label, in any category, never the raw value', () => {
    const en = renderTable('en', [RECORDS.legacyFuel, RECORDS.legacyWaste]);
    expect(en).toContain(ariaLabel(recordName('en', 'Stationary combustion (Not specified (entered before fuels were tracked))')));
    expect(en).toContain(ariaLabel(recordName('en', 'Waste (Not specified (entered before fuels were tracked))')));
    expect(en).not.toContain('(unspecified)');

    const tr = renderTable('tr', [RECORDS.legacyFuel]);
    expect(tr).toContain(ariaLabel(recordName('tr', 'Sabit yanma (Belirtilmemiş (yakıt türleri izlenmeden önce girilmiş))')));
    expect(tr).not.toContain('(unspecified)');
  });

  it('shows no checkbox without a user who may send the drafts', () => {
    const markup = renderTable('en', [RECORDS.listed]);
    expect(markup).not.toContain(ariaLabel(`Select ${recordName('en', expectedLabels('en').listed)}`));
  });
});
