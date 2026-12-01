import { formatNumber } from "@/lib/i18n/number";
import type { Locale } from "@/lib/types";

/**
 * A litres figure's decimal text in plain form: an exponent (`1e-7`) written
 * out, a sign never (litres are not negative). Null for anything else.
 */
export function plainLitres(litres: string): { integer: string; fraction: string } | null {
  const text = litres.trim();
  const plain = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (plain) return { integer: plain[1]!.replace(/^0+(?=\d)/, ""), fraction: (plain[2] ?? "").replace(/0+$/, "") };
  const exp = /^(\d+)(?:\.(\d+))?e([-+]?\d+)$/i.exec(text);
  if (!exp) return null;
  const digits = `${exp[1]}${exp[2] ?? ""}`;
  const point = exp[1]!.length + Number(exp[3]);
  if (!Number.isSafeInteger(point) || Math.abs(point) > 400) return null;
  const integer = point <= 0 ? "0" : point >= digits.length ? digits + "0".repeat(point - digits.length) : digits.slice(0, point);
  const fraction = point <= 0 ? "0".repeat(-point) + digits : point >= digits.length ? "" : digits.slice(point);
  return { integer: integer.replace(/^0+(?=\d)/, ""), fraction: fraction.replace(/0+$/, "") };
}

/**
 * Litres as the screens print them, from the decimal text and never through
 * a float: the integer part grouped as the locale groups it, every decimal
 * the figure holds after the locale's separator — 0.000000000000000000001 L is
 * shown, not 0 L. `formatInteger` groups a whole number; `decimalSeparator`
 * is the locale's.
 */
export function formatLitresText(litres: string, formatInteger: (value: bigint) => string, decimalSeparator: string): string {
  const parts = plainLitres(litres);
  if (!parts) return litres;
  // A BigInt, never a float: 9007199254740993 stays itself.
  const whole = formatInteger(BigInt(parts.integer));
  return parts.fraction ? `${whole}${decimalSeparator}${parts.fraction}` : whole;
}

/** Litres in the reader's locale (display only): the server's decimal, every digit it holds. */
export function formatLitres(litres: string, locale: Locale): string {
  const separator = formatNumber(1.5, locale, { minimumFractionDigits: 1 }).replace(/\d/g, "");
  return formatLitresText(litres, (value) => formatNumber(value, locale, { maximumFractionDigits: 0 }), separator);
}
