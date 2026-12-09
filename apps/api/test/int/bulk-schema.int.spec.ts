import { declareEntryCategories } from './entry-declaration-fixture';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ActivityRecordStatus, Prisma, UserRole } from '@tonyai/db';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { addMember, connect, connectOwner, createRecord, createTenant, recordInput, withRollback, type Tenant } from './db';
import { lifecycleServices } from './services';

/**
 * The database rules of the fuel and bulk upload tables, against the real
 * schema, written as the API's runtime role writes them (phase3 task 9.9;
 * replaces `fuel-bulk-schema.int.spec.ts`).
 *
 * The legacy provider tables (`fuel_accounts`, `fuel_rows`) are no longer
 * written by the product (task 9.8) but are kept, with every rule a batch
 * formed before phase3 still relies on (inc28-fuel-bulk PR A):
 *  - the slot key widened by the batch (D2), TA002 untouched and slot-wide;
 *  - the provider rows' live dedupe index (D5), also under two concurrent
 *    writers and after a withdrawal;
 *  - the composite keys: a row's batch is of its account and company, a
 *    record's batch of its company, every link inside one organisation;
 *  - TA028 (a record's batch is fixed) and TA019 (no record for an associate);
 *  - TA029 (D9): without the batch's declaration a status change, an edit, a
 *    delete and an insert of a batch's record are refused and nothing
 *    changes; a void and a period lock pass; a manual record is untouched.
 *
 * The bulk upload (phase3 migration B, design D9–D11):
 *  - `import_batches`: the bulk source's category, draft/sent/discarded
 *    states with their file, and a file sent again (no one-sent-copy index
 *    since `20261201190000_phase3_same_file_again`: the API refuses a send
 *    that adds no row, under an advisory lock), with its lookup index;
 *  - `fuel_batches_shape_check`: a package beside a provider batch, one
 *    package per upload and entity;
 *  - `bulk_rows`: each state's columns, the skip reasons, the period, the
 *    composite keys, the live-row repeat key (staged and packaged only), and
 *    the runtime's column grants;
 *  - `bulk_mappings`: one saved answer per key (NULLS NOT DISTINCT), each
 *    kind's shape, the runtime's column grants, the cascade;
 *  - RLS: a direct authenticated client reads rows and saved choices in its
 *    scope only, and writes nothing.
 */

let runtime: PrismaService;
let second: PrismaService;
let owner: PrismaService;
let tenant: Tenant;

beforeAll(() => {
  runtime = connect(3);
  second = connect();
  owner = connectOwner();
});

afterAll(async () => {
  await Promise.all([runtime, second, owner].map((c) => c.$disconnect()));
});

beforeEach(async () => {
  tenant = await createTenant();
});

afterEach(async () => {
  await tenant.cleanup();
});

function sqlstate(e: unknown): string | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2010') return String((e.meta as { code?: unknown } | undefined)?.code ?? '');
    if (e.code === 'P2003') return '23503';
    if (e.code === 'P2002') return '23505';
    return e.code;
  }
  if (e instanceof Prisma.PrismaClientUnknownRequestError) {
    return /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(e.message)?.[1] ?? null;
  }
  return null;
}

async function refused(write: Promise<unknown>): Promise<{ state: string | null; message: string }> {
  try {
    await write;
  } catch (e) {
    return { state: sqlstate(e), message: (e as Error).message };
  }
  throw new Error('expected the database to refuse this write');
}

const digest = (key: string) => createHash('sha256').update(key).digest('hex');

/** A confirmed Petrol Ofisi account of `subsidiaryId`, written as the runtime role. */
async function account(subsidiaryId: string, code = `PO-${randomUUID().slice(0, 6)}`, organisationId = tenant.organisationId) {
  return runtime.fuelAccount.create({
    data: {
      organisationId,
      source: 'petrol_ofisi',
      code,
      name: `Int fleet ${code}`,
      subsidiaryId,
      state: 'confirmed',
      confirmedBy: tenant.users.masterkey.id,
      confirmedAt: new Date(),
      createdBy: tenant.users.masterkey.id,
    },
  });
}

/** A fuel import: no file kept, no company named (C19). */
async function fuelImport(organisationId = tenant.organisationId, source = 'petrol_ofisi') {
  return runtime.importBatch.create({
    data: {
      organisationId,
      uploadedBy: tenant.users.masterkey.id,
      subsidiaryIds: [],
      fileName: 'SatisListesi.xlsx',
      fileFormat: 'xlsx',
      sizeBytes: 1024,
      sha256: digest(randomUUID()),
      status: 'completed',
      totalRows: 1,
      source,
    },
  });
}

async function batch(
  subsidiaryId: string,
  fuelAccountId: string,
  invoiceRef = 'OZK2025000011923',
  sequence = 1,
  organisationId = tenant.organisationId,
) {
  return runtime.fuelBatch.create({
    data: {
      organisationId,
      subsidiaryId,
      fuelAccountId,
      source: 'petrol_ofisi',
      invoiceRef,
      sequence,
      usage: 'on_road',
      category: 'Mobile Combustion',
      createdBy: tenant.users.masterkey.id,
    },
  });
}

function rowData(
  importBatchId: string,
  fuelAccountId: string,
  data: Partial<Prisma.FuelRowUncheckedCreateInput> = {},
): Prisma.FuelRowUncheckedCreateInput {
  return {
    organisationId: tenant.organisationId,
    importBatchId,
    holderId: tenant.users.masterkey.id,
    source: 'petrol_ofisi',
    dedupeDigest: digest(`petrol_ofisi|${randomUUID()}`),
    fuelAccountId,
    rawFuel: 'Motorin Med',
    fuel: 'diesel',
    usage: 'on_road',
    litres: new Prisma.Decimal('31.860'),
    transactionAt: new Date('2025-03-14T10:00:00Z'),
    year: 2025,
    month: 3,
    invoiceRef: 'OZK2025000011923',
    fileRow: 2,
    state: 'ready',
    subsidiaryId: tenant.subsidiaryId,
    ...data,
  };
}

/** A Mobile Combustion record of March 2025, on-road diesel, at company level. */
const mobile = (data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {}) =>
  recordInput(tenant, {
    reportingYear: 2025,
    periodValue: 'March',
    category: 'Mobile Combustion',
    activityType: 'on_road_diesel',
    activityUnit: 'litres',
    activityValue: 31.86,
    createdBy: tenant.users.masterkey.id,
    ...data,
  });

/** Declares `batchId` for this transaction, as the batch service will (D9): `<batch id>:<transaction id>`. */
const declare = (tx: Prisma.TransactionClient, batchId: string) =>
  tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${batchId}::text || ':' || pg_current_xact_id()::text, true)`;

/** A write inside a step that declares `batchId`. */
function inStep<T>(client: PrismaService, batchId: string, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return client.$transaction(async (tx) => {
    await declare(tx, batchId);
    return write(tx);
  });
}

/** A batch's record, inserted inside its step. */
const batchRecord = (batchId: string, data: Partial<Prisma.ActivityRecordUncheckedCreateInput> = {}) =>
  inStep(runtime, batchId, (tx) => tx.activityRecord.create({ data: mobile({ fuelBatchId: batchId, ...data }) }));

describe('the slot key gains the batch (D2)', () => {
  it('lets two batches hold a record of one slot and type, and a manual record beside them', async () => {
    const acc = await account(tenant.subsidiaryId);
    const first = await batch(tenant.subsidiaryId, acc.id, '2025-INV-1');
    const further = await batch(tenant.subsidiaryId, acc.id, '2025-INV-2');
    await batchRecord(first.id);
    await batchRecord(further.id);
    await runtime.activityRecord.create({ data: mobile() });
    expect(await runtime.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(3);
  });

  it('still refuses a second manual record of the slot', async () => {
    await runtime.activityRecord.create({ data: mobile() });
    expect(await refused(runtime.activityRecord.create({ data: mobile() }))).toMatchObject({ state: '23505' });
  });

  it('still refuses a second record of one batch in one slot and type', async () => {
    const acc = await account(tenant.subsidiaryId);
    const b = await batch(tenant.subsidiaryId, acc.id);
    await batchRecord(b.id);
    expect(await refused(batchRecord(b.id))).toMatchObject({ state: '23505' });
  });

  it('keeps TA002 slot-wide across manual and batch records, in both orders', async () => {
    const acc = await account(tenant.subsidiaryId);
    const b = await batch(tenant.subsidiaryId, acc.id);
    // An untyped manual record first, then a typed batch record.
    const untyped = await runtime.activityRecord.create({ data: mobile({ activityType: null }) });
    expect(await refused(batchRecord(b.id))).toMatchObject({ state: 'TA002' });
    await owner.activityRecord.delete({ where: { id: untyped.id } });
    // A typed batch record first, then an untyped manual record.
    await batchRecord(b.id);
    expect(await refused(runtime.activityRecord.create({ data: mobile({ activityType: null }) }))).toMatchObject({
      state: 'TA002',
    });
  });

  it('refuses an untyped or non-fuel record in a batch, so the slot keeps one untyped record (fuel_batch_typed_check)', async () => {
    const acc = await account(tenant.subsidiaryId);
    const first = await batch(tenant.subsidiaryId, acc.id, 'INV-U1');
    const second = await batch(tenant.subsidiaryId, acc.id, 'INV-U2');
    await runtime.activityRecord.create({ data: mobile({ activityType: null }) });
    for (const b of [first, second]) {
      expect(await refused(batchRecord(b.id, { activityType: null }))).toMatchObject({ state: '23514' });
    }
    expect(
      await refused(batchRecord(first.id, { category: 'Electricity', activityType: 'grid', activityUnit: 'kWh' })),
    ).toMatchObject({ state: '23514' });
    expect(await owner.activityRecord.count({ where: { subsidiaryId: tenant.subsidiaryId } })).toBe(1);
  });

  it('still refuses any record for an associate, a batch’s included (TA019)', async () => {
    const associate = await owner.subsidiary.create({
      data: {
        organisationId: tenant.organisationId,
        legalName: 'Int-test associate',
        geographyCode: 'UK',
        nodeType: 'company',
        parentId: tenant.subsidiaryId,
        control: 'associate',
      },
    });
    const acc = await account(associate.id);
    const b = await batch(associate.id, acc.id);
    expect(await refused(batchRecord(b.id, { subsidiaryId: associate.id }))).toMatchObject({ state: 'TA019' });
  });
});

describe('the live-row dedupe index (D5)', () => {
  it('stores a key once among live rows, also for two writers at the same moment', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    const key = digest('petrol_ofisi|SATIS-0001');
    const results = await Promise.allSettled([
      runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { dedupeDigest: key }) }),
      second.fuelRow.create({ data: rowData(imp.id, acc.id, { dedupeDigest: key, fileRow: 3 }) }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(sqlstate(loser.reason)).toBe('23505');
    // An insert that skips conflicts, as the upload's will, stores nothing more.
    const skipped = await runtime.fuelRow.createMany({
      data: [rowData(imp.id, acc.id, { dedupeDigest: key, fileRow: 4 })],
      skipDuplicates: true,
    });
    expect(skipped.count).toBe(0);
    expect(await runtime.fuelRow.count({ where: { dedupeDigest: key } })).toBe(1);
  });

  it('frees a withdrawn row’s key for the row that replaces it', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    const key = digest('petrol_ofisi|SATIS-0002');
    const withdrawn = await runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { dedupeDigest: key }) });
    await runtime.fuelRow.update({
      where: { id: withdrawn.id },
      data: {
        state: 'withdrawn',
        withdrawnState: 'ready',
        withdrawnBy: tenant.users.masterkey.id,
        withdrawnAt: new Date(),
        withdrawnReason: 'Wrong file',
      },
    });
    const again = await fuelImport();
    const replacing = await runtime.fuelRow.create({
      data: rowData(again.id, acc.id, { dedupeDigest: key, replacesId: withdrawn.id }),
    });
    expect(replacing.replacesId).toBe(withdrawn.id);
    expect(await runtime.fuelRow.count({ where: { dedupeDigest: key } })).toBe(2);
    expect(await refused(runtime.fuelRow.create({ data: rowData(again.id, acc.id, { dedupeDigest: key }) }))).toMatchObject({
      state: '23505',
    });
  });

  it('keeps the litres the file gives, every digit (fuel-file-upload: a quantity keeps its precision)', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    for (const litres of ['1.2345', '0.0004', '1168.123456789', '15973.75']) {
      const row = await runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { litres: new Prisma.Decimal(litres) }) });
      const [stored] = await runtime.$queryRaw<{ litres: string }[]>`SELECT litres::text AS litres FROM fuel_rows WHERE id = ${row.id}::uuid`;
      expect(stored!.litres, litres).toBe(litres);
      expect((await runtime.fuelRow.findUniqueOrThrow({ where: { id: row.id } })).litres.toString(), litres).toBe(litres);
    }
    // Not a number and infinity are no quantity, though both are `> 0` to
    // Postgres; written by the owner, since the runtime role never changes litres.
    const row = await runtime.fuelRow.findFirstOrThrow({ where: { importBatchId: imp.id } });
    for (const special of ['NaN', 'Infinity']) {
      expect(
        await refused(owner.$executeRaw`UPDATE fuel_rows SET litres = ${special}::numeric WHERE id = ${row.id}::uuid`),
        special,
      ).toMatchObject({ state: '23514' });
    }
    expect(await refused(runtime.$executeRaw`UPDATE fuel_rows SET litres = 1 WHERE id = ${row.id}::uuid`)).toMatchObject({
      state: '42501',
    });
    // Their sum, as the database adds it, is exact.
    const [sum] = await runtime.$queryRaw<{ total: string }[]>`SELECT sum(litres)::text AS total FROM fuel_rows WHERE import_batch_id = ${imp.id}::uuid`;
    expect(sum!.total).toBe('17143.108356789');
  });

  it('keeps one organisation’s key apart from another’s: both rows stand', async () => {
    const foreign = await createTenant();
    try {
      const key = digest('petrol_ofisi|SATIS-SHARED');
      const acc = await account(tenant.subsidiaryId);
      const imp = await fuelImport();
      await runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { dedupeDigest: key }) });
      const foreignAcc = await account(foreign.subsidiaryId, 'PO-F', foreign.organisationId);
      const foreignImp = await fuelImport(foreign.organisationId);
      await runtime.fuelRow.create({
        data: rowData(foreignImp.id, foreignAcc.id, {
          organisationId: foreign.organisationId,
          subsidiaryId: foreign.subsidiaryId,
          dedupeDigest: key,
        }),
      });
      expect(await owner.fuelRow.count({ where: { dedupeDigest: key } })).toBe(2);
    } finally {
      await foreign.cleanup();
    }
  });

  it('keeps one key per organisation and source apart from another source’s', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    const key = digest('same');
    await runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { dedupeDigest: key }) });
    const shell = await runtime.fuelAccount.create({
      data: {
        organisationId: tenant.organisationId,
        source: 'shell',
        code: 'SH-1',
        name: 'Int Shell',
        createdBy: tenant.users.masterkey.id,
      },
    });
    const shellImport = await fuelImport(tenant.organisationId, 'shell');
    await runtime.fuelRow.create({
      data: rowData(shellImport.id, shell.id, {
        source: 'shell',
        dedupeDigest: key,
        invoiceRef: '2025-03-1',
        state: 'waiting_account',
        subsidiaryId: null,
      }),
    });
    expect(await runtime.fuelRow.count({ where: { dedupeDigest: key } })).toBe(2);
  });
});

describe('the composite keys hold a chain in one company and one organisation (D1)', () => {
  it('refuses a row linked to a batch of another account or another company', async () => {
    const acc = await account(tenant.subsidiaryId);
    const otherAcc = await account(tenant.otherSubsidiaryId);
    const imp = await fuelImport();
    const b = await batch(tenant.subsidiaryId, acc.id);
    const assigned = { state: 'assigned', fuelBatchId: b.id };
    // Its own account and company: stands.
    await runtime.fuelRow.create({ data: rowData(imp.id, acc.id, assigned) });
    // Another account's row in this batch.
    expect(
      await refused(
        runtime.fuelRow.create({ data: rowData(imp.id, otherAcc.id, { ...assigned, subsidiaryId: tenant.subsidiaryId }) }),
      ),
    ).toMatchObject({ state: '23503' });
    // This account's row under another company in this batch.
    expect(
      await refused(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { ...assigned, subsidiaryId: tenant.otherSubsidiaryId }) })),
    ).toMatchObject({ state: '23503' });
    // A record of the batch in another company.
    expect(await refused(batchRecord(b.id, { subsidiaryId: tenant.otherSubsidiaryId }))).toMatchObject({ state: '23503' });
  });

  it('refuses every link across organisations', async () => {
    const foreign = await createTenant();
    try {
      const acc = await account(tenant.subsidiaryId);
      const foreignAcc = await account(foreign.subsidiaryId, 'PO-FOREIGN', foreign.organisationId);
      const imp = await fuelImport();
      const foreignImp = await fuelImport(foreign.organisationId);
      // An account mapped to another organisation's company.
      expect(await refused(account(foreign.subsidiaryId))).toMatchObject({ state: '23503' });
      // A batch of another organisation's account, or company.
      expect(await refused(batch(tenant.subsidiaryId, foreignAcc.id))).toMatchObject({ state: '23503' });
      expect(await refused(batch(foreign.subsidiaryId, acc.id))).toMatchObject({ state: '23503' });
      // A row of another organisation's import, account or company.
      expect(await refused(runtime.fuelRow.create({ data: rowData(foreignImp.id, acc.id) }))).toMatchObject({ state: '23503' });
      expect(
        await refused(runtime.fuelRow.create({ data: rowData(imp.id, foreignAcc.id, { subsidiaryId: null, state: 'waiting_account' }) })),
      ).toMatchObject({ state: '23503' });
      expect(
        await refused(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { subsidiaryId: foreign.subsidiaryId }) })),
      ).toMatchObject({ state: '23503' });
      // A record of another organisation's batch.
      const foreignBatch = await batch(foreign.subsidiaryId, foreignAcc.id, 'X-1', 1, foreign.organisationId);
      expect(await refused(batchRecord(foreignBatch.id))).toMatchObject({ state: '23503' });
    } finally {
      await foreign.cleanup();
    }
  });

  it('refuses a row whose columns do not fit its state', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    for (const data of [
      { state: 'ready', fuel: null },
      { state: 'assigned' },
      { state: 'held' },
      { state: 'held', holdReason: 'a reason no one wrote' },
      { state: 'waiting_account' },
      { state: 'withdrawn' },
      { year: 2024 },
      { litres: new Prisma.Decimal(0) },
    ] satisfies Partial<Prisma.FuelRowUncheckedCreateInput>[]) {
      expect(await refused(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, data) })), JSON.stringify(data)).toMatchObject({
        state: '23514',
      });
    }
  });
});

describe('the CHECKs and keys of each table (D1, D4, D8)', () => {
  const check = async (write: Promise<unknown>, what: string) =>
    expect(await refused(write), what).toMatchObject({ state: '23514' });
  const key = async (write: Promise<unknown>, what: string) =>
    expect(await refused(write), what).toMatchObject({ state: '23503' });
  const accountData = (data: Partial<Prisma.FuelAccountUncheckedCreateInput>): Prisma.FuelAccountUncheckedCreateInput => ({
    organisationId: tenant.organisationId,
    source: 'petrol_ofisi',
    code: `C-${randomUUID().slice(0, 6)}`,
    name: 'x',
    createdBy: tenant.users.masterkey.id,
    ...data,
  });

  it('keeps one account per code: a later name replaces the shown one, the mapping stays', async () => {
    const acc = await account(tenant.subsidiaryId, '120.01.1675');
    expect(
      await refused(runtime.fuelAccount.create({ data: accountData({ code: '120.01.1675', name: 'Another fleet name' }) })),
    ).toMatchObject({ state: '23505' });
    const renamed = await runtime.fuelAccount.update({ where: { id: acc.id }, data: { name: 'Another fleet name' } });
    expect(renamed).toMatchObject({
      name: 'Another fleet name',
      subsidiaryId: tenant.subsidiaryId,
      state: 'confirmed',
      confirmedBy: acc.confirmedBy,
    });
    expect(renamed.confirmedAt).toEqual(acc.confirmedAt);
    // Its source and code never change.
    expect(await refused(runtime.fuelAccount.update({ where: { id: acc.id }, data: { code: '120.01.1676' } }))).toMatchObject({
      state: '42501',
    });
  });

  it('holds an account’s source, code and mapping state', async () => {
    const now = new Date();
    const by = tenant.users.masterkey.id;
    await check(runtime.fuelAccount.create({ data: accountData({ source: 'bp' }) }), 'unknown source');
    await check(runtime.fuelAccount.create({ data: accountData({ code: '' }) }), 'empty code');
    await check(runtime.fuelAccount.create({ data: accountData({ subsidiaryId: tenant.subsidiaryId }) }), 'unmatched with a company');
    await check(runtime.fuelAccount.create({ data: accountData({ state: 'proposed' }) }), 'proposed with no company');
    await check(
      runtime.fuelAccount.create({ data: accountData({ state: 'proposed', subsidiaryId: tenant.subsidiaryId, confirmedBy: by, confirmedAt: now }) }),
      'proposed and confirmed',
    );
    await check(runtime.fuelAccount.create({ data: accountData({ state: 'confirmed', subsidiaryId: tenant.subsidiaryId }) }), 'confirmed by nobody');
    await check(runtime.fuelAccount.create({ data: accountData({ state: 'mapped' }) }), 'unknown state');
  });

  it('holds what an import is: a fuel import keeps no file and names no company (C19)', async () => {
    const base = await fuelImport();
    const data = { ...(await owner.importBatch.findUniqueOrThrow({ where: { id: base.id } })), id: undefined, sha256: digest('x') };
    const { id: _id, createdAt: _c, updatedAt: _u, ...row } = data;
    void _id;
    void _c;
    void _u;
    await check(runtime.importBatch.create({ data: { ...row, source: 'csv' } }), 'unknown source');
    await check(runtime.importBatch.create({ data: { ...row, ...ownFile(tenant.organisationId) } }), 'a kept file');
    await check(runtime.importBatch.create({ data: { ...row, subsidiaryIds: [tenant.subsidiaryId] } }), 'a named company');
  });

  it('holds a batch’s vocabularies, category by usage, Shell half-month, submission and withdrawal', async () => {
    const acc = await account(tenant.subsidiaryId);
    const shellAcc = await runtime.fuelAccount.create({
      data: accountData({ source: 'shell', state: 'confirmed', subsidiaryId: tenant.subsidiaryId, confirmedBy: tenant.users.masterkey.id, confirmedAt: new Date() }),
    });
    const base = {
      organisationId: tenant.organisationId,
      subsidiaryId: tenant.subsidiaryId,
      fuelAccountId: acc.id,
      source: 'petrol_ofisi',
      invoiceRef: 'INV-C',
      sequence: 1,
      usage: 'on_road',
      category: 'Mobile Combustion',
      createdBy: tenant.users.masterkey.id,
    };
    const by = tenant.users.masterkey.id;
    for (const [what, data] of [
      ['stationary as Mobile Combustion', { usage: 'stationary' }],
      ['on-road as Fuel', { category: 'Fuel' }],
      ['an unknown usage', { usage: 'marine' }],
      ['an unknown status', { status: 'cancelled' }],
      ['sequence 0', { sequence: 0 }],
      ['an empty invoice', { invoiceRef: '' }],
      ['an invoice over 64 characters', { invoiceRef: 'x'.repeat(65) }],
      ['submitted with no submission', { status: 'submitted' }],
      ['approved with no submission', { status: 'approved', submittedAt: new Date() }],
      ['withdrawn with no reason', { status: 'withdrawn', withdrawnBy: by, withdrawnAt: new Date() }],
      ['withdrawn with a blank reason', { status: 'withdrawn', withdrawnBy: by, withdrawnAt: new Date(), withdrawnReason: '  ' }],
      ['a draft carrying a withdrawal', { withdrawnBy: by, withdrawnAt: new Date(), withdrawnReason: 'x' }],
    ] as const) {
      await check(runtime.fuelBatch.create({ data: { ...base, ...data } }), what);
    }
    await check(
      runtime.fuelBatch.create({ data: { ...base, fuelAccountId: shellAcc.id, source: 'shell', invoiceRef: 'OZK0000000000001' } }),
      'a Shell invoice that is no half-month',
    );
    await runtime.fuelBatch.create({ data: { ...base, fuelAccountId: shellAcc.id, source: 'shell', invoiceRef: '2025-03-2' } });
    await key(runtime.fuelBatch.create({ data: { ...base, source: 'shell', invoiceRef: '2025-03-1' } }), 'a source not its account’s');
  });

  it('puts a Shell row in its transaction date’s half-month: day 15 the first, day 16 and the last day the second', async () => {
    const shellAcc = await runtime.fuelAccount.create({
      data: accountData({ source: 'shell', state: 'confirmed', subsidiaryId: tenant.subsidiaryId, confirmedBy: tenant.users.masterkey.id, confirmedAt: new Date() }),
    });
    const imp = await fuelImport(tenant.organisationId, 'shell');
    const shellRow = (day: number, invoiceRef: string, hour = 12) =>
      runtime.fuelRow.create({
        data: rowData(imp.id, shellAcc.id, {
          source: 'shell',
          transactionAt: new Date(Date.UTC(2025, 2, day, hour, 50)),
          invoiceRef,
        }),
      });
    await shellRow(15, '2025-03-1', 23);
    await check(shellRow(15, '2025-03-2'), 'day 15 in the second half');
    await shellRow(16, '2025-03-2', 0);
    await check(shellRow(16, '2025-03-1'), 'day 16 in the first half');
    await shellRow(31, '2025-03-2', 23);
    await check(shellRow(31, '2025-04-1'), 'the 31st in another month');
  });

  it('holds a row’s shape by source and its columns by state', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    const tankerAcc = await runtime.fuelAccount.create({
      data: accountData({ source: 'tanker', code: 'ÖRNEK DEPO A.Ş.', state: 'confirmed', subsidiaryId: tenant.subsidiaryId, confirmedBy: tenant.users.masterkey.id, confirmedAt: new Date() }),
    });
    const tankerImp = await fuelImport(tenant.organisationId, 'tanker');
    const tanker = (data: Partial<Prisma.FuelRowUncheckedCreateInput>) =>
      runtime.fuelRow.create({
        data: rowData(tankerImp.id, tankerAcc.id, { source: 'tanker', transactionAt: null, rawFuel: null, invoiceRef: '000101', ...data }),
      });
    await tanker({});
    await check(tanker({ dedupeDigest: digest('t2'), transactionAt: new Date('2025-03-01T00:00:00Z') }), 'a tanker row with a date');
    await check(tanker({ dedupeDigest: digest('t3'), rawFuel: 'Motorin' }), 'a tanker row with a raw name');
    await check(tanker({ dedupeDigest: digest('t4'), fuel: null, state: 'waiting_fuel' }), 'a tanker row with no fuel');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { rawFuel: null }) }), 'a card row with no raw name');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { transactionAt: null }) }), 'a card row with no date');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { month: 13 }) }), 'month 13');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { dedupeDigest: 'ABC' }) }), 'a digest that is no sha256');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { fuel: 'lpg' }) }), 'a fuel no file names');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { usage: 'marine' }) }), 'an unknown usage');
    const b = await batch(tenant.subsidiaryId, acc.id);
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { state: 'excluded', fuelBatchId: b.id }) }), 'an excluded row in a batch');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { state: 'excluded', holdReason: 'period_locked' }) }), 'an excluded row with a hold');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { state: 'waiting_fuel' }) }), 'waiting for a fuel it has');
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { state: 'ready', holdReason: 'period_locked' }) }), 'ready with a hold');
    await check(
      runtime.fuelRow.create({
        data: rowData(imp.id, acc.id, { state: 'withdrawn', withdrawnState: 'withdrawn', withdrawnBy: tenant.users.masterkey.id, withdrawnAt: new Date(), withdrawnReason: 'x' }),
      }),
      'withdrawn from withdrawn',
    );
    await check(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { withdrawnReason: 'x' }) }), 'a live row carrying a withdrawal');
  });

  it('keeps a row’s source its import’s and its account’s, its invoice its batch’s, and its replacement in the organisation', async () => {
    const acc = await account(tenant.subsidiaryId);
    const imp = await fuelImport();
    const shellImp = await fuelImport(tenant.organisationId, 'shell');
    await key(runtime.fuelRow.create({ data: rowData(shellImp.id, acc.id) }), 'a Petrol Ofisi row in a Shell import');
    await key(
      runtime.fuelRow.create({ data: rowData(shellImp.id, acc.id, { source: 'shell', invoiceRef: '2025-03-1' }) }),
      'a Shell row of a Petrol Ofisi account',
    );
    const b = await batch(tenant.subsidiaryId, acc.id, 'INV-ONE');
    await runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { state: 'assigned', fuelBatchId: b.id, invoiceRef: 'INV-ONE' }) });
    await key(
      runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { state: 'assigned', fuelBatchId: b.id, invoiceRef: 'INV-TWO' }) }),
      'a row of another invoice in the batch',
    );
    // The import's source is fixed once rows name it.
    // The runtime role holds no UPDATE on `source` (phase3-follow-ups-group-a, D3);
    // the key still binds the owner.
    expect(await refused(runtime.importBatch.update({ where: { id: imp.id }, data: { source: 'template' } }))).toMatchObject({ state: '42501' });
    await key(owner.importBatch.update({ where: { id: imp.id }, data: { source: 'template' } }), 'a fuel import turned template');
    const foreign = await createTenant();
    try {
      const foreignAcc = await account(foreign.subsidiaryId, 'PO-R', foreign.organisationId);
      const foreignImp = await fuelImport(foreign.organisationId);
      const foreignRow = await runtime.fuelRow.create({
        data: rowData(foreignImp.id, foreignAcc.id, { organisationId: foreign.organisationId, subsidiaryId: foreign.subsidiaryId }),
      });
      await key(runtime.fuelRow.create({ data: rowData(imp.id, acc.id, { replacesId: foreignRow.id }) }), 'replacing another organisation’s row');
    } finally {
      await foreign.cleanup();
    }
  });
});

describe('TA028: a record’s batch is fixed after insert', () => {
  // The runtime role holds no UPDATE on `fuel_batch_id` (phase3-follow-ups-group-a,
  // D3), so the trigger is proven on the owner's session; the runtime is refused first.
  it('refuses moving a record into, out of or between batches, even inside a step', async () => {
    const acc = await account(tenant.subsidiaryId);
    const b = await batch(tenant.subsidiaryId, acc.id, 'INV-A');
    const other = await batch(tenant.subsidiaryId, acc.id, 'INV-B');
    const manual = await runtime.activityRecord.create({ data: mobile() });
    const inBatch = await batchRecord(b.id, { activityType: 'on_road_petrol' });
    expect(
      await refused(inStep(owner, b.id, (tx) => tx.activityRecord.update({ where: { id: manual.id }, data: { fuelBatchId: b.id } }))),
    ).toMatchObject({ state: 'TA028' });
    expect(
      await refused(inStep(owner, b.id, (tx) => tx.activityRecord.update({ where: { id: inBatch.id }, data: { fuelBatchId: null } }))),
    ).toMatchObject({ state: 'TA028' });
    expect(
      await refused(
        inStep(owner, b.id, (tx) => tx.activityRecord.update({ where: { id: inBatch.id }, data: { fuelBatchId: other.id } })),
      ),
    ).toMatchObject({ state: 'TA028' });
    expect(
      await refused(inStep(runtime, b.id, (tx) => tx.activityRecord.update({ where: { id: inBatch.id }, data: { fuelBatchId: other.id } }))),
    ).toMatchObject({ state: '42501' });
  });
});

describe('TA029: a batch’s record is written only inside a step of that batch (D9)', () => {
  /** A batch with one draft record, and the record's figure as stored. */
  async function draftBatch() {
    const acc = await account(tenant.subsidiaryId);
    const b = await batch(tenant.subsidiaryId, acc.id);
    const record = await batchRecord(b.id);
    return { batch: b, record };
  }

  const snapshot = (id: string) => owner.activityRecord.findUniqueOrThrow({ where: { id } });

  it('refuses the earlier image’s status change, edit, delete and insert, and changes nothing', async () => {
    const { batch: b, record } = await draftBatch();
    const before = await snapshot(record.id);
    const total = () => owner.activityRecord.aggregate({ _sum: { activityValue: true }, where: { subsidiaryId: tenant.subsidiaryId } });
    const totalBefore = await total();
    for (const [what, write] of [
      ['submit', runtime.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1 } })],
      ['edit', runtime.activityRecord.update({ where: { id: record.id }, data: { activityValue: 99 } })],
      ['delete', runtime.activityRecord.delete({ where: { id: record.id } })],
      ['insert', runtime.activityRecord.create({ data: mobile({ fuelBatchId: b.id, activityType: 'on_road_petrol' }) })],
    ] as const) {
      const r = await refused(write);
      expect(r.state, what).toBe('TA029');
      expect(r.message, what).toMatch(/record_in_batch/);
    }
    expect(await snapshot(record.id)).toEqual(before);
    expect(await total()).toEqual(totalBefore);
    expect(await owner.activityRecord.count({ where: { fuelBatchId: b.id } })).toBe(1);
  });

  it('refuses a step that declared another batch', async () => {
    const { record } = await draftBatch();
    const acc = await account(tenant.subsidiaryId);
    const other = await batch(tenant.subsidiaryId, acc.id, 'OTHER');
    expect(
      await refused(inStep(runtime, other.id, (tx) => tx.activityRecord.update({ where: { id: record.id }, data: { activityValue: 1 } }))),
    ).toMatchObject({ state: 'TA029' });
  });

  it('lets a step that declared the batch move, edit and delete its records', async () => {
    const { batch: b, record } = await draftBatch();
    const submitted = await inStep(runtime, b.id, (tx) =>
      tx.activityRecord.update({
        where: { id: record.id },
        data: { status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1 },
      }),
    );
    expect(submitted.status).toBe(ActivityRecordStatus.submitted);
    // The declaration is the transaction's own: the next transaction has none.
    expect(await refused(runtime.activityRecord.update({ where: { id: record.id }, data: { reviewNote: 'x' } }))).toMatchObject({
      state: 'TA029',
    });
    await inStep(runtime, b.id, (tx) => tx.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.draft, submittedAt: null } }));
    await inStep(runtime, b.id, (tx) => tx.activityRecord.delete({ where: { id: record.id } }));
    expect(await owner.activityRecord.count({ where: { fuelBatchId: b.id } })).toBe(0);
  });

  it('lets the period lock flip and the masterkey’s void through, as today’s services write them', async () => {
    const { batch: b, record } = await draftBatch();
    await inStep(runtime, b.id, async (tx) => {
      await tx.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1 } });
      await tx.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.approved, reviewedBy: tenant.users.masterkey.id, reviewedAt: new Date() } });
    });
    const { periodLocks, records } = lifecycleServices(runtime);
    const lock = await periodLocks.lock(tenant.users.masterkey, {
      subsidiaryId: tenant.subsidiaryId,
      reportingYear: 2025,
      reportingPeriod: 'monthly',
      periodValue: 'March',
    });
    expect((await snapshot(record.id)).status).toBe(ActivityRecordStatus.locked);
    await periodLocks.unlock(tenant.users.masterkey, lock.id);
    expect((await snapshot(record.id)).status).toBe(ActivityRecordStatus.approved);
    const voided = await records.void(tenant.users.masterkey, record.id, 'Restated by the masterkey');
    expect(voided.status).toBe(ActivityRecordStatus.voided);
  });

  /** A batch whose one record is approved, as its steps would leave it. */
  async function approvedBatch() {
    const { batch: b, record } = await draftBatch();
    await inStep(runtime, b.id, async (tx) => {
      await tx.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.submitted, submittedAt: new Date(), submissionCount: 1 } });
      await tx.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.approved } });
    });
    return { batch: b, record };
  }

  it('refuses a void that changes another column too', async () => {
    const { record } = await approvedBatch();
    const voiding = { status: ActivityRecordStatus.voided, voidReason: 'x', voidedBy: tenant.users.masterkey.id, voidedAt: new Date() };
    for (const extra of [{ reviewNote: 'smuggled' }, { anomalyFlag: true }, { varianceReason: 'smuggled' }, { activityValue: 1 }]) {
      expect(
        await refused(runtime.activityRecord.update({ where: { id: record.id }, data: { ...voiding, ...extra } })),
        JSON.stringify(extra),
      ).toMatchObject({ state: 'TA029' });
    }
    expect((await snapshot(record.id)).status).toBe(ActivityRecordStatus.approved);
  });

  it('refuses a period lock’s flip that changes another column too, either way', async () => {
    const { batch: b, record } = await approvedBatch();
    for (const extra of [{ reviewNote: 'smuggled' }, { anomalyFlag: true }, { voidReason: 'smuggled' }]) {
      expect(
        await refused(runtime.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.locked, ...extra } })),
        JSON.stringify(extra),
      ).toMatchObject({ state: 'TA029' });
    }
    await runtime.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.locked } });
    expect(
      await refused(
        runtime.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.approved, reviewNote: 'smuggled' } }),
      ),
    ).toMatchObject({ state: 'TA029' });
    // Not a lock's flip: locked to draft, even inside a step of another batch.
    expect(
      await refused(inStep(runtime, randomUUID(), (tx) => tx.activityRecord.update({ where: { id: record.id }, data: { status: ActivityRecordStatus.draft } }))),
    ).toMatchObject({ state: 'TA029' });
    expect((await snapshot(record.id)).status).toBe(ActivityRecordStatus.locked);
    void b;
  });

  it('refuses the earlier image’s own service paths on a batch’s record, and nothing changes', async () => {
    const { record } = await draftBatch();
    const before = await snapshot(record.id);
    const { records } = lifecycleServices(runtime);
    const author = tenant.users.masterkey;
    for (const [what, call] of [
      ['edit', () => records.update(author, record.id, { activityValue: 77 })],
      ['delete', () => records.remove(author, record.id)],
      ['submit', () => records.submit(author, record.id)],
    ] as const) {
      await expect(call(), what).rejects.toBeDefined();
    }
    expect(await snapshot(record.id)).toEqual(before);
  });

  it('refuses a declaration written for the whole session, and one of another transaction', async () => {
    const { batch: b, record } = await draftBatch();
    try {
      // A slip: `is_local` false. The declaration outlives its transaction but
      // names that transaction, so the next one is refused.
      await second.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${b.id}::text || ':' || pg_current_xact_id()::text, false)`;
      });
      expect(await refused(second.activityRecord.update({ where: { id: record.id }, data: { reviewNote: 'x' } }))).toMatchObject({
        state: 'TA029',
      });
      // The batch's id alone, as a declaration without its transaction.
      expect(
        await refused(
          second.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', ${b.id}, true)`;
            return tx.activityRecord.update({ where: { id: record.id }, data: { reviewNote: 'x' } });
          }),
        ),
      ).toMatchObject({ state: 'TA029' });
    } finally {
      await second.$queryRaw`SELECT set_config('tonyai.fuel_batch_step', '', false)`;
    }
  });

  it('leaves a manual record to today’s lifecycle', async () => {
    await declareEntryCategories(owner, tenant, [2026], ['Electricity']);
    const manual = await createRecord(runtime, tenant, { createdBy: tenant.users.standardUser.id });
    const { records } = lifecycleServices(runtime);
    const edited = await records.update(tenant.users.standardUser, manual.id, { activityValue: 250 });
    expect(edited.activityValue).toBe(250);
    await records.remove(tenant.users.standardUser, manual.id);
    expect(await owner.activityRecord.count({ where: { id: manual.id } })).toBe(0);
  });

  it('lets the runtime role declare a batch for its own transaction only', async () => {
    const id = randomUUID();
    const [inside] = await runtime.$transaction(async (tx) => {
      await declare(tx, id);
      return tx.$queryRaw<{ v: string; xid: string }[]>`SELECT current_setting('tonyai.fuel_batch_step', true) AS v, pg_current_xact_id()::text AS xid`;
    });
    expect(inside.v).toBe(`${id}:${inside.xid}`);
    const [after] = await runtime.$queryRaw<{ v: string | null }[]>`SELECT nullif(current_setting('tonyai.fuel_batch_step', true), '') AS v`;
    expect(after.v).toBeNull();
  });
});

// ── The bulk upload (phase3 migration B) ────────────────────────────────────

const MC = 'Mobile Combustion';
const violates = async (state: string, write: Promise<unknown>, what: string) =>
  expect(await refused(write), what).toMatchObject({ state });
const checkFails = (write: Promise<unknown>, what: string) => violates('23514', write, what);
const keyFails = (write: Promise<unknown>, what: string) => violates('23503', write, what);
const uniqueFails = (write: Promise<unknown>, what: string) => violates('23505', write, what);
const denied = (write: Promise<unknown>, what: string) => violates('42501', write, what);

/** A new upload row's id and its own file's location — the only path TA031 admits on insert. */
const ownFile = (organisationId: string) => {
  const id = randomUUID();
  return { id, storagePath: `${organisationId}/${id}/source.xlsx` };
};

/** A bulk upload of the tenant, as the send leaves it (`sent`, its file kept), written as the runtime role. */
function bulkUpload(data: Partial<Prisma.ImportBatchUncheckedCreateInput> = {}) {
  const id = randomUUID();
  return runtime.importBatch.create({
    data: {
      id,
      organisationId: tenant.organisationId,
      uploadedBy: tenant.users.masterkey.id,
      subsidiaryIds: [],
      fileName: 'kart-hareketleri.xlsx',
      fileFormat: 'xlsx',
      sizeBytes: 1024,
      sha256: digest(id),
      storagePath: `${tenant.organisationId}/${id}/source.xlsx`,
      totalRows: 1,
      source: 'bulk',
      state: 'sent',
      category: MC,
      sheetName: 'Hareketler',
      headerRow: 3,
      ...data,
    },
  });
}

/** An upload's package for the tenant's company (or `data`'s entity), written as the runtime role. */
function bulkPackage(importBatchId: string, data: Partial<Prisma.FuelBatchUncheckedCreateInput> = {}) {
  return runtime.fuelBatch.create({
    data: {
      organisationId: tenant.organisationId,
      subsidiaryId: tenant.subsidiaryId,
      source: 'bulk',
      category: MC,
      importBatchId,
      createdBy: tenant.users.masterkey.id,
      ...data,
    },
  });
}

let rowNumber = 1;
/** A staged row of `importBatchId` for the tenant's company: March 2025, 10 L, a plate in its fields, a fresh digest. */
function bulkRowData(importBatchId: string, data: Partial<Prisma.BulkRowUncheckedCreateInput> = {}): Prisma.BulkRowUncheckedCreateInput {
  rowNumber += 1;
  return {
    organisationId: tenant.organisationId,
    importBatchId,
    category: MC,
    uploadedBy: tenant.users.masterkey.id,
    rowNumber,
    subsidiaryId: tenant.subsidiaryId,
    state: 'staged',
    periodKind: 'monthly',
    year: 2025,
    month: 3,
    quantity: '10',
    fields: { plate: '34ABC101', fuel: 'diesel', usage: 'on_road' },
    dedupeDigest: digest(randomUUID()),
    ...data,
  };
}
const bulkRow = (importBatchId: string, data: Partial<Prisma.BulkRowUncheckedCreateInput> = {}) =>
  runtime.bulkRow.create({ data: bulkRowData(importBatchId, data) });

function mappingData(data: Partial<Prisma.BulkMappingUncheckedCreateInput>): Prisma.BulkMappingUncheckedCreateInput {
  return {
    organisationId: tenant.organisationId,
    category: MC,
    kind: 'value',
    fieldKey: 'fuel',
    foldedKey: `v power ${randomUUID().slice(0, 6)}`,
    value: 'petrol',
    savedBy: tenant.users.masterkey.id,
    ...data,
  };
}
const mapping = (data: Partial<Prisma.BulkMappingUncheckedCreateInput> = {}) => runtime.bulkMapping.create({ data: mappingData(data) });

describe('import_batches: a bulk upload’s category, states and file (D9)', () => {
  it('holds a bulk upload to its category, its states and the file each keeps', async () => {
    const id = randomUUID();
    const path = `${tenant.organisationId}/${id}/source.xlsx`;
    // What stands: a draft holding its file, a sent upload keeping it, a discarded one without.
    await bulkUpload({ state: 'draft' });
    await bulkUpload();
    await bulkUpload({ state: 'discarded', storagePath: null });
    for (const [what, data] of [
      ['a bulk upload naming no category', { category: null }],
      ['a category that does not open bulk upload', { category: 'Fuel' }],
      ['header row 0', { headerRow: 0 }],
      ['an unknown state', { state: 'pending' }],
      ['a draft without its file', { state: 'draft', storagePath: null }],
      ['a discarded upload keeping its file', { id, state: 'discarded', storagePath: path }],
      ['a draft already completed', { state: 'draft', status: 'completed' }],
      ['a draft carrying counts', { state: 'draft', acceptedCount: 1 }],
      ['a sent bulk upload without its file', { storagePath: null }],
      ['a bulk upload naming a company', { subsidiaryIds: [tenant.subsidiaryId] }],
      ['a template import with a category', { source: 'template', storagePath: null }],
      ['a fuel import with a sheet read', { source: 'petrol_ofisi', category: null, storagePath: null }],
      ['a template import as a draft', { source: 'template', category: null, sheetName: null, headerRow: null, state: 'draft' }],
    ] as const) {
      await checkFails(bulkUpload(data as Partial<Prisma.ImportBatchUncheckedCreateInput>), what);
    }
  });

  it('lets a file be sent again for the organisation and category (owner decision 2026-12-01, option C), and finds its sent copies by index', async () => {
    const sha256 = digest('one file');
    const a = await bulkUpload({ sha256, state: 'draft' });
    const b = await bulkUpload({ sha256, state: 'draft', uploadedBy: tenant.users.standardUser.id });
    await bulkUpload({ sha256, state: 'discarded', storagePath: null });
    // The schema no longer serialises the sends (the API's advisory lock does): both stand.
    const send = (client: PrismaService, id: string) => client.$executeRaw`UPDATE import_batches SET state = 'sent' WHERE id = ${id}::uuid`;
    const results = await Promise.allSettled([send(runtime, a.id), send(second, b.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    await bulkUpload({ sha256 });
    expect(await owner.importBatch.count({ where: { organisationId: tenant.organisationId, sha256, state: 'sent' } })).toBe(3);
    const indexes = await owner.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'import_batches'`;
    expect(indexes.map((i) => i.indexname)).not.toContain('import_batches_sent_file_key');
    const lookup = indexes.find((i) => i.indexname === 'import_batches_organisation_id_category_sha256_idx');
    expect(lookup?.indexdef).toBe(
      'CREATE INDEX import_batches_organisation_id_category_sha256_idx ON public.import_batches USING btree (organisation_id, category, sha256)',
    );
    // Another organisation's copy is its own.
    const foreign = await createTenant();
    try {
      await runtime.importBatch.create({
        data: {
          organisationId: foreign.organisationId, uploadedBy: foreign.users.masterkey.id, subsidiaryIds: [], fileName: 'x.xlsx', fileFormat: 'xlsx',
          sizeBytes: 1, sha256, ...ownFile(foreign.organisationId), totalRows: 1, source: 'bulk', state: 'sent', category: MC,
        },
      });
      expect(await owner.importBatch.count({ where: { sha256, state: 'sent' } })).toBe(4);
    } finally {
      await foreign.cleanup();
    }
  });
});

describe('fuel_batches: a package beside a provider batch (fuel_batches_shape_check, D9)', () => {
  it('holds a package to its upload and none of a provider batch’s columns, and a provider batch to its own', async () => {
    const upload = await bulkUpload();
    const acc = await account(tenant.subsidiaryId);
    const depot = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Depo', geographyCode: 'UK' } });
    await bulkPackage(upload.id);
    await bulkPackage(upload.id, { locationId: depot.id });
    for (const [what, data] of [
      ['a package with an account', { fuelAccountId: acc.id }],
      ['a package with an invoice', { invoiceRef: 'OZK0000000000001' }],
      ['a package with a sequence', { sequence: 1 }],
      ['a package with one usage', { usage: 'on_road' }],
      ['a package with no upload', { importBatchId: null }],
      ['a package of another category', { category: 'Electricity' }],
      ['an unknown source', { source: 'csv' }],
    ] as const) {
      await checkFails(bulkPackage(upload.id, data as Partial<Prisma.FuelBatchUncheckedCreateInput>), what);
    }
    const provider = {
      organisationId: tenant.organisationId, subsidiaryId: tenant.subsidiaryId, fuelAccountId: acc.id, source: 'petrol_ofisi',
      invoiceRef: 'OZK0000000000077', sequence: 1, usage: 'on_road', category: MC, createdBy: tenant.users.masterkey.id,
    };
    for (const [what, data] of [
      ['a provider batch naming an upload', { importBatchId: upload.id }],
      ['a provider batch at a location', { locationId: depot.id }],
      ['a provider batch with no usage', { usage: null }],
      ['a provider batch with no invoice', { invoiceRef: null }],
      ['a provider batch with no account', { fuelAccountId: null }],
    ] as const) {
      await checkFails(runtime.fuelBatch.create({ data: { ...provider, ...data } as Prisma.FuelBatchUncheckedCreateInput }), what);
    }
    await runtime.fuelBatch.create({ data: provider });
  });

  it('forms one package per upload and entity, whatever its status, inside one organisation and company', async () => {
    const upload = await bulkUpload();
    const other = await bulkUpload();
    const depot = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Depo', geographyCode: 'UK' } });
    const elsewhere = await owner.location.create({ data: { subsidiaryId: tenant.otherSubsidiaryId, name: 'Uzak Depo', geographyCode: 'UK' } });
    const first = await bulkPackage(upload.id);
    await owner.fuelBatch.update({ where: { id: first.id }, data: { status: 'withdrawn', withdrawnBy: tenant.users.masterkey.id, withdrawnAt: new Date(), withdrawnReason: 'x' } });
    await uniqueFails(bulkPackage(upload.id), 'a second package of the company, its first withdrawn');
    await bulkPackage(upload.id, { locationId: depot.id });
    await uniqueFails(bulkPackage(upload.id, { locationId: depot.id }), 'a second package of the location');
    await bulkPackage(other.id);
    await bulkPackage(upload.id, { subsidiaryId: tenant.otherSubsidiaryId });
    await keyFails(bulkPackage(upload.id, { locationId: elsewhere.id }), 'a location of another company');
    const foreign = await createTenant();
    try {
      await keyFails(bulkPackage(upload.id, { organisationId: foreign.organisationId, subsidiaryId: foreign.subsidiaryId }), 'a package of another organisation’s upload');
    } finally {
      await foreign.cleanup();
    }
  });
});

describe('bulk_rows: states, reasons, periods and keys (D9, D11)', () => {
  it('holds each state to its columns, each skip reason to the vocabulary, each period to a month or a year', async () => {
    const upload = await bulkUpload();
    const pkg = await bulkPackage(upload.id);
    // What stands.
    await bulkRow(upload.id);
    await bulkRow(upload.id, { state: 'packaged', fuelBatchId: pkg.id });
    await bulkRow(upload.id, { state: 'withdrawn', fuelBatchId: pkg.id });
    await bulkRow(upload.id, { state: 'skipped', skipReason: 'not_fuel', dedupeDigest: null });
    await bulkRow(upload.id, { state: 'skipped', skipReason: 'out_of_scope', subsidiaryId: null, periodKind: null, year: null, month: null, quantity: null, dedupeDigest: null });
    await bulkRow(upload.id, { periodKind: 'annual', month: null });
    for (const [what, data] of [
      ['an unknown state', { state: 'ready' }],
      ['staged with no repeat key', { dedupeDigest: null }],
      ['staged in a package', { fuelBatchId: pkg.id }],
      ['packaged with no package', { state: 'packaged' }],
      ['withdrawn with no package', { state: 'withdrawn' }],
      ['staged with a skip reason', { skipReason: 'repeat' }],
      ['staged naming no company', { subsidiaryId: null }],
      ['staged with no period', { periodKind: null, year: null, month: null }],
      ['staged with no quantity', { quantity: null }],
      ['a negative quantity', { quantity: '-1' }],
      ['a quantity over the bound', { quantity: '1000000000001' }],
      ['skipped with no reason', { state: 'skipped' }],
      ['skipped in a package', { state: 'skipped', skipReason: 'repeat', fuelBatchId: pkg.id }],
      ['an unknown skip reason', { state: 'skipped', skipReason: 'duplicate' }],
      ['out of scope naming a company', { state: 'skipped', skipReason: 'out_of_scope', dedupeDigest: null }],
      ['a month with no number', { month: null }],
      ['a year with a month', { periodKind: 'annual' }],
      ['a period kind of its own', { periodKind: 'quarterly' }],
      ['year 1999', { year: 1999 }],
      ['month 13', { month: 13 }],
      ['row number 0', { rowNumber: 0 }],
      ['fields that are no object', { fields: ['34ABC101'] }],
      ['a digest that is no lowercase sha256', { dedupeDigest: 'A'.repeat(64) }],
      ['a location with no company', { state: 'skipped', skipReason: 'missing_field', subsidiaryId: null, locationId: randomUUID(), dedupeDigest: null }],
    ] as const) {
      await checkFails(bulkRow(upload.id, data as Partial<Prisma.BulkRowUncheckedCreateInput>), what);
    }
  });

  it('keeps a row’s upload, uploader, company, location and package in one chain; one row per file row', async () => {
    const upload = await bulkUpload();
    const pkg = await bulkPackage(upload.id);
    const otherPkg = await bulkPackage(upload.id, { subsidiaryId: tenant.otherSubsidiaryId });
    const anotherUpload = await bulkUpload();
    const anotherPkg = await bulkPackage(anotherUpload.id);
    const elsewhere = await owner.location.create({ data: { subsidiaryId: tenant.otherSubsidiaryId, name: 'Uzak Depo', geographyCode: 'UK' } });
    await keyFails(bulkRow(upload.id, { uploadedBy: tenant.users.standardUser.id }), 'another uploader than the upload’s');
    await keyFails(bulkRow(upload.id, { locationId: elsewhere.id }), 'a location of another company');
    await keyFails(bulkRow(upload.id, { state: 'packaged', fuelBatchId: otherPkg.id }), 'a package of another company');
    await keyFails(bulkRow(upload.id, { state: 'packaged', fuelBatchId: anotherPkg.id }), 'a package of another upload');
    const foreign = await createTenant();
    try {
      await keyFails(bulkRow(upload.id, { subsidiaryId: foreign.subsidiaryId }), 'a company of another organisation');
      await keyFails(bulkRow(upload.id, { organisationId: foreign.organisationId, subsidiaryId: foreign.subsidiaryId }), 'an upload of another organisation');
    } finally {
      await foreign.cleanup();
    }
    const first = await bulkRow(upload.id, { state: 'packaged', fuelBatchId: pkg.id });
    await uniqueFails(bulkRow(upload.id, { rowNumber: first.rowNumber }), 'a file row stored twice');
  });

  it('stores a repeat key once among staged and packaged rows, for two writers at once; a withdrawn or skipped row holds none', async () => {
    const upload = await bulkUpload();
    const later = await bulkUpload();
    const pkg = await bulkPackage(upload.id);
    const key = digest('record|S-000001');
    const results = await Promise.allSettled([
      runtime.bulkRow.create({ data: bulkRowData(upload.id, { dedupeDigest: key }) }),
      second.bulkRow.create({ data: bulkRowData(later.id, { dedupeDigest: key }) }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(sqlstate((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toBe('23505');
    await uniqueFails(bulkRow(later.id, { state: 'packaged', fuelBatchId: (await bulkPackage(later.id)).id, dedupeDigest: key }), 'packaged beside a staged key');
    // The send's own insert names the index as its arbiter: the repeat is skipped, not raised.
    const inserted = await runtime.$queryRaw<{ id: string }[]>`
      INSERT INTO bulk_rows (id, organisation_id, import_batch_id, category, uploaded_by, row_number, subsidiary_id, state,
        period_kind, year, month, quantity, fields, dedupe_digest, created_at, updated_at)
      VALUES (gen_random_uuid(), ${tenant.organisationId}::uuid, ${later.id}::uuid, ${MC}, ${tenant.users.masterkey.id}::uuid, 900,
        ${tenant.subsidiaryId}::uuid, 'staged', 'monthly', 2025, 3, 10, '{}'::jsonb, ${key}, now(), now())
      ON CONFLICT (organisation_id, category, dedupe_digest) WHERE state IN ('staged', 'packaged') DO NOTHING
      RETURNING id::text`;
    expect(inserted).toEqual([]);
    // A skipped row with the key stands beside it (it never holds the key).
    await bulkRow(later.id, { state: 'skipped', skipReason: 'repeat', dedupeDigest: key });
    // Withdrawn with its package, the key is free for the row that replaces it.
    // (Whichever writer won holds it: withdrawn with its own upload's package.)
    const live = await owner.bulkRow.findFirstOrThrow({ where: { dedupeDigest: key, state: 'staged' } });
    const holder = await owner.fuelBatch.findFirstOrThrow({ where: { importBatchId: live.importBatchId, subsidiaryId: tenant.subsidiaryId, locationId: null } });
    expect(holder.id === pkg.id || live.importBatchId === later.id).toBe(true);
    await runtime.bulkRow.update({ where: { id: live.id }, data: { state: 'withdrawn', fuelBatchId: holder.id } });
    await bulkRow(upload.id, { dedupeDigest: key });
    expect(await owner.bulkRow.count({ where: { dedupeDigest: key, state: { in: ['staged', 'packaged'] } } })).toBe(1);
    // Another organisation's row of the same key stands.
    const foreign = await createTenant();
    try {
      const theirs = await runtime.importBatch.create({
        data: {
          organisationId: foreign.organisationId, uploadedBy: foreign.users.masterkey.id, subsidiaryIds: [], fileName: 'x.xlsx', fileFormat: 'xlsx',
          sizeBytes: 1, sha256: digest(randomUUID()), ...ownFile(foreign.organisationId), totalRows: 1, source: 'bulk', state: 'sent', category: MC,
        },
      });
      await runtime.bulkRow.create({
        data: { ...bulkRowData(theirs.id, { dedupeDigest: key }), organisationId: foreign.organisationId, uploadedBy: foreign.users.masterkey.id, subsidiaryId: foreign.subsidiaryId },
      });
      expect(await owner.bulkRow.count({ where: { dedupeDigest: key, state: 'staged' } })).toBe(2);
    } finally {
      await foreign.cleanup();
    }
  });

  it('lets the runtime move a row’s state only: its upload, company, period, quantity, fields and key never change, and no row is deleted', async () => {
    const upload = await bulkUpload();
    const row = await bulkRow(upload.id);
    await runtime.$executeRaw`UPDATE bulk_rows SET state = 'skipped', skip_reason = 'skipped_by_user', updated_at = now() WHERE id = ${row.id}::uuid`;
    for (const [what, write] of [
      ['quantity', runtime.$executeRaw`UPDATE bulk_rows SET quantity = 1 WHERE id = ${row.id}::uuid`],
      ['fields', runtime.$executeRaw`UPDATE bulk_rows SET fields = '{}'::jsonb WHERE id = ${row.id}::uuid`],
      ['company', runtime.$executeRaw`UPDATE bulk_rows SET subsidiary_id = ${tenant.otherSubsidiaryId}::uuid WHERE id = ${row.id}::uuid`],
      ['period', runtime.$executeRaw`UPDATE bulk_rows SET month = 4 WHERE id = ${row.id}::uuid`],
      ['repeat key', runtime.$executeRaw`UPDATE bulk_rows SET dedupe_digest = ${digest('x')} WHERE id = ${row.id}::uuid`],
      ['upload', runtime.$executeRaw`UPDATE bulk_rows SET import_batch_id = ${randomUUID()}::uuid WHERE id = ${row.id}::uuid`],
      ['row number', runtime.$executeRaw`UPDATE bulk_rows SET row_number = 99 WHERE id = ${row.id}::uuid`],
      ['delete', runtime.$executeRaw`DELETE FROM bulk_rows WHERE id = ${row.id}::uuid`],
    ] as const) {
      await denied(write, what);
    }
    expect(await owner.bulkRow.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'skipped', skipReason: 'skipped_by_user', rowNumber: row.rowNumber });
  });

  it('keeps a quantity’s every digit; not a number and infinity are no quantity', async () => {
    const upload = await bulkUpload();
    for (const quantity of ['1168.123456789', '0.0004', '31.86', '0']) {
      const row = await bulkRow(upload.id, { quantity });
      const [stored] = await runtime.$queryRaw<{ q: string }[]>`SELECT quantity::text AS q FROM bulk_rows WHERE id = ${row.id}::uuid`;
      expect(stored!.q, quantity).toBe(quantity);
    }
    const row = await owner.bulkRow.findFirstOrThrow({ where: { importBatchId: upload.id } });
    for (const special of ['NaN', 'Infinity', '-Infinity']) {
      await checkFails(owner.$executeRaw`UPDATE bulk_rows SET quantity = ${special}::numeric WHERE id = ${row.id}::uuid`, special);
    }
  });
});

describe('bulk_mappings: one saved answer per key, each kind’s shape (D10)', () => {
  it('keeps one answer per organisation, category, kind, field and key — a missing field is one field', async () => {
    const hash = digest('Şirket|Plaka|Ürün');
    await mapping({ kind: 'column_set', fieldKey: null, foldedKey: hash, value: { entity: 2, plate: 4 } });
    await uniqueFails(mapping({ kind: 'column_set', fieldKey: null, foldedKey: hash, value: { entity: 3 } }), 'a column set twice');
    await mapping({ kind: 'entity', fieldKey: null, foldedKey: 'ornek lojistik', value: Prisma.DbNull, subsidiaryId: tenant.subsidiaryId });
    await uniqueFails(mapping({ kind: 'entity', fieldKey: null, foldedKey: 'ornek lojistik', value: 'out_of_scope' }), 'a name answered twice');
    await mapping({ fieldKey: 'fuel', foldedKey: 'v power', value: 'petrol' });
    await uniqueFails(mapping({ fieldKey: 'fuel', foldedKey: 'v power', value: 'diesel' }), 'a fuel value answered twice');
    await mapping({ fieldKey: 'product', foldedKey: 'v power', value: 'skip' });
    await mapping({ kind: 'usage', fieldKey: null, foldedKey: 'FORKLIFT07', value: 'off_road' });
    await uniqueFails(mapping({ kind: 'usage', fieldKey: null, foldedKey: 'FORKLIFT07', value: 'on_road' }), 'a unit’s usage twice');
    const foreign = await createTenant();
    try {
      await runtime.bulkMapping.create({ data: mappingData({ organisationId: foreign.organisationId, savedBy: foreign.users.masterkey.id, fieldKey: 'fuel', foldedKey: 'v power' }) });
    } finally {
      await foreign.cleanup();
    }
  });

  it('holds each kind to its key and answer', async () => {
    const depot = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Depo', geographyCode: 'UK' } });
    const hash = digest('headers');
    for (const [what, data] of [
      ['an unknown kind', { kind: 'synonym' }],
      ['a category that does not open bulk upload', { category: 'Fuel' }],
      ['an empty key', { foldedKey: '' }],
      ['a key over 512 characters', { foldedKey: 'x'.repeat(513) }],
      ['a column set keyed by no sha256', { kind: 'column_set', fieldKey: null, foldedKey: 'Şirket', value: { entity: 1 } }],
      ['a column set whose map is no object', { kind: 'column_set', fieldKey: null, foldedKey: hash, value: 'entity' }],
      ['a column set naming a company', { kind: 'column_set', fieldKey: null, foldedKey: hash, value: { entity: 1 }, subsidiaryId: tenant.subsidiaryId }],
      ['an entity answer with both a company and a value', { kind: 'entity', fieldKey: null, value: 'out_of_scope', subsidiaryId: tenant.subsidiaryId }],
      ['an entity answer with neither', { kind: 'entity', fieldKey: null, value: Prisma.DbNull }],
      ['an entity answered "skip"', { kind: 'entity', fieldKey: null, value: 'skip' }],
      ['an entity answer with a field', { kind: 'entity', fieldKey: 'entity', value: Prisma.DbNull, subsidiaryId: tenant.subsidiaryId }],
      ['a value answer with no field', { fieldKey: null }],
      ['a value answer of a field named oddly', { fieldKey: 'Fuel type' }],
      ['a value answer that is no string', { value: { fuel: 'petrol' } }],
      ['a value answer naming a company', { subsidiaryId: tenant.subsidiaryId }],
      ['a usage of its own', { kind: 'usage', fieldKey: null, value: 'marine' }],
      ['a usage answer with a field', { kind: 'usage', fieldKey: 'plate', value: 'on_road' }],
      ['a location with no company', { kind: 'entity', fieldKey: null, value: Prisma.DbNull, locationId: depot.id }],
      ['a correction naming no time', { updatedBy: tenant.users.masterkey.id }],
      ['a correction naming no one', { updatedAt: new Date() }],
    ] as const) {
      await checkFails(mapping(data as Partial<Prisma.BulkMappingUncheckedCreateInput>), what);
    }
    const elsewhere = await owner.location.create({ data: { subsidiaryId: tenant.otherSubsidiaryId, name: 'Uzak Depo', geographyCode: 'UK' } });
    await keyFails(mapping({ kind: 'entity', fieldKey: null, value: Prisma.DbNull, subsidiaryId: tenant.subsidiaryId, locationId: elsewhere.id }), 'a location of another company');
    const foreign = await createTenant();
    try {
      await keyFails(mapping({ kind: 'entity', fieldKey: null, value: Prisma.DbNull, subsidiaryId: foreign.subsidiaryId }), 'a company of another organisation');
    } finally {
      await foreign.cleanup();
    }
  });

  it('lets the runtime correct an answer and delete a choice, never re-key one; a deleted location takes its answers', async () => {
    const depot = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Depo', geographyCode: 'UK' } });
    const choice = await mapping({ kind: 'entity', fieldKey: null, foldedKey: 'depo', value: Prisma.DbNull, subsidiaryId: tenant.subsidiaryId, locationId: depot.id });
    await runtime.$executeRaw`UPDATE bulk_mappings SET location_id = NULL, updated_by = ${tenant.users.masterkey.id}::uuid, updated_at = now() WHERE id = ${choice.id}::uuid`;
    for (const [what, write] of [
      ['the key', runtime.$executeRaw`UPDATE bulk_mappings SET folded_key = 'other' WHERE id = ${choice.id}::uuid`],
      ['the kind', runtime.$executeRaw`UPDATE bulk_mappings SET kind = 'value' WHERE id = ${choice.id}::uuid`],
      ['the category', runtime.$executeRaw`UPDATE bulk_mappings SET category = 'Fuel' WHERE id = ${choice.id}::uuid`],
      ['the organisation', runtime.$executeRaw`UPDATE bulk_mappings SET organisation_id = ${randomUUID()}::uuid WHERE id = ${choice.id}::uuid`],
      ['who saved it', runtime.$executeRaw`UPDATE bulk_mappings SET saved_by = ${tenant.users.standardUser.id}::uuid WHERE id = ${choice.id}::uuid`],
    ] as const) {
      await denied(write, what);
    }
    expect(await runtime.bulkMapping.delete({ where: { id: choice.id } })).toMatchObject({ id: choice.id });
    const atDepot = await mapping({ kind: 'entity', fieldKey: null, foldedKey: 'ankara depo', value: Prisma.DbNull, subsidiaryId: tenant.subsidiaryId, locationId: depot.id });
    await owner.location.delete({ where: { id: depot.id } });
    expect(await owner.bulkMapping.count({ where: { id: atDepot.id } })).toBe(0);
  });
});

describe('RLS on bulk_rows and bulk_mappings: a direct client reads its scope only and writes nothing', () => {
  /** What `userId` reads of the tenant's bulk rows and saved choices through RLS, as PostgREST's `authenticated` role. */
  async function visibleAs(userId: string): Promise<{ rows: number[]; mappings: number }> {
    return withRollback(owner, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${userId}, true),
                                  set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: 'authenticated' })}, true)`;
      const rows = await tx.$queryRaw<{ row_number: number }[]>`
        SELECT row_number FROM bulk_rows WHERE organisation_id = ${tenant.organisationId}::uuid ORDER BY row_number`;
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM bulk_mappings WHERE organisation_id = ${tenant.organisationId}::uuid`;
      return { rows: rows.map((r) => r.row_number), mappings: n };
    });
  }

  it('scopes reads by role, company, category and uploader', async () => {
    const entry = tenant.users.standardUser;
    // The company user's upload: a row of its company (101), and a row naming no entity (102).
    const mine = await bulkUpload({ uploadedBy: entry.id });
    await bulkRow(mine.id, { uploadedBy: entry.id, rowNumber: 101 });
    await bulkRow(mine.id, { uploadedBy: entry.id, rowNumber: 102, state: 'skipped', skipReason: 'out_of_scope', subsidiaryId: null, dedupeDigest: null });
    // The masterkey's upload: a row of the other company (201), a row naming no entity (202), a row of the company (203).
    const theirs = await bulkUpload();
    await bulkRow(theirs.id, { rowNumber: 201, subsidiaryId: tenant.otherSubsidiaryId });
    await bulkRow(theirs.id, { rowNumber: 202, state: 'skipped', skipReason: 'outside_access', subsidiaryId: null, dedupeDigest: null });
    await bulkRow(theirs.id, { rowNumber: 203 });
    await mapping({ fieldKey: 'fuel', foldedKey: 'v power', value: 'petrol' });
    // A company user ticked another category only: no Mobile Combustion row of the company but its own.
    const narrow = await addMember(owner, tenant, UserRole.standard_user, { grants: [tenant.subsidiaryId], categories: ['Electricity'] });
    // Before any central reporter enters the category, the company user reads its company's rows.
    expect(await visibleAs(entry.id)).toEqual({ rows: [101, 102, 203], mappings: 0 });
    // A central reporter of the company for Mobile Combustion.
    const reporter = await addMember(owner, tenant, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({
      data: { userId: reporter.id, subsidiaryId: tenant.subsidiaryId, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
    });
    const foreign = await createTenant();
    try {
      expect(await visibleAs(tenant.users.masterkey.id)).toEqual({ rows: [101, 102, 201, 202, 203], mappings: 1 });
      expect(await visibleAs(tenant.users.auditor.id)).toEqual({ rows: [101, 102, 201, 202, 203], mappings: 1 });
      // Row 201 belongs to the child of the selected super-admin company.
      expect(await visibleAs(tenant.users.superAdmin.id)).toEqual({ rows: [101, 201, 203], mappings: 0 });
      // The category is now closed for the company's own standard user (design
      // D7, review F3): its own upload's rows only, as the API reads them.
      expect(await visibleAs(entry.id)).toEqual({ rows: [101, 102], mappings: 0 });
      expect(await visibleAs(narrow.id)).toEqual({ rows: [], mappings: 0 });
      expect(await visibleAs(reporter.id)).toEqual({ rows: [101, 203], mappings: 1 });
      expect(await visibleAs(foreign.users.masterkey.id)).toEqual({ rows: [], mappings: 0 });
    } finally {
      await foreign.cleanup();
    }
  });

  it('hides from a central reporter a saved answer that points at a company outside its grant, or at one of its locations (group B item 19)', async () => {
    const keysAs = (userId: string) =>
      withRollback(owner, async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${userId}, true),
                                    set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: 'authenticated' })}, true)`;
        const rows = await tx.$queryRaw<{ folded_key: string }[]>`
          SELECT folded_key FROM bulk_mappings WHERE organisation_id = ${tenant.organisationId}::uuid`;
        return rows.map((r) => r.folded_key).sort();
      });
    // A central reporter granted the company only, for Mobile Combustion.
    const reporter = await addMember(owner, tenant, UserRole.standard_user);
    await owner.userSubsidiaryAccess.create({
      data: { userId: reporter.id, subsidiaryId: tenant.subsidiaryId, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: [MC] },
    });
    const depot = await owner.location.create({ data: { subsidiaryId: tenant.subsidiaryId, name: 'Depo', geographyCode: 'UK' } });
    const elsewhere = await owner.location.create({ data: { subsidiaryId: tenant.otherSubsidiaryId, name: 'Uzak Depo', geographyCode: 'UK' } });
    const entity = { kind: 'entity', fieldKey: null, value: Prisma.DbNull } as const;
    await mapping({ ...entity, foldedKey: 'a company', subsidiaryId: tenant.subsidiaryId });
    await mapping({ ...entity, foldedKey: 'a location', subsidiaryId: tenant.subsidiaryId, locationId: depot.id });
    await mapping({ ...entity, foldedKey: 'b company', subsidiaryId: tenant.otherSubsidiaryId });
    await mapping({ ...entity, foldedKey: 'b location', subsidiaryId: tenant.otherSubsidiaryId, locationId: elsewhere.id });
    await mapping({ kind: 'entity', fieldKey: null, foldedKey: 'out', value: 'out_of_scope' });
    await mapping({ fieldKey: 'fuel', foldedKey: 'v power', value: 'diesel' });
    await mapping({ kind: 'usage', fieldKey: null, foldedKey: 'FORKLIFT07', value: 'off_road' });

    expect(await keysAs(reporter.id)).toEqual(['FORKLIFT07', 'a company', 'a location', 'out', 'v power']);
    // A company role in the other company is not a grant row: its answers stay hidden (security review of group B).
    await owner.userSubsidiaryAccess.create({
      data: { userId: reporter.id, subsidiaryId: tenant.otherSubsidiaryId, organisationId: tenant.organisationId, kind: 'assigned', role: UserRole.standard_user, categories: [MC] },
    });
    expect(await keysAs(reporter.id)).toEqual(['FORKLIFT07', 'a company', 'a location', 'out', 'v power']);
    await owner.userSubsidiaryAccess.deleteMany({ where: { userId: reporter.id, subsidiaryId: tenant.otherSubsidiaryId, kind: 'assigned' } });
    for (const reader of [tenant.users.masterkey.id, tenant.users.auditor.id]) {
      expect(await keysAs(reader)).toEqual(['FORKLIFT07', 'a company', 'a location', 'b company', 'b location', 'out', 'v power']);
    }
    // The target company must grant the category of the saved mapping.
    await owner.userSubsidiaryAccess.create({
      data: { userId: reporter.id, subsidiaryId: tenant.otherSubsidiaryId, organisationId: tenant.organisationId, kind: 'central_reporter', role: UserRole.standard_user, categories: ['Electricity'] },
    });
    expect(await keysAs(reporter.id)).toEqual(['FORKLIFT07', 'a company', 'a location', 'out', 'v power']);
    await owner.userSubsidiaryAccess.updateMany({
      where: { userId: reporter.id, subsidiaryId: tenant.otherSubsidiaryId, kind: 'central_reporter' },
      data: { categories: [MC] },
    });
    expect(await keysAs(reporter.id)).toEqual(['FORKLIFT07', 'a company', 'a location', 'b company', 'b location', 'out', 'v power']);
  });

  it('refuses every direct write, the masterkey’s included', async () => {
    const upload = await bulkUpload();
    const row = await bulkRow(upload.id);
    const choice = await mapping();
    const asClient = (write: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      withRollback(owner, async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub', ${tenant.users.masterkey.id}, true)`;
        return write(tx);
      });
    for (const [what, write] of [
      ['insert a row', (tx: Prisma.TransactionClient) => tx.$executeRaw`INSERT INTO bulk_rows (id, organisation_id, import_batch_id, category, uploaded_by, row_number, state, skip_reason, fields, updated_at)
        VALUES (gen_random_uuid(), ${tenant.organisationId}::uuid, ${upload.id}::uuid, ${MC}, ${tenant.users.masterkey.id}::uuid, 999, 'skipped', 'repeat', '{}'::jsonb, now())`],
      ['update a row', (tx: Prisma.TransactionClient) => tx.$executeRaw`UPDATE bulk_rows SET state = 'skipped', skip_reason = 'repeat' WHERE id = ${row.id}::uuid`],
      ['delete a row', (tx: Prisma.TransactionClient) => tx.$executeRaw`DELETE FROM bulk_rows WHERE id = ${row.id}::uuid`],
      ['insert a choice', (tx: Prisma.TransactionClient) => tx.$executeRaw`INSERT INTO bulk_mappings (id, organisation_id, category, kind, field_key, folded_key, value, saved_by)
        VALUES (gen_random_uuid(), ${tenant.organisationId}::uuid, ${MC}, 'value', 'fuel', 'x', '"petrol"'::jsonb, ${tenant.users.masterkey.id}::uuid)`],
      ['update a choice', (tx: Prisma.TransactionClient) => tx.$executeRaw`UPDATE bulk_mappings SET value = '"diesel"'::jsonb WHERE id = ${choice.id}::uuid`],
      ['delete a choice', (tx: Prisma.TransactionClient) => tx.$executeRaw`DELETE FROM bulk_mappings WHERE id = ${choice.id}::uuid`],
    ] as const) {
      await denied(asClient(write), what);
    }
    expect(await owner.bulkRow.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: 'staged' });
    expect(await owner.bulkMapping.findUniqueOrThrow({ where: { id: choice.id } })).toMatchObject({ value: 'petrol' });
  });
});
