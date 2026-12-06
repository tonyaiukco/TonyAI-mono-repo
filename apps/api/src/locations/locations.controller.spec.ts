import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { LocationsController, parseIncludeRetired } from './locations.controller';
import type { LocationsService } from './locations.service';
import { makeStandardUser } from '../../test/helpers';

describe('GET /locations — includeRetired (phase3-round2 PR2)', () => {
  it('absent reads as entry: retired facilities omitted', () => {
    expect(parseIncludeRetired(undefined)).toBe(false);
  });

  it('"true" asks for history', () => {
    expect(parseIncludeRetired('true')).toBe(true);
  });

  it.each(['false', '1', 'TRUE', '', 'yes'])('any other value (%j) is refused, never read as either', (value) => {
    expect(() => parseIncludeRetired(value)).toThrow(BadRequestException);
    try {
      parseIncludeRetired(value);
    } catch (e) {
      expect((e as BadRequestException).getResponse()).toMatchObject({ code: 'validation_failed' });
    }
  });

  it('a repeated parameter (an array) is refused', () => {
    expect(() => parseIncludeRetired(['true', 'true'] as unknown as string)).toThrow(BadRequestException);
  });

  it('the controller passes the reading to the service with the company filter', async () => {
    const list = vi.fn(async () => []);
    const controller = new LocationsController({ list } as unknown as LocationsService);
    const user = makeStandardUser();
    await controller.list(user, 'sub-1');
    await controller.list(user, undefined, 'true');
    expect(list.mock.calls).toEqual([
      [user, 'sub-1', { includeRetired: false }],
      [user, undefined, { includeRetired: true }],
    ]);
  });
});
