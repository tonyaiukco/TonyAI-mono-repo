import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FactorReleaseImport } from '@tonyai/shared-types';
import { FactorReleaseLoader } from '../../src/factor-releases/factor-release-loader';
import { connectLoader } from './db';

const RELEASES = resolve(__dirname, '../../../../packages/db/factor-releases');
/**
 * In load order: a publisher's ordinals must rise, so the TR package's IPCC
 * release (ordinal 1) precedes the supplementary MGO edition (ordinal 2,
 * UAT2 BUG-R2-11) and the fire suppression edition (ordinal 3, UAT round 4
 * BUG-12), which neither supersede nor overlap it or each other. The two
 * errata of specification v2.1 follow (calc-engine-v2-1-conformance): the TR
 * package erratum (ordinal 4) supersedes the TR package's IPCC release, and
 * the fire suppression erratum (ordinal 5) the fire suppression edition. The
 * ETKB release and the MGO edition stay live.
 */
const FILES = {
  ipcc: 'tr-2026-11/ipcc.json',
  etkb: 'tr-2026-11/etkb.json',
  'ipcc-mgo': 'tr-mgo-2026-11/ipcc-mgo.json',
  'ipcc-fire': 'tr-fire-2026-11/ipcc-fire.json',
  'ipcc-v2-1': 'tr-2026-11-v2-1/ipcc.json',
  'ipcc-fire-v2-1': 'tr-fire-2026-11-v2-1/ipcc-fire.json',
} as const;
export type TrReleaseName = keyof typeof FILES;
export const LOAD_ORDER: readonly TrReleaseName[] = ['ipcc', 'etkb', 'ipcc-mgo', 'ipcc-fire', 'ipcc-v2-1', 'ipcc-fire-v2-1'];

/** The editions an erratum supersedes, and why: the operator's `--supersedes` and `--reason`. */
export const TR_ERRATA: Readonly<Partial<Record<TrReleaseName, { supersedes: string; reason: string }>>> = {
  'ipcc-v2-1': {
    supersedes: 'TONYAI-EF-TR-UK-2026.11-AR6-SEALED',
    reason:
      'Erratum: specification TONY-CALC-ENGINE-SPEC-V2.1 (R-410A 2,255.5, SF6 24,300; R-600a, R-123 and R-1234yf added; the default network gas composition)',
  },
  'ipcc-fire-v2-1': {
    supersedes: 'TONYAI-EF-TR-FIRE-2026.11-AR6',
    reason: 'Erratum: specification TONY-CALC-ENGINE-SPEC-V2.1 (SF6 24,300; FK-5-1-12 added; the zero row covers water)',
  },
};

export const readTrRelease = (name: TrReleaseName) =>
  JSON.parse(readFileSync(resolve(RELEASES, FILES[name]), 'utf8')) as FactorReleaseImport;
const OPERATOR = 'TonyAI Sustainability Team';

/**
 * The real TR releases, the MGO and fire suppression editions beside them and
 * the two errata of specification v2.1, loaded into the test database (owner
 * decision 2026-11-05, option A). An authoritative release cannot be deleted,
 * so a second run or a second spec finds them `already_loaded`, the loader's
 * no-op, and finds an edition an erratum superseded withdrawn: the loader never
 * loads a withdrawn edition again, so it is passed over.
 */
export async function loadTrReleases(): Promise<void> {
  const client = connectLoader();
  const loader = new FactorReleaseLoader(client, OPERATOR);
  try {
    for (const name of LOAD_ORDER) {
      const file = readTrRelease(name);
      const stored = await client.factorRelease.findFirst({
        where: { publisher: file.release.publisher, edition: file.release.edition },
        select: { status: true },
      });
      if (stored?.status === 'withdrawn') continue;
      const erratum = TR_ERRATA[name];
      // The dry run first, as an operator would (the factor-release-import skill).
      const dry = await loader.load(file, { apply: false, ...erratum });
      if (!['would_load', 'already_loaded'].includes(dry.outcome)) throw new Error(`${name} dry run: ${dry.outcome}`);
      const applied = await loader.load(file, { apply: true, ...erratum });
      if (!['loaded', 'already_loaded'].includes(applied.outcome)) throw new Error(`${name} load: ${applied.outcome}`);
    }
  } finally {
    await client.$disconnect();
  }
}
