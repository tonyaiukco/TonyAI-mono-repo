/**
 * Mobile combustion's bulk rules (Phase 3, design D9 and D11; bug report v5
 * item 14): the plate or unit number in one written form, the road-plate test
 * that settles a row's usage, and the fixed order a product name becomes a
 * fuel in — a saved answer, then the not-fuel words, then the fuel words,
 * else asked. Pure functions; saved answers come in through an injected
 * lookup, so the rules never read storage.
 *
 * No runtime import from `./index`: `index.ts` re-exports this module.
 */
import { MOBILE_COMBUSTION_BULK_FUELS, MOBILE_COMBUSTION_BULK_USAGES } from './bulk-fields';
import { foldBulkText } from './bulk-reading';
import type { FuelUsage, ManualFuel } from './fuel';

// ── Plates and unit numbers ─────────────────────────────────────────────────

/** Spaces, dashes (any Unicode hyphen or dash, the minus sign) and dots: ignored in a plate. */
const PLATE_SEPARATORS = /[\s.\-‐-―−]+/gu;

/**
 * A Turkish road plate in its normalised form: a province code 01–81, one to
 * three letters, two to five digits (the envelope of the plate series "34 A
 * 1234" to "34 ABC 12"). Item 14's "province code + letters + digits".
 */
const ROAD_PLATE = /^(0[1-9]|[1-7]\d|8[01])([A-Z]{1,3})(\d{2,5})$/;

/**
 * A plate or unit number in its one written form (item 14; D11 stores this
 * form): spaces, dashes and dots removed, upper case with the Turkish letters
 * folded (ı/i/İ → I, ş → S, ğ → G, ü → U, ö → O, ç → C), and a leading zero
 * dropped from a three-digit province code when what remains is a road plate:
 * "019AH457" and "19 AH 457" are both "19AH457". Empty for a blank value.
 */
export function normaliseBulkPlate(raw: string): string {
  const compact = foldBulkText(raw).replace(PLATE_SEPARATORS, '').toUpperCase();
  if (/^0\d{2}[A-Z]/.test(compact) && ROAD_PLATE.test(compact.slice(1))) return compact.slice(1);
  return compact;
}

/** Whether two plates or unit numbers are the same vehicle or unit; a blank one equals nothing. */
export function sameBulkPlate(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normaliseBulkPlate(a);
  return na.length > 0 && na === normaliseBulkPlate(b);
}

/** Whether a value is a road plate (province code 01–81 + letters + digits); anything else is a unit number. */
export function isRoadPlate(raw: string): boolean {
  return ROAD_PLATE.test(normaliseBulkPlate(raw));
}

/** A row's usage: worked out from a road plate, taken from a saved answer for a unit number, or asked once per unit number. */
export type BulkUsageDecision =
  | { outcome: 'settled'; usage: FuelUsage; source: 'road_plate' | 'saved' }
  | { outcome: 'ask' }
  | { outcome: 'missing' };

/**
 * The usage of a plate or unit number (item 14, usage): a road plate is
 * on-road without asking; for a unit number, the answer saved for it (looked
 * up by its normalised form) when that is one of `usages` (default: the
 * definition's), else it is asked.
 * A blank value is `missing` (the "Enter a plate or a unit number." skip).
 */
export function decideBulkUsage(
  plate: string | null | undefined,
  options: {
    saved?: (normalisedUnit: string) => FuelUsage | null | undefined;
    usages?: readonly FuelUsage[];
  } = {},
): BulkUsageDecision {
  const normalised = typeof plate === 'string' ? normaliseBulkPlate(plate) : '';
  if (normalised.length === 0) return { outcome: 'missing' };
  if (ROAD_PLATE.test(normalised)) return { outcome: 'settled', usage: 'on_road', source: 'road_plate' };
  const saved = options.saved?.(normalised);
  const usages = options.usages ?? MOBILE_COMBUSTION_BULK_USAGES;
  if (saved !== null && saved !== undefined && usages.includes(saved)) return { outcome: 'settled', usage: saved, source: 'saved' };
  return { outcome: 'ask' };
}

// ── Product names ───────────────────────────────────────────────────────────

/** The answer that makes a product not fuel (EN "Not fuel"). */
export const BULK_NOT_FUEL = 'not_fuel' as const;
export type BulkFuelAnswer = ManualFuel | typeof BULK_NOT_FUEL;

/**
 * Words that make a product not fuel (item 14, step 2), checked BEFORE the
 * fuel words: "Dizel Motor Yağı" is motor oil. A word matches at the start of
 * a word of the name ("Yağı" is YAĞ), never inside one.
 */
export const BULK_NOT_FUEL_WORDS = Object.freeze(['ADBLUE', 'ÜRE', 'YAĞ', 'YIKAMA', 'MARKET', 'ANTİFRİZ', 'CAM SUYU'] as const);

/**
 * Words that name a fuel (item 14, step 3), anywhere in the name as the fuel
 * file rule always read them ("EURODIESEL" is diesel). LPG's apply only where
 * the manual form offers LPG for Mobile Combustion.
 */
export const BULK_FUEL_WORDS: Readonly<Record<'diesel' | 'petrol' | 'lpg', readonly string[]>> = Object.freeze({
  diesel: Object.freeze(['MOTORİN', 'DİZEL', 'DIESEL']),
  petrol: Object.freeze(['BENZİN', 'KURŞUNSUZ']),
  lpg: Object.freeze(['LPG', 'OTOGAZ']),
});

/**
 * A product name folded for matching and for a saved answer's key: case and
 * Turkish letters folded, a hyphen joining its halves ("Ad-Blue" is
 * "adblue"), any other punctuation a space, spaces made one.
 */
export function bulkProductKey(name: string): string {
  return foldBulkText(name)
    .replace(/[-‐-―]+/gu, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

const wordKey = (word: string): string => bulkProductKey(word);

/** At the start of a word of the name, the word's own spaces optional ("CAMSUYU" is CAM SUYU). */
const startsAWord = (name: string, word: string): boolean => {
  const padded = ` ${name}`;
  return padded.includes(` ${word}`) || padded.includes(` ${word.replace(/ /g, '')}`);
};

export type BulkFuelRecognition =
  | { outcome: 'fuel'; fuel: ManualFuel; source: 'saved' | 'keyword' }
  | { outcome: 'not_fuel'; source: 'saved' | 'not_fuel_word' }
  | { outcome: 'ask' }
  | { outcome: 'missing' };

/**
 * A product name settled in item 14's order: (1) the answer saved for it,
 * when it is one of `fuels` or not fuel; (2) a not-fuel word → not fuel; (3)
 * fuel words of exactly one fuel of `fuels` → that fuel; (4) otherwise asked
 * once, with the fuel list and "Not fuel" — a brand alone (V-Power,
 * Ultimate, Excellium), or words of two fuels, is never guessed. Case and
 * Turkish letters aside. `fuels` defaults to the definition's allowed fuels,
 * so LPG is recognised exactly when the manual form offers it.
 */
export function recogniseBulkFuel(
  name: string | null | undefined,
  options: {
    saved?: (productKey: string) => BulkFuelAnswer | null | undefined;
    fuels?: readonly ManualFuel[];
  } = {},
): BulkFuelRecognition {
  const key = typeof name === 'string' ? bulkProductKey(name) : '';
  if (key.length === 0) return { outcome: 'missing' };
  const fuels = options.fuels ?? MOBILE_COMBUSTION_BULK_FUELS;

  const saved = options.saved?.(key);
  if (saved === BULK_NOT_FUEL) return { outcome: 'not_fuel', source: 'saved' };
  if (saved !== null && saved !== undefined && fuels.includes(saved)) return { outcome: 'fuel', fuel: saved, source: 'saved' };

  if (BULK_NOT_FUEL_WORDS.some((word) => startsAWord(key, wordKey(word)))) {
    return { outcome: 'not_fuel', source: 'not_fuel_word' };
  }

  const named = (Object.keys(BULK_FUEL_WORDS) as (keyof typeof BULK_FUEL_WORDS)[]).filter(
    (fuel) => fuels.includes(fuel) && BULK_FUEL_WORDS[fuel].some((word) => key.includes(wordKey(word))),
  );
  if (named.length === 1) return { outcome: 'fuel', fuel: named[0]!, source: 'keyword' };
  return { outcome: 'ask' };
}
