// calc-engine-v2-1-conformance, task 1.4 (design decision 2): the IPCC erratum
// of the TR factor package, from the reviewer's calculation specification v2.1
// (TONY-CALC-ENGINE-SPEC-V2.1, 26 November 2026), the source these
// rows cite (owner, 2026-11-29). The document left the repository on 2026-12-25
// (D-20261225-10); docs/README.md, "Removed documents", says what holds it now.
//
// It supersedes the TR package's IPCC release (edition
// TONYAI-EF-TR-UK-2026.11-AR6-SEALED, ordinal 1) and is IPCC ordinal 4: the
// MGO edition is 2 and the fire suppression edition 3. The ETKB release of the
// same edition is not superseded: the specification changes no grid factor.
//
// Built from the superseded build's own release, so every row the
// specification leaves alone is that release's row, citation and all. Only
// these change (§1 row 5, §2.5 D):
//   - R-410A 2,255.5 (was 2,256) and SF6 24,300 (was 25,200);
//   - R-600a 3.0, R-123 77.0 and R-1234yf 1.0 are added; the document writes
//     the last as `R-134yf`, read as the catalogue's R-1234yf (design
//     decision 1), and the row quotes the document's spelling;
//   - the default network gas composition, 0.7409 kg/Sm3 and 0.92 (§1 row 4,
//     §2.4), joins the parameters, so a company with no composition of its own
//     is priced with these, and the leakage factor (unchanged) is checked
//     against them by the import validator.
//
//   pnpm --filter @tonyai/db factor-releases:tr-v2-1   # rewrite the JSON file
// (tsx, which reads @tonyai/shared-types from source). The spec compares it.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { factorUnitFor } from '@tonyai/shared-types';
import { buildTrReleases, EDITION as SUPERSEDED_EDITION } from '../tr-2026-11/build.mjs';

export const EDITION = 'TONYAI-EF-TR-2026.11-AR6-V2.1';
export { SUPERSEDED_EDITION };
/** The specification's date (its `publishedAt`). */
const SPECIFIED_ON = '2026-11-26';
/** The owner's direction to follow the v4 documents and specification v2.1 (Decisions log). */
const REVIEWED_ON = '2026-11-29';
const REVIEWED_BY = 'TonyAI Sustainability Team';
const YEARS = [2024, 2025, 2026];

/** Stored in sealed rows, so it stays as written although the file is gone. */
export const SPEC_PATH = 'docs/uat/v4/tonyai_hesaplama_motoru_sapma_analizi_ve_kesin_spesifikasyon_v2_1.md';
export const SPEC = `specification TONY-CALC-ENGINE-SPEC-V2.1 (${SPEC_PATH})`;

/** §1 row 5 and §2.5 D: the corrected values, and what they correct. */
export const CORRECTED = [
  { type: 'R-410A', gwp: 2255.5, was: 2256, label: 'R-410A' },
  { type: 'SF6', gwp: 24300, was: 25200, label: 'SF6' },
];

/** §1 row 5 and §2.5 D: the gases the reference inventory prices that the package did not list. */
export const ADDED = [
  { type: 'R-1234yf', gwp: 1.0, label: 'R-1234yf', written: 'R-134yf' },
  { type: 'R-600a', gwp: 3.0, label: 'R-600a (isobutane)', written: 'R-600A' },
  { type: 'R-123', gwp: 77.0, label: 'R-123 (HCFC-123)', written: 'R-123' },
];

/** §1 row 4 and §2.4: the default profile, one company's values in the earlier package. */
export const DEFAULT_COMPOSITION = { density: 0.7409, methaneShare: 0.92 };

const fmt = (n) => String(n);

function correctedRow(row, gas) {
  return {
    ...row,
    factorValue: gas.gwp,
    methodology: `AR6 100-year GWP of ${gas.label}: ${fmt(gas.gwp)} kgCO2e per kg released (corrects the TR package's ${fmt(gas.was)}); the capacity method prices the released mass (D7)`,
    source: `IPCC AR6 WGI Table 7.15, via ${SPEC} §1 row 5 and §2.5 D`,
  };
}

function addedRows(gas) {
  const spelling = gas.written === gas.type ? '' : `, written there as \`${gas.written}\``;
  const reading = gas.written === gas.type ? '' : ` The document writes \`${gas.written}\`; it is loaded as ${gas.type}, the catalogue's gas (calc-engine-v2-1-conformance design decision 1).`;
  return YEARS.map((year) => ({
    category: 'Refrigerants', activityType: gas.type, gas: 'CO2e', gasCoverage: 'all_ghg', geographyCode: 'TR',
    reportingYear: year, dataYear: year, scope: 1, factorValue: gas.gwp, factorUnit: factorUnitFor('kg'), normalizedUnit: 'kg',
    calorificBasis: 'not_applicable', scope2Method: 'not_applicable',
    methodology: `AR6 100-year GWP of ${gas.label}: ${fmt(gas.gwp)} kgCO2e per kg released, as the specification states it; the capacity method prices the released mass (D7).${reading}`,
    source: `IPCC AR6 as ${SPEC} §1 row 5 and §2.5 D give it${spelling}`,
  }));
}

function ipccErratum() {
  const superseded = buildTrReleases().ipcc;
  const corrected = new Map(CORRECTED.map((gas) => [gas.type, gas]));

  const factors = [];
  for (const row of superseded.factors) {
    const gas = row.category === 'Refrigerants' ? corrected.get(row.activityType) : undefined;
    factors.push(gas ? correctedRow(row, gas) : { ...row });
  }
  for (const gas of ADDED) factors.push(...addedRows(gas));

  const compositionSource = `${SPEC} §1 row 4 and §2.4 (the default profile)`;
  const parameters = [
    ...superseded.parameters.map((p) => ({ ...p })),
    {
      key: 'network_gas_density', subject: null, value: DEFAULT_COMPOSITION.density, unit: 'kg/Sm3', isDefault: true,
      source: compositionSource,
      methodology: 'Default density of network gas, for a company with no composition of its own for the record\'s year; a super_admin sets a company\'s own (§2.4). The leakage factor is 273/288 × this × the methane share × 29.8',
    },
    {
      key: 'network_gas_methane_share', subject: null, value: DEFAULT_COMPOSITION.methaneShare, unit: 'fraction', isDefault: true,
      source: compositionSource,
      methodology: 'Default methane share of network gas, as a fraction, for a company with no composition of its own for the record\'s year; a super_admin sets a company\'s own (§2.4)',
    },
  ];

  return {
    release: {
      ...superseded.release,
      title: 'IPCC 2006 Guidelines for National Greenhouse Gas Inventories (Vol. 2 Energy, Vol. 3 Ch. 7) with AR6 GWPs, as sealed in the TonyAI TR factor package and corrected by specification TONY-CALC-ENGINE-SPEC-V2.1',
      edition: EDITION,
      ordinal: 4,
      publishedAt: SPECIFIED_ON,
      reviewedBy: REVIEWED_BY,
      reviewedAt: REVIEWED_ON,
      notes: `Erratum of ${SUPERSEDED_EDITION} (IPCC), which it supersedes. Built by packages/db/factor-releases/tr-2026-11-v2-1/build.mjs from that edition's own build and ${SPEC}, dated ${SPECIFIED_ON}: R-410A 2,255.5 (was 2,256) and SF6 24,300 (was 25,200); R-600a 3.0, R-123 77.0 and R-1234yf 1.0 (written there as R-134yf) added; the default network gas composition 0.7409 kg/Sm3 and 0.92 added as parameters. Every other row is the superseded edition's. publishedAt is the specification's date; reviewedAt the owner's direction to follow it (Decisions 2026-11-29). Open for the external reviewer: the gas values as the specification gives them.`,
    },
    factors,
    conversions: superseded.conversions.map((c) => ({ ...c })),
    parameters,
  };
}

export function buildTrErratum() {
  return ipccErratum();
}

const here = dirname(fileURLToPath(import.meta.url));
export const RELEASE_FILE = join(here, 'ipcc.json');

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  writeFileSync(RELEASE_FILE, `${JSON.stringify(buildTrErratum(), null, 2)}\n`);
  console.log(`wrote ${RELEASE_FILE}`);
}
