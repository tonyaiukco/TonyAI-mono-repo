// calc-engine-v2-1-conformance, task 1.5 (design decision 2): the erratum of
// the fire suppression edition, from the reviewer's calculation specification
// v2.1 (TONY-CALC-ENGINE-SPEC-V2.1, 26 November 2026; see
// docs/README.md, "Removed documents").
//
// It supersedes the fire suppression edition (TONYAI-EF-TR-FIRE-2026.11-AR6,
// ordinal 3) and is IPCC ordinal 5, loaded after the TR package erratum
// (ordinal 4). Built from the superseded build's own release, so a row the
// specification leaves alone is that release's row, citation and all:
//   - SF6 24,300 (was 25,200), read from the TR package erratum so the two
//     editions hold one value (§1 row 5, §2.5 D);
//   - FK-5-1-12 (Novec 1230) 0.114 is added (§2.5 B 1, §2.5 D);
//   - the zero row keeps its value and key, and now cites the specification's
//     statement that dry powder, foam and water agents hold no greenhouse gas
//     (§2.5 B 3, §2.5 D);
//   - CO2 1, HFC-227ea 3,600 and the three device leak rates are unchanged.
//
//   pnpm --filter @tonyai/db factor-releases:tr-fire-v2-1   # rewrite the JSON file
// (tsx, which reads @tonyai/shared-types from source). The spec compares it.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFireRelease, EDITION as SUPERSEDED_EDITION, NO_GREENHOUSE_GAS } from '../tr-fire-2026-11/build.mjs';
import { buildTrErratum, SPEC } from '../tr-2026-11-v2-1/build.mjs';

export const EDITION = 'TONYAI-EF-TR-FIRE-2026.11-AR6-V2.1';
export { SUPERSEDED_EDITION };
const SPECIFIED_ON = '2026-11-26';
const REVIEWED_ON = '2026-11-29';
const REVIEWED_BY = 'TonyAI Sustainability Team';

/** The TR package erratum's SF6, so both editions hold one value. */
const trErratumGwp = (type) => {
  const row = buildTrErratum().factors.find((f) => f.category === 'Refrigerants' && f.activityType === type && f.gas === 'CO2e');
  if (!row) throw new Error(`the TR package erratum holds no ${type}`);
  return row.factorValue;
};

export const SF6 = { type: 'SF6', gwp: trErratumGwp('SF6'), was: 25200, label: 'SF6' };
export const NOVEC = { type: 'FK-5-1-12', gwp: 0.114, label: 'Novec 1230 (FK-5-1-12)' };

const fmt = (n) => String(n);

const ZERO_SOURCE = `${SPEC} §2.5 B 3 and §2.5 D: dry powder (ABC), foam (AFFF) and water extinguishers hold no greenhouse gas (GWP 0, outside the inventory). First set by the TonyAI owner's UAT round 4 decision (BUG-12).`;
const ZERO_METHODOLOGY =
  'Not a measured emission factor: the zero states that a dry powder, foam or water agent holds no greenhouse gas as its extinguishing agent, so any released mass of it is 0 kgCO2e, and it is never priced as a CO2 extinguisher (specification v2.1 §2.5 B 3). A CO2 propellant cartridge is a CO2 line of its own. It lets such a record be calculated, with its lines and evidence, rather than left without a figure. A missing factor is never read as zero.';

function ipccFireErratum() {
  const superseded = buildFireRelease();
  const factors = [];
  for (const row of superseded.factors) {
    if (row.activityType === SF6.type) {
      factors.push({
        ...row,
        factorValue: SF6.gwp,
        methodology: `AR6 100-year GWP of ${SF6.label}: ${fmt(SF6.gwp)} kgCO2e per kg released (corrects the TR package's ${fmt(SF6.was)}); the capacity method prices the released mass (D7)`,
        source: `IPCC AR6 WGI Table 7.15, via ${SPEC} §1 row 5 and §2.5 D`,
      });
    } else if (row.activityType === NO_GREENHOUSE_GAS) {
      factors.push({ ...row, methodology: ZERO_METHODOLOGY, source: ZERO_SOURCE });
    } else {
      factors.push({ ...row });
    }
    // Novec 1230 beside FM200, the other fixed-system gas (§2.5 B 1).
    if (row.activityType === 'HFC-227ea') {
      factors.push({
        ...row,
        activityType: NOVEC.type,
        factorValue: NOVEC.gwp,
        methodology: `AR6 100-year GWP of ${NOVEC.label}: ${fmt(NOVEC.gwp)} kgCO2e per kg released, as the specification states it; the capacity method prices the released mass (D7)`,
        source: `IPCC AR6 as ${SPEC} §2.5 B 1 and §2.5 D give it`,
      });
    }
  }

  return {
    release: {
      ...superseded.release,
      title: 'AR6 GWPs and device leak rates for fire suppression in Türkiye, as the TonyAI TR factor package (§4.6) seals them and specification TONY-CALC-ENGINE-SPEC-V2.1 corrects them; the zero for dry powder, foam and water states that specification\'s §2.5 B 3, not an IPCC value',
      edition: EDITION,
      ordinal: 5,
      publishedAt: SPECIFIED_ON,
      reviewedBy: REVIEWED_BY,
      reviewedAt: REVIEWED_ON,
      notes: `Erratum of ${SUPERSEDED_EDITION} (IPCC), which it supersedes. Built by packages/db/factor-releases/tr-fire-2026-11-v2-1/build.mjs from that edition's own build and ${SPEC}, dated ${SPECIFIED_ON}: SF6 24,300 (was 25,200), read from the TR package erratum TONYAI-EF-TR-2026.11-AR6-V2.1; FK-5-1-12 (Novec 1230) 0.114 added; the zero row cites §2.5 B 3 for dry powder, foam and water. CO2, FM200 (HFC-227ea) and the three device leak rates are the superseded edition's. publishedAt is the specification's date; reviewedAt the owner's direction to follow it (Decisions 2026-11-29). Open for the external reviewer: the gas values as the specification gives them, whether the 4% and 2% rates apply to CO2 equipment, and the zero.`,
    },
    factors,
    conversions: [],
    parameters: superseded.parameters.map((p) => ({ ...p })),
  };
}

export function buildFireErratum() {
  return ipccFireErratum();
}

const here = dirname(fileURLToPath(import.meta.url));
export const RELEASE_FILE = join(here, 'ipcc-fire.json');

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  writeFileSync(RELEASE_FILE, `${JSON.stringify(buildFireErratum(), null, 2)}\n`);
  console.log(`wrote ${RELEASE_FILE}`);
}
