import { describe, expect, it } from 'vitest';
import { readQuantity } from './quantity';

/** The litres reader the invoice reader uses, kept from the retired fuel file reader (phase3 task 9.8). */
describe('readQuantity', () => {
  const text = (value: string) => readQuantity({ column: 0, kind: 'text', value });
  const number = (value: string) => readQuantity({ column: 0, kind: 'number', value });

  it.each([
    ['1.168,00', '1168.00'],
    ['31,86', '31.86'],
    ['1168', '1168'],
    ['12.345.678,5', '12345678.5'],
  ])('reads the Turkish text %s as %s', (value, expected) => {
    expect(text(value)).toBe(expected);
  });

  it('reads a numeric cell by its number, at the precision Excel shows', () => {
    expect(number('31.86')).toBe('31.86');
    expect(number(String(3 * 1.1))).toBe('3.3');
    expect(number('1e21')).toBe('1000000000000000000000');
  });

  it.each(['1168.5', '0', '0,00', '-5', 'abc', '', '1,2,3'])('refuses the text %j', (value) => {
    expect(text(value)).toBeNull();
  });

  it('refuses a missing cell, a zero, a negative number and a date', () => {
    expect(readQuantity(undefined)).toBeNull();
    expect(number('0')).toBeNull();
    expect(number('-2')).toBeNull();
    expect(readQuantity({ column: 0, kind: 'date', value: '2025-03-01T00:00:00.000Z' })).toBeNull();
  });
});
