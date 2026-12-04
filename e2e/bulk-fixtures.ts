import { test as base } from '@playwright/test';
import { createBulkPrincipal } from './helpers';

type Principal = Awaited<ReturnType<typeof createBulkPrincipal>>;

export async function removePrincipals(accounts: Iterable<Principal>) {
  const results = await Promise.allSettled([...accounts].map((account) => account.cleanup()));
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map((result) => result.reason), 'Bulk fixture cleanup failed.');
}

// Each consuming spec disables tracing for its Auth admin traffic.
export const test = base.extend<{ principal: (model: string) => Promise<Principal> }>({
  principal: async ({ playwright }, use) => {
    const admin = await playwright.request.newContext();
    const accounts = new Map<string, Principal>();
    try {
      await use(async (model) => {
        const existing = accounts.get(model);
        if (existing) return existing;
        const account = await createBulkPrincipal(admin, model);
        accounts.set(model, account);
        return account;
      });
    } finally {
      try {
        await removePrincipals(accounts.values());
      } finally {
        await admin.dispose();
      }
    }
  },
});
