import { describe, expect, it, vi } from 'vitest';
import { EVIDENCE_REQUIRED_CATEGORIES } from '@tonyai/shared-types';
import { Logger, NotFoundException } from '@nestjs/common';
import { ImportBatchesService } from './import-batches.service';
import type { BulkSubmitService } from './bulk-submit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { StorageObjectMissingError, type StorageService } from '../storage/storage.service';
import type { RequestUser } from '../auth/auth.types';
import { captureException } from '../observability/sentry';
import { everyCategoryOn } from '../../test/helpers';

vi.mock('../observability/sentry', () => ({ captureException: vi.fn() }));

const ORG = 'e1111111-1111-4111-8111-11111111111e';
const SUB_A = 'a1111111-1111-4111-8111-11111111111a';
const SUB_B = 'b2222222-2222-4222-8222-22222222222b';
const BATCH = 'c3333333-3333-4333-8333-33333333333c';

function batch(over: Record<string, unknown> = {}) {
  return {
    id: BATCH,
    organisationId: ORG,
    uploadedBy: 'user-entry',
    subsidiaryIds: [SUB_A],
    fileName: 'q3.csv',
    fileFormat: 'csv',
    sizeBytes: 100,
    sha256: 'f'.repeat(64),
    storagePath: `${ORG}/${BATCH}/source.csv`,
    source: 'template',
    status: 'completed',
    totalRows: 3,
    acceptedCount: 2,
    rejectedCount: 1,
    completedAt: new Date('2026-09-19T10:00:00Z'),
    createdAt: new Date('2026-09-19T09:59:00Z'),
    updatedAt: new Date('2026-09-19T10:00:00Z'),
    ...over,
  };
}

/** A standard user granted SUB_A, every category ticked unless `categoryGrants` is overridden. */
const user = (over: Partial<RequestUser> = {}): RequestUser => ({
  id: 'user-entry',
  email: 'entry@tonyai.local',
  fullName: 'Entry User',
  role: 'standard_user',
  organisationId: ORG,
  accessibleSubsidiaryIds: [SUB_A],
  categoryGrants: everyCategoryOn(over.accessibleSubsidiaryIds ?? [SUB_A]),
  ...over,
});

function build() {
  const prisma = {
    importBatch: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn() },
    activityRecord: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    profile: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const storage = { createSignedUrl: vi.fn().mockResolvedValue('https://signed') };
  const bulkSubmit = {
    submitIds: vi.fn().mockResolvedValue({ requested: 0, submitted: [], failed: [] }),
  };
  const service = new ImportBatchesService(
    prisma as unknown as PrismaService,
    storage as unknown as StorageService,
    bulkSubmit as unknown as BulkSubmitService,
  );
  return { prisma, storage, bulkSubmit, service };
}

describe('ImportBatchesService — who may see a batch (the RLS rule, applied by the API)', () => {
  it.each([
    ['its standard_user uploader, who reaches every subsidiary it names', user(), true],
    ['a standard_user colleague who did not upload it', user({ id: 'user-other' }), false],
    [
      'its uploader after losing one of its subsidiaries',
      user(),
      false,
      { subsidiaryIds: [SUB_A, SUB_B] },
    ],
    ['its uploader, when it names no subsidiary at all', user(), false, { subsidiaryIds: [] }],
    ['an auditor of the organisation, who did not upload it', user({ id: 'u-c', role: 'auditor' }), true],
    [
      'an auditor of ANOTHER organisation',
      user({ id: 'u-c', role: 'auditor', organisationId: 'd4444444-4444-4444-8444-44444444444d' }),
      false,
    ],
    ['a super_admin who uploaded it, within its companies', user({ role: 'super_admin', categoryGrants: {} }), true],
    [
      'a super_admin of the batch company who did not upload it (not an organisation-wide reader)',
      user({ id: 'u-s', role: 'super_admin', categoryGrants: {} }),
      false,
    ],
    [
      'a super_admin uploader after losing one of its companies',
      user({ role: 'super_admin', categoryGrants: {} }),
      false,
      { subsidiaryIds: [SUB_A, SUB_B] },
    ],
    ['a masterkey of the organisation', user({ id: 'u-a', role: 'masterkey' }), true],
    [
      'a masterkey of ANOTHER organisation',
      user({ id: 'u-a', role: 'masterkey', organisationId: 'd4444444-4444-4444-8444-44444444444d' }),
      false,
    ],
  ] as [string, RequestUser, boolean, Record<string, unknown>?][])(
    '%s → %s',
    async (_label, caller, visible, over) => {
    const { prisma, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch(over ?? {}));

    const read = service.detail(caller, BATCH);

    if (visible) await expect(read).resolves.toMatchObject({ id: BATCH });
    else await expect(read).rejects.toBeInstanceOf(NotFoundException);
    },
  );

  it('answers a missing batch exactly like an invisible one — no existence oracle', async () => {
    const { prisma, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(null);
    const missing = await service.detail(user(), BATCH).catch((e: Error) => e.message);
    prisma.importBatch.findUnique.mockResolvedValue(batch({ uploadedBy: 'someone-else' }));
    const hidden = await service.detail(user(), BATCH).catch((e: Error) => e.message);
    expect(missing).toBe(hidden);
  });

  it('lists only what the caller may see, newest first, and never the storage key', async () => {
    const { prisma, service } = build();
    prisma.importBatch.findMany.mockResolvedValue([
      batch({ id: 'b1' }),
      batch({ id: 'b2', subsidiaryIds: [SUB_A, SUB_B] }),
    ]);

    const list = await service.list(user());

    expect(list.map((b) => b.id)).toEqual(['b1']);
    expect(prisma.importBatch.findMany.mock.calls[0][0]).toMatchObject({
      where: { organisationId: ORG, source: 'template', uploadedBy: 'user-entry' },
      orderBy: { createdAt: 'desc' },
    });
    expect(list[0]).not.toHaveProperty('storagePath');
    expect(list[0]).toMatchObject({ hasSourceFile: true, fileFormat: 'csv' });
  });

  it('lists nothing for a caller with no organisation', async () => {
    const { prisma, service } = build();
    expect(await service.list(user({ organisationId: null }))).toEqual([]);
    expect(prisma.importBatch.findMany).not.toHaveBeenCalled();
  });
});

describe('ImportBatchesService — what a read returns', () => {
  // Rewritten for INC-2.6: the detail's records used to be filtered by the
  // caller's subsidiaries alone; they now carry the record scope (design
  // Decision 6), which for a standard user is per granted company and category.
  it("lists a standard user's batch records only inside its record scope: ticked categories per company, plus its own", async () => {
    const { prisma, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());

    await service.detail(user({ categoryGrants: { [SUB_A]: ['Electricity'] } }), BATCH);

    expect(prisma.activityRecord.findMany.mock.calls.at(-1)![0].where).toEqual({
      importBatchId: BATCH,
      AND: [
        {
          OR: [
            { subsidiaryId: SUB_A, category: { in: ['Electricity'] } },
            { subsidiaryId: { in: [SUB_A] }, createdBy: 'user-entry' },
          ],
        },
      ],
    });
  });

  it("fails closed for a standard user with no grants known: only its own records of the batch", async () => {
    const { prisma, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());

    await service.detail(user({ categoryGrants: undefined }), BATCH);

    expect(prisma.activityRecord.findMany.mock.calls.at(-1)![0].where).toEqual({
      importBatchId: BATCH,
      AND: [{ OR: [{ subsidiaryId: { in: [SUB_A] }, createdBy: 'user-entry' }] }],
    });
  });

  it.each([
    ['an auditor', { id: 'u-c', role: 'auditor' as const, accessibleSubsidiaryIds: [SUB_A, SUB_B] }],
    ['a super_admin', { role: 'super_admin' as const, categoryGrants: {} }],
    ['a masterkey', { id: 'u-a', role: 'masterkey' as const, accessibleSubsidiaryIds: [SUB_A, SUB_B] }],
  ])("lists %s's batch records by company alone — no category narrowing", async (_label, over) => {
    const { prisma, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());
    const caller = user(over);

    await service.detail(caller, BATCH);

    expect(prisma.activityRecord.findMany.mock.calls.at(-1)![0].where).toEqual({
      importBatchId: BATCH,
      AND: [{ subsidiaryId: { in: caller.accessibleSubsidiaryIds } }],
    });
  });

  it('reads a margin past the limit for a standard user and a super_admin, whose rows are filtered after', async () => {
    const { prisma, service } = build();
    await service.list(user());
    await service.list(user({ id: 'u-c', role: 'auditor' }));
    await service.list(user({ role: 'super_admin', categoryGrants: {} }));

    expect(prisma.importBatch.findMany.mock.calls[0][0].take).toBe(80);
    expect(prisma.importBatch.findMany.mock.calls[1][0].take).toBe(20);
    expect(prisma.importBatch.findMany.mock.calls[2][0].take).toBe(80);
  });

  it("an auditor lists every batch of the organisation; a super_admin only its own uploads, within its companies", async () => {
    const { prisma, service } = build();
    const rows = [
      batch({ id: 'mine' }),
      batch({ id: 'colleague', uploadedBy: 'user-other' }),
      batch({ id: 'mine-wider', subsidiaryIds: [SUB_A, SUB_B] }),
    ];

    prisma.importBatch.findMany.mockResolvedValue(rows);
    const audited = await service.list(user({ id: 'u-c', role: 'auditor' }));
    expect(audited.map((b) => b.id)).toEqual(['mine', 'colleague', 'mine-wider']);
    expect(prisma.importBatch.findMany.mock.calls[0][0].where).toEqual({ organisationId: ORG, source: 'template' });

    // The query already narrows to its uploads; the rows below are what a
    // super_admin's query could still return, and the scope check drops the
    // one naming a company outside its grants.
    prisma.importBatch.findMany.mockResolvedValue([rows[0], rows[2]]);
    const scoped = await service.list(user({ role: 'super_admin', categoryGrants: {} }));
    expect(scoped.map((b) => b.id)).toEqual(['mine']);
    expect(prisma.importBatch.findMany.mock.calls[1][0].where).toEqual({
      organisationId: ORG,
      source: 'template',
      uploadedBy: 'user-entry',
    });
  });

  it('returns no more than the limit, and says whether a file is kept', async () => {
    const { prisma, service } = build();
    prisma.importBatch.findMany.mockResolvedValue([
      batch({ id: 'b1' }),
      batch({ id: 'b2', storagePath: null }),
      batch({ id: 'b3' }),
    ]);

    const list = await service.list(user(), 2);

    expect(list.map((b) => [b.id, b.hasSourceFile])).toEqual([
      ['b1', true],
      ['b2', false],
    ]);
  });
});

describe('ImportBatchesService — the source file', () => {
  it('signs a short-lived download under the file name the caller uploaded', async () => {
    const { prisma, storage, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());

    const out = await service.sourceUrl(user(), BATCH);

    expect(out).toEqual({ url: 'https://signed', expiresIn: 60 });
    expect(storage.createSignedUrl).toHaveBeenCalledWith(
      'import-sources',
      `${ORG}/${BATCH}/source.csv`,
      60,
      'q3.csv',
    );
  });

  it('saves a download under its own format\'s extension when the name lost it', async () => {
    const { prisma, storage, service } = build();
    // A name cut at 255 code points can end anywhere — `.html` included.
    prisma.importBatch.findUnique.mockResolvedValue(batch({ fileName: 'report.html' }));
    await service.sourceUrl(user(), BATCH);
    expect(storage.createSignedUrl.mock.calls[0][3]).toBe('report.html.csv');
    prisma.importBatch.findUnique.mockResolvedValue(batch({ fileName: 'q3', fileFormat: 'xlsx' }));
    await service.sourceUrl(user(), BATCH);
    expect(storage.createSignedUrl.mock.calls[1][3]).toBe('q3.xlsx');
  });

  it('answers 404 — not 500 — and reports it, when the kept file\'s bytes are missing (LP1-02)', async () => {
    const { prisma, storage, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());
    storage.createSignedUrl.mockRejectedValue(new StorageObjectMissingError('import-sources', 'x'));
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(service.sourceUrl(user(), BATCH)).rejects.toThrow(/missing from storage/);
    await expect(service.sourceUrl(user(), BATCH)).rejects.toMatchObject({ response: { code: 'import_source_missing' } });
    expect(logged).toHaveBeenCalled();
    const reported = vi.mocked(captureException).mock.calls.at(-1)![0] as Error;
    expect(reported.message).toContain(BATCH);
    expect(reported.message).not.toContain('source.csv');
    logged.mockRestore();
    storage.createSignedUrl.mockRejectedValue(new Error('storage down'));
    await expect(service.sourceUrl(user(), BATCH)).rejects.toThrow('storage down');
  });

  it('404s a batch whose file is not kept, and signs nothing for an invisible one', async () => {
    const { prisma, storage, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch({ storagePath: null }));
    await expect(service.sourceUrl(user(), BATCH)).rejects.toMatchObject({
      response: { code: 'import_source_not_retained' },
    });

    // Invisible: the batch's 404, before anything about its file is said.
    prisma.importBatch.findUnique.mockResolvedValue(batch({ uploadedBy: 'someone-else', storagePath: null }));
    await expect(service.sourceUrl(user(), BATCH)).rejects.toMatchObject({
      response: { code: 'import_batch_not_found', message: 'Import not found' },
    });
    expect(storage.createSignedUrl).not.toHaveBeenCalled();
  });

  it('answers a fuel upload as not found, to a masterkey too: it is no template import (inc28-fuel-bulk D14)', async () => {
    const { prisma, storage, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(
      batch({ source: 'petrol_ofisi', subsidiaryIds: [], storagePath: null, fileFormat: 'xlsx' }),
    );
    for (const caller of [user({ role: 'masterkey' }), user({ id: 'u-c', role: 'auditor' })]) {
      await expect(service.sourceUrl(caller, BATCH)).rejects.toMatchObject({ response: { code: 'import_batch_not_found' } });
    }
    expect(storage.createSignedUrl).not.toHaveBeenCalled();
  });
});

describe('ImportBatchesService — submitting a batch', () => {
  const zero = { importBatchId: BATCH, category: 'Electricity', activityValue: 0, parameters: null, _count: { evidenceLinks: 0 } };
  const mixed = [
    { ...zero, id: 'r1' },
    { ...zero, id: 'r2', activityValue: 1, _count: { evidenceLinks: 1 } },
    { ...zero, id: 'r3', activityValue: 1 },
    { ...zero, id: 'r4', parameters: { facilityConsumptionKwh: 10 } },
    { ...zero, id: 'r5', category: 'Fire Suppression', parameters: { equipment: [{ refillKg: 1 }] } },
  ];

  it("hands the bulk submit only the caller's own drafts of this batch, in their subsidiaries", async () => {
    const { prisma, bulkSubmit, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());
    prisma.activityRecord.findMany.mockResolvedValue(mixed);

    await service.submit(user(), BATCH);

    expect(prisma.activityRecord.findMany.mock.calls[0][0].where).toEqual({
      importBatchId: { in: [BATCH] },
      status: 'draft',
      subsidiaryId: { in: [SUB_A] },
      createdBy: 'user-entry',
    });
    expect(bulkSubmit.submitIds).toHaveBeenCalledWith(user(), ['r1', 'r2'], { batchId: BATCH });
  });

  it("hands a masterkey only their OWN drafts too — only the author submits (D02)", async () => {
    const { prisma, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch());
    const admin = user({ id: 'u-a', role: 'masterkey', accessibleSubsidiaryIds: [SUB_A, SUB_B] });

    await service.submit(admin, BATCH);

    expect(prisma.activityRecord.findMany.mock.calls[0][0].where).toMatchObject({ createdBy: 'u-a' });
  });

  it('sends a role that may not submit straight to the bulk submit, which refuses and audits it', async () => {
    const { prisma, bulkSubmit, service } = build();

    await service.submit(user({ id: 'u-c', role: 'auditor' }), BATCH);

    expect(bulkSubmit.submitIds).toHaveBeenCalledWith(expect.anything(), [], { batchId: BATCH });
    expect(prisma.importBatch.findUnique).not.toHaveBeenCalled();
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
  });

  it('404s a batch the caller cannot see, and submits nothing', async () => {
    const { prisma, bulkSubmit, service } = build();
    prisma.importBatch.findUnique.mockResolvedValue(batch({ uploadedBy: 'someone-else' }));

    await expect(service.submit(user(), BATCH)).rejects.toBeInstanceOf(NotFoundException);
    expect(bulkSubmit.submitIds).not.toHaveBeenCalled();
  });

  it('aggregates only the author’s in-scope drafts per visible batch without reading individual records', async () => {
    const { prisma, service } = build();
    prisma.importBatch.findMany.mockResolvedValue([batch(), batch({ id: 'empty' }), batch({ id: 'hidden', subsidiaryIds: [SUB_B] })]);
    prisma.$queryRaw.mockResolvedValue([{ batchId: BATCH, draftCount: 5, submittableDraftCount: 2 }]);
    expect(await service.list(user())).toMatchObject([
      { id: BATCH, draftCount: 5, submittableDraftCount: 2 },
      { id: 'empty', draftCount: 0, submittableDraftCount: 0 },
    ]);
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalledOnce();
    const [strings, categories, zero, org, ids, companies, author] = prisma.$queryRaw.mock.calls[0];
    expect([categories, org, ids, author]).toEqual([EVIDENCE_REQUIRED_CATEGORIES, ORG, [BATCH, 'empty'], 'user-entry']);
    expect(companies.values).toContain(SUB_A);
    expect(zero.sql).toContain('a.activity_value');
    const sql = strings.join('?');
    expect(sql).toContain('activity_record_evidence');
    expect(sql).toContain("a.status = 'draft'");
    expect(sql).toContain('a.created_by = ?::uuid');
    expect(sql).toContain('GROUP BY a.import_batch_id');
  });

  it('counts nothing for a role that may not submit', async () => {
    const { prisma, service } = build();
    prisma.importBatch.findMany.mockResolvedValue([batch()]);

    const [dto] = await service.list(user({ id: 'u-c', role: 'auditor' }));

    expect(dto).toMatchObject({ draftCount: 0, submittableDraftCount: 0 });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.activityRecord.findMany).not.toHaveBeenCalled();
  });
});
