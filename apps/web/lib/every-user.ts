import { api } from '@/lib/api';
import type { UserSummaryDTO } from '@/lib/types';

/** Every account the reader may list, across all pages of `GET /users`. */
export async function everyUser(): Promise<UserSummaryDTO[]> {
  const all: UserSummaryDTO[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listUsersPage(cursor ? { cursor } : {});
    all.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return all;
}
