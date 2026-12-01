/**
 * Company names compared for EQUALITY (Phase 3, Bug Report v5 items 06 and 13;
 * design D5). Two names are the same company name when they match after
 * folding away case, Turkish letter variants (ı/i, ş/s, ğ/g, ü/u, ö/o, ç/c),
 * spaces and punctuation, with the written forms of one company type made
 * equal: A.Ş. = AŞ = ANONİM ŞİRKETİ, LTD. ŞTİ. = LİMİTED ŞİRKETİ, and the
 * abbreviations SAN. = SANAYİ, TİC. = TİCARET, DAĞ. = DAĞITIM. A company type
 * is made equal, never removed: "Metal A.Ş." does not equal "Metal". The
 * duplicate check on company names and the bulk upload's name match use this
 * one rule, so the check is never finer than the match.
 */

/** Token sequences that spell one company-type form, replaced by one canonical token. */
const COMPANY_TYPE_FORMS: readonly (readonly [readonly string[], string])[] = [
  [['anonim', 'sirketi'], 'as'],
  [['a', 's'], 'as'],
  [['limited', 'sirketi'], 'ltdsti'],
  [['ltd', 'sti'], 'ltdsti'],
  [['san'], 'sanayi'],
  [['tic'], 'ticaret'],
  [['dag'], 'dagitim'],
];

/** Lowercase words: Turkish letters folded, Latin diacritics dropped,
 *  punctuation a word break. A letter, mark or digit of any other script is
 *  kept — a name written in another script is compared, never folded away,
 *  and a vowel sign that tells two names apart stays (reviews P2). */
function words(name: string): string[] {
  return name
    .normalize('NFD')
    // Latin diacritics only, after a Latin letter: ş, ğ, ü, ö, ç and İ fold to
    // their base letters; a mark that makes another script's letter (й, ё)
    // stays, recomposed (fourth review, P2).
    .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1')
    .normalize('NFC')
    .replace(/ı/g, 'i')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length > 0);
}

/**
 * The folded form of a company name: equal folded forms are the same company
 * name. Empty for a name with no letter or digit.
 */
export function foldCompanyName(name: string): string {
  const input = words(name);
  const out: string[] = [];
  for (let i = 0; i < input.length; ) {
    const form = COMPANY_TYPE_FORMS.find(([seq]) => seq.every((w, k) => input[i + k] === w));
    if (form) {
      out.push(form[1]);
      i += form[0].length;
    } else {
      out.push(input[i]!);
      i += 1;
    }
  }
  // A company type written without its space ("AnonimŞirketi") is one word
  // above: its spelling with the spaces folded away is made equal too (fifth
  // review, P2). Only the multi-word forms — an abbreviation (SAN., TİC.) can
  // sit inside another word, so it is matched as a word alone.
  let folded = out.join('');
  for (const [form, canonical] of MULTI_WORD_FORMS) folded = folded.split(form).join(canonical);
  return folded;
}

/** Each multi-word company-type form, spaces folded away, with its canonical token; longest first. */
const MULTI_WORD_FORMS: readonly (readonly [string, string])[] = COMPANY_TYPE_FORMS
  .filter(([seq]) => seq.length > 1)
  .map(([seq, canonical]) => [seq.join(''), canonical] as const)
  .filter(([joined, canonical]) => joined !== canonical)
  .sort((a, b) => b[0].length - a[0].length);

/** Whether two company names are the same name under `foldCompanyName`; a blank name equals nothing. */
export function sameCompanyName(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const fa = foldCompanyName(a);
  return fa.length > 0 && fa === foldCompanyName(b);
}
