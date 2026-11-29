import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { recordActivityTypesFor, validateFactorReleaseImport } from '@tonyai/shared-types';
import { RELEASE_FILE as SUPERSEDED_FILE } from '../tr-fire-2026-11/build.mjs';
import { buildTrErratum, SPEC_PATH } from '../tr-2026-11-v2-1/build.mjs';
import { RELEASE_FILE as MGO_RELEASE_FILE } from '../tr-mgo-2026-11/build.mjs';
import { buildFireErratum, EDITION, RELEASE_FILE, SUPERSEDED_EDITION } from './build.mjs';

/**
 * calc-engine-v2-1-conformance, tasks 1.5 and 6.2: the fire suppression
 * erratum of specification v2.1 against the superseded file, the contract,
 * the committed JSON and the specification's vectors GV-8 and GV-9.
 */
const fire = buildFireErratum();
const superseded = JSON.parse(readFileSync(SUPERSEDED_FILE, 'utf8'));
const row = (activityType, year = 2025) => fire.factors.find((f) => f.activityType === activityType && f.reportingYear === year);
const rate = (subject) => fire.parameters.find((p) => p.key === 'leak_rate' && p.subject === subject).value;

describe('the fire suppression erratum of specification v2.1 (task 1.5)', () => {
  it('is what the build writes, byte for byte', () => {
    expect(readFileSync(RELEASE_FILE, 'utf8')).toBe(`${JSON.stringify(buildFireErratum(), null, 2)}\n`);
  });

  it('passes the import contract with no issue', () => {
    expect(validateFactorReleaseImport(fire)).toEqual([]);
  });

  it('is IPCC ordinal 5, authoritative, on AR6, after the TR package erratum', () => {
    expect(fire.release).toMatchObject({
      publisher: 'IPCC', edition: EDITION, ordinal: 5, status: 'authoritative', gwpSet: 'AR6',
      reviewedBy: 'TonyAI Sustainability Team', publishedAt: '2026-11-26', reviewedAt: '2026-11-29',
    });
    expect(EDITION).toBe('TONYAI-EF-TR-FIRE-2026.11-AR6-V2.1');
    expect(SUPERSEDED_EDITION).toBe(superseded.release.edition);
    expect(fire.release.ordinal).toBeGreaterThan(buildTrErratum().release.ordinal);
    expect(fire.release.title.length).toBeLessThanOrEqual(500);
    expect(fire.release.title).toMatch(/not an IPCC value/);
    expect(fire.conversions).toEqual([]);
  });

  // The values written out here, not read from the builder.
  it('holds exactly CO2 1, FM200 3,600, Novec 1230 0.114, SF6 24,300 and the zero, for TR 2024–2026', () => {
    expect(fire.factors).toHaveLength(15);
    const types = recordActivityTypesFor('Fire Suppression').map((t) => t.value);
    for (const year of [2024, 2025, 2026]) {
      const values = Object.fromEntries(fire.factors.filter((f) => f.reportingYear === year).map((f) => [f.activityType, f.factorValue]));
      expect(values).toEqual({ CO2: 1, 'HFC-227ea': 3600, 'FK-5-1-12': 0.114, SF6: 24300, dry_powder_or_foam: 0 });
      expect(Object.keys(values).sort()).toEqual([...types].sort());
    }
    for (const f of fire.factors) {
      expect(f).toMatchObject({
        category: 'Fire Suppression', geographyCode: 'TR', scope: 1, gas: 'CO2e', gasCoverage: 'all_ghg',
        factorUnit: 'kgCO2e/kg', normalizedUnit: 'kg', calorificBasis: 'not_applicable', scope2Method: 'not_applicable',
      });
      expect(f.dataYear).toBe(f.reportingYear);
    }
  });

  it('holds the TR package erratum\'s SF6', () => {
    const trSf6 = buildTrErratum().factors.find((f) => f.category === 'Refrigerants' && f.activityType === 'SF6' && f.reportingYear === 2025);
    expect(row('SF6').factorValue).toBe(trSf6.factorValue);
  });

  it('carries the three device leak rates unchanged: 0.04, 0.02 and 0.0001', () => {
    expect(fire.parameters).toEqual(superseded.parameters);
    expect([rate('fire_extinguisher'), rate('fire_suppression_system'), rate('transformer_breaker')]).toEqual([0.04, 0.02, 0.0001]);
  });

  it('cites specification v2.1 on every row it corrects or adds, and keeps the citation of the rest', () => {
    for (const year of [2024, 2025, 2026]) {
      expect(row('SF6', year).source).toContain('§2.5 D');
      expect(row('FK-5-1-12', year).source).toContain('§2.5 B 1');
      for (const type of ['SF6', 'FK-5-1-12', 'dry_powder_or_foam']) expect(row(type, year).source).toContain(SPEC_PATH);
      for (const type of ['CO2', 'HFC-227ea']) {
        const old = superseded.factors.find((f) => f.activityType === type && f.reportingYear === year);
        expect(row(type, year)).toEqual(old);
      }
    }
  });

  it('cites §2.5 B for the zero row and says it is not a measured factor', () => {
    for (const year of [2024, 2025, 2026]) {
      const zero = row('dry_powder_or_foam', year);
      expect(zero.factorValue).toBe(0);
      expect(zero.source).toMatch(/§2\.5 B 3/);
      expect(zero.source).toMatch(/water/);
      expect(zero.methodology).toMatch(/^Not a measured emission factor/);
      expect(zero.methodology).toMatch(/holds no greenhouse gas/);
    }
  });

  it('overlaps neither the TR package erratum nor the MGO edition', () => {
    const others = [buildTrErratum(), JSON.parse(readFileSync(MGO_RELEASE_FILE, 'utf8'))];
    for (const other of others) {
      expect(other.factors.some((f) => f.category === 'Fire Suppression')).toBe(false);
      expect(other.release.ordinal).not.toBe(5);
    }
  });
});

// Task 6.2: specification v2.1 §3, GV-8 and GV-9, to six decimals of a tonne.
describe('the reference vectors of specification v2.1 §3, from the fire erratum (task 6.2)', () => {
  it.each([
    ['GV-8 a fixed FM200 system of 40 kg', () => 40 * rate('fire_suppression_system') * row('HFC-227ea').factorValue / 1000, '2.880000'],
    ['GV-9 CO2 extinguishers of 50 kg with a refill of 5 kg', () => (50 * rate('fire_extinguisher') + 5) * row('CO2').factorValue / 1000, '0.007000'],
    ['GV-9 without the refill', () => 50 * rate('fire_extinguisher') * row('CO2').factorValue / 1000, '0.002000'],
  ])('%s', (_name, actual, expected) => {
    expect(actual().toFixed(6)).toBe(expected);
  });
});
