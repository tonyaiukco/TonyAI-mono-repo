import { describe, expect, it } from 'vitest';
import { locationFormPayload } from './locations-view';

describe('the location form (Phase 3, Bug Report v5 item 09)', () => {
  it('a new location sends a name, its type and its city, and no geography (the company\'s)', () => {
    expect(locationFormPayload({ name: ' Merkez Ofis ', locationType: 'office', city: 'Çankırı' }, null).create).toEqual({
      name: 'Merkez Ofis', locationType: 'office', city: 'Çankırı',
    });
    expect(locationFormPayload({ name: 'Kızılay Mağaza', locationType: 'retail_shop', city: '  ' }, null).create).toEqual({
      name: 'Kızılay Mağaza', locationType: 'retail_shop', city: null,
    });
  });

  it('asks for a name, and for a type of a new location', () => {
    expect(locationFormPayload({ name: ' ', locationType: 'office', city: '' }, null).refusal).toBe('nameRequired');
    expect(locationFormPayload({ name: 'Depo', locationType: '', city: '' }, null).refusal).toBe('typeRequired');
    // An earlier type is not offered for a new location.
    expect(locationFormPayload({ name: 'Depo', locationType: 'apartment', city: '' }, null).refusal).toBe('typeRequired');
  });

  it('saves a stored location without a type without choosing one', () => {
    const payload = locationFormPayload({ name: 'Eski Tesis', locationType: '', city: '' }, { locationType: null });
    expect(payload.refusal).toBeUndefined();
    expect(payload.update).toEqual({ name: 'Eski Tesis', city: null });
  });

  it('keeps an earlier stored type unless another is chosen, and sends a changed type', () => {
    expect(locationFormPayload({ name: 'X', locationType: 'apartment', city: '' }, { locationType: 'apartment' }).update)
      .toEqual({ name: 'X', city: null });
    expect(locationFormPayload({ name: 'X', locationType: 'station', city: 'Ankara' }, { locationType: 'apartment' }).update)
      .toEqual({ name: 'X', city: 'Ankara', locationType: 'station' });
  });
});
