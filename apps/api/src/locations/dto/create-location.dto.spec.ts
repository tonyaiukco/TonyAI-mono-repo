import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { CreateLocationDto } from './create-location.dto';
import { UpdateLocationDto } from './update-location.dto';

const create = (body: Record<string, unknown>) =>
  validateSync(plainToInstance(CreateLocationDto, { subsidiaryId: 'sub-1', name: 'Merkez Ofis', ...body }));
const update = (body: Record<string, unknown>) => validateSync(plainToInstance(UpdateLocationDto, body));

describe('a new facility states a type; its geography and city are optional (Phase 3, Bug Report v5 item 09)', () => {
  it('refuses a new facility with no type, naming the field', () => {
    const errors = create({});
    expect(errors.map((e) => e.property)).toEqual(['locationType']);
  });

  it('takes each offered type, with no geography and an optional city', () => {
    for (const locationType of ['office', 'retail_shop', 'plant', 'factory', 'warehouse', 'refinery', 'mall', 'building', 'station', 'other']) {
      expect(create({ locationType }), locationType).toHaveLength(0);
    }
    expect(create({ locationType: 'office', city: 'Çankırı' })).toHaveLength(0);
  });

  it('never offers the two earlier types to a new facility or an edit', () => {
    for (const locationType of ['apartment', 'rms_station', 'tower']) {
      expect(create({ locationType }), locationType).not.toHaveLength(0);
      expect(update({ locationType }), locationType).not.toHaveLength(0);
    }
  });

  it('saves a stored facility without a type: an edit need not name one', () => {
    expect(update({ name: 'Renamed' })).toHaveLength(0);
    expect(update({ city: '' })).toHaveLength(0);
  });

  it('still refuses a geography the contract does not know', () => {
    expect(create({ locationType: 'office', geographyCode: 'XX' })).not.toHaveLength(0);
  });
});
