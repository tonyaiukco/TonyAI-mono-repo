import type { SheetCell } from '../bulk-upload/xlsx-reader';

/**
 * A quantity of litres read from one cell or one printed word (inc28-fuel-bulk
 * D4): a numeric cell by its number, a text in Turkish format only. Kept from
 * the retired fuel file reader (phase3 task 9.8) for the invoice reader
 * (`read-invoices.ts`), which reads the litres an invoice prints with it.
 */

/** `[-]digits[.digits]e[±]digits`, as `String(number)` writes a very large or small one. */
const EXPONENT = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i;
const PLAIN = /^(-?)(\d+)(?:\.(\d+))?$/;
/** Turkish format: a dot grouping thousands (optional) and a comma before the decimals. */
const TURKISH = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/;

/** `[sign, integer digits, fraction digits]` of a number written in plain decimals. */
type Digits = { negative: boolean; integer: string; fraction: string };

function plainDigits(text: string): Digits | null {
  const plain = PLAIN.exec(text);
  if (plain) return { negative: plain[1] === '-', integer: plain[2]!, fraction: plain[3] ?? '' };
  const exponent = EXPONENT.exec(text);
  if (!exponent) return null;
  const digits = `${exponent[2]}${exponent[3] ?? ''}`;
  const point = exponent[2]!.length + Number(exponent[4]);
  if (!Number.isSafeInteger(point) || Math.abs(point) > 400) return null;
  if (point <= 0) return { negative: exponent[1] === '-', integer: '0', fraction: '0'.repeat(-point) + digits };
  if (point >= digits.length) {
    return { negative: exponent[1] === '-', integer: digits + '0'.repeat(point - digits.length), fraction: '' };
  }
  return { negative: exponent[1] === '-', integer: digits.slice(0, point), fraction: digits.slice(point) };
}

function decimalText({ integer, fraction }: Digits): string {
  const whole = integer.replace(/^0+(?=\d)/, '');
  return fraction.length > 0 ? `${whole}.${fraction}` : whole;
}

/**
 * A quantity of litres, as decimal text with the precision the file gives
 * (`1.168,00` → `1168.00`), or null when the cell is not a positive number: a
 * numeric cell is its number; a text cell is Turkish format only, so `1168.5`
 * typed as text is refused rather than read as 11,685 or as 1,168.5. A date,
 * a boolean or an error is no quantity.
 */
export function readQuantity(cell: SheetCell | undefined): string | null {
  if (cell === undefined) return null;
  let digits: Digits | null = null;
  if (cell.kind === 'number') {
    // Excel's own precision: 15 significant digits. A formula's double noise
    // (3 × 1.1 = 3.3000000000000003) is the 3.3 Excel shows and a typed 3.3
    // is — so one transaction is one key, and nothing a user can type into a
    // cell is changed (QA review of the WP9 PR B fixes).
    const value = Number(cell.value);
    digits = Number.isFinite(value) ? plainDigits(String(Number(value.toPrecision(15)))) : null;
  } else if (cell.kind === 'text') {
    const turkish = TURKISH.exec(cell.value.trim());
    if (turkish) {
      digits = { negative: false, integer: turkish[1]!.replace(/\./g, ''), fraction: turkish[2] ?? '' };
    }
  }
  if (digits === null || digits.negative) return null;
  if (!/[1-9]/.test(digits.integer + digits.fraction)) return null;
  return decimalText(digits);
}
