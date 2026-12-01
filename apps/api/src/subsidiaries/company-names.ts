import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@tonyai/db';
import { sameCompanyName } from '@tonyai/shared-types';
import { errorBody } from '../common/api-error';

/**
 * 409 `company_already_registered` (Phase 3, Bug Report v5 item 06): a written
 * name equals another company's legal or short name. `name` is the stored
 * company's legal name when the caller may read that company, else the name
 * the caller sent — equal to it after folding — so a company outside a
 * super_admin's grants is never named.
 */
export function companyAlreadyRegistered(name: string): ConflictException {
  return new ConflictException(
    errorBody('company_already_registered', `This company is already registered: ${name}.`, { name }),
  );
}

/**
 * Refuses a created or renamed company whose legal or short name equals
 * (`sameCompanyName`) the legal or short name of ANOTHER company node of the
 * organisation — every node but a sector group, the root included. Only the
 * names being written are checked, so a duplicate stored before the release is
 * left alone until one of its names changes. MUST run under the
 * organisation's administrative lock (`lockAndReadActor`), which every company
 * writer takes, so two concurrent creates of one name are serialised and the
 * second sees the first.
 */
export async function assertCompanyNamesUnregistered(
  tx: Prisma.TransactionClient,
  organisationId: string,
  names: readonly (string | null | undefined)[],
  readable: (id: string) => boolean,
  exceptId?: string,
): Promise<void> {
  const written = names.filter((n): n is string => !!n && n.trim().length > 0);
  if (written.length === 0) return;
  const others = await tx.subsidiary.findMany({
    where: { organisationId, nodeType: { not: 'sector_group' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true, legalName: true, tradingName: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const name of written) {
    const hit = others.find((o) => sameCompanyName(name, o.legalName) || sameCompanyName(name, o.tradingName));
    if (hit) throw companyAlreadyRegistered(readable(hit.id) ? hit.legalName : name.trim());
  }
}
