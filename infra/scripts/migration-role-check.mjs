/**
 * The read-only check transaction's budget. checkAll asks about every public table
 * one query at a time (about ten round trips each, over a thousand in all), so it
 * grows with the schema. At 120 s the QA owner check stopped after the
 * phase3-round2 PR3 migrations on both attempts (deploy run 47640654315), and
 * since #411 it had passed only on a second attempt; the step durations put it
 * at that budget. The runner allows 1000 s.
 */
export const CHECK_TRANSACTION_TIMEOUT_MS = 600_000;

/** A Prisma error code (P1xxx-P3xxx) only, never a message: the runner prints it. */
const prismaCode = (error) => (typeof error?.code === 'string' && /^P[1-3][0-9]{3}$/.test(error.code) ? error.code : null);

/** Invoke the selected-source checker inside one read-only transaction. */
export const checkRoles = async (client, checkAll, operation) => {
  const identity = operation === 'owner-check' ? 'postgres' : operation === 'runtime-check' ? 'tonyai_runtime' : null;
  if (!identity) throw new Error('Unknown privilege check.');
  const report = await client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const rows = await tx.$queryRawUnsafe('SELECT current_user, session_user');
    if (rows.length !== 1 || rows[0].current_user !== identity || rows[0].session_user !== identity) {
      throw new Error('Privilege-check identity differs.');
    }
    return checkAll((sql) => tx.$queryRawUnsafe(sql));
  }, { timeout: CHECK_TRANSACTION_TIMEOUT_MS }).catch((error) => {
    // A timeout (P2028) or a failed query then reads as its code, not as a refusal.
    const code = prismaCode(error);
    if (code) error.prismaCode = code;
    throw error;
  });
  const { problems, exposures, platformDefaults, library } = report;
  if (![problems, exposures, platformDefaults, library?.notices, library?.skipped].every(Array.isArray)
      || problems.length || exposures.length || library.notices.length
      || (operation === 'owner-check' && library.skipped.length)) {
    throw new Error('Privilege or factor-library checks refused.');
  }
  return { status: 'PRIVILEGES_CHECKED', identity, platform_default_findings: platformDefaults.length,
    library_skipped: library.skipped.length, findings_require_owner_review: platformDefaults.length > 0 };
};

export const runRoleCheck = async (url, operation) => {
  const { PrismaClient } = await import('/app/packages/db/generated/client/index.js');
  const { checkAll } = await import('/migration/packages/db/scripts/runtime-role.mjs');
  const client = new PrismaClient({ datasourceUrl: url, log: [] });
  try { return await checkRoles(client, checkAll, operation); }
  finally { await client.$disconnect(); }
};

const sorted = (values) => JSON.stringify([...values].sort());

/**
 * Compare the candidate API's bucket list with hosted Storage metadata: every
 * bucket it needs exists, is private, and carries the hosted contract's size
 * limit and MIME types (`hosted-storage-probe.mjs` BUCKETS, as `cloud_ops.py`).
 * Read-only: a drifted bucket (a raised limit not yet applied) stops the deploy
 * for the owner's `cloud_ops.py buckets` reconciliation, which updates it.
 */
export const checkPrivateBuckets = async (client, required, contract) => {
  if (!Array.isArray(required) || !required.length || !contract || typeof contract !== 'object') {
    throw new Error('Missing bucket contract.');
  }
  const rows = await client.$queryRaw`SELECT id, public, file_size_limit, allowed_mime_types FROM storage.buckets`;
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of required) {
    const expected = Object.hasOwn(contract, id) ? contract[id] : null;
    const row = byId.get(id);
    if (!expected || !row || row.public !== false || row.file_size_limit == null
        || Number(row.file_size_limit) !== expected.limit || !Array.isArray(row.allowed_mime_types)
        || sorted(row.allowed_mime_types) !== sorted(expected.mimes)) {
      throw new Error('Required private bucket unavailable or not reconciled.');
    }
  }
  return { status: 'PRIVATE_BUCKETS_VERIFIED' };
};

export const runBucketPreflight = async (url) => {
  const { PrismaClient } = await import('/app/packages/db/generated/client/index.js');
  const { default: { BUCKETS } } = await import('/app/apps/api/dist/storage/buckets.js');
  const { BUCKETS: contract } = await import('/storage-contract.mjs');
  const client = new PrismaClient({ datasourceUrl: url, log: [] });
  try { return await checkPrivateBuckets(client, BUCKETS, contract); }
  finally { await client.$disconnect(); }
};
