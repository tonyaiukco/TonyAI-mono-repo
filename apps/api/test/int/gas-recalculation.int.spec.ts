import { randomUUID } from 'node:crypto';
import { ActivityRecordStatus, Prisma } from '@tonyai/db';
import { isCalculated, type ActivityCalculationSnapshot, type CalculationResultV3 } from '@tonyai/shared-types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  calculationHash,
  GAS_RECALCULATION_GROUPS,
  GasRecalculationRefused,
  GasRecalculationService,
  manifestOf,
  parseManifest,
  type GasRecalculationManifest,
} from '../../src/activity-records/gas-recalculation.service';
import { RecordAuditTrailService } from '../../src/activity-records/record-audit-trail.service';
import { AuditService } from '../../src/audit/audit.service';
import { CalculationsService } from '../../src/calculations/calculations.service';
import { compareSnapshots } from '../../src/calculations/snapshot-staleness';
import { NO_CAPABILITIES, type EnabledCapabilities } from '../../src/common/release-capabilities';
import { hasStoredCalculation } from '../../src/organisation/deletion-calculations';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { ReportDatasetsService } from '../../src/report-datasets/report-datasets.service';
import {
  attachEvidence, backendPid, connect, connectLoader, connectOwner, createBoundary, createRecord, deferred, holdBefore, settledOrBlocked, withRollback, type Tenant,
} from './db';
import { INT_FACTOR_POLICY, lifecycleServices } from './services';
import { createApprovalTenant } from './tr-releases';

/**
 * The one-time correction of approved 2026 Türkiye gas records (product package
 * plan, change 02), against the real database, its locks and its guards. The
 * command scans every organisation: here it is confined to the two synthetic
 * tenants, and everything else it does is real.
 */

type Client = Prisma.TransactionClient;

const YEAR = 2026;
const ENABLED: EnabledCapabilities = new Set(['natural_gas_v31'] as const);
const M3 = { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9400 };
const GROSS = { cvBasis: 'gross' };

let owner: PrismaService;
let runtime: PrismaService;
let A: Tenant;
let B: Tenant;

beforeAll(() => {
  owner = connectOwner(5);
  runtime = connect(3);
});
beforeEach(async () => {
  A = await createApprovalTenant();
  B = await createApprovalTenant();
});
afterEach(async () => {
  await owner.organisation.updateMany({ where: { id: { in: [A.organisationId, B.organisationId] } }, data: { archivedAt: null } });
  await A.cleanup();
  await B.cleanup();
});
afterAll(async () => {
  await Promise.all([owner.$disconnect(), runtime.$disconnect()]);
});

function command(base: PrismaService = owner, capabilities: EnabledCapabilities = ENABLED): GasRecalculationService {
  const db = base.$extends({
    query: {
      activityRecord: {
        findMany: ({ args, query }) =>
          query({ ...args, where: { AND: [args.where ?? {}, { subsidiary: { organisationId: { in: [A.organisationId, B.organisationId] } } }] } }),
      },
      // The history is append-only: another run of this suite leaves its entries behind.
      auditLog: {
        findMany: ({ args, query }) => query({ ...args, where: { AND: [args.where ?? {}, { organisationId: { in: [A.organisationId, B.organisationId] } }] } }),
      },
    },
  }) as unknown as PrismaService;
  return new GasRecalculationService(db, new CalculationsService(db, INT_FACTOR_POLICY, capabilities), new AuditService(db));
}

/** A billed value equal to the reference: the same figure by both rules, with other named inputs. */
const AT_REFERENCE = { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 9155 };

interface Shape {
  tenant?: Tenant;
  status?: ActivityRecordStatus;
  unit?: string;
  value?: number;
  parameters?: Prisma.InputJsonObject | null;
  year?: number;
  edit?: (snapshot: CalculationResultV3) => unknown;
}

/** A record priced by the former rule, at a site of its own. */
async function gas({ tenant = A, status = 'approved', unit = 'cubic_metres', value = 1000, parameters = M3, year = YEAR, edit }: Shape = {}): Promise<string> {
  const site = await owner.location.create({
    data: { subsidiaryId: tenant.subsidiaryId, name: `Gas site ${randomUUID().slice(0, 8)}`, geographyCode: 'TR' },
  });
  const calculation = (await new CalculationsService(runtime, INT_FACTOR_POLICY).compute({
    category: 'Natural Gas', activityType: null, geographyCode: 'TR', reportingYear: year, reportingPeriod: 'monthly', value, unit, parameters,
  } as never)) as CalculationResultV3;
  const decided = !(['draft', 'submitted', 'under_review'] as ActivityRecordStatus[]).includes(status);
  const record = await createRecord(owner, tenant, {
    status, locationId: site.id, category: 'Natural Gas', reportingYear: year, activityValue: value, activityUnit: unit,
    ...(parameters === null ? {} : { parameters }),
    ...(decided ? { reviewedBy: tenant.users.superAdmin.id, reviewedAt: new Date('2026-06-01T09:00:00Z') } : {}),
    calculation: (edit ? edit(calculation) : calculation) as Prisma.InputJsonValue,
  });
  return record.id;
}

const wholeRow = async (id: string) =>
  (await owner.$queryRaw<{ row: string }[]>`SELECT to_jsonb(r)::text AS row FROM activity_records r WHERE id = ${id}::uuid`)[0].row;
const calculationOf = async (id: string) =>
  JSON.parse((await owner.$queryRaw<{ c: string }[]>`SELECT calculation::text AS c FROM activity_records WHERE id = ${id}::uuid`)[0].c) as CalculationResultV3;
const recalculations = (id?: string) =>
  owner.auditLog.findMany({ where: { action: 'recalculate', organisationId: { in: [A.organisationId, B.organisationId] }, ...(id ? { entityId: id } : {}) } });
const auditCount = () => owner.auditLog.count({ where: { organisationId: { in: [A.organisationId, B.organisationId] } } });
const write = (manifest: GasRecalculationManifest, service = command()) =>
  service.run(manifest, manifest.records.length, { apply: true, operator: 'operator' });
async function refusedFor(run: Promise<unknown>): Promise<string> {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(GasRecalculationRefused);
  return (error as GasRecalculationRefused).problems.join('\n');
}
/** The SQLSTATE of a refusal, by a model query or a raw one. */
const sqlState = (error: unknown) =>
  ((error as { meta?: { code?: string } })?.meta?.code ?? /code: "([0-9A-Z]{5})"/.exec(String((error as Error)?.message))?.[1]) as string | undefined;

/** Every fact of the two tenants, and the factor library, but the named records' calculations. */
async function everythingElse(changed: readonly string[]): Promise<Record<string, string | null>> {
  const organisations = [A.organisationId, B.organisationId];
  const [facts] = await owner.$queryRaw<Record<string, string | null>[]>`
    SELECT
      (SELECT md5(string_agg((CASE WHEN r.id = ANY(${changed}::uuid[]) THEN to_jsonb(r) - 'calculation' ELSE to_jsonb(r) END)::text, '|' ORDER BY r.id))
         FROM activity_records r JOIN subsidiaries s ON s.id = r.subsidiary_id WHERE s.organisation_id = ANY(${organisations}::uuid[])) AS records,
      (SELECT md5(string_agg(to_jsonb(l)::text, '|' ORDER BY l.activity_record_id, l.evidence_id))
         FROM activity_record_evidence l JOIN subsidiaries s ON s.id = l.subsidiary_id WHERE s.organisation_id = ANY(${organisations}::uuid[])) AS links,
      (SELECT md5(string_agg(to_jsonb(e)::text, '|' ORDER BY e.id))
         FROM evidence e JOIN subsidiaries s ON s.id = e.subsidiary_id WHERE s.organisation_id = ANY(${organisations}::uuid[])) AS evidence,
      (SELECT md5(string_agg(to_jsonb(d)::text, '|' ORDER BY d.id)) FROM report_datasets d WHERE d.organisation_id = ANY(${organisations}::uuid[])) AS datasets,
      (SELECT md5(string_agg(to_jsonb(i)::text, '|' ORDER BY i.id)) FROM report_issuances i WHERE i.organisation_id = ANY(${organisations}::uuid[])) AS issuances,
      (SELECT md5(string_agg(to_jsonb(f)::text, '|' ORDER BY f.id)) FROM factor_releases f) AS releases,
      (SELECT md5(string_agg(to_jsonb(f)::text, '|' ORDER BY f.id)) FROM emission_factors f) AS factors`;
  return facts;
}

/** Two captured 2026 datasets holding the tenant's records, the second issued. */
async function twoDatasets(tenant: Tenant): Promise<{ open: string; issued: string; capture: (client?: PrismaService) => Promise<string> }> {
  const site = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Metered site', geographyCode: 'TR' } });
  const { boundaryId } = await createBoundary(owner, tenant, { locationId: site.id, frozen: true });
  const capture = async (client = runtime) =>
    (await new ReportDatasetsService(client, new AuditService(client)).capture(tenant.users.masterkey, { boundaryId } as never)).datasetId;
  const [open, issued] = [await capture(), await capture()];
  const artifact = randomUUID();
  await owner.$executeRaw`
    INSERT INTO report_issuances (id, organisation_id, dataset_id, reporting_year, canonicalization, dataset_fingerprint_hex, status, gaps, language,
      template, include_methodology_notes, include_evidence_summary, renderer_version, artifact_id, storage_path, size_bytes, sha256, referenced_subsidiary_ids, issued_by)
    SELECT ${randomUUID()}::uuid, d.organisation_id, d.id, d.reporting_year, d.canonicalization, d.fingerprint_hex, 'partial', '[{"code":"coverage_gap"}]'::jsonb, 'en',
      'executive_summary', false, false, 'int', ${artifact}::uuid, d.organisation_id::text || '/' || ${artifact} || '.pdf', 1, ${'c'.repeat(64)}, d.referenced_subsidiary_ids, d.captured_by
    FROM report_datasets d WHERE d.id = ${issued}::uuid`;
  return { open, issued, capture };
}

/** The figure a dataset holds for a record. */
async function figureIn(dataset: string, record: string): Promise<number> {
  const { content } = await owner.reportDataset.findUniqueOrThrow({ where: { id: dataset }, select: { content: true } });
  const { records } = JSON.parse(content) as { records: { id: string; calculation: { tCo2e: number } }[] };
  return records.find((r) => r.id === record)!.calculation.tCo2e;
}

describe('the list', () => {
  it('shows every group when there is nothing to list', async () => {
    const list = await command().list();
    expect(Object.keys(list.groups)).toEqual([...GAS_RECALCULATION_GROUPS]);
    expect(Object.values(list.counts).every((n) => n === 0)).toBe(true);
    expect(list).toMatchObject({ willChangeByInput: { volume: 0, grossEnergy: 0 }, voided: 0, datasets: [] });
  });

  it('puts each record in one group, over two organisations, names the unissued datasets and writes nothing', async () => {
    const placed: Record<string, string[]> = {
      legacy_or_uncalculated: [
        await gas({ edit: ({ snapshotSchema: _schema, ...rest }) => rest }),
        await gas({ status: 'draft', edit: () => ({ factorId: null, tCo2e: null, geographyCode: 'TR' }) }),
      ],
      two_meanings_decided: [
        await gas({ unit: 'standard_cubic_metres', parameters: { billedGcvKcalPerSm3: 9400 } }),
        await gas({ unit: 'standard_cubic_metres', parameters: { ncvKcalPerSm3: 8100 } }),
        await gas({ parameters: { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 } }),
      ],
      two_meanings_open: [await gas({ status: 'submitted', parameters: { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 } })],
      billed_8250_decided: [await gas({ parameters: { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 8250 } })],
      billed_8250_open: [await gas({ status: 'draft', parameters: { volumeCorrectionFactor: 1.2, billedGcvKcalPerSm3: 8250 } })],
      other_year: [await gas({ year: 2025 })],
      locked: [await gas({ status: 'locked' })],
      factor_differs: [
        await gas({ edit: (c) => ({ ...c, factorValue: c.factorValue * 1.01 }) }),
        await gas({ edit: (c) => ({ ...c, factorRelease: { ...c.factorRelease, edition: 'another edition' } }) }),
        // A figure the former rule does not give: the formula alone would not explain the change.
        await gas({ edit: (c) => ({ ...c, kgCo2e: c.kgCo2e * 2, tCo2e: c.tCo2e * 2 }) }),
      ],
      unchanged: [
        await gas({ parameters: { volumeCorrectionFactor: 1.2 } }),
        await gas({ unit: 'standard_cubic_metres', parameters: null }),
        await gas({ unit: 'kWh', parameters: { cvBasis: 'net' } }),
        await gas({ parameters: AT_REFERENCE }),
        await gas({ status: 'submitted', parameters: { volumeCorrectionFactor: 1.2 } }),
      ],
      open_changes: [
        await gas({ status: 'draft' }), await gas({ status: 'rejected' }), await gas({ status: 'submitted' }), await gas({ status: 'under_review' }),
        // The same figure, but the approval would find the snapshot stale.
        await gas({ status: 'submitted', parameters: AT_REFERENCE }),
      ],
      will_change: [
        await gas(), await gas({ unit: 'kWh', value: 12_000, parameters: GROSS }),
        await gas({ unit: 'MWh', value: 12, parameters: GROSS }), await gas({ tenant: B }),
      ],
    };
    const voided = await gas({ status: 'voided' });
    const { open } = await twoDatasets(A);
    const before = [await everythingElse([]), await auditCount()];

    const list = await command(runtime, NO_CAPABILITIES).list();
    for (const group of GAS_RECALCULATION_GROUPS) {
      expect([group, list.groups[group].map((e) => e.id).sort()]).toEqual([group, (placed[group] ?? []).sort()]);
      expect(list.counts[group]).toBe(placed[group]?.length ?? 0);
    }
    expect(list).toMatchObject({ voided: 1, corrected: 0 });
    expect(JSON.stringify(list)).not.toContain(voided);
    expect(list.willChangeByInput).toEqual({ volume: 2, grossEnergy: 2 });
    expect(list.groups.two_meanings_decided.map((e) => e.note).sort()).toEqual(['m3_ncv', 'sm3_billed_gcv', 'sm3_ncv']);
    expect(list.groups.factor_differs.map((e) => e.note).sort()).toEqual(['factor', 'factor', "not the former rule's: figure"]);
    expect(list.groups.two_meanings_decided.every((e) => e.oldTCo2e !== null && e.newTCo2e === null)).toBe(true);
    const metered = list.groups.will_change.find((e) => e.organisationId === B.organisationId)!;
    expect(metered).toMatchObject({ subsidiaryId: B.subsidiaryId, reportingYear: YEAR, periodValue: 'January', status: 'approved', activityUnit: 'cubic_metres' });
    expect(metered.newTCo2e!.toFixed(6)).toBe('2.388248');
    expect(metered.oldTCo2e!.toFixed(6)).not.toBe('2.388248');
    expect(list.groups.will_change.every((e) => e.oldHash !== null && e.newHash !== null)).toBe(true);
    // The issued one keeps its figure for good; the other can be captured again.
    const own = placed.will_change.filter((id) => id !== metered.id).sort();
    expect(list.datasets).toEqual([{ id: open, organisationId: A.organisationId, recordIds: own }]);

    expect([await everythingElse([]), await auditCount()]).toEqual(before);
  });

  it('keeps a closed year and an archived organisation apart', async () => {
    const id = await gas({ tenant: B });
    const group = async () => Object.entries((await command().list()).groups).flatMap(([g, entries]) => (entries.some((e) => e.id === id) ? [g] : []));
    expect(await group()).toEqual(['will_change']);
    const close = (scope: 'organisation' | 'company', subsidiaryId: string | null) =>
      owner.reportingYearClosure.create({
        data: {
          organisationId: B.organisationId, scope, subsidiaryId, reportingYear: YEAR, closedBy: B.users.masterkey.id,
          openKey: `${B.organisationId}:${YEAR}:${subsidiaryId ?? 'organisation'}`,
        },
      });
    const company = await close('company', B.subsidiaryId);
    expect(await group()).toEqual(['closed_year']);
    await owner.reportingYearClosure.delete({ where: { id: company.id } });
    const whole = await close('organisation', null);
    expect(await group()).toEqual(['closed_year']);
    await owner.reportingYearClosure.delete({ where: { id: whole.id } });
    await owner.organisation.update({ where: { id: B.organisationId }, data: { archivedAt: new Date() } });
    expect(await group()).toEqual(['archived_organisation']);
  });

  it('gives names in the private file alone', async () => {
    const id = await gas();
    const { list, csv } = await command().listWithNames();
    const { legalName } = await owner.subsidiary.findUniqueOrThrow({ where: { id: A.subsidiaryId } });
    expect(csv).toContain(legalName);
    expect(csv).toContain(id);
    expect(csv).not.toContain('null');
    expect(JSON.stringify([list, manifestOf(list)])).not.toContain(legalName);
    expect(parseManifest(JSON.stringify(manifestOf(list)))).toEqual(manifestOf(list));
  });
});

describe('the run', () => {
  it('compares and writes nothing without the instruction to write, by the reading login too', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const before = [await wholeRow(id), await auditCount()];
    const report = await command(runtime, NO_CAPABILITIES).run(manifest, 1, { apply: false });
    expect(report).toMatchObject({ mode: 'dry_run', expected: 1, alreadyDone: [] });
    expect(report.changed.map((c) => [c.id, c.newTCo2e!.toFixed(6)])).toEqual([[id, '2.388248']]);
    expect([await wholeRow(id), await auditCount()]).toEqual(before);
  });

  it('writes the exact list: the calculation alone, one whole audit row each, and nothing anywhere else', async () => {
    const changing = [await gas(), await gas({ unit: 'kWh', value: 12_000, parameters: GROSS }), await gas({ tenant: B })].sort();
    const own = await owner.activityRecord.findMany({ where: { id: { in: changing }, subsidiaryId: A.subsidiaryId }, select: { id: true } });
    await attachEvidence(owner, A, own.map((r) => r.id));
    await gas({ year: 2025 });
    await gas({ status: 'locked' });
    await gas({ parameters: { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 } });
    await gas({ status: 'draft' });
    const { open, capture } = await twoDatasets(A);
    const old = new Map(await Promise.all(changing.map(async (id) => [id, await calculationOf(id)] as const)));
    const manifest = manifestOf(await command().list());
    expect(manifest.records.map((r) => r.id)).toEqual(changing);
    // Captured after the list was approved: only the run itself can name it.
    const late = await capture();
    const holding = [open, late].sort().map((id) => ({ id, organisationId: A.organisationId, recordIds: own.map((r) => r.id).sort() }));
    const before = await everythingElse(changing);
    const audits = await auditCount();

    const report = await write(manifest);
    expect(report).toMatchObject({ mode: 'apply', expected: 3, alreadyDone: [], datasets: holding });
    expect(report.changed.map((c) => c.id)).toEqual(changing);
    expect(await everythingElse(changing)).toEqual(before);
    expect(await auditCount()).toBe(audits + 3);

    for (const item of manifest.records) {
      const now = await calculationOf(item.id);
      const was = old.get(item.id)!;
      expect(calculationHash(now)).toBe(item.newHash);
      // The factor, its release and the inputs are the approved ones.
      for (const key of ['factorId', 'factorValue', 'factorRelease', 'conversion', 'version', 'gasCoverage', 'inputValue', 'inputUnit', 'dataYear'] as const) {
        expect(now[key]).toEqual(was[key]);
      }
      expect(now.tCo2e).not.toBe(was.tCo2e);
      const [entry, ...more] = await recalculations(item.id);
      expect(more).toEqual([]);
      expect(entry).toMatchObject({ userId: null, role: null, entity: 'activity_record', diff: { reason: 'natural_gas_v31', operator: 'operator', hashes: { before: item.oldHash, after: item.newHash } } });
      // The old calculation is rebuilt from its audit row, to the digit.
      const [images] = await owner.$queryRaw<{ before: string; after: string }[]>`
        SELECT (diff #> '{before,calculation}')::text AS before, (diff #> '{after,calculation}')::text AS after FROM audit_log WHERE id = ${entry.id}::uuid`;
      expect(calculationHash(JSON.parse(images.before))).toBe(item.oldHash);
      expect(calculationHash(JSON.parse(images.after))).toBe(item.newHash);
    }

    // What the engine gives now: no later check calls the figure stale.
    const metered = await owner.activityRecord.findFirstOrThrow({ where: { id: { in: changing }, subsidiaryId: B.subsidiaryId } });
    const fresh = (await new CalculationsService(runtime, INT_FACTOR_POLICY, ENABLED).compute({
      category: 'Natural Gas', activityType: null, geographyCode: 'TR', reportingYear: YEAR, reportingPeriod: 'monthly',
      value: metered.activityValue, unit: metered.activityUnit, parameters: metered.parameters,
    } as never)) as ActivityCalculationSnapshot;
    expect(compareSnapshots(await calculationOf(metered.id), fresh)).toMatchObject({ stale: false });

    // The stored dataset keeps the old figure; one captured now holds the new.
    const figures = async (id: string) => {
      const { content } = await owner.reportDataset.findUniqueOrThrow({ where: { id }, select: { content: true } });
      const { records } = JSON.parse(content) as { records: { id: string; calculation: { tCo2e: number } }[] };
      return records.filter((r) => own.some((o) => o.id === r.id)).map((r) => [r.id, r.calculation.tCo2e]).sort();
    };
    const inA = report.changed.filter((c) => own.some((r) => r.id === c.id));
    expect(await figures(open)).toEqual(inA.map((c) => [c.id, c.oldTCo2e]).sort());
    expect(await figures(await capture())).toEqual(inA.map((c) => [c.id, c.newTCo2e]).sort());

    // A repeat writes nothing.
    const rows = await Promise.all(changing.map(wholeRow));
    const auditsNow = await auditCount();
    // It still names the two that hold the old figures, and not the one captured since.
    expect(await write(manifest)).toMatchObject({ changed: [], alreadyDone: changing, datasets: holding });
    expect(await Promise.all(changing.map(wholeRow))).toEqual(rows);
    expect(await auditCount()).toBe(auditsNow);
    expect((await command().list()).counts).toMatchObject({ will_change: 0, unchanged: 3 });
  });

  it('refuses the whole file for one changed, added, withdrawn or foreign record, a wrong count or a wrong hash', async () => {
    const [first, second] = [await gas(), await gas()];
    const manifest = manifestOf(await command().list());
    const rows = async () => Promise.all([first, second].map(wholeRow));
    const before = await rows();
    const refused = async (file: GasRecalculationManifest, words: RegExp, count = file.records.length) => {
      expect(await refusedFor(command().run(file, count, { apply: true, operator: 'operator' }))).toMatch(words);
      expect(await rows()).toEqual(before);
      expect(await recalculations()).toEqual([]);
    };
    const edit = (change: Partial<GasRecalculationManifest['records'][number]>) =>
      ({ ...manifest, records: manifest.records.map((r) => (r.id === second ? { ...r, ...change } : r)) });

    await refused(manifest, /not the expected 3/, 3);
    await refused(edit({ oldHash: 'a'.repeat(64) }), /changed after the list/);
    await refused(edit({ newHash: 'b'.repeat(64) }), /not the listed one/);
    // The two hashes of one record swapped: its stored calculation is then the "new" one.
    const swapped = manifest.records.find((r) => r.id === second)!;
    await refused(edit({ oldHash: swapped.newHash, newHash: swapped.oldHash }), new RegExp(`${second}: its calculation changed after the list`));
    await refused(edit({ id: randomUUID() }), /not a natural gas record[\s\S]*not in the file/);
    await refused({ ...manifest, records: manifest.records.filter((r) => r.id === first) }, /would change and is not in the file/);
    const outside = await gas({ parameters: { volumeCorrectionFactor: 1.2, ncvKcalPerSm3: 8250 } });
    await refused({ ...manifest, records: [...manifest.records, { id: outside, oldHash: 'a'.repeat(64), newHash: 'b'.repeat(64) }] }, /two_meanings_decided/);
    // A record that may not change, named as already done by the calculation it holds.
    for (const id of [outside, await gas({ parameters: AT_REFERENCE }), await gas({ year: 2025 })]) {
      const held = { id, oldHash: 'a'.repeat(64), newHash: calculationHash(await calculationOf(id)) };
      await refused({ ...manifest, records: [...manifest.records, held] }, new RegExp(`${id}: may not be recalculated`));
      await refused({ ...manifest, records: [held] }, new RegExp(`${id}: may not be recalculated`));
      expect(await refusedFor(command().run({ ...manifest, records: [...manifest.records, held] }, 3, { apply: false }))).toContain(id);
    }
    const added = await gas();
    await refused(manifest, new RegExp(`${added}: would change`));
    await owner.activityRecord.update({ where: { id: added }, data: { status: 'voided' } });
    await owner.activityRecord.update({ where: { id: second }, data: { status: 'voided' } });
    before[1] = await wholeRow(second);
    await refused(manifest, new RegExp(`${second}: not a natural gas record of Türkiye, or voided`));
  });

  it('knows a repeat by the record\'s history alone, also after a lost answer and a later period lock', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    // The transaction commits and its answer never arrives.
    const confined = command();
    const { prisma } = confined as unknown as { prisma: PrismaService };
    const loses = async (work: never, options: { isolationLevel?: string }) => {
      const result = await prisma.$transaction(work, options as object);
      if (options.isolationLevel !== undefined) return result;
      throw new Error('connection lost');
    };
    Object.assign(confined, { prisma: new Proxy(prisma, { get: (target, key) => (key === '$transaction' ? loses : (Reflect.get(target, key) as unknown)) }) });
    await expect(write(manifest, confined)).rejects.toThrow('connection lost');
    const row = await wholeRow(id);
    expect(calculationHash(await calculationOf(id))).toBe(manifest.records[0].newHash);
    expect(await write(manifest)).toMatchObject({ changed: [], alreadyDone: [id] });

    // Another pair of hashes is not the correction that was made.
    const other = (change: object) => ({ ...manifest, records: [{ ...manifest.records[0], ...change }] });
    expect(await refusedFor(write(other({ oldHash: 'a'.repeat(64) })))).toMatch(/may not be recalculated/);
    const [{ oldHash, newHash }] = manifest.records;
    expect(await refusedFor(write(other({ oldHash: newHash, newHash: oldHash })))).toMatch(/may not be recalculated/);
    expect(await wholeRow(id)).toBe(row);

    await owner.activityRecord.update({ where: { id }, data: { status: 'locked' } });
    expect(await command(runtime, NO_CAPABILITIES).run(manifest, 1, { apply: false })).toMatchObject({ changed: [], alreadyDone: [id] });
    expect(await recalculations(id)).toHaveLength(1);
  });

  it('still counts a record as done once it is voided, names the dataset with its old figure, and never one voided before', async () => {
    const [id, never] = [await gas(), await gas()];
    const { open } = await twoDatasets(A);
    const manifest = manifestOf(await command().list());
    const early = { ...manifest, records: manifest.records.filter((r) => r.id === never) };
    await owner.activityRecord.update({ where: { id: never }, data: { status: 'voided', varianceReason: 'Entered twice' } });
    expect(await refusedFor(command().run(early, 1, { apply: false }))).toMatch(/or voided/);
    const rest = { ...manifest, records: manifest.records.filter((r) => r.id === id) };
    await write(rest);
    await owner.activityRecord.update({ where: { id }, data: { status: 'voided', varianceReason: 'Entered twice' } });
    expect(await write(rest)).toMatchObject({ changed: [], alreadyDone: [id], datasets: [{ id: open }] });
    expect(await recalculations(id)).toHaveLength(1);
  });

  it('ends with one list that names every stale dataset, over two files, a lost answer, an unlocked period and a void', async () => {
    const [first, later] = [await gas(), await gas({ tenant: B })];
    const january = { subsidiaryId: B.subsidiaryId, reportingYear: YEAR, reportingPeriod: 'monthly', periodValue: 'January' } as const;
    const locks = lifecycleServices(runtime, undefined, ENABLED).periodLocks;
    const { id: lock } = await locks.lock(B.users.masterkey, january as never);
    const [ofA, ofB] = [await twoDatasets(A), await twoDatasets(B)];
    const listA = await command().list();
    expect([listA.counts.locked, listA.counts.will_change, listA.corrected]).toEqual([1, 1, 0]);
    const fileA = manifestOf(listA);
    // The write commits; its answer is lost, so nobody has a report of its datasets.
    await write(fileA);

    await locks.unlock(B.users.masterkey, lock);
    const readback = await refusedFor(command().run(fileA, 1, { apply: false }));
    expect(readback).toBe(`${later}: would change and is not in the file`);
    const listB = await command().list();
    expect(listB).toMatchObject({ corrected: 1, counts: { will_change: 1 } });
    expect(listB.datasets.map((d) => d.id).sort()).toEqual([ofA.open, ofB.open].sort());
    const fileB = manifestOf(listB);
    expect(fileB.records.map((r) => r.id)).toEqual([later]);
    // One file's report knows its own records alone.
    expect((await write(fileB)).datasets).toEqual([{ id: ofB.open, organisationId: B.organisationId, recordIds: [later] }]);

    await owner.activityRecord.update({ where: { id: first }, data: { status: 'voided', varianceReason: 'Entered twice' } });
    const again = await ofB.capture();
    // Only this correction counts: neither a person's entry nor one for another reason.
    for (const other of [
      { userId: B.users.masterkey.id, entityId: later, reason: 'natural_gas_v31' },
      { userId: null, entityId: later, reason: 'another_reason' },
    ]) {
      await owner.auditLog.create({ data: {
        organisationId: B.organisationId, userId: other.userId, action: 'recalculate', entity: 'activity_record', entityId: other.entityId,
        diff: { reason: other.reason, after: { calculation: { snapshotSchema: 3, tCo2e: 999 } } },
      } });
    }
    const before = [await everythingElse([]), await auditCount()];
    const final = await command(runtime, NO_CAPABILITIES).list();
    expect(final).toMatchObject({ corrected: 2, counts: { will_change: 0 } });
    expect([...final.datasets].sort((a, b) => (a.recordIds[0] === first ? -1 : 1) - (b.recordIds[0] === first ? -1 : 1))).toEqual([
      { id: ofA.open, organisationId: A.organisationId, recordIds: [first] },
      { id: ofB.open, organisationId: B.organisationId, recordIds: [later] },
    ]);
    // Neither the issued ones nor one captured with the corrected figure.
    expect(final.datasets.map((d) => d.id)).not.toContain(again);
    expect([await everythingElse([]), await auditCount()]).toEqual(before);
  });

  it('does not count a corrected record as done once its figure is another one', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    await write(manifest);
    await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('tonyai.gas_recalculation', pg_current_xact_id()::text, true)`;
      await tx.$executeRaw`UPDATE activity_records SET calculation = jsonb_set(calculation, '{tCo2e}', '1.5'::jsonb) WHERE id = ${id}::uuid`;
    });
    expect(await refusedFor(write(manifest))).toMatch(/may not be recalculated|changed after the list/);
    expect(await recalculations(id)).toHaveLength(1);
  });

  it('refuses with the capability off and for the application\'s login', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const before = await wholeRow(id);
    expect(await refusedFor(write(manifest, command(owner, NO_CAPABILITIES)))).toMatch(/natural_gas_v31 is off/);
    expect(await refusedFor(write(manifest, command(runtime)))).toMatch(/database owner/);
    expect(await wholeRow(id)).toBe(before);
    expect(await recalculations()).toEqual([]);
  });

  it('keeps nothing of a run that fails in the middle', async () => {
    const ids = [await gas(), await gas(), await gas()];
    const manifest = manifestOf(await command().list());
    const before = await Promise.all(ids.map(wholeRow));
    let inserts = 0;
    const failing = owner.$extends({
      query: { auditLog: { async create({ args, query }) {
        inserts += 1;
        if (inserts === 2) throw new Error('injected');
        return query(args);
      } } },
    }) as unknown as PrismaService;
    await expect(write(manifest, command(failing))).rejects.toThrow('injected');
    expect(inserts).toBe(2);
    expect(await Promise.all(ids.map(wholeRow))).toEqual(before);
    expect(await recalculations()).toEqual([]);
    expect((await write(manifest)).changed).toHaveLength(3);
  });
});

describe('the database\'s exception', () => {
  const SETTING = Prisma.sql`SELECT set_config('tonyai.gas_recalculation', pg_current_xact_id()::text, true)`;
  const figure = Prisma.sql`"calculation" = jsonb_set("calculation", '{tCo2e}', '1.5'::jsonb)`;
  /** The SQLSTATE the change is refused with, or null when it goes through. Always rolled back. */
  async function attempt(id: string, options: { client?: PrismaService; prepare?: (tx: Client) => Promise<unknown>; set?: Prisma.Sql } = {}): Promise<string | null | undefined> {
    const { client = owner, prepare = (tx) => tx.$executeRaw(SETTING), set = figure } = options;
    try {
      await withRollback(client, async (tx) => {
        await prepare(tx);
        expect(await tx.$executeRaw`UPDATE "activity_records" SET ${set} WHERE "id" = ${id}::uuid`).toBe(1);
      });
      return null;
    } catch (error) {
      return sqlState(error);
    }
  }

  it('lets the owner change an approved 2026 gas calculation inside the marked transaction only', async () => {
    const id = await gas();
    expect(await attempt(id)).toBeNull();
    expect(await attempt(id, { prepare: async () => undefined })).toBe('TA001');
    expect(await attempt(id, { prepare: (tx) => tx.$executeRaw`SELECT set_config('tonyai.gas_recalculation', 'on', true)` })).toBe('TA001');
    // The runtime login with the setting imitated, and the owner acting as another role.
    expect(await attempt(id, { client: runtime })).toBe('TA001');
    expect(await attempt(id, {
      prepare: async (tx) => {
        await tx.$executeRaw(SETTING);
        await tx.$executeRaw`SET LOCAL ROLE service_role`;
      },
    })).not.toBeNull();
    // A setting that outlived its own transaction, on the same connection.
    const single = connectOwner(1);
    try {
      await single.$transaction((tx) => tx.$executeRaw`SELECT set_config('tonyai.gas_recalculation', pg_current_xact_id()::text, false)`);
      const [{ kept }] = await single.$queryRaw<{ kept: string }[]>`SELECT current_setting('tonyai.gas_recalculation', true) AS kept`;
      expect(kept).toMatch(/^\d+$/);
      expect(await attempt(id, { client: single, prepare: async () => undefined })).toBe('TA001');
    } finally {
      await single.$disconnect();
    }
  });

  it('stays closed for every other record and calculation', async () => {
    const electricity = await createRecord(owner, A, { status: 'approved', calculation: { ...(await calculationOf(await gas())), category: 'Electricity' } as never });
    expect(await attempt(electricity.id)).toBe('TA001');
    expect(await attempt(await gas({ year: 2025 }))).toBe('TA001');
    for (const status of ['submitted', 'under_review', 'locked', 'voided'] as const) expect([status, await attempt(await gas({ status }))]).toEqual([status, 'TA001']);
    const id = await gas();
    for (const value of [Prisma.sql`NULL`, Prisma.sql`'null'::jsonb`, Prisma.sql`'[]'::jsonb`, Prisma.sql`"calculation" - 'geographyCode'`, Prisma.sql`jsonb_set("calculation", '{geographyCode}', '"UK"')`]) {
      expect(await attempt(id, { set: Prisma.sql`"calculation" = ${value}` })).toBe('TA001');
    }
    expect(await attempt(await gas({ edit: (c) => ({ ...c, geographyCode: 'UK' }) }))).toBe('TA001');
  });

  it('refuses the change together with any other column of the record', async () => {
    const id = await gas();
    const columns = await owner.$queryRaw<{ name: string; type: string }[]>`
      SELECT column_name AS name, udt_name AS type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'activity_records' AND is_generated = 'NEVER' AND column_name <> 'calculation' ORDER BY 1`;
    expect(columns.length).toBeGreaterThan(20);
    const other = (name: string, type: string): string => {
      const column = `"${name}"`;
      if (type === 'uuid') return 'gen_random_uuid()';
      if (type === 'text' || type === 'varchar') return `coalesce(${column}, '') || 'x'`;
      if (type === 'bool') return `NOT coalesce(${column}, false)`;
      if (type === 'jsonb') return `'{"x": 1}'::jsonb`;
      if (type.startsWith('timestamp')) return `now() - interval '9 days'`;
      if (type === 'date') return `current_date - 9`;
      if (type.startsWith('int') || type.startsWith('float') || type === 'numeric') return `coalesce(${column}, 0) + 1`;
      if (type === 'ActivityRecordStatus' || name === 'status') return `'voided'`;
      throw new Error(`No other value for ${name} (${type})`);
    };
    for (const { name, type } of columns) {
      const set = Prisma.raw(`"calculation" = jsonb_set("calculation", '{tCo2e}', '1.5'::jsonb), "${name}" = ${other(name, type)}`);
      expect([name, await attempt(id, { set })]).toEqual([name, expect.stringMatching(/^TA\d{3}$/)]);
    }
    // However the session prints numbers: a rounded text form would hide the change.
    const changed = await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('tonyai.gas_recalculation', pg_current_xact_id()::text, true), set_config('extra_float_digits', '-15', true)`;
      return tx.$executeRaw`UPDATE activity_records SET calculation = jsonb_set(calculation, '{tCo2e}', '1.5'::jsonb), activity_value = activity_value * 1.04 WHERE id = ${id}::uuid`;
    }).then(() => null, sqlState);
    expect(changed).toBe('TA001');
  });

  it('leaves the closed-year and archived-organisation guards standing', async () => {
    const id = await gas({ tenant: B });
    const closure = await owner.reportingYearClosure.create({
      data: { organisationId: B.organisationId, scope: 'organisation', reportingYear: YEAR, closedBy: B.users.masterkey.id, openKey: `${B.organisationId}:${YEAR}:organisation` },
    });
    expect(await attempt(id)).toBe('TA033');
    await owner.reportingYearClosure.delete({ where: { id: closure.id } });
    await owner.organisation.update({ where: { id: B.organisationId }, data: { archivedAt: new Date() } });
    expect(await attempt(id)).toBe('TA036');
  });
});

/** Waits until some session is blocked by `pid`, or `pending` settles. */
async function blockedBy(pid: number, pending: Promise<unknown>): Promise<'blocked' | 'settled'> {
  let settled = false;
  void pending.then(() => (settled = true), () => (settled = true));
  for (let i = 0; i < 500 && !settled; i += 1) {
    const [{ found }] = await runtime.$queryRaw<{ found: boolean }[]>`
      SELECT EXISTS (SELECT FROM pg_locks l WHERE NOT l.granted AND ${pid}::int = ANY(pg_blocking_pids(l.pid))) AS found`;
    if (found) return 'blocked';
    await new Promise((r) => setTimeout(r, 20));
  }
  return 'settled';
}

describe('beside other sessions', () => {
  const voids = (client: PrismaService, id: string) => lifecycleServices(client, undefined, ENABLED).records.void(A.users.masterkey, id, 'Entered twice');
  const locks = (client: PrismaService) =>
    lifecycleServices(client, undefined, ENABLED).periodLocks.lock(A.users.masterkey, {
      subsidiaryId: A.subsidiaryId, reportingYear: YEAR, reportingPeriod: 'monthly', periodValue: 'January',
    } as never);
  const closes = (client: PrismaService) =>
    client.reportingYearClosure.create({
      data: { organisationId: A.organisationId, scope: 'organisation', reportingYear: YEAR, closedBy: A.users.masterkey.id, openKey: `${A.organisationId}:${YEAR}:organisation` },
    });
  const CASES = [
    ['a void', voids, 'voided', connect],
    ['a period lock', (client: PrismaService) => locks(client), 'locked', connect],
    ['a closing year', (client: PrismaService) => closes(client), 'approved', connectOwner],
  ] as const;

  it.each(CASES)('%s that comes second waits for the run, and then applies to the corrected record', async (_name, act, status, open) => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const other = open(1);
    const hold = holdBefore(owner, 'AuditLog', 'create');
    try {
      const pid = await backendPid(other);
      const run = write(manifest, command(hold.client));
      await hold.reached(30_000);
      const second = act(other, id);
      expect(await settledOrBlocked(second, pid, runtime)).toBe('blocked');
      hold.release();
      expect((await run).changed).toHaveLength(1);
      await second;
      expect((await owner.activityRecord.findUniqueOrThrow({ where: { id } })).status).toBe(status);
      expect(calculationHash(await calculationOf(id))).toBe(manifest.records[0].newHash);
      expect(await recalculations(id)).toHaveLength(1);
    } finally {
      hold.release();
      await other.$disconnect();
    }
  });

  it.each(CASES)('%s that comes first makes the run wait, and then refuses it whole', async (_name, act, status, open) => {
    const [id, beside] = [await gas(), await gas({ tenant: B })];
    const manifest = manifestOf(await command().list());
    const before = await calculationOf(id);
    const other = open(1);
    try {
      const pid = await backendPid(other);
      // The act's own transaction, held before its commit by a slow last step.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const arrived = new Promise<void>((r) => (reached = r));
      const client = _name === 'a closing year' ? null : (other.$extends({
        query: { auditLog: { async create({ args, query }) {
          const row = await query(args);
          reached();
          await gate;
          return row;
        } } },
      }) as unknown as PrismaService);
      const first = client
        ? act(client, id)
        : other.$transaction(async (tx) => {
            await closes(tx as unknown as PrismaService);
            reached();
            await gate;
          }, { timeout: 30_000 });
      await arrived;
      const run = write(manifest);
      run.catch(() => undefined);
      expect(await blockedBy(pid, run)).toBe('blocked');
      release();
      await first;
      expect(await refusedFor(run)).toContain(id);
      expect((await owner.activityRecord.findUniqueOrThrow({ where: { id } })).status).toBe(status);
      expect(await calculationOf(id)).toEqual(before);
      expect(await recalculations()).toEqual([]);
      expect(calculationHash(await calculationOf(beside))).toBe(manifest.records.find((r) => r.id === beside)!.oldHash);
    } finally {
      await other.$disconnect();
    }
  });
});

describe('beside a writer that keeps its lock (F17)', () => {
  it.each([
    ['a record', (id: string) => Prisma.sql`SELECT id FROM activity_records WHERE id = ${id}::uuid FOR UPDATE`],
    ['the dataset table', () => Prisma.sql`LOCK TABLE report_datasets IN ROW EXCLUSIVE MODE`],
    // Read on the second connection alone, while the run holds its own locks.
    ['the history', () => Prisma.sql`LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE`],
    ['the factor library', () => Prisma.sql`LOCK TABLE emission_factors IN ACCESS EXCLUSIVE MODE`],
  ])('gives %s up while it is still held, says that nothing was written, and takes the same file again', async (_name, lock) => {
    const [first, second] = [await gas(), await gas({ tenant: B })];
    const manifest = manifestOf(await command().list());
    const [rows, audits] = [await Promise.all([first, second].map(wholeRow)), await auditCount()];
    const other = connectOwner(1);
    const [taken, gate] = [deferred(), deferred()];
    const holder = other.$transaction(async (tx) => {
      await tx.$executeRaw(lock(second));
      taken.resolve();
      await gate.promise;
    }, { timeout: 90_000 });
    try {
      await Promise.race([taken.promise, holder]);
      const started = Date.now();
      expect(await refusedFor(write(manifest))).toBe('another writer kept a lock that this command needs: run the same command again');
      expect(await Promise.race([holder.then(() => 'released'), Promise.resolve('held')])).toBe('held');
      expect(Date.now() - started).toBeLessThan(40_000);
      // Its own locks are gone with it: a writer that waited for them is let through.
      const [{ held }] = await owner.$queryRaw<{ held: number }[]>`
        SELECT count(*)::int AS held FROM pg_locks WHERE relation = 'report_datasets'::regclass AND mode = 'ShareLock'`;
      expect(held).toBe(0);
    } finally {
      gate.resolve();
      await holder;
      await other.$disconnect();
    }
    expect(await Promise.all([first, second].map(wholeRow))).toEqual(rows);
    expect(await auditCount()).toBe(audits);
    // No pooled connection keeps the bound: each of the five is asked at once.
    const bounds = await Promise.all(Array.from({ length: 5 }, () => owner.$queryRaw<{ bound: string }[]>`SELECT current_setting('lock_timeout') AS bound, pg_sleep(0.2)::text`));
    expect(new Set(bounds.map(([b]) => b.bound))).toEqual(new Set(['0']));
    expect(await write(manifest)).toMatchObject({ mode: 'apply', changed: [first, second].sort().map((id) => ({ id })), alreadyDone: [] });
  }, 90_000);

  it('gives its reads only the time that is left of the write', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const service = command();
    const { prisma } = service as unknown as { prisma: PrismaService };
    const readTimes: number[] = [];
    const watched = new Proxy(prisma, {
      get: (target, key) => (key !== '$transaction'
        ? (Reflect.get(target, key) as unknown)
        : (work: never, options: { isolationLevel?: string; timeout: number }) => {
          if (options.isolationLevel !== undefined) readTimes.push(options.timeout);
          return target.$transaction(work, options as object);
        }),
    });
    Object.assign(service, { prisma: watched });
    const other = connectOwner(1);
    const taken = deferred();
    const holder = other.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM activity_records WHERE id = ${id}::uuid FOR UPDATE`;
      taken.resolve();
      await tx.$executeRaw`SELECT pg_sleep(2)::text`;
    }, { timeout: 30_000 });
    try {
      await Promise.race([taken.promise, holder]);
      expect(await write(manifest, service)).toMatchObject({ changed: [{ id }] });
    } finally {
      await holder;
      await other.$disconnect();
    }
    expect(readTimes[0]).toBeGreaterThan(60_000);
    expect(readTimes[0]).toBeLessThan(119_000);
  });

  it.each([
    ['the history', Prisma.sql`LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE`],
    ['the datasets', Prisma.sql`LOCK TABLE report_datasets IN ACCESS EXCLUSIVE MODE`],
  ])('bounds the list and the dry run too, which wrote nothing: %s', async (_name, lock) => {
    await gas();
    const manifest = manifestOf(await command().list());
    const other = connectOwner(1);
    const [taken, gate] = [deferred(), deferred()];
    const holder = other.$transaction(async (tx) => {
      await tx.$executeRaw(lock);
      taken.resolve();
      await gate.promise;
    }, { timeout: 90_000 });
    try {
      await Promise.race([taken.promise, holder]);
      const started = Date.now();
      const answers = await Promise.all([refusedFor(command().list()), refusedFor(command(runtime).run(manifest, 1, { apply: false }))]);
      expect(await Promise.race([holder.then(() => 'released'), Promise.resolve('held')])).toBe('held');
      expect(Date.now() - started).toBeLessThan(40_000);
      expect(new Set(answers)).toEqual(new Set(['another writer kept a lock that this command needs: run the same command again']));
    } finally {
      gate.resolve();
      await holder;
      await other.$disconnect();
    }
  }, 90_000);

  it.each([
    ['whose commit was answered too late', new Prisma.PrismaClientKnownRequestError('Transaction already closed', { code: 'P2028', clientVersion: 'test' }), false],
    ['whose report then met a lock', new Prisma.PrismaClientKnownRequestError('Raw query failed', { code: 'P2010', clientVersion: 'test', meta: { code: '55P03', message: 'lock timeout' } }), true],
  ])('never says so of a run %s: it stands', async (_name, error, afterCommit) => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const service = command();
    const { prisma } = service as unknown as { prisma: PrismaService };
    let committed = false;
    const late = new Proxy(prisma, {
      get: (target, key) => key !== '$transaction' ? (Reflect.get(target, key, target) as unknown)
        : async (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: { isolationLevel?: string }) => {
          const write = options.isolationLevel === undefined;
          if (!write && committed) throw error;
          const result = await target.$transaction(work, options as object);
          if (!write) return result;
          committed = true;
          if (afterCommit) return result;
          throw error;
        },
    });
    Object.defineProperty(service, 'prisma', { value: late });
    await expect(write(manifest, service)).rejects.toBe(error);
    expect(await write(manifest)).toMatchObject({ changed: [], alreadyDone: [id] });
  });
});

describe('beside a report dataset\'s capture', () => {
  it('waits for a capture that already read the old figure, and names its dataset', async () => {
    const id = await gas();
    const { open, capture } = await twoDatasets(A);
    const manifest = manifestOf(await command().list());
    const other = connect(1);
    const hold = holdBefore(other, 'ReportDataset', 'create');
    try {
      const pid = await backendPid(other);
      const pending = capture(hold.client);
      await hold.reached(30_000);
      const run = write(manifest);
      expect(await blockedBy(pid, run)).toBe('blocked');
      hold.release();
      const late = await pending;
      const report = await run;
      expect(await figureIn(late, id)).toBe(report.changed[0].oldTCo2e);
      expect(report.datasets.map((d) => d.id).sort()).toEqual([open, late].sort());
    } finally {
      hold.release();
      await other.$disconnect();
    }
  });

  it('makes a capture that starts during the run wait, and read the corrected figure', async () => {
    const id = await gas();
    const { open, capture } = await twoDatasets(A);
    const manifest = manifestOf(await command().list());
    const other = connect(1);
    const hold = holdBefore(owner, 'AuditLog', 'create');
    try {
      const pid = await backendPid(other);
      const run = write(manifest, command(hold.client));
      await hold.reached(30_000);
      const pending = capture(other);
      expect(await settledOrBlocked(pending, pid, runtime)).toBe('blocked');
      hold.release();
      const report = await run;
      expect(await figureIn(await pending, id)).toBe(report.changed[0].newTCo2e);
      expect(report.datasets.map((d) => d.id)).toEqual([open]);
    } finally {
      hold.release();
      await other.$disconnect();
    }
  });
});

describe('beside a capture that has frozen its declaration', () => {
  it('holds it at its own lock, and stamps it with the time of the figures it read', async () => {
    const id = await gas();
    const { open, capture } = await twoDatasets(A);
    const manifest = manifestOf(await command().list());
    const other = connect(1);
    const hold = holdBefore(owner, 'AuditLog', 'create');
    const [frozen, go] = [deferred(), deferred()];
    // Between the capture's two transactions it holds no year lock: only the table lock is left to stop it.
    let transactions = 0;
    const paused = async (...args: Parameters<PrismaService['$transaction']>) => {
      transactions += 1;
      if (transactions === 2) {
        frozen.resolve();
        await go.promise;
      }
      return other.$transaction(...args);
    };
    const client = new Proxy(other, { get: (target, key) => (key === '$transaction' ? paused : (Reflect.get(target, key) as unknown)) });
    try {
      const pid = await backendPid(other);
      const pending = capture(client);
      await frozen.promise;
      const run = write(manifest, command(hold.client));
      await hold.reached(30_000);
      go.resolve();
      expect(await settledOrBlocked(pending, pid, runtime)).toBe('blocked');
      const waits = await runtime.$queryRaw<{ on: string | null }[]>`
        SELECT relation::regclass::text AS "on" FROM pg_locks WHERE pid = ${pid}::int AND NOT granted`;
      expect(waits).toEqual([{ on: 'report_datasets' }]);
      const [{ before }] = await runtime.$queryRaw<{ before: Date }[]>`SELECT clock_timestamp() AS before`;
      hold.release();
      const report = await run;
      const late = await pending;
      expect(await figureIn(late, id)).toBe(report.changed[0].newTCo2e);
      expect(report.datasets.map((d) => d.id)).toEqual([open]);
      const { capturedAt } = await owner.reportDataset.findUniqueOrThrow({ where: { id: late }, select: { capturedAt: true } });
      expect(capturedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    } finally {
      go.resolve();
      hold.release();
      await other.$disconnect();
    }
  });
});

describe('beside a factor release that changes its standing', () => {
  const EDITION = { publisher: 'IPCC', edition: 'TONYAI-EF-TR-2026.11-AR6-V2.1' };
  /** The real statement of a withdrawal, by the loader's login; every caller here rolls it back. */
  const withdraws = (tx: Client) => tx.$executeRaw`
    UPDATE factor_releases SET status = 'withdrawn', withdrawn_by = 'TonyAI test', withdrawal_reason = 'int test'
    WHERE publisher = ${EDITION.publisher} AND edition = ${EDITION.edition}`;

  it('makes a withdrawal that comes second wait until the corrected figures are committed', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const loader = connectLoader(1);
    const hold = holdBefore(owner, 'AuditLog', 'create');
    try {
      const pid = await backendPid(loader);
      const run = write(manifest, command(hold.client));
      await hold.reached(30_000);
      const withdrawal = withRollback(loader, async (tx) => {
        await withdraws(tx);
        return calculationHash(await calculationOf(id));
      });
      expect(await settledOrBlocked(withdrawal, pid, runtime)).toBe('blocked');
      hold.release();
      expect((await run).changed).toHaveLength(1);
      expect(await withdrawal).toBe(manifest.records[0].newHash);
    } finally {
      hold.release();
      await loader.$disconnect();
    }
  });

  it('waits for a withdrawal that comes first, prices after it, and refuses the whole file', async () => {
    const [id, beside] = [await gas(), await gas({ tenant: B })];
    const manifest = manifestOf(await command().list());
    const { id: releaseId } = await owner.factorRelease.findUniqueOrThrow({ where: { publisher_edition: EDITION }, select: { id: true } });
    const loader = connectLoader(1);
    const [reached, gate] = [deferred(), deferred()];
    // The withdrawal is rolled back, for the library is shared; from that
    // moment the run's reads answer what its commit would have made them.
    let withdrawn = false;
    const library = owner.$extends({
      query: { emissionFactor: { findMany: ({ args, query }) => query(withdrawn ? { ...args, where: { AND: [args.where ?? {}, { releaseId: { not: releaseId } }] } } : args) } },
    }) as unknown as PrismaService;
    try {
      const pid = await backendPid(loader);
      const withdrawal = withRollback(loader, async (tx) => {
        await withdraws(tx);
        reached.resolve();
        await gate.promise;
      });
      await reached.promise;
      const run = write(manifest, command(library));
      run.catch(() => undefined);
      expect(await blockedBy(pid, run)).toBe('blocked');
      withdrawn = true;
      gate.resolve();
      await withdrawal;
      const problems = await refusedFor(run);
      expect([problems.includes(id), problems.includes(beside)]).toEqual([true, true]);
      expect(await Promise.all([id, beside].map(async (r) => calculationHash(await calculationOf(r))))).toEqual(
        [id, beside].map((r) => manifest.records.find((m) => m.id === r)!.oldHash));
      expect(await recalculations()).toEqual([]);
    } finally {
      gate.resolve();
      await loader.$disconnect();
    }
  });
});

describe('the record\'s history', () => {
  it('shows both figures and the reason, as a system step, to those who may read the record and to nobody else', async () => {
    const id = await gas();
    const manifest = manifestOf(await command().list());
    const report = await write(manifest);
    const trail = new RecordAuditTrailService(runtime, lifecycleServices(runtime, undefined, ENABLED).records);
    for (const reader of [A.users.masterkey, A.users.auditor, A.users.superAdmin, A.users.standardUser]) {
      const { events } = await trail.read(reader, id);
      expect(events.filter((e) => e.action === 'recalculate')).toMatchObject([{
        kind: 'other', actor: null, reason: 'natural_gas_v31',
        changes: [{ field: 'figure', before: report.changed[0].oldTCo2e, after: report.changed[0].newTCo2e }],
      }]);
      expect(JSON.stringify(events)).not.toContain('factorId');
    }
    const elsewhere = { ...A.users.superAdmin, accessibleSubsidiaryIds: [A.otherSubsidiaryId] };
    for (const outsider of [B.users.masterkey, B.users.standardUser, elsewhere]) {
      await expect(trail.read(outsider, id)).rejects.toMatchObject({ status: 404 });
    }
    const colleague = { ...A.users.standardUser, id: randomUUID() };
    await expect(trail.read(colleague, id)).rejects.toMatchObject({ status: 403 });
  });

  it('is retained evidence for a company, a site and the organisation after the record is gone', async () => {
    const id = await gas();
    await write(manifestOf(await command().list()));
    const { subsidiaryId, locationId } = await owner.activityRecord.findUniqueOrThrow({ where: { id } });
    const found = (tx: Prisma.TransactionClient) =>
      Promise.all([
        hasStoredCalculation(tx, { kind: 'organisation', organisationId: A.organisationId }),
        hasStoredCalculation(tx, { kind: 'company', organisationId: A.organisationId, subsidiaryId } as never),
        hasStoredCalculation(tx, { kind: 'location', organisationId: A.organisationId, subsidiaryId, locationId } as never),
      ]);
    await withRollback(owner, async (tx) => {
      await tx.activityRecord.delete({ where: { id } });
      await tx.auditLog.deleteMany({ where: { entityId: id, action: { not: 'recalculate' } } });
      expect(await found(tx)).toEqual([true, true, true]);
      await tx.auditLog.deleteMany({ where: { entityId: id } });
      expect(await found(tx)).toEqual([false, false, false]);
    });
    expect(isCalculated(await calculationOf(id))).toBe(true);
  });
});
