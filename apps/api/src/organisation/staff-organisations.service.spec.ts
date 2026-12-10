import { Prisma } from '@tonyai/db';
import { expect, it, vi } from 'vitest';
import { StaffOrganisationsService } from './staff-organisations.service';

it.each(['P2010', 'P2034'])('maps exhausted lifecycle conflicts to a retryable HTTP refusal (%s)', async code => {
  const conflict = new Prisma.PrismaClientKnownRequestError('concurrent transaction', {
    code, clientVersion: 'test', meta: { code: '40001', message: 'Retry transition' },
  });
  const transaction = vi.fn().mockRejectedValue(conflict);
  const service = new StaffOrganisationsService({ $transaction: transaction } as never, {} as never, {} as never);
  const refusal = { status: 409, response: expect.objectContaining({ code: 'record_changed' }) };
  await expect(service.remove('operator', 'org')).rejects.toMatchObject(refusal);
  expect(transaction).toHaveBeenCalledTimes(3);
  transaction.mockClear();
  await expect(service.archive('operator', 'org', true)).rejects.toMatchObject(refusal);
  expect(transaction).toHaveBeenCalledTimes(1);
});
