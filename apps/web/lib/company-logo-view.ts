/** The file chooser's filter: the two types the API takes (it judges the bytes itself). */
export const LOGO_ACCEPT = 'image/png,image/jpeg';

/**
 * What stands in for a company without a logo (Phase 3, Bug Report v5 item
 * 08): the initial of its short name — or of its legal name when it has no
 * short name — upper-cased in Turkish so "ı" and "i" read as I and İ.
 */
export function companyInitials(shortName: string | null | undefined, legalName: string): string {
  const name = (shortName?.trim() || legalName.trim());
  const first = [...name][0];
  return first ? first.toLocaleUpperCase('tr') : '?';
}
