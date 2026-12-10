import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import { type StaffOrganisationDTO } from '@tonyai/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { errorBody, ResourceNotFoundError } from '../common/api-error';
import { triggerRaise } from '../common/trigger-raise';
import { InvitationClosedError } from '../auth/access-errors';
import { AuditService } from '../audit/audit.service';
import { invitationState } from '../users/users-query.service';
import { InvitationDeliveryService } from '../users/invitation-delivery.service';
import { reissue } from '../users/invitation-issuances';
import { lockCustomerRecipient, requireStaff } from './staff-authority';

const listing = {
  id: true, legalName: true, archivedAt: true,
  memberships: {
    where: { invitationIssuances: { some: { isBootstrap: true } } },
    take: 1,
    include: { invitationIssuances: { orderBy: [{ issuedAt: 'desc' }, { createdAt: 'desc' }], take: 1 } },
  },
} satisfies Prisma.OrganisationSelect;

function dto(row: Prisma.OrganisationGetPayload<{ select: typeof listing }>): StaffOrganisationDTO {
  return { id: row.id, legalName: row.legalName, archivedAt: row.archivedAt?.toISOString() ?? null,
    firstCustomerInvitation: invitationState(row.memberships[0]) };
}

@Injectable()
export class StaffOrganisationsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly delivery: InvitationDeliveryService) {}

  async list(actor: string): Promise<StaffOrganisationDTO[]> {
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      return (await tx.organisation.findMany({ select: listing, orderBy: [{ legalName: 'asc' }, { id: 'asc' }] })).map(dto);
    });
  }

  async archive(actor: string, id: string, archived: boolean): Promise<StaffOrganisationDTO> {
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      try {
        await tx.$executeRaw`SELECT public.set_organisation_archive(${actor}::uuid, ${id}::uuid, ${archived})`;
      } catch (err) {
        if (triggerRaise(err, ['P0001'])?.message === 'organisation_not_found') throw new ResourceNotFoundError('organisation_not_found');
        if (triggerRaise(err, ['40001'])) throw new ConflictException('A concurrent change prevented the archive transition. Try again.');
        throw err;
      }
      return dto(await tx.organisation.findUniqueOrThrow({ where: { id }, select: listing }));
    });
  }

  async resend(actor: string, id: string): Promise<StaffOrganisationDTO> {
    const generation = await this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      const org = await tx.organisation.findUnique({ where: { id }, select: listing });
      if (!org) throw new ResourceNotFoundError('organisation_not_found');
      if (org.archivedAt) throw new ConflictException(errorBody('organisation_archived', 'This organisation is archived.'));
      const member = org.memberships[0];
      const latest = member?.invitationIssuances[0];
      if (!member || !latest || member.acceptedAt || member.removedAt) throw new InvitationClosedError();
      if (await lockCustomerRecipient(tx, latest.recipientEmail) !== member.profileId) throw new InvitationClosedError();
      const [standing] = await tx.$queryRaw<{ pending: boolean }[]>`
        SELECT accepted_at IS NULL AND removed_at IS NULL AS pending FROM organisation_memberships
        WHERE profile_id = ${member.profileId}::uuid AND organisation_id = ${id}::uuid FOR UPDATE`;
      if (!standing?.pending) throw new InvitationClosedError();
      const next = await reissue(tx, { organisationId: id, profileId: member.profileId, issuedBy: actor,
        recipientEmail: latest.recipientEmail, audience: latest.audience === 'new_account' ? 'new_account' : 'existing_identity',
        language: latest.language ?? 'en', invitedName: latest.invitedName });
      await this.audit.recordPersonnel(actor, id, { action: 'invite', entity: 'invitation', entityId: member.profileId,
        diff: { resend: true, generationId: next.id, supersedes: next.supersededId } }, tx);
      return next.id;
    });
    await this.delivery.deliver(this.db, generation);
    return this.db.$transaction(async tx => {
      await requireStaff(tx, actor);
      const org = await tx.organisation.findUnique({ where: { id }, select: listing });
      if (!org) throw new ResourceNotFoundError('organisation_not_found');
      return dto(org);
    });
  }
}
