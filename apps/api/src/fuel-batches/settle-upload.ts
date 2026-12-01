import type { Prisma } from '@tonyai/db';

/**
 * Marks a sent bulk upload `completed` once none of its rows is staged and
 * none of its packages is still a draft never submitted (phase3 D9; the
 * migration's `status` note). A package returned later is a decision, not an
 * unfinished send, so it does not reopen the upload.
 */
export async function settleUpload(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, importBatchId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE import_batches i SET status = 'completed', completed_at = now()
     WHERE i.id = ${importBatchId}::uuid AND i.source = 'bulk' AND i.state = 'sent' AND i.status = 'processing'
       AND NOT EXISTS (SELECT 1 FROM bulk_rows r WHERE r.import_batch_id = i.id AND r.state = 'staged')
       AND NOT EXISTS (SELECT 1 FROM fuel_batches b WHERE b.import_batch_id = i.id AND b.status = 'draft' AND b.submission_count = 0)`;
}
