import { declareEntryCategories } from './entry-declaration-fixture';
/**
 * LP4-01 — a record is removed, moved or given a committed status by no one
 * but the owner and the API's login, through its lifecycle (Open questions,
 * "LP3-03 PR B" (11); the owner's K10).
 *
 * A foreign key's action runs as the referencing table's owner, whom
 * `activity_records_committed_delete` lets delete a committed record; so no
 * key of `activity_records` has one (RESTRICT / NO ACTION, both ways), the site
 * key is (location_id, subsidiary_id), an organisation is deleted and a
 * subsidiary moved by the owner's session alone, and a record is born a draft
 * and moved by the API's login or the owner's (`session_user`). The K5 halves
 * — a site or a subsidiary that holds a record refuses the runtime role and the
 * owner — are in `factor-model.int.spec.ts`; the catalogue half (keys,
 * triggers, bodies) in `runtime-role.int.spec.ts` through
 * `checkIntegrityTriggers`.
 *
 * The service role's refusals are proven through PostgREST with the service
 * key, as an attacker holding it would act: an owner session that `SET ROLE`s
 * to `service_role` keeps `session_user` = the owner, and the guards rightly
 * let the owner through. Since LP4-02 (29) the service role inserts no record
 * at all (TA006, `record-write-guards.int.spec.ts`): the drafts it is refused
 * rewriting here are the owner's fixtures.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { ActivityRecordStatus, Prisma } from '@tonyai/db';
import { CalculationStaleError } from '../../src/activity-records/errors';
import type { PrismaService } from '../../src/prisma/prisma.service';
import {
  attachEvidence,
  connect,
  connectOwner,
  createRecord,
  createTenant,
  pricedCalculation,
  refusal,
  serviceRest,
  withRollback,
  type Tenant,
} from './db';
import { lifecycleServices } from './services';

let runtime: PrismaService;
let owner: PrismaService;
let tenant: Tenant;
let foreign: Tenant;
let siteId: string;
let siteRecordId: string;
let batchId: string;

beforeAll(async () => {
  runtime = connect();
  owner = connectOwner();
  [tenant, foreign] = await Promise.all([createTenant(), createTenant()]);
  await declareEntryCategories(owner, tenant, [2026], ['Electricity', 'Fuel']);
  await createRecord(owner, tenant, { status: ActivityRecordStatus.approved });
  const site = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Int-test cascade site', geographyCode: 'UK' } });
  siteId = site.id;
  siteRecordId = (await createRecord(owner, tenant, { periodValue: 'February', locationId: site.id, status: ActivityRecordStatus.approved })).id;
  const batch = await owner.importBatch.create({
    data: {
      organisationId: tenant.organisationId, uploadedBy: tenant.users.standardUser.id, fileName: 'int-test.csv', fileFormat: 'csv',
      sizeBytes: 1, sha256: '0'.repeat(64), totalRows: 1, subsidiaryIds: [tenant.subsidiaryId],
    },
  });
  batchId = batch.id;
  await createRecord(owner, tenant, { periodValue: 'March', importBatchId: batch.id });
});

afterAll(async () => {
  await tenant?.cleanup();
  await foreign?.cleanup();
  await runtime?.$disconnect();
  await owner?.$disconnect();
});

async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}

/** Prisma's error code, or a raw query's SQLSTATE. */
function codeOf(e: unknown): string | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError) return (e.meta as { code?: string } | undefined)?.code ?? e.code;
  return /code: "([0-9A-Z]{5})"/.exec(String((e as Error | null)?.message))?.[1] ?? null;
}


/** A record inserted directly, in the status given — not walked there like `createRecord`'s. */
function recordData(periodValue: string, status: ActivityRecordStatus): Prisma.ActivityRecordUncheckedCreateInput {
  return {
    subsidiaryId: tenant.subsidiaryId, reportingYear: 2026, reportingPeriod: 'monthly', periodValue, category: 'Electricity', scope: 2,
    activityValue: 1, activityUnit: 'kWh', calculation: { tCo2e: 0, factorId: 'int-test-placeholder' }, createdBy: tenant.users.standardUser.id, status,
  };
}

/**
 * The draft a direct client would have POSTed (`recordRow`'s), inserted by the
 * owner — the service role may not insert one since LP4-02 (29).
 */
function draftData(id: string, periodValue: string): Prisma.ActivityRecordUncheckedCreateInput {
  return { ...recordData(periodValue, ActivityRecordStatus.draft), id, activityValue: 99, calculation: { tCo2e: 9, factorId: 'forged' } };
}

/** A record row as a direct client would POST it (the slot is the test's own). */
function recordRow(id: string, status: string, periodValue: string) {
  return {
    id, subsidiary_id: tenant.subsidiaryId, reporting_year: 2026, reporting_period: 'monthly', period_value: periodValue,
    category: 'Electricity', scope: 2, activity_value: 99, activity_unit: 'kWh', calculation: { tCo2e: 9, factorId: 'forged' },
    created_by: tenant.users.standardUser.id, updated_at: new Date().toISOString(), status,
  };
}

describe('LP4-01 — an organisation is the operator’s to delete', () => {
  it('refuses the service role through PostgREST (TA004), and the tenant stays whole', async () => {
    const res = await serviceRest('DELETE', `organisations?id=eq.${tenant.organisationId}`);
    const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    expect(res.ok).toBe(false);
    expect(body.code).toBe('TA004');
    expect(body.message).toMatch(/deleted by the database owner alone/);
    expect(await owner.organisation.count({ where: { id: tenant.organisationId } })).toBe(1);
    expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(3); // the three records beforeAll files
  });

  it('refuses the service role a subsidiary that holds a record and a facility — never a cascade', async () => {
    // Its facility answers first since the group tree (inc26-group-tree, RD9,
    // TA023, a BEFORE trigger); the record's key (23503) stands behind it.
    const res = await serviceRest('DELETE', `subsidiaries?id=eq.${tenant.subsidiaryId}`);
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    expect(res.ok).toBe(false);
    expect(body.code).toBe('TA023');
    expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(3);
  });

  it('gives the runtime role no DELETE on organisations at all (42501, before any trigger)', async () => {
    const e = await failure(withRollback(runtime, (tx) => tx.$executeRawUnsafe(`DELETE FROM organisations WHERE id = '${tenant.organisationId}'`)));
    expect(codeOf(e)).toBe('42501');
  });

  it('refuses the owner too while the organisation holds records — they go first, then it may (the teardown order)', async () => {
    const e = await failure(withRollback(owner, (tx) => tx.organisation.delete({ where: { id: tenant.organisationId } })));
    expect(['P2003', '23503']).toContain(codeOf(e));
    const left = await withRollback(owner, async (tx) => {
      await tx.activityRecord.deleteMany({ where: { subsidiaryId: tenant.subsidiaryId } });
      await tx.organisation.delete({ where: { id: tenant.organisationId } });
      return tx.organisation.count({ where: { id: tenant.organisationId } });
    });
    expect(left).toBe(0);
    expect(await owner.organisation.count({ where: { id: tenant.organisationId } })).toBe(1); // rolled back
  });
});

describe('LP4-01 — records stay where they were filed', () => {
  it('refuses the service role a site that holds a record (23503), instead of re-filing it at company level', async () => {
    expect(await refusal(await serviceRest('DELETE', `locations?id=eq.${siteId}`))).toEqual({ ok: false, code: '23503' });
    expect((await owner.activityRecord.findUniqueOrThrow({ where: { id: siteRecordId } })).locationId).toBe(siteId);
  });

  it('refuses the service role a subsidiary moved to another organisation (TA004) — its records would follow it', async () => {
    expect(await refusal(await serviceRest('PATCH', `subsidiaries?id=eq.${tenant.subsidiaryId}`, { organisation_id: foreign.organisationId }))).toEqual({
      ok: false, code: 'TA004',
    });
    expect((await owner.subsidiary.findUniqueOrThrow({ where: { id: tenant.subsidiaryId } })).organisationId).toBe(tenant.organisationId);
  });

  it("refuses the service role a subsidiary's new id (TA004), and lets the owner's session move one (the operator)", async () => {
    expect(await refusal(await serviceRest('PATCH', `subsidiaries?id=eq.${foreign.subsidiaryId}`, { id: randomUUID() }))).toEqual({ ok: false, code: 'TA004' });
    // A subsidiary with no grant (a granted one is held by LP1-03's keys, for the owner too).
    // Since the group tree (inc26-group-tree) its parent moves with it: the
    // tree key is same-organisation, so the operator names a parent in the new
    // organisation — here its root, the tenant's first subsidiary.
    const moved = await withRollback(owner, async (tx) => {
      const spare = await tx.subsidiary.create({ data: { organisationId: foreign.organisationId, legalName: 'Int-test spare', geographyCode: 'UK' } });
      return (await tx.subsidiary.update({
        where: { id: spare.id },
        data: { organisationId: tenant.organisationId, parentId: tenant.subsidiaryId },
      })).organisationId;
    });
    expect(moved).toBe(tenant.organisationId);
  });

  it('refuses moving a site that holds a record to another subsidiary — the service role and the runtime role', async () => {
    // A facility never changes company since the group tree (inc26-group-tree,
    // TA021, a BEFORE trigger); the record's key (23503) stands behind it.
    expect(await refusal(await serviceRest('PATCH', `locations?id=eq.${siteId}`, { subsidiary_id: foreign.subsidiaryId }))).toEqual({
      ok: false, code: 'TA021',
    });
    const e = await failure(withRollback(runtime, (tx) => tx.location.update({ where: { id: siteId }, data: { subsidiaryId: foreign.subsidiaryId } })));
    expect(codeOf(e)).toBe('TA021');
    expect((await owner.location.findUniqueOrThrow({ where: { id: siteId } })).subsidiaryId).toBe(tenant.subsidiaryId);
  });

  it("holds a record's site to the record's own subsidiary, whoever writes it (the owner included)", async () => {
    const e = await failure(withRollback(owner, (tx) => createRecord(tx as unknown as PrismaService, foreign, { periodValue: 'April', locationId: siteId })));
    expect(['P2003', '23503']).toContain(codeOf(e));
  });

  it("refuses the service role an import batch's new id (NO ACTION) — no key change reaches a record", async () => {
    const next = randomUUID();
    expect(await refusal(await serviceRest('PATCH', `import_batches?id=eq.${batchId}`, { id: next }))).toEqual({ ok: false, code: '23503' });
    expect(await owner.activityRecord.count({ where: { importBatchId: batchId } })).toBe(1);
  });
});

describe('LP4-01 — a record is born a draft and moved by the API alone', () => {
  it('refuses the service role an approved record POSTed straight in (TA005)', async () => {
    const id = randomUUID();
    expect(await refusal(await serviceRest('POST', 'activity_records', recordRow(id, 'approved', 'May')))).toEqual({ ok: false, code: 'TA005' });
    expect(await owner.activityRecord.count({ where: { id } })).toBe(0);
  });

  it('refuses the runtime role a locked record inserted directly (TA005)', async () => {
    const e = await failure(withRollback(runtime, (tx) => tx.activityRecord.create({ data: recordData('June', ActivityRecordStatus.locked) })));
    expect(codeOf(e) ?? String(e)).toMatch(/TA005|created as a draft/);
  });

  it('refuses the service role walking a draft up the lifecycle, one valid step at a time (TA005)', async () => {
    const id = randomUUID();
    try {
      await owner.activityRecord.create({ data: draftData(id, 'July') });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { status: 'submitted' }))).toEqual({ ok: false, code: 'TA005' });
      expect((await owner.activityRecord.findUniqueOrThrow({ where: { id } })).status).toBe(ActivityRecordStatus.draft);
    } finally {
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  it('refuses the service role recalling a submitted record to draft (TA005) — the recall is the API\'s, author-gated (BUG-R2-03)', async () => {
    const id = randomUUID();
    try {
      await owner.activityRecord.create({ data: { ...recordData('October', ActivityRecordStatus.submitted), id } });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { status: 'draft' }))).toEqual({ ok: false, code: 'TA005' });
      expect((await owner.activityRecord.findUniqueOrThrow({ where: { id } })).status).toBe(ActivityRecordStatus.submitted);
    } finally {
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  it("lets the API's login move a draft (submit), and the owner insert a committed record (fixtures, a restore)", async () => {
    const moved = await withRollback(runtime, async (tx) => {
      const rec = await createRecord(tx as unknown as PrismaService, tenant, { periodValue: 'August' });
      return (await tx.activityRecord.update({ where: { id: rec.id }, data: { status: ActivityRecordStatus.submitted } })).status;
    });
    expect(moved).toBe(ActivityRecordStatus.submitted);
    const inserted = await withRollback(owner, async (tx) =>
      (await tx.activityRecord.create({ data: recordData('September', ActivityRecordStatus.approved) })).status,
    );
    expect(inserted).toBe(ActivityRecordStatus.approved);
  });
});

describe('LP4-02 (K11) — what a draft says is what the API computed', () => {
  // The measured attack (LP4-01 follow-ups (9)): the API saved 3.4 tCO2e, a
  // service-role PATCH made it 0.0001, and the author's ordinary submit and a
  // reviewer's approve committed it.
  const forged = { tCo2e: 0.0001, factorId: 'forged' };

  it("refuses the service role a draft's or a rejected record's figure and inputs rewritten through PostgREST (TA006)", async () => {
    const id = randomUUID();
    try {
      await owner.activityRecord.create({ data: draftData(id, 'October') });
      for (const change of [
        { calculation: forged },
        { input: { value: 1 } },
        { activity_value: 0.001 },
        { activity_unit: 'MWh' },
        { category: 'Natural Gas' },
        { scope: 1 },
        { reporting_year: 2025 },
        { reporting_period: 'quarterly' },
        { period_value: 'November' },
        { activity_type: 'grid_electricity' },
        { subsidiary_id: randomUUID() },
        { location_id: randomUUID() },
      ]) {
        expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, change)), JSON.stringify(change)).toEqual({ ok: false, code: 'TA006' });
      }
      // Rejected is editable too — by the API alone.
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.submitted } });
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.rejected } });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { calculation: forged }))).toEqual({ ok: false, code: 'TA006' });
      const stored = await owner.activityRecord.findUniqueOrThrow({ where: { id } });
      expect(stored).toMatchObject({ activityValue: 99, calculation: { tCo2e: 9, factorId: 'forged' } });
    } finally {
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  it("refuses the service role a committed record's free-form input (TA006), and leaves its figure to K5 (TA001)", async () => {
    const id = randomUUID();
    try {
      await owner.activityRecord.create({ data: draftData(id, 'December') });
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.submitted } });
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.approved } });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { input: { value: 1 } }))).toEqual({ ok: false, code: 'TA006' });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { calculation: forged }))).toEqual({ ok: false, code: 'TA001' });
    } finally {
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  it('refuses the service role deleting a draft or a rejected record — the delete-and-re-insert rewrite (TA006)', async () => {
    const id = randomUUID();
    try {
      await owner.activityRecord.create({ data: draftData(id, 'October') });
      expect(await refusal(await serviceRest('DELETE', `activity_records?id=eq.${id}`))).toEqual({ ok: false, code: 'TA006' });
      // Nor can its id be re-used for a forged figure: the service role inserts
      // no record at all (LP4-02 (29)).
      expect(await refusal(await serviceRest('POST', 'activity_records', { ...recordRow(id, 'draft', 'October'), calculation: forged }))).toEqual({
        ok: false,
        code: 'TA006',
      });
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.submitted } });
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.rejected } });
      expect(await refusal(await serviceRest('DELETE', `activity_records?id=eq.${id}`))).toEqual({ ok: false, code: 'TA006' });
      expect(await owner.activityRecord.findUniqueOrThrow({ where: { id } })).toMatchObject({ calculation: { factorId: 'forged' }, activityValue: 99 });
    } finally {
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  it('refuses the service role rewriting who wrote a record, at any status — the self-approval rule reads it (TA006)', async () => {
    const id = randomUUID();
    try {
      await owner.activityRecord.create({ data: draftData(id, 'October') });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { created_by: tenant.users.masterkey.id }))).toEqual({
        ok: false,
        code: 'TA006',
      });
      await owner.activityRecord.update({ where: { id }, data: { status: ActivityRecordStatus.submitted } });
      expect(await refusal(await serviceRest('PATCH', `activity_records?id=eq.${id}`, { created_by: tenant.users.masterkey.id }))).toEqual({
        ok: false,
        code: 'TA006',
      });
      expect((await owner.activityRecord.findUniqueOrThrow({ where: { id } })).createdBy).toBe(tenant.users.standardUser.id);
    } finally {
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  // The service role inserts no record since LP4-02 (29) (TA006). A session
  // holding the runtime login's own credential still can — to the database it
  // IS the API — so K11's recompute at the API's submit is what refuses to
  // commit its forged figure ("LP4-02 follow-ups" (13), LP4-02 B2).
  it("refuses at the API's submit a NEW draft the runtime login inserted with a forged figure (calculation_stale); it stays a draft, unaudited", async () => {
    const id = randomUUID();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // Well-shaped: the engine's own snapshot for these inputs, its figure
      // alone rewritten — the forgery a reader of the snapshot cannot see.
      const engine = (await pricedCalculation(owner, tenant, { periodValue: 'September', activityValue: 99 })) as Record<string, unknown>;
      await runtime.activityRecord.create({ data: { ...draftData(id, 'September'), calculation: { ...engine, tCo2e: 0.0001, kgCo2e: 0.1 } } });
      await attachEvidence(owner, tenant, [id]);

      const outcome = await failure(lifecycleServices(runtime).records.submit(tenant.users.standardUser, id));
      expect(outcome).toBeInstanceOf(CalculationStaleError);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
        `calculation_stale: submit of record ${id} refused — figure differ`,
      );
      expect(await owner.activityRecord.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: ActivityRecordStatus.draft,
        calculation: { tCo2e: 0.0001 },
      });
      expect(await owner.auditLog.count({ where: { entityId: id } })).toBe(0);
    } finally {
      warn.mockRestore();
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  // `security-rls` P2-1 (B2 review): the totals group by the record's own
  // `scope` column, which no snapshot carries — filed under another scope, an
  // honest figure moved between Scope 2 and Scope 3. K11 refused it at
  // submit; since LP4-02 (33) the scope CHECK refuses it at the insert, for
  // the runtime login and the owner alike (and K11's check stays behind it).
  it("refuses a NEW draft under a scope that is not its category's at the insert — the runtime login's and the owner's (23514)", async () => {
    const engine = await pricedCalculation(owner, tenant, { periodValue: 'September', activityValue: 99 });
    for (const client of [runtime, owner]) {
      const e = await failure(
        withRollback(client, (tx) => tx.activityRecord.create({ data: { ...draftData(randomUUID(), 'September'), scope: 3, calculation: engine } })),
      );
      expect(codeOf(e)).toBe('23514');
      expect(String((e as Error).message)).toContain('activity_records_scope_check');
    }
  });

  it("submits a draft inserted with the engine's own snapshot for its inputs — K11 checks the figure, not who wrote the row", async () => {
    const id = randomUUID();
    try {
      const engine = await pricedCalculation(owner, tenant, { periodValue: 'September', activityValue: 99 });
      await runtime.activityRecord.create({ data: { ...draftData(id, 'September'), calculation: engine } });
      await attachEvidence(owner, tenant, [id]);
      await lifecycleServices(runtime).records.submit(tenant.users.standardUser, id);
      expect((await owner.activityRecord.findUniqueOrThrow({ where: { id } })).status).toBe(ActivityRecordStatus.submitted);
    } finally {
      // Its audit row goes with the tenant (`cleanup()`).
      await owner.activityRecord.deleteMany({ where: { id } });
    }
  });

  it("lets the API's login and the owner delete a draft (the API's delete; a teardown)", async () => {
    for (const client of [runtime, owner]) {
      const left = await withRollback(client, async (tx) => {
        const rec = await createRecord(tx as unknown as PrismaService, tenant, { periodValue: 'October' });
        await tx.activityRecord.delete({ where: { id: rec.id } });
        return tx.activityRecord.count({ where: { id: rec.id } });
      });
      expect(left).toBe(0);
    }
  });

  it("lets the API's login and the owner rewrite a draft's figure and inputs (the API's save; a fixture)", async () => {
    for (const client of [runtime, owner]) {
      const saved = await withRollback(client, async (tx) => {
        const rec = await createRecord(tx as unknown as PrismaService, tenant, { periodValue: 'October' });
        return tx.activityRecord.update({
          where: { id: rec.id },
          data: { calculation: { tCo2e: 1.5, factorId: 'resaved' }, input: { value: 2 }, activityValue: 2 },
        });
      });
      expect(saved).toMatchObject({ activityValue: 2, calculation: { tCo2e: 1.5 }, input: { value: 2 } });
    }
  });
});

describe("LP4-01 — the API still files a draft at the company or at one of its own sites", () => {
  // The site key is (location_id, subsidiary_id): a relation write would set
  // both columns (Prisma's `disconnect` NULLed the subsidiary — P2011, a 500
  // on every save of a company-level draft). The service writes the column.
  it('saves a company-level draft as such, moves it to its own site and back, and refuses another tenant\'s site', async () => {
    const { records } = lifecycleServices(runtime);
    const foreignSite = await owner.location.create({ data: { subsidiaryId: foreign.subsidiaryId, name: 'Int-test foreign site', geographyCode: 'UK' } });
    const created = await records.create(tenant.users.standardUser, {
      subsidiaryId: tenant.subsidiaryId, reportingYear: 2026, reportingPeriod: 'quarterly', periodValue: 'Q1',
      category: 'Fuel', activityType: 'diesel', activityValue: 10, activityUnit: 'litres',
    });
    try {
      // Data Entry sends `locationId: null` on every save of a company-level draft.
      expect((await records.update(tenant.users.standardUser, created.id, { locationId: null, activityValue: 11 })).locationId).toBeNull();
      expect((await records.update(tenant.users.standardUser, created.id, { locationId: siteId })).locationId).toBe(siteId);
      expect((await records.update(tenant.users.standardUser, created.id, { locationId: null })).locationId).toBeNull();
      expect(await failure(records.update(tenant.users.standardUser, created.id, { locationId: foreignSite.id }))).toMatchObject({ code: 'location_not_found' });
      const stored = await owner.activityRecord.findUniqueOrThrow({ where: { id: created.id } });
      expect(stored).toMatchObject({ subsidiaryId: tenant.subsidiaryId, locationId: null });
    } finally {
      await owner.activityRecord.deleteMany({ where: { id: created.id } });
      await owner.location.delete({ where: { id: foreignSite.id } });
    }
  });
});
