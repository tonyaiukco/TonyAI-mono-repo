import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FACTOR_IDENTITY_FIELDS, KWH_PER_KCAL, networkGasLeakageFactor, recordActivityTypesFor, validateFactorReleaseImport,
} from '@tonyai/shared-types';
import { buildTrReleases, RELEASE_FILES as SUPERSEDED_FILES } from '../tr-2026-11/build.mjs';
import {
  ADDED, buildTrErratum, CORRECTED, DEFAULT_COMPOSITION, EDITION, RELEASE_FILE, SPEC_PATH, SUPERSEDED_EDITION,
} from './build.mjs';

/**
 * calc-engine-v2-1-conformance, tasks 1.4 and 6.2: the TR package's IPCC
 * erratum of specification v2.1 against the superseded file, the contract's
 * validator, the committed JSON and the specification's own vectors.
 */
const erratum = buildTrErratum();
const superseded = JSON.parse(readFileSync(SUPERSEDED_FILES.ipcc, 'utf8'));
const { etkb } = buildTrReleases();
const identity = (row) => FACTOR_IDENTITY_FIELDS.filter((f) => f !== 'releaseId').map((f) => row[f]).join('|');
const total = (release, category, activityType, year = 2025) =>
  release.factors.find((f) => f.category === category && f.activityType === activityType && f.reportingYear === year && f.gas === 'CO2e');
const six = (n) => n.toFixed(6);
const corrected = new Map(CORRECTED.map((g) => [g.type, g]));

describe('the TR package erratum of specification v2.1 (task 1.4)', () => {
  it('is what the build writes, byte for byte', () => {
    expect(readFileSync(RELEASE_FILE, 'utf8')).toBe(`${JSON.stringify(buildTrErratum(), null, 2)}\n`);
  });

  it('holds every number as the database stores it, so a re-run is a no-op', () => {
    const numbers = [
      ...erratum.factors.map((f) => f.factorValue), ...erratum.conversions.map((c) => c.multiplier), ...erratum.parameters.map((p) => p.value),
    ];
    for (const n of numbers) expect(Number(n.toPrecision(16))).toBe(n);
  });

  it('passes the import contract with no issue', () => {
    expect(validateFactorReleaseImport(erratum)).toEqual([]);
  });

  it('is IPCC ordinal 4, authoritative, on AR6, dated by the specification and the owner\'s direction', () => {
    expect(erratum.release).toMatchObject({
      publisher: 'IPCC', edition: EDITION, ordinal: 4, status: 'authoritative', gwpSet: 'AR6',
      reviewedBy: 'TonyAI Sustainability Team', publishedAt: '2026-11-26', reviewedAt: '2026-11-29',
    });
    expect(EDITION).toBe('TONYAI-EF-TR-2026.11-AR6-V2.1');
    expect(SUPERSEDED_EDITION).toBe(superseded.release.edition);
    expect(erratum.release.notes).toContain(SUPERSEDED_EDITION);
  });

  it('corrects R-410A to 2,255.5 and SF6 to 24,300 in every year, citing specification v2.1 §2.5 D', () => {
    for (const year of [2024, 2025, 2026]) {
      expect(total(erratum, 'Refrigerants', 'R-410A', year).factorValue).toBe(2255.5);
      expect(total(erratum, 'Refrigerants', 'SF6', year).factorValue).toBe(24300);
      for (const type of ['R-410A', 'SF6']) {
        expect(total(erratum, 'Refrigerants', type, year).source).toContain('TONY-CALC-ENGINE-SPEC-V2.1');
        expect(total(erratum, 'Refrigerants', type, year).source).toContain('§2.5 D');
        expect(total(erratum, 'Refrigerants', type, year).source).toContain(SPEC_PATH);
      }
    }
  });

  it('adds R-600a 3.0, R-123 77.0 and R-1234yf 1.0, each a catalogue gas, R-1234yf quoting the document\'s `R-134yf`', () => {
    const gwps = Object.fromEntries(erratum.factors.filter((f) => f.category === 'Refrigerants' && f.reportingYear === 2025)
      .map((f) => [f.activityType, f.factorValue]));
    expect(gwps).toEqual({
      'HFC-227ea': 3600, 'R-410A': 2255.5, 'R-134a': 1530, 'R-32': 771, 'R-404A': 4728, 'R-22': 1960, SF6: 24300,
      'R-1234yf': 1, 'R-600a': 3, 'R-123': 77,
    });
    const catalogue = recordActivityTypesFor('Refrigerants').map((t) => t.value);
    for (const gas of ADDED) {
      expect(catalogue).toContain(gas.type);
      for (const year of [2024, 2025, 2026]) {
        const row = total(erratum, 'Refrigerants', gas.type, year);
        expect(row).toMatchObject({ normalizedUnit: 'kg', scope: 1, gasCoverage: 'all_ghg', geographyCode: 'TR', dataYear: year });
        expect(row.source).toContain('§2.5 D');
        expect(row.source).toContain(SPEC_PATH);
      }
    }
    expect(total(erratum, 'Refrigerants', 'R-1234yf').source).toContain('`R-134yf`');
    expect(total(erratum, 'Refrigerants', 'R-1234yf').methodology).toContain('`R-134yf`');
  });

  it('carries the default network gas composition as a pair citing §2.4, and its leakage factor agrees with it', () => {
    const value = (key) => erratum.parameters.find((p) => p.key === key && p.isDefault);
    expect(value('network_gas_density')).toMatchObject({ value: 0.7409, unit: 'kg/Sm3', subject: null });
    expect(value('network_gas_methane_share')).toMatchObject({ value: 0.92, unit: 'fraction', subject: null });
    expect([DEFAULT_COMPOSITION.density, DEFAULT_COMPOSITION.methaneShare]).toEqual([0.7409, 0.92]);
    for (const key of ['network_gas_density', 'network_gas_methane_share']) expect(value(key).source).toContain('§2.4');
    for (const year of [2024, 2025, 2026]) {
      expect(Math.abs(total(erratum, 'Fugitive Gas', 'gas_network_leakage', year).factorValue - networkGasLeakageFactor(0.7409, 0.92)))
        .toBeLessThan(1e-12);
    }
  });

  it('equals the superseded edition in every other factor, conversion and parameter', () => {
    const rows = new Map(erratum.factors.map((f) => [identity(f), f]));
    expect(rows.size).toBe(erratum.factors.length);
    for (const old of superseded.factors) {
      const row = rows.get(identity(old));
      expect(row, identity(old)).toBeDefined();
      if (old.category === 'Refrigerants' && corrected.has(old.activityType)) {
        expect(old.factorValue).toBe(corrected.get(old.activityType).was);
        expect({ ...row, factorValue: 0, source: '', methodology: '' }).toEqual({ ...old, factorValue: 0, source: '', methodology: '' });
      } else {
        expect(row).toEqual(old);
      }
      rows.delete(identity(old));
    }
    // What is left is exactly the added gases, in every year.
    expect([...rows.values()].map((f) => `${f.activityType}|${f.reportingYear}`).sort())
      .toEqual(ADDED.flatMap((g) => [2024, 2025, 2026].map((y) => `${g.type}|${y}`)).sort());
    expect(erratum.conversions).toEqual(superseded.conversions);
    expect(erratum.parameters.slice(0, superseded.parameters.length)).toEqual(superseded.parameters);
    expect(erratum.parameters.slice(superseded.parameters.length).map((p) => p.key))
      .toEqual(['network_gas_density', 'network_gas_methane_share']);
  });

  it('keeps the citation of a row it repeats unchanged', () => {
    expect(total(erratum, 'Mobile Combustion', 'on_road_diesel').source).toBe(total(superseded, 'Mobile Combustion', 'on_road_diesel').source);
    expect(total(erratum, 'Mobile Combustion', 'on_road_diesel').source).not.toContain('V2.1');
  });

  it('cites a specification that the documentation index still resolves, now that the file is removed', () => {
    const index = readFileSync(resolve(__dirname, '../../../..', 'docs/README.md'), 'utf8');
    const row = index.split('\n').find((l) => l.startsWith(`| \`${SPEC_PATH.replace(/^docs\//, '')}\``));
    expect(row).toContain('TONY-CALC-ENGINE-SPEC-V2.1');
    expect(row).toContain('calculation_logic.md');
  });
});

// Task 6.2: specification v2.1 §3, to six decimals of a tonne, from the files
// alone and with nothing rounded on the way (the engine's own check is the
// integration spec). GV-8 and GV-9 are the fire erratum's.
describe('the reference vectors of specification v2.1 §3, from the erratum (task 6.2)', () => {
  const grid = (year) => etkb.factors.find((f) => f.reportingYear === year).factorValue;
  const gas = total(erratum, 'Natural Gas', 'natural_gas').factorValue;
  const sm3ToKwh = erratum.conversions.find((c) => c.reportingYear === 2025).multiplier;
  const reference = (key) => erratum.parameters.find((p) => p.key === key).value;

  it.each([
    ['GV-1 grid electricity 2025', () => 4180.559066 * grid(2025) / 1000, '1.814363'],
    ['GV-2 grid electricity 2024', () => 4180.559066 * grid(2024) / 1000, '1.847807'],
    ['GV-3 natural gas, billed GCV 9,349.174', () =>
      73.95310345 * reference('reference_ncv') * (reference('reference_gcv') / 9349.174) * KWH_PER_KCAL * gas / 1000, '0.140369'],
    ['GV-4 natural gas, default NCV', () => 100 * sm3ToKwh * gas / 1000, '0.193833'],
    ['GV-5 on-road petrol', () => 15973.75 * total(erratum, 'Mobile Combustion', 'on_road_petrol').factorValue / 1000, '36.864618'],
    ['GV-6 on-road diesel', () => 3784.51 * total(erratum, 'Mobile Combustion', 'on_road_diesel').factorValue / 1000, '10.090240'],
    ['GV-7 gas-network leakage', () => 84783.36 * total(erratum, 'Fugitive Gas', 'gas_network_leakage').factorValue / 1000, '1632.467220'],
  ])('%s', (_name, actual, expected) => {
    expect(six(actual())).toBe(expected);
  });

  it('is not met by a six-decimal combined factor (§1 row 1)', () => {
    expect(six(15973.75 * 2.307825 / 1000)).toBe('36.864620');
    expect(six(3784.51 * 2.666195 / 1000)).toBe('10.090242');
  });
});
