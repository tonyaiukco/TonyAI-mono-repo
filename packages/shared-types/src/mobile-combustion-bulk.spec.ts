import { describe, expect, it } from 'vitest';
import {
  BULK_NOT_FUEL,
  BULK_NOT_FUEL_WORDS,
  bulkProductKey,
  decideBulkUsage,
  isRoadPlate,
  normaliseBulkPlate,
  recogniseBulkFuel,
  sameBulkPlate,
  type BulkFuelAnswer,
} from './mobile-combustion-bulk';
import { MOBILE_COMBUSTION_BULK_FUELS } from './bulk-fields';
import type { FuelUsage } from './fuel';

describe('plates in one written form (item 14)', () => {
  it('"019AH457" is the same vehicle as "19 AH 457" (the leading zero of the province code)', () => {
    expect(normaliseBulkPlate('019AH457')).toBe('19AH457');
    expect(normaliseBulkPlate('19 AH 457')).toBe('19AH457');
    expect(sameBulkPlate('019AH457', '19 AH 457')).toBe(true);
  });

  it('ignores spaces, dashes, dots and case', () => {
    expect(sameBulkPlate('34-abc-123', '34 ABC 123')).toBe(true);
    expect(sameBulkPlate('34.ABC.123', '34abc123')).toBe(true);
    expect(sameBulkPlate('34 ABC–123', '34ABC123')).toBe(true);
    expect(normaliseBulkPlate('  06 abc 123 ')).toBe('06ABC123');
  });

  it('folds Turkish letters in a unit number', () => {
    expect(normaliseBulkPlate('DEPO-OTOMOTİV')).toBe('DEPOOTOMOTIV');
    expect(sameBulkPlate('depo otomotiv', 'DEPO-OTOMOTİV')).toBe(true);
  });

  it('keeps a unit number’s leading zeros, and tells different vehicles apart', () => {
    expect(normaliseBulkPlate('01006128')).toBe('01006128');
    expect(normaliseBulkPlate('006ABC123')).toBe('06ABC123');
    expect(normaliseBulkPlate('099AB123')).toBe('099AB123');
    expect(sameBulkPlate('34 ABC 123', '34 ABC 124')).toBe(false);
    expect(sameBulkPlate('', '')).toBe(false);
    expect(sameBulkPlate(' - ', '.')).toBe(false);
  });
});

describe('the road-plate test (item 14, usage)', () => {
  it('"34 ABC 123" and "06 ABC 123" are road plates: on-road without asking', () => {
    expect(isRoadPlate('34 ABC 123')).toBe(true);
    expect(isRoadPlate('06 ABC 123')).toBe(true);
    expect(isRoadPlate('019AH457')).toBe(true);
    expect(isRoadPlate('81 A 12345')).toBe(true);
    expect(decideBulkUsage('34 ABC 123')).toEqual({ outcome: 'settled', usage: 'on_road', source: 'road_plate' });
  });

  it('"01006128" and "FKN20087" are unit numbers, not road plates (T1)', () => {
    for (const unit of ['01006128', 'FKN20087', '01000316', 'DEPO-OTOMOTİV']) {
      expect(isRoadPlate(unit), unit).toBe(false);
      expect(decideBulkUsage(unit), unit).toEqual({ outcome: 'ask' });
    }
  });

  it('refuses a province code outside 01–81 and shapes no plate series has', () => {
    for (const value of ['00 ABC 123', '82 ABC 123', '99 AB 123', '34 ABCD 123', '34 ABC 1', '34 ABC 123456', '34 123']) {
      expect(isRoadPlate(value), value).toBe(false);
    }
  });

  it('takes a unit number’s saved usage, asked once and not again', () => {
    const saved = new Map<string, FuelUsage>([['01006128', 'off_road']]);
    const lookup = (unit: string) => saved.get(unit);
    expect(decideBulkUsage('01006128', { saved: lookup })).toEqual({ outcome: 'settled', usage: 'off_road', source: 'saved' });
    // Looked up by the normalised form.
    expect(decideBulkUsage(' 0100-6128 ', { saved: lookup })).toMatchObject({ usage: 'off_road' });
    expect(decideBulkUsage('01006129', { saved: lookup })).toEqual({ outcome: 'ask' });
  });

  it('ignores a saved usage the category does not take, and a road plate is never looked up', () => {
    expect(decideBulkUsage('FKN20087', { saved: () => 'stationary' })).toEqual({ outcome: 'ask' });
    let asked = false;
    decideBulkUsage('34 ABC 123', { saved: () => ((asked = true), 'off_road') });
    expect(asked).toBe(false);
  });

  it('a blank plate is missing ("Enter a plate or a unit number.")', () => {
    expect(decideBulkUsage('')).toEqual({ outcome: 'missing' });
    expect(decideBulkUsage('  ')).toEqual({ outcome: 'missing' });
    expect(decideBulkUsage(null)).toEqual({ outcome: 'missing' });
  });
});

describe('fuel recognition in order (item 14, fuel recognition)', () => {
  it('"Dizel Motor Yağı" is not fuel, although it names diesel', () => {
    expect(recogniseBulkFuel('Dizel Motor Yağı')).toEqual({ outcome: 'not_fuel', source: 'not_fuel_word' });
  });

  it('"AdBlue", "Motor Yağı" and every not-fuel word are not fuel (T7)', () => {
    for (const name of ['AdBlue', 'ADBLUE 10 LT', 'Ad-Blue', 'Motor Yağı', 'ÜRE', 'Oto Yıkama', 'MARKET', 'Antifriz', 'Cam Suyu', 'CAMSUYU']) {
      expect(recogniseBulkFuel(name), name).toEqual({ outcome: 'not_fuel', source: 'not_fuel_word' });
    }
    for (const word of BULK_NOT_FUEL_WORDS) expect(recogniseBulkFuel(word).outcome, word).toBe('not_fuel');
  });

  it('matches a not-fuel word at a word’s start only', () => {
    // "PURE" holds "ure" inside a word: not ÜRE.
    expect(recogniseBulkFuel('PURE DIESEL')).toEqual({ outcome: 'fuel', fuel: 'diesel', source: 'keyword' });
  });

  it('names a fuel by its words, case and Turkish letters aside', () => {
    expect(recogniseBulkFuel('KURŞUNSUZ BENZİN 95')).toEqual({ outcome: 'fuel', fuel: 'petrol', source: 'keyword' });
    expect(recogniseBulkFuel('kursunsuz benzin 95').outcome).toBe('fuel');
    for (const name of ['MOTORİN', 'Motorin', 'DİZEL', 'dızel', 'Diesel', 'EURODIESEL', 'V-Power Diesel']) {
      expect(recogniseBulkFuel(name), name).toEqual({ outcome: 'fuel', fuel: 'diesel', source: 'keyword' });
    }
    expect(recogniseBulkFuel('Benzin')).toMatchObject({ fuel: 'petrol' });
  });

  it('recognises LPG where the manual form offers it, and not otherwise', () => {
    expect(MOBILE_COMBUSTION_BULK_FUELS).toContain('lpg');
    expect(recogniseBulkFuel('LPG')).toEqual({ outcome: 'fuel', fuel: 'lpg', source: 'keyword' });
    expect(recogniseBulkFuel('Otogaz')).toEqual({ outcome: 'fuel', fuel: 'lpg', source: 'keyword' });
    expect(recogniseBulkFuel('LPG', { fuels: ['diesel', 'petrol'] })).toEqual({ outcome: 'ask' });
  });

  it('asks for a brand name alone, sold as petrol and as diesel', () => {
    for (const name of ['V-Power', 'Ultimate', 'Excellium', 'Shell FuelSave']) {
      expect(recogniseBulkFuel(name), name).toEqual({ outcome: 'ask' });
    }
  });

  it('asks rather than guess when a name holds two fuels’ words', () => {
    expect(recogniseBulkFuel('BENZİN / MOTORİN')).toEqual({ outcome: 'ask' });
  });

  it('takes a saved answer first, before the not-fuel words and the fuel words', () => {
    const saved = new Map<string, BulkFuelAnswer>([
      [bulkProductKey('V-Power'), 'diesel'],
      [bulkProductKey('Dizel Motor Yağı'), 'diesel'],
      [bulkProductKey('MOTORIN KATKI'), BULK_NOT_FUEL],
    ]);
    const lookup = (key: string) => saved.get(key);
    expect(recogniseBulkFuel('V-POWER', { saved: lookup })).toEqual({ outcome: 'fuel', fuel: 'diesel', source: 'saved' });
    expect(recogniseBulkFuel('Dizel Motor Yağı', { saved: lookup })).toEqual({ outcome: 'fuel', fuel: 'diesel', source: 'saved' });
    expect(recogniseBulkFuel('Motorin Katkı', { saved: lookup })).toEqual({ outcome: 'not_fuel', source: 'saved' });
  });

  it('ignores a saved fuel the category does not offer', () => {
    expect(recogniseBulkFuel('Ultimate', { saved: () => 'marine_gas_oil' })).toEqual({ outcome: 'ask' });
    expect(recogniseBulkFuel('LPG', { saved: () => 'lpg', fuels: ['diesel', 'petrol'] })).toEqual({ outcome: 'ask' });
  });

  it('keys a product name for its saved answer, case, Turkish letters, hyphens and spacing aside', () => {
    expect(bulkProductKey('  V-Power ')).toBe('vpower');
    expect(bulkProductKey('KURŞUNSUZ  BENZİN 95')).toBe(bulkProductKey('kursunsuz benzin 95'));
  });

  it('a blank product name is missing', () => {
    expect(recogniseBulkFuel('')).toEqual({ outcome: 'missing' });
    expect(recogniseBulkFuel(' - ')).toEqual({ outcome: 'missing' });
    expect(recogniseBulkFuel(undefined)).toEqual({ outcome: 'missing' });
  });
});
