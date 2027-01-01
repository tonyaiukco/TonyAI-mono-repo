import { Prisma } from '@tonyai/db';
import type { CalculationsService } from '../calculations/calculations.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ActivityRecordCalculation } from './activity-record-calculation';
import { boundLockWaits } from './lifecycle-lock';

/**
 * An operator command's reads, prices included, in one transaction whose lock
 * waits end after `lockWaitMs` (55P03). A plain SELECT waits for a table lock
 * too, and a limit set in the write's transaction does not reach the connection
 * these reads use. Set for this transaction alone, it cannot follow a pooled
 * connection, nor is it lost with one, as a session's setting would be.
 *
 * REPEATABLE READ, so the engine may read through it: its own batches ask for
 * that level and here share the transaction's one snapshot.
 */
export async function boundedReads<T>(
  prisma: PrismaService,
  calculations: CalculationsService,
  { lockWaitMs, timeout }: { lockWaitMs: number; timeout: number },
  work: (db: PrismaService, pricing: ActivityRecordCalculation) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await boundLockWaits(tx, lockWaitMs);
      const db = readerOn(tx);
      return work(db, new ActivityRecordCalculation(db, calculations.readingThrough(db)));
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout, maxWait: 15_000 },
  );
}

/** The transaction as the client the services take: a batch is read one query after the other, in it. */
function readerOn(tx: Prisma.TransactionClient): PrismaService {
  return new Proxy(tx, {
    get(target, key) {
      if (key !== '$transaction') return Reflect.get(target, key, target) as unknown;
      return async (queries: readonly PromiseLike<unknown>[]) => {
        const results: unknown[] = [];
        for (const query of queries) results.push(await query);
        return results;
      };
    },
  }) as unknown as PrismaService;
}
