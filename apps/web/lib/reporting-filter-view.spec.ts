import { describe, expect, it } from 'vitest';
import type { SubsidiaryDTO } from '@/lib/types';
import { reportingFilterOptions } from './reporting-filter-view';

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
