import {
  selectableReportingYears, declarationSelection, type BoundaryDeclarationDTO,
  type Locale,
  type NetworkGasCompositionsDTO,
  type PutNetworkGasCompositionInput,
} from "@/lib/types";
import { formatNumber, parseLocaleDecimal } from "@/lib/i18n/number";

/**
 * The company page's gas composition card (calc-engine-v2-1-conformance;
 * specification v2.1 §2.4), without React: one row per year the product
 * offers — and any further year the company holds — with the company's own
 * values or, for a year without them, the factor release's default beside it.
 */
export interface GasCompositionRow {
  year: number;
  own: { densityKgPerSm3: number; methaneShare: number } | null;
  /** The live release's default for the year; null where none carries one. */
  fallback: { densityKgPerSm3: number; methaneShare: number } | null;
}

export function gasCompositionRows(dto: NetworkGasCompositionsDTO, today: Date = new Date()): GasCompositionRow[] {
  const years = new Set<number>(selectableReportingYears(undefined, today));
  for (const c of dto.compositions) years.add(c.reportingYear);
  return [...years]
    .sort((a, b) => b - a)
    .map((year) => {
      const own = dto.compositions.find((c) => c.reportingYear === year);
      const fallback = dto.defaults.find((d) => d.reportingYear === year);
      return {
        year,
        own: own ? { densityKgPerSm3: own.densityKgPerSm3, methaneShare: own.methaneShare } : null,
        fallback: fallback ? { densityKgPerSm3: fallback.densityKgPerSm3, methaneShare: fallback.methaneShare } : null,
      };
    });
}

export type GasCompositionIssue = "density_invalid" | "share_invalid";

/**
 * Reads the two typed values in the reader's locale. The bounds are the
 * API's: a density above zero, a methane share above zero and at most 1 (a
 * share typed as 92 is refused, never read as 0.92).
 */
export function readGasComposition(
  density: string,
  share: string,
  locale: Locale,
): { ok: true; value: PutNetworkGasCompositionInput } | { ok: false; issue: GasCompositionIssue } {
  const d = parseLocaleDecimal(density, locale);
  if (!d.ok || !(d.value > 0)) return { ok: false, issue: "density_invalid" };
  const s = parseLocaleDecimal(share, locale);
  if (!s.ok || !(s.value > 0) || s.value > 1) return { ok: false, issue: "share_invalid" };
  return { ok: true, value: { densityKgPerSm3: d.value, methaneShare: s.value } };
}

/** The words of a scaled leakage figure's composition row: the company's values and the volume's multiplier. */
export function gasCompositionWords(
  scaling: { densityKgPerSm3: number; methaneShare: number; ratio: number },
  locale: Locale,
): { density: string; share: string; ratio: string } {
  return {
    density: formatNumber(scaling.densityKgPerSm3, locale, { maximumSignificantDigits: 15 }),
    share: formatNumber(scaling.methaneShare, locale, { maximumSignificantDigits: 15 }),
    ratio: formatNumber(scaling.ratio, locale, { maximumSignificantDigits: 6 }),
  };
}

export function editableLeakageDeclaration(declaration: BoundaryDeclarationDTO | null, company: string, year: number): boolean {
  return declaration?.reportingYear === year &&
    !declaration.closures.some(row => !row.reopened && (row.scope === "organisation" || row.subsidiaryId === company)) &&
    declarationSelection(declaration, company, "Fugitive Gas") === "included";
}
