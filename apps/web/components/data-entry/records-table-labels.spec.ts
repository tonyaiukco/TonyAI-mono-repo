import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { RecordsTable, type RecordsTableProps } from '@/components/data-entry/records-table';
import { recordWordsFor } from '@/lib/i18n/testing';
import type { ActivityRecordPageItemDTO, Category, Locale } from '@/lib/types';
import { categoryWithActivity } from '@/lib/vocabulary';
import { MESSAGES } from '@/messages';

/**
 * A saved record's category and activity type read the same in the Data Entry
 * records table as in Review, which labels a row with `categoryWithActivity`.
 * The table is rendered for real, so the row's accessible name (the label the
 * open button and the checkbox carry) is what is compared.
 */

const noop = () => {};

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
  createdBy: 'user-1',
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
  evidenceCount: 0,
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

function renderTable(locale: Locale, records: ActivityRecordPageItemDTO[]): string {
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
    user: null,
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

/** The row's accessible name as the table builds it, around a category label. */
function rowName(locale: Locale, category: string): string {
  const words = recordWordsFor(locale);
  const wholeCompany = MESSAGES[locale].dataEntry.wholeCompany;
  return `aria-label="${attribute(`${words.period('January')} 2026 ${category}, ${wholeCompany}`)}"`;
}

describe.each<Locale>(['en', 'tr'])('the records table labels a saved record as Review does (%s)', (locale) => {
  const words = recordWordsFor(locale);

  // One record a table: a null and an empty activity expect the same name, so
  // in a shared table one row would vouch for the other.
  it.each(Object.entries(RECORDS))('%s', (_name, record) => {
    expect(renderTable(locale, [record])).toContain(rowName(locale, categoryWithActivity(words, record)));
  });
});

describe('the labels the specification names', () => {
  it('shows a legacy unspecified activity by the locale\'s legacy label, in any category', () => {
    const en = renderTable('en', [RECORDS.legacyFuel, RECORDS.legacyWaste]);
    expect(en).toContain(rowName('en', 'Fuel (Not specified (entered before fuels were tracked))'));
    expect(en).toContain(rowName('en', 'Waste (Not specified (entered before fuels were tracked))'));
    expect(en).not.toContain('(unspecified)');

    const tr = renderTable('tr', [RECORDS.legacyFuel]);
    expect(tr).toContain(rowName('tr', 'Yakıt (Belirtilmemiş (yakıt türleri izlenmeden önce girilmiş))'));
    expect(tr).not.toContain('(unspecified)');
  });

  it('localises a listed activity, keeps an unfamiliar value as stored, and shows the category alone without one', () => {
    const tr = renderTable('tr', [RECORDS.listed, RECORDS.unknown, RECORDS.listedElsewhere, RECORDS.absent]);
    expect(tr).toContain(rowName('tr', `Yakıt (${MESSAGES.tr.dataEntry.activityTypes.diesel})`));
    expect(tr).toContain(rowName('tr', 'Yakıt (kerosene_2019)'));
    // `diesel` is a fuel, not a refrigerant: in this category it is unfamiliar.
    expect(tr).toContain(rowName('tr', `${MESSAGES.tr.categories.Refrigerants} (diesel)`));
    expect(tr).toContain(rowName('tr', 'Yakıt'));
  });
});
