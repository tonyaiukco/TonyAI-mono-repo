import type { PrismaService } from '../prisma/prisma.service';

/** Effective companies of one verified super-admin membership in its organisation. */
export async function companyBranch(
  db: Pick<PrismaService, '$queryRaw'>,
  organisationId: string,
  rootId: string,
): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.company_branch(${organisationId}::uuid, ${rootId}::uuid) AS branch(id)
    ORDER BY id`;
  return rows.map(row => row.id);
}
