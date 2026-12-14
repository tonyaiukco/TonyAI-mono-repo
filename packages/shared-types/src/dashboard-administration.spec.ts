import { expect, it } from 'vitest';
import {
  isOperatingMonth, ROLE_CAPABILITIES, type CompanyTreeNodeDTO, type LocationClosure,
  type LocationDTO, type RetireTreeNodeRequest,
} from './index';

it('requires an exact inclusive month, including both supported endpoints', () => {
  for (const valid of ['2000-01', '2026-03', '2100-12']) expect(isOperatingMonth(valid)).toBe(true);
  for (const invalid of [null, 202603, '1999-12', '2101-01', '2026-00', '2026-13', '2026-3', '2026-03-01',
    ' 2026-03', '2026-03\n']) expect(isOperatingMonth(invalid)).toBe(false);
});

it('keeps company retirement and legacy tree and location reads compatible', () => {
  const location: LocationDTO = { id: 's', name: 'Site', subsidiaryId: 'a', geographyCode: 'UK', address: null,
    authorizedPerson: null, locationType: null, city: null, retiredAt: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
  const node: CompanyTreeNodeDTO = { id: 's', kind: 'location', parentId: 'a', name: 'Site', nodeType: null,
    active: true, holdsRecords: false, actions: ['retire'] };
  const retire: RetireTreeNodeRequest = { target: { kind: 'company', id: 'a' } };
  expect([location.closure, node.closure, node.actions, Object.keys(retire)]).toEqual([undefined, undefined, ['retire'], ['target']]);
  const retired = { retiredAt: '2026-05-01T00:00:00Z', retiredBy: 'operator' };
  const states: LocationClosure[] = [
    { state: 'open', lastOperatingMonth: null, actions: ['close'], retiredAt: null, retiredBy: null },
    { state: 'confirmation_required', lastOperatingMonth: null, actions: ['confirm', 'reopen'], ...retired },
    { state: 'closed', lastOperatingMonth: '2026-03', actions: ['reopen'], ...retired },
  ];
  expect(states.map(state => state.lastOperatingMonth)).toEqual([null, null, '2026-03']);
  expect(ROLE_CAPABILITIES['tree.restructure']).toEqual(['masterkey']);
});

it('distinguishes absent, unset, excluded and selected Water outside the inventory', () => {
  const legacy = { subsidiaryId: 'a', locationId: null, firstMonth: 1, lastMonth: 12 };
  const entities: import('./index').BoundaryDeclarationDTO['entities'] = [
    legacy, ...[null, false, true].map(waterSelected => ({ ...legacy, waterSelected })),
  ];
  expect(entities.map(entity => entity.waterSelected)).toEqual([undefined, null, false, true]);
  const edit: import('./index').SetAnnualWaterRequest = { selected: false, expectedSelected: true };
  const response: import('./index').AnnualWaterResult = { reportingYear: 2026, subsidiaryId: 'a',
    status: 'confirmation_required', affectedRecords: 2, selected: false };
  expect(edit.expectedSelected).not.toBe(entities[2].waterSelected);
  expect(response.affectedRecords).toBe(2);
  expect(ROLE_CAPABILITIES['boundary.write_granted']).toEqual(['masterkey', 'super_admin']);
});
