import { describe, expect, it } from 'vitest';
import { entryNodes, historyNodeLabel, isRetired } from './retired-nodes';
import { mappingEntityOptions } from './bulk-mappings-view';
import { closureLabel } from './location-closure';
import { MESSAGES } from '@/messages';

/**
 * Retired nodes (phase3-round2 PR2, spec `organisation-hierarchy` "Retire with
 * history"): future entry omits the node; history and reports keep it,
 * marked inactive.
 */

const RETIRED = '2026-12-01T00:00:00.000Z';
const node = (id: string, retiredAt: string | null = null) => ({ id, retiredAt });

describe('a retired node', () => {
  it('is one with a retirement time; an older answer without the field reads as active', () => {
    expect(isRetired(node('a', RETIRED))).toBe(true);
    expect(isRetired(node('a'))).toBe(false);
    expect(isRetired({})).toBe(false);
  });
});

describe('the pickers for new entry', () => {
  const nodes = [node('active-1'), node('retired', RETIRED), node('active-2')];

  it('drop a retired company or location, in the order given', () => {
    expect(entryNodes(nodes).map((n) => n.id)).toEqual(['active-1', 'active-2']);
  });

  it('keep the node an opened record stands on, so its picker is not blank', () => {
    expect(entryNodes(nodes, 'retired').map((n) => n.id)).toEqual(['active-1', 'retired', 'active-2']);
  });

  it('a kept id that is active changes nothing; no keep keeps nothing retired', () => {
    expect(entryNodes(nodes, 'active-1').map((n) => n.id)).toEqual(['active-1', 'active-2']);
    expect(entryNodes(nodes, null).some((n) => n.id === 'retired')).toBe(false);
  });

  it('a saved choice cannot be corrected to a retired company or location', () => {
    const companies = [
      { id: 'A', legalName: 'Alpha', tradingName: null, retiredAt: null },
      { id: 'B', legalName: 'Beta', tradingName: null, retiredAt: RETIRED },
    ];
    const locations = [
      { id: 'A1', subsidiaryId: 'A', name: 'Depot', retiredAt: null },
      { id: 'A2', subsidiaryId: 'A', name: 'Old yard', retiredAt: RETIRED },
      { id: 'B1', subsidiaryId: 'B', name: 'Beta depot', retiredAt: null },
    ];
    const options = mappingEntityOptions(companies, locations, null, 'Mobile Combustion');
    expect(options.map((o) => o.key)).toEqual(['A', 'A1']);
  });
});

describe('the history and report filters', () => {
  it('keep a retired company, its name marked inactive in the reader’s language', () => {
    expect(historyNodeLabel('Beta', node('B', RETIRED), MESSAGES.en.common.inactive)).toBe('Beta (inactive)');
    expect(historyNodeLabel('Beta', node('B', RETIRED), MESSAGES.tr.common.inactive)).toBe('Beta (pasif)');
    expect(historyNodeLabel('Alpha', node('A'), MESSAGES.en.common.inactive)).toBe('Alpha');
  });
});

it('keeps operational closure labels separate from inactive history labels', () => {
  expect(closureLabel(MESSAGES.tr.subsidiaries.closure.closed, '2026-03', 'tr')).toBe('Kapandı · Mart 2026');
  expect(closureLabel(MESSAGES.en.subsidiaries.closure.closed, null, 'en')).toBe('Closed');
});
