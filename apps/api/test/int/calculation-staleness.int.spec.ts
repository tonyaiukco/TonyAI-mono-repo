import { declareEntryCategories } from './entry-declaration-fixture';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Prisma, ActivityRecordStatus } from '@tonyai/db';
import { STANDARD_REFERENCE_CONDITIONS,
  INTERNAL_FACTOR_PUBLISHERS,
  factorUnitFor,
  type ActivityRecordDTO,
  type FactorReleaseImport,
} from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { CalculationStaleError } from '../../src/activity-records/errors';
import { CalculationInputError } from '../../src/calculations/errors';
import { AuditService } from '../../src/audit/audit.service';
import { BulkSubmitService } from '../../src/bulk-upload/bulk-submit.service';
import { FactorReleaseLoader } from '../../src/factor-releases/factor-release-loader';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { attachEvidence, connect, connectLoader, connectOwner, createRecord, createTenant, type Tenant } from './db';
import { INT_FACTOR_POLICY, lifecycleServices } from './services';
import { loadTrReleases } from './tr-releases';
import { CalculationsService } from '../../src/calculations/calculations.service';

/**
 * K11 (LP4-02 PR B2; Decisions 2026-10-11 L4 and P6, 2026-10-13 C1–C7)
 * against real PostgreSQL: a figure the API saved goes stale when the library
 * moves under it — an erratum, a withdrawal, a factor for a category that had
 * none — and submit and approve refuse it (`calculation_stale`) until the
 * author saves it again. The library moves through the loader's own login,
 * as an operator moves it. Labelled fixture releases only (L6): every value
 * here says it is not an emission factor, and each test removes its own.
 */

const FIXTURE = INTERNAL_FACTOR_PUBLISHERS.fixture;
const OPERATOR = 'TonyAI test operator';
/** A year no seed release covers, so only this spec's fixtures price it. */
const YEAR = 2031;

let runtime: PrismaService;
let owner: PrismaService;
let loaderDb: PrismaService;
let tenant: Tenant;
let warn: MockInstance;
const loaded: string[] = [];

beforeAll(() => {
  runtime = connect();
  owner = connectOwner();
  loaderDb = connectLoader();
});

beforeEach(async () => {
  tenant = await createTenant();
  await declareEntryCategories(owner, tenant, [YEAR, 2026]);
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  warn.mockRestore();
  await tenant?.cleanup();
  // Fixture releases are test data: deletable with their rows, withdrawn or not.
  for (const edition of loaded.splice(0)) {
    const release = await owner.factorRelease.findUnique({ where: { publisher_edition: { publisher: FIXTURE, edition } } });
    if (!release) continue;
    await owner.emissionFactor.deleteMany({ where: { releaseId: release.id } });
    await owner.unitConversion.deleteMany({ where: { releaseId: release.id } });
    await owner.factorParameter.deleteMany({ where: { releaseId: release.id } });
    await owner.factorRelease.delete({ where: { id: release.id } });
  }
});

afterAll(async () => {
  await Promise.all([runtime.$disconnect(), owner.$disconnect(), loaderDb.$disconnect()]);
});

async function nextOrdinal(): Promise<number> {
  const latest = await owner.factorRelease.findFirst({
    where: { publisher: FIXTURE },
    orderBy: { ordinal: 'desc' },
    select: { ordinal: true },
  });
  return (latest?.ordinal ?? 0) + 1;
}

type FixtureFactor = FactorReleaseImport['factors'][number];

const NATURAL_GAS = (factorValue: number): FixtureFactor => ({
  category: 'Natural Gas', activityType: 'natural_gas', gas: 'CO2e', gasCoverage: 'all_ghg', geographyCode: 'UK',
  reportingYear: YEAR, dataYear: YEAR, scope: 1, factorValue, factorUnit: 'kgCO2e/kWh', normalizedUnit: 'kWh',
  calorificBasis: 'gross', scope2Method: 'not_applicable',
  methodology: 'K11 integration fixture — not a methodology', source: 'INT FIXTURE — not a real emission factor',
}) as FixtureFactor;

const WATER = (factorValue: number): FixtureFactor => ({
  category: 'Water', activityType: 'water_supply', gas: 'CO2e', gasCoverage: 'all_ghg', geographyCode: 'UK',
  reportingYear: YEAR, dataYear: YEAR, scope: 3, factorValue, factorUnit: factorUnitFor('cubic_metres'),
  normalizedUnit: 'cubic_metres', calorificBasis: 'not_applicable', scope2Method: 'not_applicable',
  methodology: 'K11 integration fixture — not a methodology', source: 'INT FIXTURE — not a real emission factor',
}) as FixtureFactor;

/** A labelled fixture release file holding `factors`. */
async function fixture(factors: FixtureFactor[]): Promise<FactorReleaseImport> {
  const edition = `int-k11-${randomUUID()}`;
  loaded.push(edition);
  return {
    release: {
      publisher: FIXTURE, title: 'K11 integration fixture — not a source', edition, ordinal: await nextOrdinal(), status: 'fixture',
      sourceUrl: null, licence: null, publishedAt: null, gwpSet: null, reviewedBy: null, reviewedAt: null,
      notes: 'Written by the K11 integration spec and removed by it. Not a source.',
    },
    factors,
    conversions: [],
    parameters: [],
  } as FactorReleaseImport;
}

const loader = () => new FactorReleaseLoader(loaderDb, OPERATOR);

async function load(factors: FixtureFactor[]): Promise<string> {
  const file = await fixture(factors);
  expect(await loader().load(file, { apply: true })).toMatchObject({ outcome: 'loaded' });
  return file.release.edition;
}

/** An erratum: a new edition, loaded and sealed, withdrawing `edition` in the same transaction. */
async function erratum(edition: string, factors: FixtureFactor[]): Promise<string> {
  const file = await fixture(factors);
  const reason = 'Erratum: the K11 fixture factor corrected';
  expect(await loader().load(file, { apply: true, supersedes: edition, reason })).toMatchObject({ outcome: 'loaded' });
  return file.release.edition;
}

async function withdraw(edition: string): Promise<void> {
  expect(await loader().withdraw({ publisher: FIXTURE, edition, reason: 'Found wrong at review' }, true)).toMatchObject({
    outcome: 'withdrawn',
  });
}

/**
 * A draft saved through the API — the snapshot is the engine's at save time —
 * with its evidence file. Both categories name no activity type: theirs is
 * implicit (`natural_gas`, `water_supply`), which the fixture factors carry.
 */
async function saved(category: 'Natural Gas' | 'Water', periodValue = 'January'): Promise<ActivityRecordDTO> {
  const record = await lifecycleServices(runtime).records.create(tenant.users.standardUser, {
    subsidiaryId: tenant.subsidiaryId,
    reportingYear: YEAR,
    reportingPeriod: 'monthly',
    periodValue,
    category,
    activityValue: 100,
    activityUnit: category === 'Natural Gas' ? 'kWh' : 'cubic_metres',
  } as Parameters<ReturnType<typeof lifecycleServices>['records']['create']>[1]);
  await attachEvidence(runtime, tenant, [record.id]);
  return record;
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}

async function row(id: string) {
  return owner.activityRecord.findUniqueOrThrow({ where: { id } });
}

async function auditActions(id: string): Promise<string[]> {
  const rows = await owner.auditLog.findMany({ where: { entityId: id }, orderBy: { createdAt: 'asc' } });
  return rows.map((r) => r.action);
}

function logged(): string[] {
  return warn.mock.calls.map((c) => String(c[0]));
}

// Review of 3547cd7e: a figure committed BEFORE an erratum is loaded keeps its
// snapshot, figure and citation through the load (the errata spec can only
// prove a re-run, its editions being loaded by every spec's setup).
describe('a committed figure across the first load of an erratum', () => {
  it('stays byte-identical and keeps citing the edition the erratum withdraws', async () => {
    const first = await load([NATURAL_GAS(0.2)]);
    const calculation = await new CalculationsService(runtime, INT_FACTOR_POLICY).compute({
      category: 'Natural Gas', geographyCode: 'UK', reportingYear: YEAR, value: 100, unit: 'kWh',
    } as never);
    expect(calculation).toMatchObject({ kgCo2e: 20, version: first });
    const approved = await createRecord(owner, tenant, {
      category: 'Natural Gas', scope: 1, reportingYear: YEAR, reportingPeriod: 'monthly', periodValue: 'March',
      activityValue: 100, activityUnit: 'kWh', status: ActivityRecordStatus.approved,
      calculation: calculation as unknown as Prisma.InputJsonValue,
    });

    await erratum(first, [NATURAL_GAS(0.25)]);

    const after = await row(approved.id);
    expect(after.calculation).toEqual(approved.calculation);
    expect(after.updatedAt).toEqual(approved.updatedAt);
    expect(after.calculation).toMatchObject({ kgCo2e: 20, version: first, factorRelease: { edition: first } });
    const withdrawn = await owner.factorRelease.findFirstOrThrow({ where: { publisher: FIXTURE, edition: first } });
    expect(withdrawn.status).toBe('withdrawn');
  });
});

describe('K11 — an erratum between save and submit', () => {
  it('refuses the submit (calculation_stale) and moves nothing; saving the draft again recalculates it, audited old → new, and it submits', async () => {
    const first = await load([NATURAL_GAS(0.2)]);
    const record = await saved('Natural Gas');
    expect(record.calculation).toMatchObject({ kgCo2e: 20, version: first });
    await erratum(first, [NATURAL_GAS(0.25)]);
    const { records } = lifecycleServices(runtime);

    expect(await failure(records.submit(tenant.users.standardUser, record.id))).toBeInstanceOf(CalculationStaleError);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.draft);
    expect(await auditActions(record.id)).toEqual(['create']);
    expect(logged()).toEqual([`calculation_stale: submit of record ${record.id} refused — figure, factor differ`]);

    await records.update(tenant.users.standardUser, record.id, { activityValue: 100 });
    const update = await owner.auditLog.findFirstOrThrow({ where: { entityId: record.id, action: 'update' } });
    const diff = update.diff as { before: { calculation: { kgCo2e: number } }; after: { calculation: { kgCo2e: number } } };
    expect([diff.before.calculation.kgCo2e, diff.after.calculation.kgCo2e]).toEqual([20, 25]);

    await records.submit(tenant.users.standardUser, record.id);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it('bulk submit names the stale record `calculation_stale` and submits the fresh one beside it', async () => {
    const first = await load([NATURAL_GAS(0.2)]);
    const stale = await saved('Natural Gas', 'January');
    const fresh = await saved('Natural Gas', 'February');
    await erratum(first, [NATURAL_GAS(0.25)]);
    const { records } = lifecycleServices(runtime);
    await records.update(tenant.users.standardUser, fresh.id, { activityValue: 100 });

    const report = await new BulkSubmitService(runtime, records, new AuditService(runtime)).submitIds(tenant.users.standardUser, [
      stale.id,
      fresh.id,
    ]);

    expect(report.failed).toEqual([expect.objectContaining({ recordId: stale.id, code: 'calculation_stale' })]);
    expect(report.submitted.map((r) => r.recordId)).toEqual([fresh.id]);
    expect((await row(stale.id)).status).toBe(ActivityRecordStatus.draft);
  });
});

describe('K11 — an erratum between submit and approve', () => {
  it('refuses the stale approval and still refuses the refreshed figure from a fixture release', async () => {
    const first = await load([NATURAL_GAS(0.2)]);
    const record = await saved('Natural Gas');
    const { records } = lifecycleServices(runtime);
    await records.submit(tenant.users.standardUser, record.id);
    await erratum(first, [NATURAL_GAS(0.25)]);

    expect(await failure(records.approve(tenant.users.superAdmin, record.id))).toBeInstanceOf(CalculationStaleError);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
    expect(logged()).toEqual([`calculation_stale: approve of record ${record.id} refused — figure, factor differ`]);

    await records.reject(tenant.users.superAdmin, record.id, 'The factor was corrected — please save it again');
    await records.update(tenant.users.standardUser, record.id, { activityValue: 100 });
    await records.submit(tenant.users.standardUser, record.id);
    await expect(records.approve(tenant.users.superAdmin, record.id)).rejects.toMatchObject({ response: { code: 'non_authoritative_approval_refused' } });
    expect(await row(record.id)).toMatchObject({ status: ActivityRecordStatus.submitted, calculation: { kgCo2e: 25 } });
    expect(await auditActions(record.id)).toEqual(['create', 'submit', 'reject', 'update', 'submit']);
  });
});

describe('K11 — a recompute that refuses', () => {
  it('a release withdrawn with no successor: calculation_stale, never not_found — on submit and in bulk', async () => {
    const edition = await load([NATURAL_GAS(0.2)]);
    const single = await saved('Natural Gas', 'January');
    const inBulk = await saved('Natural Gas', 'February');
    await withdraw(edition);
    const { records } = lifecycleServices(runtime);

    expect(await failure(records.submit(tenant.users.standardUser, single.id))).toBeInstanceOf(CalculationStaleError);
    expect(logged()).toEqual([`calculation_stale: submit of record ${single.id} refused — recompute refused (no_factor)`]);
    const report = await new BulkSubmitService(runtime, records, new AuditService(runtime)).submitIds(tenant.users.standardUser, [
      inBulk.id,
    ]);
    expect(report.failed).toEqual([expect.objectContaining({ recordId: inBulk.id, code: 'calculation_stale' })]);
  });
});

describe('K11 — an uncalculated record compares as one', () => {
  it('stays fresh while no factor covers it, is stale once one does, and fresh again when that factor is withdrawn', async () => {
    const record = await saved('Water');
    expect(record.calculation).toMatchObject({ reasonCode: 'no_emission_factor' });
    const edition = await load([WATER(0.3)]);
    const { records } = lifecycleServices(runtime);

    expect(await failure(records.submit(tenant.users.standardUser, record.id))).toBeInstanceOf(CalculationStaleError);
    await withdraw(edition);
    await records.submit(tenant.users.standardUser, record.id);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });
});

describe('K11 — a snapshot from before LP3-03', () => {
  it('is stale even when its figure is what the engine gives now', async () => {
    await load([NATURAL_GAS(0.2)]);
    const priced = await saved('Natural Gas');
    const { factorId } = priced.calculation as { factorId: string };
    // The owner's direct insert of the old, untagged shape — a draft saved
    // before LP3-03 — with the very figure and factor the engine resolves now.
    const legacy = await createRecord(owner, tenant, {
      reportingYear: YEAR,
      periodValue: 'March',
      category: 'Natural Gas',
      scope: 1,
      activityValue: 100,
      activityUnit: 'kWh',
      calculation: { tCo2e: 0.02, kgCo2e: 20, factorId },
    });
    await attachEvidence(owner, tenant, [legacy.id]);

    expect(await failure(lifecycleServices(runtime).records.submit(tenant.users.standardUser, legacy.id))).toBeInstanceOf(
      CalculationStaleError,
    );
    expect(logged()[0]).toMatch(new RegExp(`^calculation_stale: submit of record ${legacy.id} refused — legacy snapshot`));
  });
});

describe('C8 — an untyped record of a typed category is not committed', () => {
  it('refuses at approve an untyped Fuel record submitted before the rule, its snapshot the old one — named its type, not stale', async () => {
    const record = await createRecord(owner, tenant, {
      reportingYear: 2026,
      periodValue: 'June',
      category: 'Fuel',
      activityValue: 10,
      activityUnit: 'litres',
      calculation: { tCo2e: 0.026841, factorId: 'pre-lp3-03' },
      status: ActivityRecordStatus.submitted,
    });
    // Its fuel log, as a submitted Fuel record has: approve checks it before C8 (K3).
    await attachEvidence(owner, tenant, [record.id]);
    const refused = await failure(lifecycleServices(runtime).records.approve(tenant.users.superAdmin, record.id));
    expect(refused).toBeInstanceOf(CalculationInputError);
    expect((refused as CalculationInputError).code).toBe('activity_type_required');
    expect(logged()).toEqual([]);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it("refuses at submit an untyped Fuel draft a direct writer inserted with the engine's own figure; named its type and saved, it submits", async () => {
    // The seed prices untyped Fuel (`unspecified`, a placeholder), so the
    // recompute alone finds this draft fresh: C8 is what refuses it.
    const draft = await createRecord(
      owner,
      tenant,
      { reportingYear: 2026, periodValue: 'April', category: 'Fuel', scope: 1, activityValue: 10, activityUnit: 'litres' },
      { priced: true },
    );
    await attachEvidence(owner, tenant, [draft.id]);
    const { records } = lifecycleServices(runtime);

    const refused = await failure(records.submit(tenant.users.standardUser, draft.id));
    expect(refused).toBeInstanceOf(CalculationInputError);
    expect((refused as CalculationInputError).code).toBe('activity_type_required');
    expect(logged()).toEqual([]);
    expect((await row(draft.id)).status).toBe(ActivityRecordStatus.draft);
    expect(await auditActions(draft.id)).toEqual([]);

    await records.update(tenant.users.standardUser, draft.id, { activityType: 'diesel' });
    await records.submit(tenant.users.standardUser, draft.id);
    expect(await row(draft.id)).toMatchObject({ status: ActivityRecordStatus.submitted, activityType: 'diesel' });
  });
});

describe('K11 — an honest save is fresh, whatever its digits (qa-auditor P0, B2 review)', () => {
  // Prisma's write path rounds a double to 16 significant digits, in a float8
  // column and inside jsonb alike (measured: 0.30000000000000004 is stored as
  // 0.3, 2147.2799999999997 as 2147.28). The snapshot stored at save and the
  // one recomputed from the stored, rounded activity value then differ in
  // their last digits — an exact comparison refused a third to all of the
  // honest records on these paths, and saving again could not clear it.
  beforeAll(loadTrReleases);
  const SAVES = [
    ['Electricity', null, 0.1, 'kWh', null],
    ['Electricity', null, 123456.789, 'MWh', null],
    ['Natural Gas', null, 1, 'gj', null],
    ['Natural Gas', null, 1200, 'cubic_metres', 'UK'],
    ['Fuel', 'diesel', 800, 'litres', 'TR'],
    ['Fuel', 'diesel', 123456.789, 'us_gallons', null],
  ] as const;

  async function savedAt(category: string, activityType: string | null, value: number, unit: string, siteGeography: string | null) {
    const location = siteGeography
      ? await owner.location.create({
          data: { subsidiaryId: tenant.subsidiaryId, name: `K11 site ${randomUUID().slice(0, 8)}`, geographyCode: siteGeography },
        })
      : null;
    const record = await lifecycleServices(runtime).records.create(tenant.users.standardUser, {
      subsidiaryId: tenant.subsidiaryId,
      ...(location ? { locationId: location.id } : {}),
      reportingYear: 2026,
      reportingPeriod: 'monthly',
      periodValue: 'May',
      category,
      ...(activityType ? { activityType } : {}),
      activityValue: value,
      activityUnit: unit,
      // 123,456.789 MWh and US gallons are first periods above their typo
      // ceilings (BUG-R2-07 tier 3): explained, so the digits stay the point.
      varianceReason: 'K11 fixture: a large first-period figure, explained',
    } as Parameters<ReturnType<typeof lifecycleServices>['records']['create']>[1]);
    await attachEvidence(runtime, tenant, [record.id]);
    return record;
  }

  it.each(SAVES)('%s (%s) %s %s, at a %s site: submitted fresh and checked for approval standing', async (category, activityType, value, unit, site) => {
    const record = await savedAt(category, activityType, value, unit, site);
    const { records } = lifecycleServices(runtime);
    await records.submit(tenant.users.standardUser, record.id);
    if (site === 'TR') {
      await records.approve(tenant.users.superAdmin, record.id);
      expect((await row(record.id)).status).toBe(ActivityRecordStatus.approved);
    } else {
      await expect(records.approve(tenant.users.superAdmin, record.id)).rejects.toMatchObject({ response: { code: 'non_authoritative_approval_refused' } });
      expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
    }
    expect(logged()).toEqual([]);
  });

  it('a record returned and saved again with another value is fresh too', async () => {
    const record = await savedAt('Electricity', null, 123456.789, 'MWh', null);
    const { records } = lifecycleServices(runtime);
    await records.submit(tenant.users.standardUser, record.id);
    await records.reject(tenant.users.superAdmin, record.id, 'Please check the meter reading again');
    await records.update(tenant.users.standardUser, record.id, { activityValue: 0.30000000000000004 });
    await records.submit(tenant.users.standardUser, record.id);
    await expect(records.approve(tenant.users.superAdmin, record.id)).rejects.toMatchObject({ response: { code: 'non_authoritative_approval_refused' } });
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });
});

describe('K11 and the TR rules (LP4-02, D5, D7, D11)', () => {
  const YEAR_TR = 2031;
  const gasFactor = {
    category: 'Natural Gas', activityType: 'natural_gas', gas: 'CO2e', gasCoverage: 'all_ghg', geographyCode: 'TR',
    reportingYear: YEAR_TR, dataYear: YEAR_TR, scope: 1, factorValue: 0.2, factorUnit: 'kgCO2e/kWh', normalizedUnit: 'kWh',
    calorificBasis: 'net', scope2Method: 'not_applicable',
    methodology: 'K11 fixture — not a methodology', source: 'K11 FIXTURE — not a real factor',
  };
  const refrigerantFactor = {
    ...gasFactor, category: 'Refrigerants', activityType: 'HFC-227ea', factorValue: 3600, factorUnit: 'kgCO2e/kg',
    normalizedUnit: 'kg', calorificBasis: 'not_applicable',
  };
  const parameter = (key: string, subject: string | null, value: number, unit: string) => ({
    key, subject, value, unit, isDefault: true, source: 'K11 FIXTURE — not a source', methodology: null,
  });

  async function loadTr(): Promise<void> {
    const file = await fixture([gasFactor, refrigerantFactor] as never);
    const withRows = {
      ...file,
      conversions: [{
        category: 'Natural Gas', activityType: 'natural_gas', geographyCode: 'TR', reportingYear: YEAR_TR, dataYear: YEAR_TR,
        fromUnit: 'standard_cubic_metres', toUnit: 'kWh', multiplier: 9.588333, calorificBasis: 'net',
        referenceConditions: STANDARD_REFERENCE_CONDITIONS, basis: 'K11 fixture — not a source',
      }],
      parameters: [
        parameter('reference_ncv', null, 8250, 'kcal/Sm3'),
        parameter('reference_gcv', null, 9155, 'kcal/Sm3'),
        // A TR net Sm³ conversion carries the billed GCV range (D11, LP4-02 PR5).
        parameter('billed_gcv_min', null, 8100, 'kcal/Sm3'),
        parameter('billed_gcv_max', null, 10427, 'kcal/Sm3'),
        parameter('leak_rate', 'fire_suppression_system', 0.02, 'fraction'),
      ],
    };
    await loader().load(withRows, { apply: true });
  }

  async function savedTr(body: Record<string, unknown>) {
    const location = await owner.location.create({
      data: { subsidiaryId: tenant.subsidiaryId, name: `K11 TR ${randomUUID().slice(0, 8)}`, geographyCode: 'TR' },
    });
    const record = await lifecycleServices(runtime).records.create(tenant.users.standardUser, {
      subsidiaryId: tenant.subsidiaryId,
      locationId: location.id,
      reportingYear: YEAR_TR,
      ...body,
    } as never);
    await attachEvidence(runtime, tenant, [record.id]);
    return record;
  }
  const gas = (parameters: unknown = null) => ({
    reportingPeriod: 'monthly', periodValue: 'January', category: 'Natural Gas', activityValue: 100,
    activityUnit: 'standard_cubic_metres', ...(parameters ? { parameters } : {}),
  });
  const fm200 = (parameters: unknown) => ({
    reportingPeriod: 'annual', periodValue: 'Annual', category: 'Refrigerants', activityType: 'HFC-227ea', activityValue: 40,
    activityUnit: 'kg', parameters,
  });
  const EQUIPMENT = { equipment: [{ equipmentType: 'fire_suppression_system', capacityKg: 40, refillKg: 0, leakRateChoice: 'default' }] };

  it('carries a parameter through the API into a V3 snapshot, and submits it fresh', async () => {
    await loadTr();
    const record = await savedTr(gas({ ncvKcalPerSm3: 8100 }));
    expect(record.parameters).toEqual({ ncvKcalPerSm3: 8100 });
    expect(record.calculation).toMatchObject({
      snapshotSchema: 3,
      parameters: [{ name: 'ncvKcalPerSm3', value: 8100, origin: 'user' }],
    });
    await lifecycleServices(runtime).records.submit(tenant.users.standardUser, record.id);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it('holds a draft whose parameter changed past the API stale, logged under input and figure', async () => {
    await loadTr();
    const record = await savedTr(gas({ ncvKcalPerSm3: 8100 }));
    await owner.activityRecord.update({ where: { id: record.id }, data: { parameters: { ncvKcalPerSm3: 9000 } } });
    expect(await failure(lifecycleServices(runtime).records.submit(tenant.users.standardUser, record.id))).toBeInstanceOf(CalculationStaleError);
    expect(logged().join()).toMatch(/refused — input/);
  });

  it('refuses at submit a draft holding a value past the input bound, and saving it again names the bound (Decisions 2026-11-09 (8))', async () => {
    await loadTr();
    const record = await savedTr(gas({ ncvKcalPerSm3: 8100 }));
    await owner.activityRecord.update({ where: { id: record.id }, data: { parameters: { ncvKcalPerSm3: 8.25 } } });
    expect(await failure(lifecycleServices(runtime).records.submit(tenant.users.standardUser, record.id))).toBeInstanceOf(CalculationStaleError);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.draft);
    const refused = await failure(lifecycleServices(runtime).records.update(tenant.users.standardUser, record.id, { parameters: { ncvKcalPerSm3: 8.25 } } as never));
    expect((refused as { code?: string }).code).toBe('ncv_out_of_range');
  });

  it('bulk submit names a draft whose parameter changed past the API `calculation_stale`, and submits the fresh one', async () => {
    await loadTr();
    const stale = await savedTr(gas({ ncvKcalPerSm3: 8100 }));
    const fresh = await savedTr({ ...gas({ ncvKcalPerSm3: 8100 }), periodValue: 'February' });
    await owner.activityRecord.update({ where: { id: stale.id }, data: { parameters: { ncvKcalPerSm3: 9000 } } });
    const { records } = lifecycleServices(runtime);
    const report = await new BulkSubmitService(runtime, records, new AuditService(runtime)).submitIds(tenant.users.standardUser, [stale.id, fresh.id]);
    expect(JSON.stringify(report)).toContain('calculation_stale');
    expect((await row(stale.id)).status).toBe(ActivityRecordStatus.draft);
    expect((await row(fresh.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it('holds a draft with an unchanged parameter, or with {} for none, fresh', async () => {
    await loadTr();
    const empty = await savedTr(gas());
    await owner.activityRecord.update({ where: { id: empty.id }, data: { parameters: {} } });
    await lifecycleServices(runtime).records.submit(tenant.users.standardUser, empty.id);
    expect((await row(empty.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it('calls a calculated V2 snapshot stale, and saving it again clears it', async () => {
    await loadTr();
    const record = await savedTr(gas());
    const stored = (await row(record.id)).calculation as Record<string, unknown>;
    const { parameters: _p, parameterRows: _r, refrigerantTerms: _t, ...v2 } = stored;
    await owner.activityRecord.update({ where: { id: record.id }, data: { calculation: { ...v2, snapshotSchema: 2 } as never } });
    const { records } = lifecycleServices(runtime);
    expect(await failure(records.submit(tenant.users.standardUser, record.id))).toBeInstanceOf(CalculationStaleError);
    await records.update(tenant.users.standardUser, record.id, { activityValue: 100 });
    await records.submit(tenant.users.standardUser, record.id);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it('prices golden value 9 through the API, audits its parameters, and refuses a TR refrigerant without equipment', async () => {
    await loadTr();
    const record = await savedTr(fm200(EQUIPMENT));
    expect(record.calculation).toMatchObject({ kgCo2e: 2880, normalizedValue: 0.8, refrigerantTerms: [{ capacityKg: 40, leakRate: 0.02 }] });
    const audit = await owner.auditLog.findFirstOrThrow({ where: { entityId: record.id, action: 'create' } });
    expect((audit.diff as { after: { parameters: unknown } }).after.parameters).toEqual(EQUIPMENT);
    expect(await failure(savedTr({ ...fm200(undefined), activityType: 'HFC-227ea', periodValue: 'Annual' }))).toMatchObject({ code: 'parameters_required' });
  });

  // ng-kwh-engine: a natural gas bill in kWh, priced through the API on its stated basis.
  const bill = (parameters: unknown, periodValue = 'March') =>
    ({ ...gas(parameters), periodValue, activityUnit: 'kWh', activityValue: 1000 });

  it('prices a gross kWh bill through the API, stores its basis, and submits it fresh (ng-kwh-engine)', async () => {
    await loadTr();
    const record = await savedTr(bill({ cvBasis: 'gross' }));
    expect(record.parameters).toEqual({ cvBasis: 'gross' });
    expect(record.calculation).toMatchObject({
      snapshotSchema: 3, conversion: null, calorificBasis: 'net',
      parameters: [{ name: 'grossToNetRatio', origin: 'derived' }],
    });
    // 1,000 × 8,250 / 9,155 × the fixture's 0.2.
    expect((record.calculation as { kgCo2e: number }).kgCo2e).toBeCloseTo((1000 * 8250 / 9155) * 0.2, 9);
    await lifecycleServices(runtime).records.submit(tenant.users.standardUser, record.id);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.submitted);
  });

  it('reads an explicit null basis as an absent one on create and update, never a server error (ng-kwh-engine)', async () => {
    await loadTr();
    const { records } = lifecycleServices(runtime);
    // A volume reading: priced and stored as sent, the CHECK admitting the null.
    const volume = await savedTr(gas({ cvBasis: null, ncvKcalPerSm3: 8100 }));
    expect(volume.parameters).toEqual({ cvBasis: null, ncvKcalPerSm3: 8100 });
    expect(volume.calculation).toMatchObject({ parameters: [{ name: 'ncvKcalPerSm3', value: 8100, origin: 'user' }] });
    const patched = await records.update(tenant.users.standardUser, volume.id, { parameters: { cvBasis: null } } as never);
    expect(patched.parameters).toEqual({ cvBasis: null });
    // An energy bill: refused as the missing input it is, on create and on update.
    const created = await failure(savedTr(bill({ cvBasis: null }, 'April')));
    expect(created).toMatchObject({ code: 'parameters_required' });
    const energy = await savedTr(bill({ cvBasis: 'net' }, 'May'));
    // The quantity sent too: without it the re-entry rule answers first (its own case).
    const updated = await failure(records.update(tenant.users.standardUser, energy.id, { activityValue: 1000, parameters: { cvBasis: null } } as never));
    expect(updated).toMatchObject({ code: 'parameters_required' });
    expect((await row(energy.id)).parameters).toEqual({ cvBasis: 'net' });
  });

  it('asks for a net bill\'s quantity again when an update moves it to another site or unit without one, and moves it when sent (ng-kwh-engine review)', async () => {
    await loadTr();
    const { records } = lifecycleServices(runtime);
    const net = await savedTr(bill({ cvBasis: 'net' }, 'August'));
    const other = await owner.location.create({
      data: { subsidiaryId: tenant.subsidiaryId, name: `K11 TR ${randomUUID().slice(0, 8)}`, geographyCode: 'TR' },
    });
    const moved = await failure(records.update(tenant.users.standardUser, net.id, { locationId: other.id } as never));
    expect(moved).toMatchObject({ response: { code: 'activity_value_reentry_required', statusCode: 400 } });
    // An explicit null quantity inherits the stored figure too (security-rls re-review).
    const nulled = await failure(records.update(tenant.users.standardUser, net.id, { locationId: other.id, activityValue: null } as never));
    expect(nulled).toMatchObject({ response: { code: 'activity_value_reentry_required' } });
    const toVolume = await failure(records.update(tenant.users.standardUser, net.id, { activityUnit: 'standard_cubic_metres', parameters: null } as never));
    expect(toVolume).toMatchObject({ response: { code: 'activity_value_reentry_required' } });
    expect((await row(net.id))).toMatchObject({ activityUnit: 'kWh', activityValue: 1000, parameters: { cvBasis: 'net' } });
    // With the quantity sent again, the move is the user's own figure.
    const resent = await records.update(tenant.users.standardUser, net.id, { locationId: other.id, activityValue: 1000 } as never);
    expect(resent).toMatchObject({ locationId: other.id, parameters: { cvBasis: 'net' } });
    // A gross bill keeps its figure on a move: gross is what every geography prices.
    const gross = await savedTr(bill({ cvBasis: 'gross' }, 'September'));
    expect(await records.update(tenant.users.standardUser, gross.id, { locationId: other.id } as never)).toMatchObject({ locationId: other.id });
    // ...but not on a new unit: 1,000 kWh is not 1,000 MWh, whatever the basis (second review).
    const scaled = await failure(records.update(tenant.users.standardUser, gross.id, { activityUnit: 'MWh' } as never));
    expect(scaled).toMatchObject({ response: { code: 'activity_value_reentry_required' } });
    expect((await row(gross.id))).toMatchObject({ activityUnit: 'kWh', activityValue: 1000 });
  });

  it('refuses at submit, and at bulk submit, a kWh bill a direct writer stripped of its basis or flipped to the other: stale, nothing committed (ng-kwh-engine)', async () => {
    await loadTr();
    const stripped = await savedTr(bill({ cvBasis: 'gross' }, 'June'));
    const flipped = await savedTr(bill({ cvBasis: 'gross' }, 'July'));
    await owner.activityRecord.update({ where: { id: stripped.id }, data: { parameters: Prisma.DbNull } });
    await owner.activityRecord.update({ where: { id: flipped.id }, data: { parameters: { cvBasis: 'net' } } });
    const { records } = lifecycleServices(runtime);
    expect(await failure(records.submit(tenant.users.standardUser, stripped.id))).toBeInstanceOf(CalculationStaleError);
    const report = await new BulkSubmitService(runtime, records, new AuditService(runtime)).submitIds(tenant.users.standardUser, [flipped.id]);
    expect(JSON.stringify(report)).toContain('calculation_stale');
    expect((await row(stripped.id)).status).toBe(ActivityRecordStatus.draft);
    expect((await row(flipped.id)).status).toBe(ActivityRecordStatus.draft);
  });

  it('refuses at submit a TR refrigerant draft a direct writer stripped of its equipment: stale, nothing committed', async () => {
    await loadTr();
    const record = await savedTr(fm200(EQUIPMENT));
    await owner.activityRecord.update({ where: { id: record.id }, data: { parameters: Prisma.DbNull } });
    expect(await failure(lifecycleServices(runtime).records.submit(tenant.users.standardUser, record.id))).toBeInstanceOf(CalculationStaleError);
    expect((await row(record.id)).status).toBe(ActivityRecordStatus.draft);
  });
});


describe('K11 — the refrigerant rule returns to the sum (specification v2.1 §2.5 A)', () => {
  beforeEach(() => declareEntryCategories(owner, tenant, [2024, 2025], ['Refrigerants']));
  beforeAll(loadTrReleases);

  it('refuses a submitted snapshot priced on the refill alone, and approves no-refill and no-capacity snapshots', async () => {
    await owner.subsidiary.update({ where: { id: tenant.subsidiaryId }, data: { geographyCode: 'TR' } });
    const engine = new CalculationsService(runtime, INT_FACTOR_POLICY);
    const draftInput = { category: 'Refrigerants', activityType: 'HFC-227ea', scope: 1,
      activityUnit: 'kg', reportingPeriod: 'annual', periodValue: 'Annual' };
    const lines = (capacityKg: number, refillKg: number) =>
      ({ equipment: [{ equipmentType: 'fire_suppression_system', capacityKg, refillKg, leakRateChoice: 'default' }] });
    const price = (year: number, capacityKg: number, refillKg: number) => engine.compute({
      ...draftInput, geographyCode: 'TR', reportingYear: year, value: capacityKg, unit: 'kg', parameters: lines(capacityKg, refillKg) as never,
    });
    const current = (await price(2025, 50, 35)) as unknown as { refrigerantTerms: Record<string, unknown>[]; kgCo2e: number };
    expect(current.kgCo2e).toBe(129600);
    // As a snapshot written from 24 to 29 November 2026 holds it (BUG-17).
    const marked = {
      ...current, normalizedValue: 35, kgCo2e: 126000, tCo2e: 126,
      refrigerantTerms: [{ ...current.refrigerantTerms[0], pricedBy: 'refill' }],
    };
    const submitted = await createRecord(runtime, tenant, {
      ...draftInput, reportingYear: 2025, activityValue: 50, status: 'submitted', parameters: lines(50, 35),
      calculation: marked as unknown as Prisma.InputJsonValue,
    });
    const noRefill = await createRecord(runtime, tenant, {
      ...draftInput, reportingYear: 2024, activityValue: 40, status: 'submitted', parameters: lines(40, 0),
      calculation: (await price(2024, 40, 0)) as unknown as Prisma.InputJsonValue,
    });
    // Captured before the rule changed: identical under both rules.
    const noCapacity = await createRecord(runtime, tenant, {
      ...draftInput, reportingYear: 2026, activityValue: 0, status: 'submitted', parameters: lines(0, 2),
      calculation: (await price(2026, 0, 2)) as unknown as Prisma.InputJsonValue,
    });
    await attachEvidence(runtime, tenant, [submitted.id, noRefill.id, noCapacity.id]);
    const before = await row(submitted.id);
    const beforeAudit = await auditActions(submitted.id);
    const { records } = lifecycleServices(runtime);
    await expect(records.approve(tenant.users.superAdmin, submitted.id)).rejects.toBeInstanceOf(CalculationStaleError);
    expect(await row(submitted.id)).toEqual(before);
    expect(await auditActions(submitted.id)).toEqual(beforeAudit);
    await expect(records.approve(tenant.users.superAdmin, noRefill.id)).resolves.toMatchObject({
      status: 'approved', calculation: { kgCo2e: 2880 },
    });
    await expect(records.approve(tenant.users.superAdmin, noCapacity.id)).resolves.toMatchObject({
      status: 'approved', calculation: { normalizedValue: 2 },
    });
  });
});

