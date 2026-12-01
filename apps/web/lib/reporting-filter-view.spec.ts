import { describe, expect, it } from 'vitest';
import type { SubsidiaryDTO } from '@/lib/types';
import { reportingFilterOptions, reportingSelectionAvailable } from './reporting-filter-view';

/**
 * The reporting filter's companies on Emissions and Reports
 * (phase3-follow-ups-group-a, item 26; design D7): with a company selected,
 * that company alone, as the dashboard offers; at the root, every company
 * that holds records.
 */
const node = (id: string, nodeType: SubsidiaryDTO['nodeType'] = 'company', control: SubsidiaryDTO['control'] = 'controlled') =>
  ({ id, legalName: id.toUpperCase(), nodeType, control }) as SubsidiaryDTO;
const list = [node('root'), node('a'), node('b'), node('sector', 'sector_group'), node('assoc', 'company', 'associate')];

describe('reportingFilterOptions', () => {
  it('a selected company gives that company only', () => {
    expect(reportingFilterOptions(list, 'b').map((s) => s.id)).toEqual(['b']);
  });

  it('the root (no company viewed) gives every company that holds records', () => {
    expect(reportingFilterOptions(list, null).map((s) => s.id)).toEqual(['root', 'a', 'b']);
  });

  it('a selected company the list does not hold gives none, never another', () => {
    expect(reportingFilterOptions(list, 'gone')).toEqual([]);
  });
});

/**
 * Whether the reporting selection is one the filter offers (group B of the
 * phase3 follow-ups, item 28; design D5): the bar, the reports header and the
 * reports export read this one answer.
 */
describe('reportingSelectionAvailable', () => {
  const withB = reportingFilterOptions(list, 'b');
  const atRoot = reportingFilterOptions(list, null);

  it('a link naming a company outside the selected one is unavailable', () => {
    expect(reportingSelectionAvailable({ subsidiaryId: 'a' }, withB)).toBe(false);
  });

  it("a link naming a company outside the reader's access is unavailable, at the root too", () => {
    expect(reportingSelectionAvailable({ subsidiaryId: 'x' }, withB)).toBe(false);
    expect(reportingSelectionAvailable({ subsidiaryId: 'x' }, atRoot)).toBe(false);
  });

  it('a node that holds no record is unavailable even when listed', () => {
    expect(reportingSelectionAvailable({ subsidiaryId: 'sector' }, list)).toBe(false);
  });

  it('the selected company, or any reporting company at the root, is available', () => {
    expect(reportingSelectionAvailable({ subsidiaryId: 'b' }, withB)).toBe(true);
    expect(reportingSelectionAvailable({ subsidiaryId: 'a' }, atRoot)).toBe(true);
  });

  it('"all accessible subsidiaries" is always available', () => {
    expect(reportingSelectionAvailable({}, withB)).toBe(true);
    expect(reportingSelectionAvailable({}, null)).toBe(true);
  });

  it('a company selection is undecided (null) while the list loads', () => {
    expect(reportingSelectionAvailable({ subsidiaryId: 'b' }, null)).toBeNull();
  });
});
